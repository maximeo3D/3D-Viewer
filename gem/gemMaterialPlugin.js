// Plugin PBR : porte les réglages Gem d'un matériau et branche le tracé de rayons dans son shader.
(function () {
    if (!window.BABYLON || !BABYLON.MaterialPluginBase) return;

    // Loi de Cauchy à deux termes : n(l) = A + B / l². B est déduit de la dispersion gemmologique (raies B et G),
    // A de l'indice à 589 nm. Longueurs d'onde en micromètres.
    const inverseSquare = (wavelength) => 1 / (wavelength * wavelength);
    const SPREAD = inverseSquare(0.4308) - inverseSquare(0.6867);
    const RGB_OFFSETS = [0.630, 0.532, 0.465].map(wavelength => (inverseSquare(wavelength) - inverseSquare(0.5893)) / SPREAD);

    // Demi-angle sous lequel la pierre voit l'observateur : de l'ombre pleine au bord du fondu, en degrés.
    const OBSERVER_ANGLES = [14, 17];
    const [OBSERVER_INNER, OBSERVER_OUTER] = OBSERVER_ANGLES.map(angle => Math.cos(angle * Math.PI / 180));

    class GemMaterialPlugin extends BABYLON.MaterialPluginBase {
        constructor(material, renderer) {
            // Avant le SSR (300) : il doit trouver la réflectance de la pierre.
            super(material, 'Gem', 250, { GEM: false, GEM_DEBUG: false }, true, false);
            this.doNotSerialize = true;
            this.registerForExtraEvents = true;
            this.renderer = renderer;
            this.enabled = false;
            this.ior = [1.5, 1.5, 1.5];
            this.absorption = [0, 0, 0];
            this.bounces = 6;
            this.samples = 2;
            this.observer = 1;
            this._enable(true);
        }

        getClassName() {
            return 'GemMaterialPlugin';
        }

        configure(options) {
            this.ior = RGB_OFFSETS.map(offset => Math.max(1.0001, options.ior + options.dispersion * offset));
            // color est la transmission sur un diamètre, soit 2 unités dans l'espace de la pierre.
            const color = BABYLON.Color3.FromHexString(options.color).toLinearSpace();
            this.absorption = color.asArray().map(channel => -Math.log(Math.max(channel, 0.002)) * options.absorption / 2);
            this.bounces = options.bounces;
            this.samples = options.samples;
            this.observer = options.observer;
            const enabled = !!options.enabled;
            if (enabled === this.enabled) return;
            this.enabled = enabled;
            this.markAllDefinesAsDirty();
        }

        prepareDefines(defines) {
            defines.GEM = this.enabled;
            defines.GEM_DEBUG = this.enabled && this.renderer.debugMode > 0;
        }

        getAttributes(attributes) {
            if (this.enabled) attributes.push('gemStone');
        }

        // Sans taille ni type, Babylon enregistre les noms mais ne les range pas dans l'UBO du matériau :
        // ces valeurs changent d'un mesh à l'autre. Elles sont déclarées dans gemShaders.js.
        getUniforms() {
            return {
                ubo: ['gemRotation', 'gemOrigin', 'gemIor', 'gemAbsorption', 'gemQuality', 'gemObserver', 'gemDebug', 'gemCaptureBounces'].map(name => ({ name }))
            };
        }

        getSamplers(samplers) {
            samplers.push('gemFacetSampler');
        }

        // Appelé pour chaque mesh, même quand le matériau est partagé : la géométrie et la position en dépendent.
        hardBindForSubMesh(uniformBuffer, scene, engine, subMesh) {
            const effect = subMesh.effect;
            const mesh = subMesh.getMesh();
            if (!this.enabled || !effect || !mesh) return;
            // Relire la pose ici : l'élasticité de rotation peut encore bouger l'objet après prepare().
            this.renderer.updateMesh(mesh);
            const data = this.renderer.dataOf(mesh);
            if (!data) return;
            effect.setMatrix3x3('gemRotation', data.rotation);
            effect.setFloat3('gemOrigin', data.origin[0], data.origin[1], data.origin[2]);
            effect.setFloat3('gemIor', this.ior[0], this.ior[1], this.ior[2]);
            effect.setFloat3('gemAbsorption', this.absorption[0], this.absorption[1], this.absorption[2]);
            const bounces = this.renderer.shootingBounces != null ? this.renderer.shootingBounces : this.bounces;
            effect.setFloat2('gemQuality', bounces, this.samples);
            effect.setFloat3('gemObserver', this.observer, OBSERVER_OUTER, OBSERVER_INNER);
            effect.setFloat('gemDebug', this.renderer.debugMode);
            effect.setFloat('gemCaptureBounces', this.renderer.ssrCaptureBounces || 4);
            effect.setTexture('gemFacetSampler', data.texture);
        }

        getCustomCode(shaderType) {
            return shaderType === 'vertex' ? window.GemShaders.VERTEX : window.GemShaders.FRAGMENT;
        }
    }

    window.GemMaterialPlugin = GemMaterialPlugin;
})();
