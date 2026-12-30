# Occlusion ambiante (AO)

L'AO assombrit les endroits où la lumière de l'environnement arrive mal : contacts, creux, espaces étroits. La méthode est GTAO (Ground Truth Ambient Occlusion), calculée en temps réel sur l'image.

## Utilisation

Éditeur → Éclairage → **Occlusion ambiante (AO)**, sous les réglages de la HDRI. Désactivée par défaut.

| Réglage | Clé dans `studio.json` → `environment` | Défaut | Rôle |
|---|---|---|---|
| Activer | `aoEnabled` | `false` | Active l'AO |
| Qualité | `aoQuality` | `balanced` | `performance`, `balanced` ou `quality` |
| Intensité | `aoIntensity` | `1` | `1` correspond à la visibilité calculée, au-delà l'ombre est renforcée |
| Rayon | `aoRadius` | automatique | Distance maximale d'un objet qui fait de l'ombre, en unités de scène. Absent ou `0` : 20 % de la diagonale de la scène |
| Atténuation | `aoFalloff` | `0.6` | Part du rayon sur laquelle l'ombre s'efface |
| (sans curseur) | `aoTemporal` | `true` | `false` coupe l'accumulation temporelle |

Les objets transparents, réfractifs ou de type Gem ne font pas d'ombre et ne sont pas assombris.

La vue de debug du panneau n'est jamais enregistrée : AO brute, profondeur, normales, historique, AO filtrée, AO appliquée.

## Préréglages

| | Performance | Équilibré | Qualité |
|---|---|---|---|
| Résolution | 1/2, 0,4 M pixels au plus | 1/2, 1 M pixels au plus | 1, 2,5 M pixels au plus |
| Directions par pixel | 1 | 2 | 3 |
| Échantillons par côté | 4 | 5 | 6 |
| Rayon du filtre, en pixels | 4 | 3 | 3 |
| Images accumulées en mouvement | 12 | 16 | 24 |

Ils se modifient dans `PRESETS`, en haut de `ao/aoRenderer.js`.

## Fonctionnement

1. **Géométrie** : profondeur linéaire, normale lissée, normale de la face et mouvement depuis l'image précédente.
2. **GTAO** : recherche des horizons dans plusieurs directions, puis intégrale de la visibilité.
3. **Accumulation** : l'image précédente est reprojetée. Elle est rejetée si la profondeur ne correspond pas, et bornée par le voisinage actuel.
4. **Filtre bilatéral séparable**, guidé par le plan de la face et la normale.
5. **Reconstruction et application** dans le shader PBR, à pleine résolution.

Vue fixe : 64 images sont accumulées, puis plus aucune passe n'est dessinée. AO désactivée : les buffers sont libérés et le code est retiré des shaders. Shooting : la qualité passe en `quality` le temps de la capture, puis revient au réglage précédent. 16 calculs sont accumulés dans l'image. Le préréglage interne du shooting (pleine résolution, 3 directions, 8 échantillons) reste au-dessus du mode Qualité.

| Fichier | Rôle |
|---|---|
| `ao/aoShaders.js` | Code GLSL |
| `ao/aoMaterialPlugin.js` | Application dans le shader PBR |
| `ao/aoRenderer.js` | Préréglages, buffers, passes, vues de debug, mesure GPU |

`AORenderer` doit être créé avant les matériaux, comme le SSR et Gem.

## Choix techniques

- **Application dans le PBR plutôt qu'en post-process** : seule la lumière de l'environnement est assombrie, le MSAA est conservé et un reflet SSR n'est pas assombri.
- **Atténuation par portion d'arc** : la publication rapproche l'horizon du plan de la surface selon la distance. Ici, chaque portion d'arc masquée est pondérée par la distance de ce qui la masque, ce qui est plus proche d'un lancer de rayons.
- **Normale de la face** : un échantillon sous le plan du triangle est ignoré. Une sphère peu détaillée ne s'assombrit donc pas elle-même.
- **Rebonds de lumière** : la formule d'origine donne aux objets voisins l'albédo de la surface, ce qui efface l'ombre d'un sol blanc. Seuls 40 % de cet albédo sont utilisés.
- **Historique en 32 bits** : en 16 bits, l'arrondi répété assombrit l'image.
- Un sampler déclaré doit toujours recevoir une texture (`aoBlank` si besoin), sinon WebGL refuse de dessiner le mesh.
- Points d'injection vérifiés sur Babylon **7.54.2**.

## Mesures

RTX 5070 Laptop, canvas 2008 × 1620, scène de test (plan, cylindre, cube, sphère), caméra en mouvement. Temps GPU médian de l'image entière :

| Sans AO | Performance | Équilibré | Qualité | SSAO2 de Babylon (16 échantillons, demi-résolution) |
|---|---|---|---|---|
| 0,06 ms | 0,33 ms | 0,58 ms | 2,8 ms | 1,0 ms |

Le détail par passe s'obtient dans la console : `await aoRenderer.profile()`. Ces valeurs varient avec la fréquence du GPU.

Face à un lancer de rayons sur la même scène (rayon 0,6), la visibilité s'écarte de 0,05 environ sur la plupart des points contrôlés, et de 0,10 au plus en Équilibré.

## Limites

- Calcul sur l'image : un objet caché ou hors champ ne fait pas d'ombre.
- Les trous d'une texture alpha ne sont pas gérés : ces matériaux sont exclus.
- WebGL 2 seulement, comme le reste du viewer. Le backend WebGPU (WGSL) du cahier des charges n'est pas écrit.
