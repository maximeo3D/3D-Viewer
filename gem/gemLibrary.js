// Pierres de référence du paramètre Gem.
//
//  ior        : indice à 589 nm (raie D). Moyenne des deux indices pour les pierres biréfringentes.
//  dispersion : écart d'indice entre 687 nm (raie B) et 431 nm (raie G), valeur gemmologique usuelle.
//  color      : couleur de la lumière après la traversée d'un diamètre de pierre.
//               Choix visuel, non mesuré : la teinte réelle dépend de la composition de chaque pierre.
(function () {
    const PRESETS = [
        { id: 'diamond', label: 'Diamant', names: ['diamond', 'diamant'], ior: 2.417, dispersion: 0.044, color: '#ffffff' },
        { id: 'sapphire', label: 'Saphir', names: ['sapphire', 'saphir'], ior: 1.766, dispersion: 0.018, color: '#4a76e8' },
        { id: 'ruby', label: 'Rubis', names: ['ruby', 'rubis'], ior: 1.766, dispersion: 0.018, color: '#e8415f' },
        { id: 'emerald', label: 'Émeraude', names: ['emerald', 'emeraude', 'émeraude'], ior: 1.580, dispersion: 0.014, color: '#4fc487' },
        { id: 'amethyst', label: 'Améthyste', names: ['amethyst', 'améthyste'], ior: 1.549, dispersion: 0.013, color: '#b583e6' },
        { id: 'topaz', label: 'Topaze bleue', names: ['topaz', 'topaze'], ior: 1.620, dispersion: 0.014, color: '#a9dcf5' },
        { id: 'zircon', label: 'Zircon', names: ['zircon'], ior: 1.950, dispersion: 0.039, color: '#f4f8ff' },
        { id: 'moissanite', label: 'Moissanite', names: ['moissanite'], ior: 2.670, dispersion: 0.104, color: '#fcfdf6' }
    ];

    function valuesOf(preset) {
        return { gemIOR: preset.ior, gemDispersion: preset.dispersion, gemColor: preset.color, gemAbsorption: 1 };
    }

    window.GemLibrary = {
        PRESETS,
        valuesOf,
        // Pierre dont les réglages correspondent exactement, ou null si l'utilisateur les a modifiés.
        match(config) {
            return PRESETS.find(preset => Object.entries(valuesOf(preset)).every(([key, value]) =>
                typeof value === 'number'
                    ? Math.abs(Number(config[key]) - value) < 1e-6
                    : String(config[key]).toLowerCase() === value
            )) || null;
        },
        // Pierre devinée d'après le nom du matériau, diamant par défaut.
        guess(materialName) {
            const name = String(materialName || '').toLowerCase();
            return PRESETS.find(preset => preset.names.some(word => name.includes(word))) || PRESETS[0];
        }
    };
})();
