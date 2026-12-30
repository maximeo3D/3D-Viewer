# Pierres précieuses (Gem)

Gem simule la réfraction dans une pierre taillée : lumière déviée, rebonds internes, dispersion et couleur. Il s'active par matériau, comme SSR ou Clear Coat.

## Utilisation

Éditeur → Matériaux → **Add parameter** → **Gem**. Un matériau dont le nom évoque une pierre connue (« Sapphire », « Ruby »…) démarre avec ses valeurs, les autres avec celles du diamant.

| Réglage | Clé dans `materials.json` | Défaut | Rôle |
|---|---|---|---|
| Activer | `gemEnabled` | `true` | Active la réfraction |
| Pierre | *(non enregistrée)* | | Préréglage : remplit les quatre valeurs suivantes |
| Indice de réfraction | `gemIOR` | `2.417` | Indice à 589 nm |
| Dispersion (feu) | `gemDispersion` | `0.044` | Écart d'indice entre les raies B et G, comme dans les tables de gemmologie |
| Couleur de transmission | `gemColor` | `#ffffff` | Couleur de la lumière après un trajet d'un diamètre de pierre |
| Absorption | `gemAbsorption` | `1` | Force de cette couleur |
| Ombre de l'observateur | `gemObserver` | `1` | Assombrit les rayons renvoyés vers l'œil. C'est elle qui dessine l'étoile sombre du diamant. `0` la désactive |
| Rebonds internes | `gemBounces` | `6` | De 1 à 12. Un shooting monte ce nombre à 6 s'il était plus bas, y compris dans les reflets SSR, puis le remet |
| Lissage | `gemSamples` | `2` | Rayons par pixel, de 1 à 4 |

- Un mesh peut contenir plusieurs pierres : elles sont séparées automatiquement. Le panneau indique le nombre de pierres reconnues et la raison de chaque refus.
- La pierre affichée est déduite des valeurs. « Personnalisé » apparaît dès qu'une valeur ne correspond plus à un préréglage.
- L'héritage entre matériaux s'applique à ces clés.
- Gem force un matériau non métallique, lisse et opaque. Les valeurs PBR d'origine restent enregistrées et reviennent si Gem est désactivé. La couleur de base n'est plus utilisée.
- La vue de debug est globale et n'est jamais enregistrée.

Les indices et dispersions des préréglages sont des valeurs usuelles de gemmologie. Les couleurs sont des choix visuels, à ajuster.

## Fonctionnement

1. **Géométrie, une seule fois par mesh** : sommets soudés, pierres séparées par connexité, triangles coplanaires fusionnés en facettes. Les plans sont rangés dans une texture flottante. Recalcul seulement si la géométrie ou l'échelle change.
2. **Entrée** : Snell-Descartes et Fresnel exact sur la facette visible.
3. **Rebonds** : intersection avec la facette suivante, absorption de Beer-Lambert sur le segment, part transmise lue dans la HDRI, reste réfléchi. Arrêt sous 1 % d'énergie.
4. **Dispersion** : trois rayons (R, V, B), avec leurs indices propres (Cauchy à deux termes ; 630, 532 et 465 nm).
5. **Observateur** : un rayon qui ressort à moins de 15° environ de la direction de l'œil est assombri, car celui qui regarde cache la lumière à cet endroit. L'ombre suit la caméra.
6. **Composition** dans le shader PBR, en couleur linéaire.

| Fichier | Rôle |
|---|---|
| `gem/gemLibrary.js` | Préréglages de pierres |
| `gem/gemGeometry.js` | Séparation des pierres et extraction des facettes |
| `gem/gemShaders.js` | Code GLSL : géométrie, optique, HDRI, tracé |
| `gem/gemMaterialPlugin.js` | Réglages par matériau, branchement dans le shader PBR |
| `gem/gemRenderer.js` | Suivi des meshes, vues de debug |

`GemRenderer` doit être créé avant les matériaux. `gemRenderer.report('Diamond')` donne les pierres, les refus et le temps de préparation.

## Écarts avec le cahier des charges

