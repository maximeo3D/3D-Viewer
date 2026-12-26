// Prépare la géométrie des pierres pour le shader.
//
// Un mesh peut contenir plusieurs pierres : elles sont séparées par connexité des triangles.
// Chaque pierre convexe est réduite à la liste des plans de ses facettes. L'intersection d'un rayon interne
// avec la pierre est alors exacte : c'est le plan de sortie le plus proche.
//
// Espace d'une pierre : axes du mesh, échelle appliquée, centré sur la pierre, rayon englobant = 1.
(function () {
    const MAX_FACETS = 400;         // au-delà, le coût par pixel n'est plus raisonnable
    const TEXTURE_WIDTH = 1024;     // doit rester identique dans gemShaders.js
    const WELD = 1e-5;              // tolérance de soudure, relative à la diagonale du mesh
    const SAME_NORMAL = 0.9999;     // deux triangles sous 0,8 degré appartiennent à la même facette
    const SAME_OFFSET = 2e-3;       // relatif au rayon de la pierre
    const MAX_CONCAVITY = 0.02;     // relatif au rayon de la pierre

    function makeUnion(size) {
        const parent = new Int32Array(size);
        for (let i = 0; i < size; i++) parent[i] = i;
        const find = (i) => {
            while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
            return i;
        };
        return { find, join: (a, b) => { parent[find(a)] = find(b); } };
    }

    // Les sommets sont dupliqués à chaque arête vive : on relie ceux qui occupent la même position.
    // Deux grilles décalées évitent de rater une paire située de part et d'autre d'une case.
    function weld(points, count) {
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < points.length; i++) {
            min[i % 3] = Math.min(min[i % 3], points[i]);
            max[i % 3] = Math.max(max[i % 3], points[i]);
        }
        const cell = Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * WELD, 1e-12);
        const union = makeUnion(count);
        [0, 0.5].forEach(shift => {
            const seen = new Map();
            for (let i = 0; i < count; i++) {
                const key = [0, 1, 2].map(k => Math.round((points[i * 3 + k] - min[k]) / cell + shift)).join();
                const other = seen.get(key);
                if (other === undefined) seen.set(key, i);
                else union.join(i, other);
            }
        });
        return union;
    }

    function splitStones(points, indices) {
        const count = points.length / 3;
        const welded = weld(points, count);
        const vertex = new Int32Array(count);
        for (let i = 0; i < count; i++) vertex[i] = welded.find(i);
        const union = makeUnion(count);
        for (let t = 0; t < indices.length; t += 3) {
            union.join(vertex[indices[t]], vertex[indices[t + 1]]);
            union.join(vertex[indices[t]], vertex[indices[t + 2]]);
        }
        const groups = new Map();
        for (let t = 0; t < indices.length; t += 3) {
            const root = union.find(vertex[indices[t]]);
            if (!groups.has(root)) groups.set(root, []);
            groups.get(root).push(t);
        }
        return { groups: Array.from(groups.values()), vertex };
    }

    function countOpenEdges(triangles, indices, vertex) {
        const edges = new Map();
        triangles.forEach(t => {
            for (let k = 0; k < 3; k++) {
                const a = vertex[indices[t + k]];
                const b = vertex[indices[t + (k + 1) % 3]];
                if (a === b) continue;
                const key = a < b ? `${a}_${b}` : `${b}_${a}`;
                edges.set(key, (edges.get(key) || 0) + 1);
            }
        });
        let open = 0;
        edges.forEach(uses => { if (uses !== 2) open++; });
        return open;
    }

    function analyseStone(triangles, indices, points, vertex) {
        const vertices = Array.from(new Set(triangles.flatMap(t => [indices[t], indices[t + 1], indices[t + 2]])));
        const at = (i) => [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
        const low = [Infinity, Infinity, Infinity];
        const high = [-Infinity, -Infinity, -Infinity];
        vertices.forEach(i => at(i).forEach((value, k) => {
            low[k] = Math.min(low[k], value);
            high[k] = Math.max(high[k], value);
        }));
        const center = low.map((value, k) => (value + high[k]) / 2);
        const radius = vertices.reduce((far, i) => Math.max(far, Math.hypot(...at(i).map((value, k) => value - center[k]))), 0);
        const stone = {
            vertices, center, radius,
            triangles: triangles.length,
            facets: [],
            openEdges: countOpenEdges(triangles, indices, vertex),
            degenerate: 0,
            problem: null
        };
        if (!(radius > 0)) {
            stone.problem = 'volume vide';
            return stone;
        }
        const local = new Map(vertices.map(i => [i, at(i).map((value, k) => (value - center[k]) / radius)]));
        const middle = [0, 1, 2].map(k => vertices.reduce((sum, i) => sum + local.get(i)[k], 0) / vertices.length);

        const faces = [];
        triangles.forEach(t => {
            const [a, b, c] = [0, 1, 2].map(k => local.get(indices[t + k]));
            const u = b.map((value, k) => value - a[k]);
            const v = c.map((value, k) => value - a[k]);
            let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            const area = Math.hypot(...n);
            if (area < 1e-9) {
                stone.degenerate++;
                return;
            }
            n = n.map(value => value / area);
            let d = n[0] * a[0] + n[1] * a[1] + n[2] * a[2];
            // Orientation par rapport au centre : ne dépend pas du sens des triangles exportés.
            if (n[0] * middle[0] + n[1] * middle[1] + n[2] * middle[2] > d) {
                n = n.map(value => -value);
                d = -d;
            }
            faces.push({ n, d, area });
        });

        // Les grands triangles d'abord : ils donnent la normale la plus précise de chaque facette.
        faces.sort((a, b) => b.area - a.area);
        for (const face of faces) {
            const known = stone.facets.some(facet =>
                facet.n[0] * face.n[0] + facet.n[1] * face.n[1] + facet.n[2] * face.n[2] > SAME_NORMAL
                && Math.abs(facet.d - face.d) < SAME_OFFSET);
            if (known) continue;
            if (stone.facets.length === MAX_FACETS) {
                stone.problem = `plus de ${MAX_FACETS} facettes`;
                return stone;
            }
            stone.facets.push(face);
        }

        let concavity = 0;
        stone.facets.forEach(facet => {
            let reach = -Infinity;
            vertices.forEach(i => {
                const p = local.get(i);
                reach = Math.max(reach, facet.n[0] * p[0] + facet.n[1] * p[1] + facet.n[2] * p[2]);
            });
            concavity = Math.max(concavity, reach - facet.d);
            facet.d = reach;    // toute la pierre reste du bon côté de chaque plan
        });
        if (stone.facets.length < 4) stone.problem = 'surface sans volume';
        else if (concavity > MAX_CONCAVITY) stone.problem = 'forme non convexe';
        return stone;
    }

    // points : positions avec l'échelle du mesh déjà appliquée.
    // stoneOfVertex : pour chaque sommet, (premier texel de la pierre, nombre de facettes). 0 facette = pas de pierre.
    // texels : par pierre, un en-tête (centre, rayon), puis un plan (normale, distance) par facette.
    function analyse(points, indices) {
        const { groups, vertex } = splitStones(points, indices);
        const stones = groups.map(triangles => analyseStone(triangles, indices, points, vertex));
        const stoneOfVertex = new Float32Array(points.length / 3 * 2);
        const texels = [];
        stones.forEach(stone => {
            if (stone.problem) return;
            const first = texels.length / 4;
            texels.push(...stone.center, stone.radius);
            stone.facets.forEach(facet => texels.push(...facet.n, facet.d));
            stone.vertices.forEach(i => {
                stoneOfVertex[i * 2] = first;
                stoneOfVertex[i * 2 + 1] = stone.facets.length;
            });
        });
        const height = Math.max(1, Math.ceil(texels.length / 4 / TEXTURE_WIDTH));
        const data = new Float32Array(TEXTURE_WIDTH * height * 4);
        data.set(texels);
        return {
            stoneOfVertex,
            texture: { data, width: TEXTURE_WIDTH, height },
            stones: stones.map(({ triangles, facets, openEdges, degenerate, problem }) =>
                ({ triangles, facets: facets.length, openEdges, degenerate, problem }))
        };
    }

    window.GemGeometry = { analyse, MAX_FACETS };
})();
