# Reflets en temps réel (SSR)

Le SSR (Screen-Space Reflections) ajoute les reflets des objets de la scène sur les matériaux choisis. Il s'active par matériau, comme Clear Coat ou Sheen.

## Utilisation

Éditeur → Matériaux → **Add parameter** → **SSR**. Le reflet est visible surtout sur un matériau peu rugueux.

| Réglage | Clé dans `materials.json` | Défaut | Rôle |
|---|---|---|---|
| Activer | `ssrEnabled` | `true` | Active le reflet |
| Intensité | `ssrIntensity` | `1` | Part du reflet de la scène par rapport à la HDRI |
| Portée | `ssrDistance` | `1` | Longueur maximale des rayons, en multiple de la diagonale de la scène |
| Épaisseur | `ssrThickness` | `0.05` | Épaisseur supposée des objets, même unité |
| Fondu aux bords | `ssrEdgeFade` | `0.1` | Largeur du fondu près des bords de l'écran |

- Un reflet a des trous sous un objet : augmenter l'épaisseur. Un reflet est étiré derrière un objet : la réduire.
- L'héritage entre matériaux s'applique à ces clés.
- La vue de debug du panneau est globale et n'est jamais enregistrée. Elle se ferme en changeant d'onglet ou de matériau.

Réglages globaux, dans `window.ssrRenderer.settings` ou sous la clé `ssr` de `studio.json` :

| Clé | Défaut | Rôle |
|---|---|---|
| `maxSteps` | `192` | Échantillons par rayon |
| `resolution` | `1` | Échelle des buffers par rapport au canvas |
| `maxPixels` | `1000000` | Plafond de pixels des buffers, principal réglage de coût. Ignoré pendant un shooting, qui utilise 2048² pixels |
| `minFps` | `30` | Seuil de la qualité automatique. `0` la désactive |

Pendant un shooting, `maxSteps` passe à 512 s'il était plus bas (c'est le seul de ces réglages encore lu par le tracé de la capture). `resolution` passe à 1, `maxPixels` à au moins 2048² et `minFps` à 0, au cas où le chemin d'image fixe ne s'appliquerait pas. Les valeurs d'avant reviennent ensuite, même si la capture échoue.

### Qualité automatique

Si le rendu passe sous `minFps`, le nombre de pixels des reflets descend par paliers : 100 %, 60 %, 35 %, puis 20 % de `maxPixels`. Il remonte d'un palier après 3 secondes de rendu à au moins 1,5 × `minFps` (45 fps par défaut). Un palier trop lourd n'est retenté qu'après 20 secondes, délai doublé à chaque baisse, pour éviter les allers-retours. Le palier courant se lit dans `ssrRenderer.qualityLevel` (0 = maximum).

## Fonctionnement

Les passes tournent seulement si un matériau visible utilise le SSR. Sinon les buffers sont libérés.

1. **Capture** : les objets sont redessinés avec leur propre shader PBR dans trois textures (couleur linéaire, normale + rugosité, profondeur + réglages du matériau).
2. **Tracé** : parcours DDA perspective-correct, avec affinage binaire et biais selon la pente.
3. **Résolution** : couleur touchée, prémultipliée par la confiance, avec mip-maps.
4. **Flou bilatéral séparable** : rayon selon la rugosité et la distance parcourue. Le reflet est net au contact et devient flou en s'éloignant.
5. **Composition** dans le shader PBR : le reflet remplace la radiance de la HDRI avec la même réflectance (Fresnel, métal, rugosité). Sans objet touché, la HDRI reste en place. Avec un clear coat d'intensité supérieure à 0,5, c'est le vernis qui reçoit le reflet.

| Fichier | Rôle |
|---|---|
| `ssr/ssrShaders.js` | Code GLSL |
| `ssr/ssrMaterialPlugin.js` | Réglages par matériau, branchement dans le shader PBR |
| `ssr/ssrRenderer.js` | Buffers, passes, vues de debug |

`SSRRenderer` doit être créé avant les matériaux : le plugin s'ajoute à leur création. `scene.js` le fait juste après la scène.

## Choix techniques

- **Pas de `SSRRenderingPipeline` natif** : les matériaux du viewer passent par la file transparente de Babylon, que le pré-rendu natif ne traite pas comme il faut pour ce projet.
- **Composition dans le PBR plutôt qu'en post-process** : le Fresnel est exact, le MSAA est conservé et le reflet ne s'ajoute pas deux fois à la HDRI.
- **Distances relatives à la scène** : les réglages restent valables quelle que soit l'unité du modèle.
- Référence : McGuire & Mara, *Efficient GPU Screen-Space Ray Tracing*, JCGT 3(4), 2014.
- Points d'injection vérifiés sur Babylon **7.54.2**. À revérifier en cas de changement de version.

## Coût mesuré

RTX 5070 Laptop, canvas de 2008 × 1620, scène de test de 4 objets, SSR sur le sol. Temps d'image complet, médiane de 41 mesures :

| Cas | Temps |
|---|---|
| Sans SSR | 1,4 ms |
| 2,2 M pixels | 5,6 ms |
| 2,2 M pixels, `maxSteps: 48` | 4,4 ms |
| 0,8 M pixels | 2,8 ms |
| 0,4 M pixels | 2,3 ms |

Portée, épaisseur et fondu ne changent presque pas le coût. Aucun test n'a été fait sur mobile ou GPU intégré. Pour alléger, baisser `maxPixels`, puis `maxSteps`.

## Limites connues

- Seul ce qui est visible à l'écran peut se refléter. Une face cachée ou hors champ est remplacée par la HDRI. Le dessous d'un objet est comblé par la couleur de son bord, avec un fondu parfois strié.
- Un seul rebond : un miroir vu dans un miroir montre la HDRI.
- Un objet semi-transparent se reflète comme s'il était opaque.
- Le SSR s'efface entre 0,6 et 0,85 de rugosité.
- Sur un miroir parfait, les bords du reflet sont un peu moins lisses que ceux des objets.
- WebGL 2 et cibles de rendu flottantes requis. Sinon le viewer fonctionne sans SSR.

## Non implémenté

Phases suivantes du cahier technique : Hi-Z, tirage stochastique GGX avec blue noise, accumulation temporelle.
