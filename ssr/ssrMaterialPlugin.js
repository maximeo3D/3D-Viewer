// Plugin PBR : porte les réglages SSR d'un matériau et branche le SSR dans son shader.
// Selon la passe en cours, le même matériau écrit les buffers (SSR_CAPTURE) ou reçoit le reflet (SSR_RECEIVE).
(function () {
    if (!window.BABYLON || !BABYLON.MaterialPluginBase) return;

    class SSRMaterialPlugin extends BABYLON.MaterialPluginBase {
        constructor(material, renderer) {
            super(material, 'SSR', 300, { SSR_CAPTURE: false, SSR_RECEIVE: false }, true, true);
            this.doNotSerialize = true;
            this.renderer = renderer;
            this.enabled = false;
            this.intensity = 1;
            this.distance = 1;
            this.thickness = 0.05;
            this.edgeFade = 0.1;
        }

        getClassName() {
            return 'SSRMaterialPlugin';
        }

        // distance et thickness sont relatives à la taille de la scène.
        configure(options) {
            const enabled = !!options.enabled;
            this.intensity = options.intensity;
            this.distance = options.distance;
            this.thickness = options.thickness;
            this.edgeFade = options.edgeFade;
            if (enabled === this.enabled) return;
            this.enabled = enabled;
            this.markAllDefinesAsDirty();
        }

        prepareDefines(defines, scene) {
            const capture = this.renderer.isCapturePass(scene.getEngine());
            defines.SSR_CAPTURE = capture;
            defines.SSR_RECEIVE = this.enabled && !capture;
        }

        getUniforms() {
            return {
                ubo: [
                    { name: 'ssrParams', size: 4, type: 'vec4' },
                    { name: 'ssrScreen', size: 4, type: 'vec4' }
                ],
                fragment: 'uniform vec4 ssrParams;\nuniform vec4 ssrScreen;'
            };
        }

        getSamplers(samplers) {
            samplers.push('ssrReflectionSampler', 'ssrGuideSampler');
        }

        bindForSubMesh(uniformBuffer, scene, engine) {
            const renderer = this.renderer;
            const size = renderer.sceneSize;
            const buffers = renderer.buffers;
            const usable = this.enabled && !!buffers;
            uniformBuffer.updateFloat4(
                'ssrParams',
                usable ? this.distance * size : 0,
                this.thickness * size,
                usable ? this.intensity : 0,
                this.edgeFade
            );
            if (!usable || renderer.isCapturePass(engine)) return;
            uniformBuffer.updateFloat4(
                'ssrScreen',
                1 / engine.getRenderWidth(),
                1 / engine.getRenderHeight(),
                buffers.width,
                buffers.height
            );
            uniformBuffer.setTexture('ssrReflectionSampler', buffers.result);
            uniformBuffer.setTexture('ssrGuideSampler', buffers.guide);
        }

        getCustomCode(shaderType) {
            return shaderType === 'fragment' ? window.SSRShaders.PBR : null;
        }
    }

    window.SSRMaterialPlugin = SSRMaterialPlugin;
})();
