// Reflets en temps réel (Screen-Space Reflections).
//
// Passes, exécutées seulement si un matériau visible utilise le SSR :
//   1. capture   : couleur linéaire, normale + rugosité, profondeur + réglages du matériau (MRT)
//   2. tracé     : DDA perspective-correct (McGuire & Mara 2014)
//   3. résolution : couleur touchée + mip-maps, pour les reflets flous
//   4. flou      : bilatéral séparable, guidé par rugosité, plan et normales
//   5. composition : dans le shader PBR de chaque matériau (voir ssrMaterialPlugin.js)
//
// Réglages globaux : window.ssrRenderer.settings, ou la clé "ssr" de studio.json.
(function () {
    const DEBUG_MODES = [
        'Image finale',
        'Couleur capturée',
        'Profondeur',
        'Normales',
        'Rugosité',
        'Direction réfléchie',
        'Parcours des rayons',
        'Touché / manqué',
        'Position touchée',
        'Confiance',
        'Reflet seul'
    ];
    const STEPS_MODE = 6;
    // Pixels des buffers pour une image fixe (shooting), sans contrainte de temps réel.
    const STILL_PIXELS = 2048 * 2048;
    // Qualité automatique : part de maxPixels utilisée à chaque palier.
    const QUALITY_LEVELS = [1, 0.6, 0.35, 0.2];
    const RAISE_MARGIN = 1.5;       // remonte seulement au-dessus de minFps x 1,5
    const RAISE_WINDOWS = 3;        // pendant 3 secondes de rendu
    const FIRST_RETRY_MS = 20000;   // délai avant de retenter un palier trop lourd, doublé à chaque échec

    class SSRRenderer {
        constructor(scene, settings) {
            this.scene = scene;
            this.engine = scene.getEngine();
            this.settings = Object.assign({
                maxSteps: 192,        // échantillons par rayon
                resolution: 1,        // échelle des buffers par rapport au canvas
                maxPixels: 1000000,   // plafond, principal réglage de coût
                minFps: 30            // sous ce seuil, la résolution des reflets baisse. 0 = qualité fixe
            }, settings);
            this.qualityLevel = 0;
            this.frameTimes = [];
            this.frameTimeSum = 0;
            this.fastWindows = 0;
            this.retryAt = 0;
            this.retryDelay = FIRST_RETRY_MS;
            this.debugMode = 0;
            this.buffers = null;
            this.sceneSize = 1;
            this.sizeKey = '';

            const caps = this.engine.getCaps();
            this.supported = this.engine.webGLVersion >= 2
                && !!caps.drawBuffersExtension
                && !!caps.textureHalfFloatRender;
            if (!this.supported) {
                console.warn('SSR indisponible : WebGL 2 avec cibles de rendu flottantes requis.');
                return;
            }
            this.floatType = caps.textureFloatRender
                ? BABYLON.Constants.TEXTURETYPE_FLOAT
                : BABYLON.Constants.TEXTURETYPE_HALF_FLOAT;

            BABYLON.RegisterMaterialPlugin('SSR', (material) => {
                if (material.getScene() !== scene || !(material instanceof BABYLON.PBRMaterial)) return null;
                return new window.SSRMaterialPlugin(material, this);
            });
            scene.onBeforeRenderTargetsRenderObservable.add(() => this.prepare());
            scene.onAfterCameraRenderObservable.add(() => this.drawDebug());
            scene.onDisposeObservable.add(() => this.dispose());
        }

        static pluginOf(material) {
            return (material && material.pluginManager && material.pluginManager.getPlugin('SSR')) || null;
        }

        isCapturePass(engine) {
            return !!this.buffers && engine.currentRenderPassId === this.buffers.capture.renderPassId;
        }

        isCapturable(mesh) {
            return !!mesh.subMeshes && !mesh.infiniteDistance && !!SSRRenderer.pluginOf(mesh.material);
        }

        isNeeded() {
            return this.scene.meshes.some(mesh => {
                const plugin = SSRRenderer.pluginOf(mesh.material);
                return !!plugin && plugin.enabled && plugin.intensity > 0 && mesh.isEnabled() && mesh.isVisible;
            });
        }

        // Diagonale de la scène : rend distance et épaisseur indépendantes de l'unité du modèle.
        updateSceneSize() {
            const meshes = this.scene.meshes;
            const last = meshes[meshes.length - 1];
            const key = `${meshes.length}:${last ? last.uniqueId : 0}`;
            if (key === this.sizeKey) return;
            this.sizeKey = key;
            const extent = this.scene.getWorldExtends(mesh => this.isCapturable(mesh));
            const diagonal = extent.max.subtract(extent.min).length();
            this.sceneSize = Number.isFinite(diagonal) && diagonal > 0 ? diagonal : 1;
        }

        prepare() {
            const camera = this.scene.activeCamera;
            if (!camera) return;
            if (!this.isNeeded()) {
                this.releaseBuffers();
                return;
            }
            this.updateSceneSize();
            const width = this.engine.getRenderWidth();
            const height = this.engine.getRenderHeight();
            const still = !!camera.outputRenderTarget;
            const budget = still ? STILL_PIXELS : this.settings.maxPixels * QUALITY_LEVELS[this.qualityLevel];
            const scale = Math.min(still ? 1 : this.settings.resolution, Math.sqrt(budget / (width * height)), 1);
            this.ensureBuffers(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
            const targets = camera.customRenderTargets;
            if (!targets.includes(this.buffers.capture)) targets.push(this.buffers.capture);
        }

        // Appelé par la boucle de rendu avec la durée entre deux images consécutives.
        // Juge sur la médiane d'une seconde de rendu : un à-coup isolé ne change pas la qualité.
        measureFrame(duration) {
            if (!this.buffers || !(this.settings.minFps > 0)) return;
            this.frameTimes.push(duration);
            this.frameTimeSum += duration;
            if (this.frameTimeSum < 1000) return;
            const sorted = this.frameTimes.sort((a, b) => a - b);
            const fps = 1000 / sorted[Math.floor(sorted.length / 2)];
            this.frameTimes = [];
            this.frameTimeSum = 0;
            this.adaptQuality(fps, performance.now());
        }

        adaptQuality(fps, now) {
            // Marge de 1 fps : un écran ou un navigateur bridé à 30 fps ne doit pas déclencher de baisse.
            if (fps < this.settings.minFps - 1) {
                this.fastWindows = 0;
                if (this.qualityLevel === QUALITY_LEVELS.length - 1) return;
                this.qualityLevel++;
                this.retryAt = now + this.retryDelay;
                this.retryDelay *= 2;
                return;
            }
            this.fastWindows = fps >= this.settings.minFps * RAISE_MARGIN ? this.fastWindows + 1 : 0;
            if (this.qualityLevel > 0 && this.fastWindows >= RAISE_WINDOWS && now >= this.retryAt) {
                this.fastWindows = 0;
                this.qualityLevel--;
            }
        }

        // Faux tant que les shaders des passes se compilent.
        isReady() {
            return !this.buffers || Object.values(this.effects).every(wrapper => wrapper.effect.isReady());
        }

        ensureBuffers(width, height) {
            if (!this.effects) this.createEffects();
            const current = this.buffers;
            if (current && current.width === width && current.height === height) return;
            const size = { width, height };
            if (current) {
                [current.capture, current.trace, current.resolved, current.blur, current.result].forEach(target => target.resize(size));
                current.width = width;
                current.height = height;
                return;
            }

            const C = BABYLON.Constants;
            const nearest = BABYLON.Texture.NEAREST_SAMPLINGMODE;
            const capture = new BABYLON.MultiRenderTarget('ssrCapture', size, 3, this.scene, {
                types: [C.TEXTURETYPE_HALF_FLOAT, C.TEXTURETYPE_HALF_FLOAT, this.floatType],
                samplingModes: [BABYLON.Texture.BILINEAR_SAMPLINGMODE, nearest, nearest],
                generateDepthBuffer: true
            }, ['ssrColor', 'ssrNormal', 'ssrGuide']);
            capture.clearColor = new BABYLON.Color4(0, 0, 0, 0);
            capture.renderParticles = false;
            capture.renderListPredicate = mesh => this.isCapturable(mesh);
            // Tout est dessiné sans mélange : les canaux alpha transportent des données.
            // Les matériaux du viewer sont en ALPHATESTANDBLEND, l'alpha test écarte déjà les zones transparentes.
            capture.customRenderFunction = (opaque, alphaTest, transparent) => {
                this.engine.setAlphaMode(C.ALPHA_DISABLE);
                [opaque, alphaTest, transparent].forEach(list => {
                    for (let i = 0; i < list.length; i++) list.data[i].render(false);
                });
            };
            capture.onAfterUnbindObservable.add(() => this.renderPasses());

            const target = (name, type, samplingMode, mipMaps) => {
                const texture = new BABYLON.RenderTargetTexture(name, size, this.scene, {
                    type,
                    samplingMode,
                    generateMipMaps: !!mipMaps,
                    generateDepthBuffer: false
                });
                texture.wrapU = texture.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
                return texture;
            };
            const half = C.TEXTURETYPE_HALF_FLOAT;
            this.buffers = {
                width,
                height,
                capture,
                get color() { return capture.textures[0]; },
                get normal() { return capture.textures[1]; },
                get guide() { return capture.textures[2]; },
                trace: target('ssrTrace', this.floatType, nearest),
                resolved: target('ssrResolved', half, BABYLON.Texture.TRILINEAR_SAMPLINGMODE, true),
                blur: target('ssrBlur', half, BABYLON.Texture.TRILINEAR_SAMPLINGMODE, true),
                result: target('ssrResult', half, nearest)
            };
        }

        createEffects() {
            const shaders = window.SSRShaders;
            const common = ['ssrView', 'zSign', 'projScale', 'bufferSize'];
            const gbuffer = ['normalSampler', 'guideSampler'];
            const create = (name, fragmentShader, uniformNames, samplerNames) => new BABYLON.EffectWrapper({
                engine: this.engine,
                name,
                fragmentShader,
                uniformNames,
                samplerNames
            });
            this.quad = new BABYLON.EffectRenderer(this.engine);
            this.effects = {
                trace: create('ssrTrace', shaders.TRACE, common.concat('maxSteps', 'nearZ', 'outputSteps'), gbuffer),
                resolve: create('ssrResolve', shaders.RESOLVE, [], ['traceSampler', 'colorSampler']),
                blurX: create('ssrBlurX', shaders.BLUR, common.concat('direction'), gbuffer.concat('traceSampler', 'previousSampler')),
                blurY: create('ssrBlurY', shaders.BLUR, common.concat('direction'), gbuffer.concat('traceSampler', 'previousSampler')),
                debug: create('ssrDebug', shaders.DEBUG, common.concat('mode', 'depthRange'), gbuffer.concat('colorSampler', 'traceSampler', 'resultSampler'))
            };

            const { trace, resolve, blurX, blurY, debug } = this.effects;
            trace.onApplyObservable.add(() => {
                this.bindCommon(trace.effect);
                trace.effect.setFloat('maxSteps', Math.min(Math.max(this.settings.maxSteps, 8), 1000));
                trace.effect.setFloat('nearZ', this.scene.activeCamera.minZ);
                trace.effect.setFloat('outputSteps', this.debugMode === STEPS_MODE ? 1 : 0);
            });
            resolve.onApplyObservable.add(() => {
                resolve.effect.setTexture('traceSampler', this.buffers.trace);
                resolve.effect.setTexture('colorSampler', this.buffers.color);
            });
            blurX.onApplyObservable.add(() => {
                this.bindCommon(blurX.effect);
                blurX.effect.setFloat2('direction', 1, 0);
                blurX.effect.setTexture('traceSampler', this.buffers.trace);
                blurX.effect.setTexture('previousSampler', this.buffers.resolved);
            });
            blurY.onApplyObservable.add(() => {
                this.bindCommon(blurY.effect);
                blurY.effect.setFloat2('direction', 0, 1);
                blurY.effect.setTexture('traceSampler', this.buffers.trace);
                blurY.effect.setTexture('previousSampler', this.buffers.blur);
            });
            debug.onApplyObservable.add(() => {
                this.bindCommon(debug.effect);
                debug.effect.setFloat('mode', this.debugMode);
                debug.effect.setFloat('depthRange', this.scene.activeCamera.radius + this.sceneSize);
                debug.effect.setTexture('colorSampler', this.buffers.color);
                debug.effect.setTexture('traceSampler', this.buffers.trace);
                debug.effect.setTexture('resultSampler', this.buffers.result);
            });
        }

        bindCommon(effect) {
            const projection = this.scene.getProjectionMatrix().m;
            effect.setMatrix('ssrView', this.scene.getViewMatrix());
            effect.setFloat('zSign', this.scene.useRightHandedSystem ? -1 : 1);
            effect.setFloat2('projScale', projection[0], projection[5]);
            effect.setFloat2('bufferSize', this.buffers.width, this.buffers.height);
            effect.setTexture('normalSampler', this.buffers.normal);
            effect.setTexture('guideSampler', this.buffers.guide);
        }

        renderPasses() {
            const { trace, resolve, blurX, blurY } = this.effects;
            const buffers = this.buffers;
            this.engine.setAlphaMode(BABYLON.Constants.ALPHA_DISABLE);
            this.quad.render(trace, buffers.trace);
            this.quad.render(resolve, buffers.resolved);
            this.quad.render(blurX, buffers.blur);
            this.quad.render(blurY, buffers.result);
            this.scene.resetCachedMaterial();
        }

        setDebugMode(mode) {
            const value = Number(mode) || 0;
            this.debugMode = value > 0 && value < DEBUG_MODES.length ? value : 0;
        }

        drawDebug() {
            if (!this.debugMode || !this.buffers || this.scene.activeCamera.outputRenderTarget) return;
            this.engine.setAlphaMode(BABYLON.Constants.ALPHA_DISABLE);
            this.quad.render(this.effects.debug, null);
            this.scene.resetCachedMaterial();
        }

        releaseBuffers() {
            const buffers = this.buffers;
            if (!buffers) return;
            this.buffers = null;
            [buffers.capture, buffers.trace, buffers.resolved, buffers.blur, buffers.result].forEach(target => target.dispose());
        }

        dispose() {
            BABYLON.UnregisterMaterialPlugin('SSR');
            this.releaseBuffers();
            if (!this.effects) return;
            Object.values(this.effects).forEach(effect => effect.dispose());
            this.quad.dispose();
            this.effects = null;
        }
    }

    SSRRenderer.DEBUG_MODES = DEBUG_MODES;
    window.SSRRenderer = SSRRenderer;
})();
