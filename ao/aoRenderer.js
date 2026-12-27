// Occlusion ambiante en temps réel (GTAO).
//
// Passes, exécutées seulement si l'AO est activée et que l'image n'est pas encore stable :
//   1. géométrie    : profondeur, normales et mouvement des objets opaques
//   2. calcul       : GTAO, visibilité brute
//   3. accumulation : reprojection de l'image précédente
//   4. filtrage     : flou bilatéral séparable
//   5. reconstruction à pleine résolution et application, dans le shader PBR (voir aoMaterialPlugin.js)
//
// Réglages : clés ao* de "environment" dans studio.json.
(function () {
    // Index = numéro du mode dans aoShaders.js.
    const DEBUG_MODES = [
        'Image finale',
        'AO brute',
        'Profondeur',
        'Normales',
        'Historique : AO accumulée',
        'Historique : images accumulées',
        'AO filtrée',
        'AO appliquée'
    ];
    const APPLIED_MODE = 7;

    // slices : directions par pixel. steps : échantillons de chaque côté. history : images accumulées en mouvement.
    const PRESETS = {
        performance: { label: 'Performance', scale: 0.5, maxPixels: 400000, slices: 1, steps: 4, filterRadius: 4, history: 12 },
        balanced: { label: 'Équilibré', scale: 0.5, maxPixels: 1000000, slices: 2, steps: 5, filterRadius: 3, history: 16 },
        quality: { label: 'Qualité', scale: 1, maxPixels: 2500000, slices: 3, steps: 6, filterRadius: 3, history: 24 }
    };
    const DEFAULTS = { quality: 'balanced', intensity: 1, radius: 0, falloff: 0.6, temporal: true };
    const AUTO_RADIUS = 0.2;            // part de la diagonale de la scène, quand aucun rayon n'est choisi
    const STILL_FRAMES = 64;            // images accumulées avant d'arrêter le calcul d'une vue fixe
    const SETTLE_FRAMES = 6;            // poids laissé à l'historique quand la vue s'arrête
    // Shooting : une seule image est dessinée, l'accumulation se fait donc dans cette image.
    const STILL = { maxPixels: 2048 * 2048, slices: 3, steps: 8, filterRadius: 2, iterations: 16 };

    class AORenderer {
        // À créer avant les matériaux : le plugin s'ajoute à leur création.
        constructor(scene) {
            this.scene = scene;
            this.engine = scene.getEngine();
            this.enabled = false;
            this.settings = Object.assign({}, DEFAULTS);
            this.debugMode = 0;
            this.buffers = null;
            this.hasResult = false;
            this.frame = 0;
            this.stillFrames = 0;
            this.moving = true;
            this.needsReset = true;
            this.sceneSize = 1;
            this.sceneKey = '';
            this.previousWorlds = new Map();
            this.previousView = BABYLON.Matrix.Identity();
            this.previousViewProjection = BABYLON.Matrix.Identity();
            this.previousFov = 0;
            this.profiler = null;

            const caps = this.engine.getCaps();
            this.supported = this.engine.webGLVersion >= 2
                && !!caps.drawBuffersExtension
                && !!caps.textureHalfFloatRender
                && !!caps.textureFloatRender;
            if (!this.supported) {
                console.warn('AO indisponible : WebGL 2 avec cibles de rendu flottantes requis.');
                return;
            }
            this.blankTexture = BABYLON.RawTexture.CreateRGBATexture(
                new Uint8Array([255, 255, 255, 255]), 1, 1, scene, false, false, BABYLON.Texture.NEAREST_SAMPLINGMODE
            );
            this.blankTexture.name = 'aoBlank';
            BABYLON.RegisterMaterialPlugin('AO', (material) => {
                if (material.getScene() !== scene || !(material instanceof BABYLON.PBRMaterial)) return null;
                return new window.AOMaterialPlugin(material, this);
            });
            scene.onBeforeRenderTargetsRenderObservable.add(() => this.prepare());
            scene.onAfterRenderTargetsRenderObservable.add(() => this.beginTimer('scene'));
            scene.onAfterCameraRenderObservable.add(() => {
                this.endTimer();
                this.drawDebug();
            });
            scene.onAfterRenderObservable.add(() => this.readTimers());
            scene.onDisposeObservable.add(() => this.dispose());
        }

        // Transparents et réfractifs : ni occultants, ni assombris.
        static isOpaque(material) {
            if (!(material instanceof BABYLON.PBRMaterial)) return false;
            const gem = window.GemRenderer && window.GemRenderer.pluginOf(material);
            const cutout = material.albedoTexture && material.albedoTexture.hasAlpha
                && material.transparencyMode !== BABYLON.PBRMaterial.PBRMATERIAL_OPAQUE;
            return material.alpha >= 1
                && !material.opacityTexture
                && !cutout
                && !material.subSurface.isRefractionEnabled
                && !(gem && gem.enabled);
        }

        // Réglages lus dans la configuration d'environnement (clés aoEnabled, aoQuality, aoIntensity, aoRadius, aoFalloff, aoTemporal).
        configure(environment) {
            const env = environment || {};
            const number = (value, fallback, min, max) => {
                const parsed = Number(value);
                return value !== undefined && value !== null && Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
            };
            const next = {
                quality: PRESETS[env.aoQuality] ? env.aoQuality : DEFAULTS.quality,
                intensity: number(env.aoIntensity, DEFAULTS.intensity, 0, 4),
                radius: number(env.aoRadius, DEFAULTS.radius, 0, Infinity),
                falloff: number(env.aoFalloff, DEFAULTS.falloff, 0, 1),
                temporal: env.aoTemporal !== false
            };
            // L'intensité s'applique dans les matériaux : elle ne demande aucun nouveau calcul.
            if (['quality', 'radius', 'falloff', 'temporal'].some(key => next[key] !== this.settings[key])) this.needsReset = true;
            this.settings = next;

            const enabled = this.supported && env.aoEnabled === true;
            if (enabled === this.enabled) return;
            this.enabled = enabled;
            if (!enabled) this.releaseBuffers();
            this.refreshMaterials();
        }

        refreshMaterials() {
            this.scene.materials.forEach(material => {
                const plugin = material.pluginManager && material.pluginManager.getPlugin('AO');
                if (plugin) plugin.markAllDefinesAsDirty();
            });
        }

        // Rayon en unités de scène.
        get radius() {
            return this.settings.radius > 0 ? this.settings.radius : this.autoRadius;
        }

        get autoRadius() {
            this.updateSceneSize(this.occluders());
            return this.sceneSize * AUTO_RADIUS;
        }

        isOccluder(mesh) {
            return !!mesh.subMeshes && mesh.subMeshes.length > 0 && !mesh.infiniteDistance
                && mesh.isEnabled() && mesh.isVisible && mesh.visibility >= 1
                && AORenderer.isOpaque(mesh.material);
        }

        occluders() {
            return this.scene.meshes.filter(mesh => this.isOccluder(mesh));
        }

        updateSceneSize(meshes) {
            const key = meshes.map(mesh => `${mesh.uniqueId}/${mesh.geometry ? mesh.geometry.uniqueId : 0}`).join();
            if (key === this.sceneKey) return false;
            this.sceneKey = key;
            let min = null;
            let max = null;
            meshes.forEach(mesh => {
                mesh.computeWorldMatrix(true);
                const box = mesh.getBoundingInfo().boundingBox;
                min = min ? BABYLON.Vector3.Minimize(min, box.minimumWorld) : box.minimumWorld.clone();
                max = max ? BABYLON.Vector3.Maximize(max, box.maximumWorld) : box.maximumWorld.clone();
            });
            const diagonal = min ? max.subtract(min).length() : 0;
            this.sceneSize = Number.isFinite(diagonal) && diagonal > 0 ? diagonal : 1;
            this.needsReset = true;
            return true;
        }

        prepare() {
            if (!this.enabled) return;
            const camera = this.scene.activeCamera;
            if (!camera) return;
            const meshes = this.occluders();
            if (!meshes.length) {
                this.releaseBuffers();
                return;
            }
            this.updateSceneSize(meshes);
            const still = !!camera.outputRenderTarget;
            const preset = PRESETS[this.settings.quality];
            const width = this.engine.getRenderWidth();
            const height = this.engine.getRenderHeight();
            const scale = Math.min(
                still ? 1 : preset.scale,
                Math.sqrt((still ? STILL : preset).maxPixels / (width * height))
            );
            this.ensureBuffers(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
            this.still = still;
            this.moving = this.hasMoved(camera, meshes);
            if (this.moving || this.needsReset) this.stillFrames = 0;

            // Vue fixe et image stable : le dernier résultat reste valable, aucune passe n'est dessinée.
            const limit = this.settings.temporal ? STILL_FRAMES : 1;
            const active = still || !this.hasResult || this.stillFrames < limit || !!this.profiler;
            const geometry = this.buffers.geometry;
            const targets = camera.customRenderTargets;
            const index = targets.indexOf(geometry);
            // En premier : la capture du SSR affiche aussi l'AO.
            if (active && index < 0) targets.unshift(geometry);
            if (!active && index >= 0) targets.splice(index, 1);
            if (!active) return;
            meshes.forEach(mesh => {
                if (mesh.getMaterialForRenderPass(geometry.renderPassId) !== this.geometryMaterial) {
                    mesh.setMaterialForRenderPass(geometry.renderPassId, this.geometryMaterial);
                }
            });
        }

        // Somme des déformations (squelette, morph targets), que la matrice du mesh ne montre pas.
        deformationOf(mesh) {
            let sum = 0;
            if (mesh.skeleton) {
                const bones = mesh.skeleton.getTransformMatrices(mesh);
                for (let i = 0; i < bones.length; i++) sum += bones[i] * (1 + (i % 17));
            }
            const morph = mesh.morphTargetManager;
            if (morph) for (let i = 0; i < morph.numTargets; i++) sum += morph.getTarget(i).influence * (i + 1);
            return sum;
        }

        hasMoved(camera, meshes) {
            let moved = !this.previousView.equals(camera.getViewMatrix()) || this.previousFov !== camera.fov;
            meshes.forEach(mesh => {
                // Calcul forcé : la matrice en cache peut avoir une image de retard quand un parent tourne.
                const world = mesh.computeWorldMatrix(true);
                const past = this.previousWorlds.get(mesh);
                if (!past || !past.world.equals(world) || past.deformation !== this.deformationOf(mesh)) moved = true;
            });
            return moved;
        }

        rememberPose() {
            const camera = this.scene.activeCamera;
            this.previousView.copyFrom(camera.getViewMatrix());
            this.previousViewProjection.copyFrom(this.scene.getTransformMatrix());
            this.previousFov = camera.fov;
            const worlds = new Map();
            this.buffers.geometry.renderList.forEach(mesh => {
                worlds.set(mesh, { world: mesh.getWorldMatrix().clone(), deformation: this.deformationOf(mesh) });
            });
            this.previousWorlds = worlds;
        }

        // Faux tant que le premier résultat n'est pas disponible.
        isReady() {
            return !this.enabled || !this.buffers || this.hasResult;
        }

        ensureBuffers(width, height) {
            if (!this.effects) this.createEffects();
            const current = this.buffers;
            if (current && current.width === width && current.height === height) return;
            this.needsReset = true;
            this.hasResult = false;
            const size = { width, height };
            if (current) {
                this.targets().forEach(target => target.resize(size));
                current.width = width;
                current.height = height;
                return;
            }

            const C = BABYLON.Constants;
            const nearest = BABYLON.Texture.NEAREST_SAMPLINGMODE;
            const half = C.TEXTURETYPE_HALF_FLOAT;
            const geometry = new BABYLON.MultiRenderTarget('aoGeometry', size, 3, this.scene, {
                types: [C.TEXTURETYPE_FLOAT, half, half],
                formats: [C.TEXTUREFORMAT_R, C.TEXTUREFORMAT_RGBA, C.TEXTUREFORMAT_RGBA],
                samplingModes: [nearest, nearest, nearest],
                generateDepthBuffer: true
            }, ['aoDepth', 'aoNormal', 'aoMotion']);
            geometry.clearColor = new BABYLON.Color4(0, 0, 0, 0);
            geometry.renderParticles = false;
            geometry.renderListPredicate = mesh => this.isOccluder(mesh);
            geometry.customRenderFunction = (opaque, alphaTest, transparent) => {
                this.engine.setAlphaMode(C.ALPHA_DISABLE);
                this.geometryReady = true;
                [opaque, alphaTest, transparent].forEach(list => {
                    for (let i = 0; i < list.length; i++) {
                        const subMesh = list.data[i];
                        subMesh.render(false);
                        if (!subMesh.effect || !subMesh.effect.isReady()) this.geometryReady = false;
                    }
                });
            };
            geometry.onBeforeBindObservable.add(() => {
                this.geometryReady = false;
                this.beginTimer('geometry');
            });
            geometry.onAfterUnbindObservable.add(() => {
                this.endTimer();
                this.renderPasses();
            });

            const target = (name, format, type = half) => {
                const texture = new BABYLON.RenderTargetTexture(name, size, this.scene, {
                    type,
                    format,
                    samplingMode: nearest,
                    generateMipMaps: false,
                    generateDepthBuffer: false
                });
                texture.wrapU = texture.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
                return texture;
            };
            this.buffers = {
                width,
                height,
                geometry,
                get depth() { return geometry.textures[0]; },
                get normal() { return geometry.textures[1]; },
                get motion() { return geometry.textures[2]; },
                raw: target('aoRaw', C.TEXTUREFORMAT_R),
                // 32 bits : en 16 bits, l'arrondi de chaque accumulation assombrit peu à peu l'image.
                history: target('aoHistoryA', C.TEXTUREFORMAT_RGBA, C.TEXTURETYPE_FLOAT),
                nextHistory: target('aoHistoryB', C.TEXTUREFORMAT_RGBA, C.TEXTURETYPE_FLOAT),
                blur: target('aoBlur', C.TEXTUREFORMAT_RGBA),
                result: target('aoResult', C.TEXTUREFORMAT_RG)
            };
        }

        targets() {
            const { geometry, raw, history, nextHistory, blur, result } = this.buffers;
            return [geometry, raw, history, nextHistory, blur, result];
        }

        createEffects() {
            const shaders = window.AOShaders;
            const common = ['projScale', 'bufferSize'];
            const guides = ['depthSampler', 'normalSampler'];
            const create = (name, fragmentShader, uniformNames, samplerNames, bind) => {
                const wrapper = new BABYLON.EffectWrapper({
                    engine: this.engine,
                    name,
                    fragmentShader,
                    uniformNames: common.concat(uniformNames),
                    samplerNames: guides.concat(samplerNames)
                });
                wrapper.onApplyObservable.add(() => {
                    this.bindCommon(wrapper.effect);
                    bind(wrapper.effect);
                });
                return wrapper;
            };
            const quality = () => this.still ? STILL : PRESETS[this.settings.quality];
            const blurInto = (x, y, source) => (effect) => {
                effect.setFloat2('direction', x, y);
                effect.setFloat('filterRadius', quality().filterRadius);
                effect.setTexture('previousSampler', this.buffers[source]);
            };
            this.quad = new BABYLON.EffectRenderer(this.engine);
            this.effects = {
                gtao: create('aoGtao', shaders.GTAO, ['radius', 'falloffRange', 'slices', 'steps', 'frame'], [], effect => {
                    effect.setFloat('radius', this.settings.radius > 0 ? this.settings.radius : this.sceneSize * AUTO_RADIUS);
                    effect.setFloat('falloffRange', this.settings.falloff);
                    effect.setFloat('slices', quality().slices);
                    effect.setFloat('steps', quality().steps);
                    effect.setFloat('frame', this.settings.temporal || this.still ? this.frame % 64 : 0);
                }),
                temporal: create('aoTemporal', shaders.TEMPORAL, ['historyLimit', 'reset', 'moving'], ['rawSampler', 'historySampler', 'motionSampler'], effect => {
                    effect.setFloat('historyLimit', this.historyLimit());
                    effect.setFloat('reset', this.needsReset || (!this.settings.temporal && !this.still) ? 1 : 0);
                    effect.setFloat('moving', this.moving ? 1 : 0);
                    effect.setTexture('rawSampler', this.buffers.raw);
                    effect.setTexture('historySampler', this.buffers.history);
                    effect.setTexture('motionSampler', this.buffers.motion);
                }),
                blurX: create('aoBlurX', shaders.FILTER, ['direction', 'filterRadius'], ['previousSampler'], blurInto(1, 0, 'history')),
                blurY: create('aoBlurY', shaders.FILTER, ['direction', 'filterRadius'], ['previousSampler'], blurInto(0, 1, 'blur')),
                debug: create('aoDebug', shaders.DEBUG, ['mode', 'depthRange', 'historyLimit'], ['rawSampler', 'historySampler', 'resultSampler'], effect => {
                    const distance = this.scene.activeCamera.radius || this.sceneSize;
                    effect.setFloat('mode', this.debugMode);
                    effect.setFloat2('depthRange', Math.max(0, distance - this.sceneSize * 0.5), distance + this.sceneSize * 0.5);
                    effect.setFloat('historyLimit', STILL_FRAMES);
                    effect.setTexture('rawSampler', this.buffers.raw);
                    effect.setTexture('historySampler', this.buffers.history);
                    effect.setTexture('resultSampler', this.buffers.result);
                })
            };

            BABYLON.Effect.ShadersStore.aoGeometryVertexShader = shaders.GEOMETRY_VERTEX;
            BABYLON.Effect.ShadersStore.aoGeometryFragmentShader = shaders.GEOMETRY_FRAGMENT;
            const material = new BABYLON.ShaderMaterial('aoGeometry', this.scene, 'aoGeometry', {
                attributes: ['position', 'normal'],
                uniforms: ['world', 'view', 'viewProjection', 'worldToPrevious', 'previousViewProjection', 'zSign', 'bufferSize'],
                defines: ['#define NORMAL']
            });
            material.backFaceCulling = false;
            material.doNotSerialize = true;
            const delta = new BABYLON.Matrix();
            material.onBindObservable.add(mesh => {
                const effect = material.getEffect();
                const past = this.previousWorlds.get(mesh);
                const world = mesh.getWorldMatrix();
                if (past && !past.world.equals(world)) {
                    world.invertToRef(delta);
                    delta.multiplyToRef(past.world, delta);
                } else BABYLON.Matrix.IdentityToRef(delta);
                effect.setMatrix('worldToPrevious', delta);
                effect.setMatrix('previousViewProjection', this.previousViewProjection);
                effect.setFloat('zSign', this.scene.useRightHandedSystem ? -1 : 1);
                effect.setFloat2('bufferSize', this.buffers.width, this.buffers.height);
            });
            this.geometryMaterial = material;
        }

        historyLimit() {
            if (this.moving && !this.still) return PRESETS[this.settings.quality].history;
            // Première image fixe : l'historique pris en mouvement perd son poids, sinon il marquerait l'image stable.
            return this.stillFrames === 1 && !this.still ? SETTLE_FRAMES : STILL_FRAMES;
        }

        bindCommon(effect) {
            const projection = this.scene.getProjectionMatrix().m;
            effect.setFloat2('projScale', projection[0], projection[5]);
            effect.setFloat2('bufferSize', this.buffers.width, this.buffers.height);
            effect.setTexture('depthSampler', this.buffers.depth);
            effect.setTexture('normalSampler', this.buffers.normal);
        }

        renderPasses() {
            // Shaders encore en compilation : garder l'image sans AO plutôt qu'un résultat incomplet.
            if (!this.geometryReady || !Object.values(this.effects).every(wrapper => wrapper.effect.isReady())) return;
            const { gtao, temporal, blurX, blurY } = this.effects;
            const buffers = this.buffers;
            const draw = (name, effect, target) => {
                this.beginTimer(name);
                this.quad.render(effect, target);
                this.endTimer();
            };
            this.engine.setAlphaMode(BABYLON.Constants.ALPHA_DISABLE);
            if (this.still) this.needsReset = true;
            const iterations = this.still ? STILL.iterations : 1;
            for (let i = 0; i < iterations; i++) {
                draw('gtao', gtao, buffers.raw);
                draw('temporal', temporal, buffers.nextHistory);
                [buffers.history, buffers.nextHistory] = [buffers.nextHistory, buffers.history];
                this.needsReset = false;
                this.frame++;
                if (this.still) this.moving = false;    // les itérations suivantes voient la même image
            }
            draw('filter', blurX, buffers.blur);
            draw('filter', blurY, buffers.result);
            this.scene.resetCachedMaterial();
            this.rememberPose();
            this.stillFrames++;
            this.hasResult = true;
        }

        showsApplied() {
            return this.debugMode === APPLIED_MODE;
        }

        setDebugMode(mode) {
            const value = Number(mode) || 0;
            const next = value > 0 && value < DEBUG_MODES.length ? value : 0;
            if (next === this.debugMode) return;
            const applied = this.showsApplied();
            this.debugMode = next;
            if (applied !== this.showsApplied()) this.refreshMaterials();
            if (window.requestRender) window.requestRender();
        }

        drawDebug() {
            if (!this.debugMode || this.showsApplied() || !this.hasResult || this.scene.activeCamera.outputRenderTarget) return;
            this.engine.setAlphaMode(BABYLON.Constants.ALPHA_DISABLE);
            this.quad.render(this.effects.debug, null);
            this.scene.resetCachedMaterial();
        }

        // Temps GPU moyen de chaque passe, en millisecondes. Exemple dans la console : await aoRenderer.profile()
        // "scene" est le dessin des objets, reconstruction et application de l'AO comprises.
        profile(frames = 60) {
            const gl = this.engine._gl;
            const extension = gl.getExtension('EXT_disjoint_timer_query_webgl2');
            if (!extension) return Promise.reject(new Error('Mesure GPU non prise en charge par ce navigateur.'));
            return new Promise(resolve => {
                this.profiler = { gl, extension, frames, left: frames, active: null, pending: [], totals: {}, resolve };
                window.requestRender && window.requestRender();
            });
        }

        beginTimer(name) {
            const profiler = this.profiler;
            if (!profiler || profiler.active || profiler.left <= 0) return;
            const query = profiler.gl.createQuery();
            profiler.gl.beginQuery(profiler.extension.TIME_ELAPSED_EXT, query);
            profiler.active = { name, query };
        }

        endTimer() {
            const profiler = this.profiler;
            if (!profiler || !profiler.active) return;
            profiler.gl.endQuery(profiler.extension.TIME_ELAPSED_EXT);
            profiler.pending.push(profiler.active);
            profiler.active = null;
        }

        readTimers() {
            const profiler = this.profiler;
            if (!profiler) return;
            const { gl, totals } = profiler;
            profiler.left--;
            profiler.pending = profiler.pending.filter(({ name, query }) => {
                if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) return true;
                totals[name] = (totals[name] || 0) + gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
                gl.deleteQuery(query);
                return false;
            });
            if (window.requestRender) window.requestRender();
            if (profiler.left > 0 || profiler.pending.length) return;
            this.profiler = null;
            Object.keys(totals).forEach(name => { totals[name] = +(totals[name] / profiler.frames).toFixed(3); });
            profiler.resolve(totals);
        }

        releaseBuffers() {
            if (!this.buffers) return;
            const { geometry } = this.buffers;
            this.scene.cameras.forEach(camera => {
                const index = camera.customRenderTargets.indexOf(geometry);
                if (index >= 0) camera.customRenderTargets.splice(index, 1);
            });
            this.scene.meshes.forEach(mesh => {
                if (mesh.getMaterialForRenderPass(geometry.renderPassId)) mesh.setMaterialForRenderPass(geometry.renderPassId, undefined);
            });
            this.targets().forEach(target => target.dispose());
            this.buffers = null;
            this.hasResult = false;
            this.needsReset = true;
            this.previousWorlds.clear();
        }

        dispose() {
            BABYLON.UnregisterMaterialPlugin('AO');
            this.releaseBuffers();
            if (!this.effects) return;
            Object.values(this.effects).forEach(effect => effect.dispose());
            this.geometryMaterial.dispose();
            this.quad.dispose();
            this.effects = null;
        }
    }

    AORenderer.DEBUG_MODES = DEBUG_MODES;
    AORenderer.PRESETS = PRESETS;
    AORenderer.DEFAULTS = DEFAULTS;
    window.AORenderer = AORenderer;
})();