- **Plans exacts au lieu d'une cubemap de géométrie.** Une pierre taillée convexe est entièrement décrite par ses facettes. L'intersection est exacte, sans arêtes floues ni recherche itérative, et ne demande que quelques kilo-octets. En contrepartie, les pierres non convexes ne sont pas prises en charge. Le bloc `GEOMETRY` de `gemShaders.js` est isolé pour pouvoir ajouter une autre méthode.
- **Lissage par rayons supplémentaires** : le MSAA ne lisse que le contour, pas les facettes vues à travers la pierre.
- **Couleur relative à la taille** : elle ne dépend pas de l'unité du modèle.

## Étoile du diamant

L'étoile à 8 branches se voit de face, sur un brillant rond bien proportionné. Sa forme vient de la géométrie du mesh : plus les facettes basses du pavillon (lower halves) descendent vers la pointe, plus les branches sont fines. À 60 % de la profondeur du pavillon elles sont larges ; vers 77 % elles ont la finesse des photos de diamants « Hearts & Arrows ».

## Vérifications

Trajet interne comparé à un calcul de référence en double précision, sur un brillant de 153 facettes, de 1 à 6 rebonds et sous 3 angles : au moins 99,7 % des points à moins de 0,02 rayon d'écart, le reste sur les arêtes. Ce test est à refaire après toute modification de `gemIntersect` : les deux suivants ne voient pas une erreur de position.

Pixels comparés avec et sans la pierre devant un fond qui montre la HDRI :

| Test | Résultat attendu | Écart maximal (sur 255) |
|---|---|---|
| Indice 1 | La pierre disparaît | 1 sur la lame et la sphère à facettes, 4 sur les pierres de la bague |
| HDRI blanche uniforme, indice 2,417 | La pierre reste blanche (énergie conservée) | 0 |

L'indice 1 est limité à 1,0001 dans le shader. Rotation du modèle, échelle non uniforme, rotation de la HDRI et association avec le SSR ont été contrôlées à l'œil.

## Coût mesuré

RTX 5070 Laptop, canvas de 2008 × 1620, bague avec 6 diamants et 1 saphir. Temps d'image complet :

| Rebonds | Lissage | Temps |
|---|---|---|
| Sans Gem | | 0,4 ms |
| 2 | 1 | 0,6 ms |
| 6 | 1 | 1,0 ms |
| **6** | **2** | **1,8 ms** |
| 6 | 4 | 3,2 ms |
| 12 | 1 | 1,6 ms |
| 12 | 4 | 6,4 ms |

Avec le SSR sur le métal : 1,3 ms sans Gem, 3,2 ms avec. Préparation des 7 pierres : 11 ms, une fois. Un brillant seul de 153 facettes, 6 rebonds, lissage 2 : 2 ms à la distance normale, 23 ms s'il remplit la hauteur de l'écran.

Le coût dépend de la surface des pierres à l'écran, du nombre de facettes, des rebonds et du lissage. Pour alléger, baisser d'abord le lissage. La qualité automatique du SSR n'agit pas sur Gem. Aucun test sur mobile ou GPU intégré.

## Limites connues

- Pierres convexes, 400 facettes au plus. Les autres volumes sont signalés et rendus comme un matériau PBR lisse sans réfraction.
- La lumière vient seulement de la HDRI : le métal, les griffes et les autres pierres ne se voient pas à travers une pierre.
- La lumière encore piégée après le dernier rebond est lue dans la HDRI dans sa direction courante. C'est faux physiquement, mais évite d'assombrir la pierre quand on réduit les rebonds.
- Trois longueurs d'onde seulement : le feu peut montrer des bandes rouges, vertes et bleues distinctes.
- Le feu et l'éclat dépendent surtout de la HDRI. Une HDRI douce donne une pierre douce ; de petites sources intenses donnent plus de scintillement.
- WebGL 2 avec textures flottantes requis. Sinon le viewer fonctionne sans Gem.

## Non implémenté

Inclusions, pierres non convexes (BVH), biréfringence, WebGPU.
