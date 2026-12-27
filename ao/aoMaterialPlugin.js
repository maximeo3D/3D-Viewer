// Plugin PBR : applique l'occlusion ambiante à la lumière de l'environnement, dans le shader de chaque matériau.
(function () {
    if (!window.BABYLON || !BABYLON.MaterialPluginBase) return;

    class AOMaterialPlugin extends BABYLON.MaterialPluginBase {
        constructor(material, renderer) {
            // Après Gem (250), avant le SSR (300) : un reflet SSR remplace la HDRI déjà assombrie.
            super(material, 'AO', 280, { AO_RECEIVE: false, AO_DEBUG: false }, true, true);
            this.doNotSerialize = true;
            this.renderer = renderer;
        }

        getClassName() {
            return 'AOMaterialPlugin';
        }

        prepareDefines(defines) {
            defines.AO_RECEIVE = this.renderer.enabled;
            defines.AO_DEBUG = this.renderer.enabled && this.renderer.showsApplied();
        }

        getUniforms() {
            return {
                ubo: [
                    { name: 'aoScreen', size: 4, type: 'vec4' },
                    { name: 'aoParams', size: 4, type: 'vec4' }
                ],
                fragment: 'uniform vec4 aoScreen;\nuniform vec4 aoParams;'
            };
        }

        getSamplers(samplers) {
            samplers.push('aoSampler');
        }

        bindForSubMesh(uniformBuffer, scene, engine) {
            const renderer = this.renderer;
            if (!renderer.enabled) return;
            // Un matériau transparent ou réfractif garde sa lumière d'origine.
            const usable = renderer.hasResult && window.AORenderer.isOpaque(this._material);
            uniformBuffer.updateFloat4('aoParams', usable ? renderer.settings.intensity : 0, 0, 0, 0);
            if (!usable) {
                // Toujours lier une texture : sinon le sampler vise l'unité 0, déjà prise par la HDRI (cube),
                // et WebGL refuse de dessiner le mesh.
                uniformBuffer.setTexture('aoSampler', renderer.blankTexture);
                return;
            }
            const buffers = renderer.buffers;
            uniformBuffer.updateFloat4(
                'aoScreen',
                1 / engine.getRenderWidth(),
                1 / engine.getRenderHeight(),
                buffers.width,
                buffers.height
            );
            uniformBuffer.setTexture('aoSampler', buffers.result);
        }

        getCustomCode(shaderType) {
            return shaderType === 'fragment' ? window.AOShaders.PBR : null;
        }
    }

    window.AOMaterialPlugin = AOMaterialPlugin;
})();
