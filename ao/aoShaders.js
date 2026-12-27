// Shaders GLSL de l'occlusion ambiante (WebGL 2).
//
// Références :
//  - Jimenez, Wu, Pesce, Jarabo 2016, "Practical Realtime Strategies for Accurate Indirect Occlusion" (GTAO).
//  - Intel XeGTAO : répartition des échantillons, atténuation, bruit Hilbert + R2.
//  - Lagarde & de Rousiers 2014, "Moving Frostbite to PBR" : occlusion spéculaire.
//
// Conventions (les mêmes que le SSR) :
//  - Espace caméra local : x à droite, y en haut, z = profondeur positive vers l'avant.
//  - Pas d'accents dans les chaînes GLSL (certains pilotes les refusent).
(function () {
    // Géométrie : profondeur, normale lissée + normale de la face, mouvement depuis l'image précédente.
    const GEOMETRY_VERTEX = `
precision highp float;
attribute vec3 position;
attribute vec3 normal;
#include<bonesDeclaration>
#include<bakedVertexAnimationDeclaration>
#include<morphTargetsVertexGlobalDeclaration>
#include<morphTargetsVertexDeclaration>[0..maxSimultaneousMorphTargets]
#include<instancesDeclaration>
uniform mat4 view;
uniform mat4 viewProjection;
uniform mat4 worldToPrevious;
uniform mat4 previousViewProjection;
uniform float zSign;
varying vec3 vPositionV;
varying vec3 vNormalV;
varying vec4 vPreviousClip;
void main(void) {
    vec3 positionUpdated = position;
    vec3 normalUpdated = normal;
#include<morphTargetsVertexGlobal>
#include<morphTargetsVertex>[0..maxSimultaneousMorphTargets]
#include<instancesVertex>
#include<bonesVertex>
#include<bakedVertexAnimation>
    vec4 worldPosition = finalWorld * vec4(positionUpdated, 1.0);
    gl_Position = viewProjection * worldPosition;
    vPositionV = (view * worldPosition).xyz * vec3(1.0, 1.0, zSign);
    vNormalV = mat3(view) * (transpose(inverse(mat3(finalWorld))) * normalUpdated) * vec3(1.0, 1.0, zSign);
    vPreviousClip = previousViewProjection * (worldToPrevious * worldPosition);
}
`;

    const OCTAHEDRON = `
vec2 octEncode(vec3 n) {
    n /= abs(n.x) + abs(n.y) + abs(n.z);
    vec2 s = vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
    return n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * s;
}
vec3 octDecode(vec2 e) {
    vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y));
    float t = max(-n.z, 0.0);
    n.xy += vec2(n.x >= 0.0 ? -t : t, n.y >= 0.0 ? -t : t);
    return normalize(n);
}
`;

    const GEOMETRY_FRAGMENT = `
precision highp float;
layout(location = 0) out vec4 aoDepthOut;
layout(location = 1) out vec4 aoNormalOut;
layout(location = 2) out vec4 aoMotionOut;
uniform vec2 bufferSize;
varying vec3 vPositionV;
varying vec3 vNormalV;
varying vec4 vPreviousClip;
${OCTAHEDRON}
void main(void) {
    // Both normals face the viewer, whatever the winding of the triangles.
    vec3 face = normalize(cross(dFdx(vPositionV), dFdy(vPositionV)));
    if (dot(face, vPositionV) > 0.0) face = -face;
    float size = length(vNormalV);
    vec3 smoothNormal = size > 1.0e-6 ? vNormalV / size : face;
    if (dot(smoothNormal, face) < 0.0) smoothNormal = -smoothNormal;

    float depth = vPositionV.z;
    vec2 previousUV = vPreviousClip.xy / vPreviousClip.w * 0.5 + 0.5;
    aoDepthOut = vec4(depth, 0.0, 0.0, 1.0);
    aoNormalOut = vec4(octEncode(smoothNormal), octEncode(face));
    aoMotionOut = vec4(gl_FragCoord.xy / bufferSize - previousUV, vPreviousClip.w / depth - 1.0, 1.0);
}
`;

    const COMMON = `
precision highp float;
uniform highp sampler2D depthSampler;
uniform highp sampler2D normalSampler;
uniform vec2 projScale;
uniform vec2 bufferSize;
${OCTAHEDRON}
vec3 viewPosition(vec2 px, float depth) {
    return vec3((px / bufferSize * 2.0 - 1.0) / projScale, 1.0) * depth;
}
float pixelWorldSize(float depth) {
    return 2.0 * depth / (projScale.y * bufferSize.y);
}
bool outside(ivec2 q) {
    return q.x < 0 || q.y < 0 || q.x >= int(bufferSize.x) || q.y >= int(bufferSize.y);
}
`;

    // Visibilité brute : deux horizons par tranche, intégrés analytiquement avec la pondération cosinus.
    const GTAO = COMMON + `
uniform float radius;           // scene units
uniform float falloffRange;     // part of the radius over which occluders fade out
uniform float slices;
uniform float steps;
uniform float frame;
const float PI = 3.14159265359;

// Hilbert curve + R2 sequence: neighbours in space and in time get well spread values.
vec2 noise(ivec2 px) {
    uint x = uint(px.x) & 63u;
    uint y = uint(px.y) & 63u;
    uint index = 0u;
    for (uint level = 32u; level > 0u; level /= 2u) {
        uint rx = (x & level) > 0u ? 1u : 0u;
        uint ry = (y & level) > 0u ? 1u : 0u;
        index += level * level * ((3u * rx) ^ ry);
        if (ry == 0u) {
            if (rx == 1u) { x = 63u - x; y = 63u - y; }
            uint swap = x; x = y; y = swap;
        }
    }
    index += 288u * (uint(frame) % 64u);
    return fract(0.5 + float(index) * vec2(0.75487766624669276, 0.56984029099805327));
}

vec3 P;
vec3 V;
vec3 face;
float cosN;
float sinN;
float n;
// Cosine weighted visibility between the view direction and the angle h, inside the slice.
float arc(float h) {
    return cosN + 2.0 * h * sinN - cos(2.0 * h - n);
}
// Samples come from the nearest to the farthest. Each one hides the part of the arc above the previous
// horizon, weighted by its own distance: the same result as casting rays with a distance falloff.
void raiseHorizon(ivec2 q, float side, inout float horizon, inout float near, inout float hidden) {
    if (outside(q)) return;
    float z = texelFetch(depthSampler, q, 0).r;
    if (z <= 0.0) return;
    vec3 delta = viewPosition(vec2(q) + 0.5, z) - P;
    float len = max(length(delta), 1.0e-6);
    float cosine = dot(delta, V) / len;
    float weight = clamp((radius - len) / max(falloffRange * radius, 1.0e-6), 0.0, 1.0);
    // The newly hidden part of the arc lies between the previous sample and this one.
    float between = sqrt(weight * near);
    near = weight > 0.0 ? weight : near;
    weight = between;
    // A real occluder rises above the plane of the triangle. This rejects the facets of a smooth
    // convex object, which would otherwise shade themselves.
    weight *= smoothstep(0.01, 0.05, dot(delta, face) / len);
    if (weight <= 0.0 || cosine <= horizon) return;
    hidden += weight * (arc(side * acos(horizon)) - arc(side * acos(min(cosine, 1.0))));
    horizon = cosine;
}

void main(void) {
    gl_FragColor = vec4(1.0);
    ivec2 px = ivec2(gl_FragCoord.xy);
    float depth = texelFetch(depthSampler, px, 0).r;
    if (depth <= 0.0) return;
    float radiusPixels = radius / pixelWorldSize(depth);
    if (radiusPixels < 1.5) return;

    vec4 normals = texelFetch(normalSampler, px, 0);
    vec3 N = octDecode(normals.xy);
    face = octDecode(normals.zw);
    P = viewPosition(gl_FragCoord.xy, depth);
    V = normalize(-P);
    vec2 random = noise(px);
    float nearest = 1.3 / radiusPixels;

    float visibility = 0.0;
    for (float slice = 0.0; slice < slices; slice += 1.0) {
        float phi = (slice + random.x) / slices * PI;
        vec2 omega = vec2(cos(phi), sin(phi));
        vec3 direction = vec3(omega, 0.0);
        vec3 ortho = direction - dot(direction, V) * V;
        vec3 axis = normalize(cross(ortho, V));
        vec3 projected = N - axis * dot(N, axis);
        float projectedLength = max(length(projected), 1.0e-5);
        cosN = clamp(dot(projected, V) / projectedLength, 0.0, 1.0);
        n = (dot(ortho, projected) >= 0.0 ? 1.0 : -1.0) * acos(cosN);
        sinN = sin(n);

        // Lowest possible horizons: the tangent plane of the surface, at n + PI / 2 and n - PI / 2.
        float horizonA = clamp(-sinN, -1.0, 1.0);
        float horizonB = clamp(sinN, -1.0, 1.0);
        float nearA = 1.0;
        float nearB = 1.0;
        float hidden = 0.0;
        for (float i = 0.0; i < steps; i += 1.0) {
            float jitter = fract(random.y + (slice + i * steps) * 0.6180339887498948);
            float s = (i + jitter) / steps;
            s = s * s + nearest;    // denser near the point, where occluders matter most
            ivec2 offset = ivec2(floor(s * radiusPixels * omega + 0.5));
            raiseHorizon(px + offset, 1.0, horizonA, nearA, hidden);
            raiseHorizon(px - offset, -1.0, horizonB, nearB, hidden);
        }
        visibility += projectedLength * (cosN + n * sinN - 0.25 * hidden);
    }
    // Not clamped to 1: a single direction may exceed it, only the average over all directions is bounded.
    gl_FragColor = vec4(max(visibility / slices, 0.0));
}
`;

    // Accumulation temporelle. Sortie : visibilité, profondeur, nombre d'images accumulées.
    const TEMPORAL = COMMON + `
uniform highp sampler2D rawSampler;
uniform highp sampler2D historySampler;
uniform highp sampler2D motionSampler;
uniform float historyLimit;
uniform float reset;            // 1: start again from this frame
uniform float moving;           // 0: same view as the previous frame, no reprojection needed

void main(void) {
    ivec2 px = ivec2(gl_FragCoord.xy);
    float depth = texelFetch(depthSampler, px, 0).r;
    gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0);
    if (depth <= 0.0) return;
    float raw = texelFetch(rawSampler, px, 0).r;
    if (reset > 0.5) {
        gl_FragColor = vec4(raw, depth, 1.0, 1.0);
        return;
    }
    if (moving < 0.5) {
        vec4 past = texelFetch(historySampler, px, 0);
        float still = past.y > 0.0 ? min(past.z + 1.0, historyLimit) : 1.0;
        // Recent frames weigh more than in a plain average: what was accumulated while moving fades away.
        gl_FragColor = vec4(mix(past.x, raw, still > 1.0 ? 2.0 / (still + 1.0) : 1.0), depth, still, 1.0);
        return;
    }

    vec3 motion = texelFetch(motionSampler, px, 0).xyz;
    float expected = depth * (1.0 + motion.z);
    vec3 face = octDecode(texelFetch(normalSampler, px, 0).zw);
    // Depth change over one pixel of this surface: beyond it, the history belongs to something else.
    float tolerance = pixelWorldSize(depth) * (1.0 + 2.0 * min(length(face.xy) / max(abs(face.z), 0.02), 30.0)) + depth * 0.002;

    vec2 previous = gl_FragCoord.xy - motion.xy * bufferSize - 0.5;
    ivec2 base = ivec2(floor(previous));
    vec2 f = previous - vec2(base);
    vec2 sum = vec2(0.0);
    float weightSum = 0.0;
    for (int i = 0; i < 4; i++) {
        ivec2 o = ivec2(i & 1, i >> 1);
        ivec2 q = base + o;
        if (outside(q)) continue;
        vec4 past = texelFetch(historySampler, q, 0);
        if (past.y <= 0.0 || abs(past.y - expected) > tolerance) continue;
        vec2 b = mix(1.0 - f, f, vec2(o));
        sum += past.xz * b.x * b.y;
        weightSum += b.x * b.y;
    }
    if (weightSum < 0.05) {
        gl_FragColor = vec4(raw, depth, 1.0, 1.0);
        return;
    }
    sum /= weightSum;

    // An occluder that moved leaves no trail: the history must stay plausible for the current neighbourhood.
    float mean = 0.0;
    float square = 0.0;
    float count = 0.0;
    for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
            ivec2 q = px + ivec2(x, y);
            if (outside(q)) continue;
            float z = texelFetch(depthSampler, q, 0).r;
            if (z <= 0.0 || abs(z - depth) > tolerance * 2.0) continue;
            float value = texelFetch(rawSampler, q, 0).r;
            mean += value;
            square += value * value;
            count += 1.0;
        }
    }
    mean /= max(count, 1.0);
    float deviation = sqrt(max(square / max(count, 1.0) - mean * mean, 0.0));
    float margin = 2.0 * deviation + 0.03;
    float history = clamp(sum.x, mean - margin, mean + margin);

    float frames = min(sum.y + 1.0, historyLimit);
    gl_FragColor = vec4(mix(history, raw, 1.0 / frames), depth, frames, 1.0);
}
`;

    // Flou bilatéral séparable, guidé par le plan de la face et la normale.
    const FILTER = COMMON + `
uniform highp sampler2D previousSampler;
uniform vec2 direction;
uniform float filterRadius;

void main(void) {
    ivec2 px = ivec2(gl_FragCoord.xy);
    vec4 center = texelFetch(previousSampler, px, 0);
    gl_FragColor = center;
    float depth = texelFetch(depthSampler, px, 0).r;
    if (depth <= 0.0 || filterRadius < 0.5) return;
    vec4 normals = texelFetch(normalSampler, px, 0);
    vec3 N = octDecode(normals.xy);
    vec3 face = octDecode(normals.zw);
    vec3 P = viewPosition(gl_FragCoord.xy, depth);
    float tolerance = pixelWorldSize(depth) * (0.5 + 0.25 * filterRadius);
    // Little noise is left once many frames are accumulated: narrow the kernel and keep the detail.
    float sigma = filterRadius * mix(0.7, 0.35, smoothstep(8.0, 48.0, center.z));

    float sum = center.x;
    float weightSum = 1.0;
    int taps = int(filterRadius + 0.5);
    for (int i = -taps; i <= taps; i++) {
        if (i == 0) continue;
        ivec2 q = px + ivec2(direction) * i;
        if (outside(q)) continue;
        float z = texelFetch(depthSampler, q, 0).r;
        if (z <= 0.0) continue;
        vec3 delta = viewPosition(vec2(q) + 0.5, z) - P;
        float similarity = max(dot(N, octDecode(texelFetch(normalSampler, q, 0).xy)), 0.0);
        similarity *= similarity;
        similarity *= similarity;
        float weight = exp(-0.5 * float(i * i) / (sigma * sigma))
            * exp(-abs(dot(face, delta)) / tolerance)
            * similarity * similarity;
        sum += texelFetch(previousSampler, q, 0).x * weight;
        weightSum += weight;
    }
    gl_FragColor = vec4(sum / weightSum, center.yz, 1.0);
}
`;

    // Modes 1 a 6 de aoRenderer.js. Le mode 7 (AO appliquee) est dessine par les materiaux.
    const DEBUG = COMMON + `
uniform highp sampler2D rawSampler;
uniform highp sampler2D historySampler;
uniform highp sampler2D resultSampler;
uniform float mode;
uniform vec2 depthRange;
uniform float historyLimit;
varying vec2 vUV;
void main(void) {
    ivec2 px = ivec2(vUV * bufferSize);
    float depth = texelFetch(depthSampler, px, 0).r;
    vec3 c = vec3(0.0);
    if (depth > 0.0) {
        if (mode < 1.5) c = vec3(texelFetch(rawSampler, px, 0).r);
        else if (mode < 2.5) c = vec3(1.0 - clamp((depth - depthRange.x) / (depthRange.y - depthRange.x), 0.0, 1.0) * 0.9);
        else if (mode < 3.5) c = octDecode(texelFetch(normalSampler, px, 0).xy) * vec3(0.5, 0.5, -0.5) + 0.5;
        else if (mode < 4.5) c = vec3(texelFetch(historySampler, px, 0).r);
        else if (mode < 5.5) c = mix(vec3(0.85, 0.1, 0.1), vec3(0.1, 0.8, 0.2), clamp(texelFetch(historySampler, px, 0).b / historyLimit, 0.0, 1.0));
        else c = vec3(texelFetch(resultSampler, px, 0).r);
    }
    gl_FragColor = vec4(c, 1.0);
}
`;

    // Code injecté dans le shader PBR de Babylon (points d'injection vérifiés sur la version 7.54.2).
    const PBR = {
        CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef AO_RECEIVE
uniform highp sampler2D aoSampler;
// Bilateral reconstruction at full resolution, guided by the exact depth of this fragment.
float aoFetchVisibility() {
    float depth = 1.0 / gl_FragCoord.w;
    vec2 toBuffer = aoScreen.xy * aoScreen.zw;
    vec2 p = gl_FragCoord.xy * toBuffer - 0.5;
    ivec2 base = ivec2(floor(p));
    vec2 f = p - vec2(base);
    // Depth of this surface at the neighbouring samples: grazing planes are not mistaken for edges.
    vec2 slope = clamp(vec2(dFdx(depth), dFdy(depth)) / toBuffer, -0.1 * depth, 0.1 * depth);
    float tolerance = 0.002 * depth + 0.25 * (abs(slope.x) + abs(slope.y));
    ivec2 last = ivec2(aoScreen.zw) - 1;
    float sum = 0.0;
    float weightSum = 0.0;
    for (int i = 0; i < 4; i++) {
        ivec2 o = ivec2(i & 1, i >> 1);
        vec2 value = texelFetch(aoSampler, clamp(base + o, ivec2(0), last), 0).rg;
        if (value.y <= 0.0) continue;
        vec2 b = mix(1.0 - f, f, vec2(o));
        float gap = abs(value.y - depth - dot(slope, vec2(o) - f)) / tolerance;
        float w = max(b.x * b.y, 1.0e-3) * (1.0 / (1.0 + gap * gap * gap * gap) + 1.0e-5);
        sum += value.x * w;
        weightSum += w;
    }
    return weightSum > 0.0 ? clamp(sum / weightSum, 0.0, 1.0) : 1.0;
}
// Light bounced by the occluders themselves: bright surfaces darken less (Jimenez 2016).
// The original formula gives the neighbours the albedo of this surface, which erases the occlusion of a
// white floor under dark objects. Their albedo is unknown here, so a moderate part of it is assumed.
vec3 aoMultiBounce(float visibility, vec3 albedo) {
    albedo *= 0.4;
    vec3 a = 2.0404 * albedo - 0.3324;
    vec3 b = -4.7951 * albedo + 0.6417;
    vec3 c = 2.7552 * albedo + 0.6903;
    return max(vec3(visibility), ((visibility * a + b) * visibility + c) * visibility);
}
// Reflections of the environment (Lagarde 2014).
float aoSpecular(float NdotV, float visibility, float roughness) {
    return clamp(pow(clamp(NdotV, 0.0, 1.0) + visibility, exp2(-16.0 * roughness - 1.0)) - 1.0 + visibility, 0.0, 1.0);
}
float aoApplied;
#endif
`,
        // Seule la lumière de l'environnement est concernée. Le SSR passe après : un vrai reflet
        // de la scène remplace la HDRI et n'a pas à être assombri.
        CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: `
#ifdef AO_RECEIVE
aoApplied = 1.0;
#if defined(REFLECTION) && !defined(UNLIT)
if (aoParams.x > 0.0) {
    aoApplied = pow(aoFetchVisibility(), aoParams.x);
    float aoNdotV = abs(dot(normalW, viewDirectionW));
    finalIrradiance *= aoMultiBounce(aoApplied, surfaceAlbedo.rgb);
    finalRadianceScaled *= aoMultiBounce(aoSpecular(aoNdotV, aoApplied, roughness), clearcoatOut.specularEnvironmentR0);
#ifdef CLEARCOAT
    clearcoatOut.finalClearCoatRadianceScaled *= aoSpecular(abs(dot(clearcoatOut.clearCoatNormalW, viewDirectionW)), aoApplied, clearcoatOut.clearCoatRoughness);
#endif
#if defined(SHEEN) && defined(ENVIRONMENTBRDF)
    sheenOut.finalSheenRadianceScaled *= aoApplied;
#endif
}
#endif
#endif
`,
        CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `
#ifdef AO_DEBUG
finalColor = vec4(vec3(aoApplied), 1.0);
#endif
`
    };

    window.AOShaders = { GEOMETRY_VERTEX, GEOMETRY_FRAGMENT, GTAO, TEMPORAL, FILTER, DEBUG, PBR };
})();
