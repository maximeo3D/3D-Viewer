// Gère les pierres d'une scène : prépare leur géométrie une seule fois, puis suit leur position.
(function () {
    // Index = numéro du mode dans gemShaders.js.
    const DEBUG_MODES = [
        'Image finale',
        'Facettes',
        'Pierres séparées',
        'Direction réfractée',
        'Première facette interne',
        'Longueur du premier trajet',
        'Nombre de rebonds',
        'Réflexion totale interne',
        'Distance parcourue',
        'Absorption',
        'Reflet externe seul',
        'Lumière interne seule'
    ];

    class GemRenderer {
        // À créer avant les matériaux : le plugin s'ajoute à leur création.
        constructor(scene) {
            this.scene = scene;
            this.debugMode = 0;
            this.ssrCaptureBounces = 4;
            this.shootingBounces = null;
            this.meshes = new Map();
            const engine = scene.getEngine();
            this.supported = engine.webGLVersion >= 2 && !!engine.getCaps().textureFloat;
            if (!this.supported) {
                console.warn('Gem indisponible : WebGL 2 avec textures flottantes requis.');
                return;
            }
            BABYLON.RegisterMaterialPlugin('Gem', (material) => {
                if (material.getScene() !== scene || !(material instanceof BABYLON.PBRMaterial)) return null;
                return new window.GemMaterialPlugin(material, this);
            });
            scene.onBeforeRenderObservable.add(() => this.prepare());
            scene.onDisposeObservable.add(() => BABYLON.UnregisterMaterialPlugin('Gem'));
        }

        static pluginOf(material) {
            return (material && material.pluginManager && material.pluginManager.getPlugin('Gem')) || null;
        }

        dataOf(mesh) {
            return this.meshes.get(mesh) || null;
        }

        gemMeshes() {
            return this.scene.meshes.filter(mesh => {
                const plugin = GemRenderer.pluginOf(mesh.material);
                return !!plugin && plugin.enabled && !!mesh.geometry && mesh.getTotalIndices() > 0;
            });
        }

        prepare() {
            this.gemMeshes().forEach(mesh => this.updateMesh(mesh));
        }

        updateMesh(mesh) {
            // Matrice du monde = échelle, puis rotation, puis translation. L'échelle est appliquée à la géométrie,
            // sinon une pierre étirée aurait des angles faux.
            // force = true : tourner la racine du modèle ne marque pas toujours les enfants comme modifiés.
            // Sans cela, la matrice lue ici a une image de retard sur celle utilisée pour dessiner le mesh.
            const m = mesh.computeWorldMatrix(true).m;
            const scale = [0, 4, 8].map(row => Math.hypot(m[row], m[row + 1], m[row + 2]) || 1);
            const key = `${mesh.geometry.uniqueId}:${scale.map(value => value.toPrecision(5)).join()}`;
            let data = this.meshes.get(mesh);
            if (!data || data.key !== key) {
                data = this.build(mesh, scale, key);
                this.meshes.set(mesh, data);
            }
            for (let row = 0; row < 3; row++) {
                for (let k = 0; k < 3; k++) data.rotation[row * 3 + k] = m[row * 4 + k] / scale[row];
                data.origin[row] = m[12 + row];
            }
        }

        build(mesh, scale, key) {
            const start = performance.now();
            const previous = this.meshes.get(mesh);
            if (previous) previous.texture.dispose();
            else mesh.onDisposeObservable.addOnce(() => this.release(mesh));
            const points = Float32Array.from(mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind), (value, i) => value * scale[i % 3]);
            const result = window.GemGeometry.analyse(points, mesh.getIndices());
            mesh.setVerticesData('gemStone', result.stoneOfVertex, false, 2);
            const { data, width, height } = result.texture;
            const texture = BABYLON.RawTexture.CreateRGBATexture(
                data, width, height, this.scene, false, false,
                BABYLON.Texture.NEAREST_SAMPLINGMODE, BABYLON.Constants.TEXTURETYPE_FLOAT
            );
            texture.name = 'gemFacets';
            return {
                key, texture,
                stones: result.stones,
                rotation: new Float32Array(9),
                origin: [0, 0, 0],
                buildTime: performance.now() - start
            };
        }

        release(mesh) {
            const data = this.meshes.get(mesh);
            if (!data) return;
            data.texture.dispose();
            this.meshes.delete(mesh);
        }

        // Résumé des pierres qui utilisent un matériau, pour l'éditeur.
        report(materialName) {
            const meshes = this.gemMeshes().filter(mesh => mesh.material.name === materialName);
            meshes.forEach(mesh => this.updateMesh(mesh));
            const all = meshes.flatMap(mesh => this.dataOf(mesh).stones.map(stone => Object.assign({ mesh: mesh.name }, stone)));
            return {
                stones: all.filter(stone => !stone.problem),
                rejected: all.filter(stone => stone.problem),
                buildTime: meshes.reduce((sum, mesh) => sum + this.dataOf(mesh).buildTime, 0)
            };
        }

        setDebugMode(mode) {
            const value = Number(mode) || 0;
            const next = value > 0 && value < DEBUG_MODES.length ? value : 0;
            if (next === this.debugMode) return;
            this.debugMode = next;
            this.scene.materials.forEach(material => {
                const plugin = GemRenderer.pluginOf(material);
                if (plugin && plugin.enabled) plugin.markAllDefinesAsDirty();
            });
            if (window.requestRender) window.requestRender();
        }
    }

    GemRenderer.DEBUG_MODES = DEBUG_MODES;
    window.GemRenderer = GemRenderer;
})();
