// Shaders GLSL du SSR (WebGL 2).
//
// Références :
//  - McGuire & Mara 2014, "Efficient GPU Screen-Space Ray Tracing", JCGT 3(4) : parcours DDA perspective-correct.
//  - Mip-mapping du reflet pour les surfaces rugueuses : extension proposée par les mêmes auteurs.
//
// Conventions :
//  - Espace caméra local aux shaders : x à droite, y en haut, z = profondeur positive vers l'avant.
//    La projection se réduit alors à px = p.xy * projScale / p.z, et 1/z est linéaire à l'écran.
//  - Pas d'accents dans les chaînes GLSL (certains pilotes les refusent).
(function () {
    const COMMON = `
precision highp float;
uniform highp sampler2D normalSampler;
uniform highp sampler2D guideSampler;
uniform mat4 ssrView;
uniform float zSign;
uniform vec2 projScale;
uniform vec2 bufferSize;

vec3 toViewDir(vec3 worldDir) {
    vec3 v = (ssrView * vec4(worldDir, 0.0)).xyz;
    return normalize(vec3(v.xy, v.z * zSign));
}
vec3 viewPosition(vec2 px, float depth) {
    return vec3((px / bufferSize * 2.0 - 1.0) / projScale, 1.0) * depth;
}
vec2 projectToPixel(vec3 p) {
    return (p.xy * projScale / p.z * 0.5 + 0.5) * bufferSize;
}
float pixelWorldSize(float depth) {
    return 2.0 * depth / (projScale.y * bufferSize.y);
}
float gradientNoise(vec2 px) {
    return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715))));
}
`;

    // Sortie : xy = UV touché, z = distance parcourue (0 = pixel sans SSR), w = confiance.
    const TRACE = COMMON + `
uniform float maxSteps;
uniform float nearZ;
uniform float outputSteps;

float sceneDepth(ivec2 px) {
    float d = texelFetch(guideSampler, px, 0).r;
    return d > 0.0 ? d : 1.0e9;
}

void main(void) {
    gl_FragColor = vec4(0.0);
    ivec2 px = ivec2(gl_FragCoord.xy);
    vec4 guide = texelFetch(guideSampler, px, 0);
    float depth = guide.r;
    float maxDistance = guide.g;
    float thickness = guide.b;
    if (depth <= 0.0 || maxDistance <= 0.0) return;

    vec4 normalRoughness = texelFetch(normalSampler, px, 0);
    float roughnessFade = 1.0 - smoothstep(0.6, 0.85, normalRoughness.a);
    if (roughnessFade <= 0.0) return;

    vec3 N = toViewDir(normalRoughness.xyz);
    vec3 position = viewPosition(gl_FragCoord.xy, depth);
    vec3 V = normalize(position);
    vec3 R = reflect(V, N);

    // Origin bias, in pixels so that it does not depend on the scene scale.
    float pixelSize = pixelWorldSize(depth);
    vec3 origin = position + N * pixelSize * 0.5;
    // Depth change of the reflecting surface over one pixel: below it, a crossing is only sampling error.
    float slopeBias = pixelSize * (0.5 + min(length(N.xy) / max(abs(N.z), 0.02), 50.0));

    float rayLength = maxDistance;
    if (origin.z + R.z * rayLength < nearZ) rayLength = (nearZ - origin.z) / R.z;
    vec3 rayEnd = origin + R * rayLength;

    float k0 = 1.0 / origin.z;
    float k1 = 1.0 / rayEnd.z;
    vec2 P0 = projectToPixel(origin);
    vec2 P1 = projectToPixel(rayEnd);

    // Clip the segment to the screen.
    vec2 span = P1 - P0;
    vec2 limit = bufferSize - 0.5;
    float clipT = 1.0;
    if (P1.x > limit.x) clipT = min(clipT, (limit.x - P0.x) / span.x);
    else if (P1.x < 0.5) clipT = min(clipT, (0.5 - P0.x) / span.x);
    if (P1.y > limit.y) clipT = min(clipT, (limit.y - P0.y) / span.y);
    else if (P1.y < 0.5) clipT = min(clipT, (0.5 - P0.y) / span.y);
    clipT = clamp(clipT, 0.0, 1.0);
    P1 = P0 + span * clipT;
    k1 = mix(k0, k1, clipT);

    vec2 delta = P1 - P0;
    if (dot(delta, delta) < 1.0e-4) delta = vec2(0.01, 0.0);
    bool permute = abs(delta.x) < abs(delta.y);
    if (permute) { delta = delta.yx; P0 = P0.yx; }

    float stepDir = sign(delta.x);
    float invDx = stepDir / delta.x;
    vec2 dP = vec2(stepDir, delta.y * invDx);
    float dk = (k1 - k0) * invDx;
    float pixels = abs(delta.x);

    // One sample per pixel, stretched when the ray is longer than the step budget.
    float stride = max(1.0, pixels / maxSteps);
    float toCenter = stepDir * (floor(P0.x) + 0.5 - P0.x);
    float s = toCenter + 1.0 + (stride - 1.0) * gradientNoise(gl_FragCoord.xy);
    float previousS = 0.0;
    float previousZ = origin.z;
    float steps = 0.0;
    float hitS = -1.0;
    float behind = 0.0;

    for (int i = 0; i < 1024; i++) {
        if (s > pixels || steps > maxSteps) break;
        vec2 P = P0 + dP * s;
        float rayZ = 1.0 / (k0 + dk * s);
        float surfaceZ = sceneDepth(ivec2(permute ? P.yx : P));
        if (rayZ > surfaceZ + slopeBias && min(previousZ, rayZ) < surfaceZ + thickness) {
            // Binary refinement of the crossing inside the last stride.
            float lo = previousS;
            float hi = s;
            if (stride > 1.0) {
                for (int j = 0; j < 6; j++) {
                    float mid = 0.5 * (lo + hi);
                    vec2 M = P0 + dP * mid;
                    float midZ = 1.0 / (k0 + dk * mid);
                    if (midZ > sceneDepth(ivec2(permute ? M.yx : M)) + slopeBias) hi = mid;
                    else lo = mid;
                }
            }
            vec2 H = P0 + dP * hi;
            float hitSurfaceZ = sceneDepth(ivec2(permute ? H.yx : H));
            float nearestZ = min(1.0 / (k0 + dk * lo), 1.0 / (k0 + dk * hi));
            if (nearestZ < hitSurfaceZ + thickness) {
                hitS = hi;
                // Zero for a real crossing, positive when the ray slips behind a silhouette.
                behind = max(nearestZ - hitSurfaceZ - slopeBias, 0.0);
                break;
            }
        }
        previousS = s;
        previousZ = rayZ;
        s += stride;
        steps += 1.0;
    }

    if (outputSteps > 0.5) {
        gl_FragColor = vec4(steps / maxSteps, hitS >= 0.0 ? 1.0 : 0.0, 0.0, 1.0);
        return;
    }
    if (hitS < 0.0) {
        gl_FragColor = vec4(0.0, 0.0, rayLength, 0.0);
        return;
    }

    vec2 hitPixel = P0 + dP * hitS;
    if (permute) hitPixel = hitPixel.yx;
    float hitDistance = distance(viewPosition(hitPixel, 1.0 / (k0 + dk * hitS)), origin);
    if (behind > 0.0) {
        // Silhouette pixels are noisy: read the color slightly inside the object.
        vec2 inside = hitPixel + (permute ? dP.yx : dP) * 2.0;
        ivec2 q = ivec2(clamp(inside, vec2(0.5), limit));
        if (abs(sceneDepth(q) - sceneDepth(ivec2(hitPixel))) < thickness) hitPixel = vec2(q) + 0.5;
    }
    vec2 hitUV = hitPixel / bufferSize;

    vec2 border = min(hitUV, 1.0 - hitUV);
    float edgeFade = max(guide.a, 1.0e-4);
    float confidence = roughnessFade
        * smoothstep(0.0, edgeFade, border.x) * smoothstep(0.0, edgeFade, border.y)
        * (1.0 - smoothstep(0.7, 1.0, hitDistance / maxDistance))
        * (1.0 - smoothstep(0.2, 1.0, behind / thickness));
    // The depth buffer only holds front faces: a ray reaching the back of an object has no valid color.
    vec3 hitNormal = toViewDir(texelFetch(normalSampler, ivec2(hitPixel), 0).xyz);
    confidence *= 1.0 - smoothstep(0.0, 0.2, dot(R, hitNormal));

    gl_FragColor = vec4(hitUV, max(hitDistance, 1.0e-4), confidence);
}
`;

    // Couleur touchée, prémultipliée par la confiance. La cible génère ses mip-maps au moment du unbind.
    const RESOLVE = `
precision highp float;
uniform highp sampler2D traceSampler;
uniform highp sampler2D colorSampler;
void main(void) {
    vec4 hit = texelFetch(traceSampler, ivec2(gl_FragCoord.xy), 0);
    gl_FragColor = vec4(0.0);
    if (hit.w <= 0.0) return;
    vec4 color = textureLod(colorSampler, hit.xy, 0.0);
    gl_FragColor = vec4(color.rgb / max(color.a, 1.0e-3) * hit.w, hit.w);
}
`;

    // Flou bilatéral séparable. Chaque passe lit un niveau de mip adapté à l'écart entre ses échantillons.
    const BLUR = COMMON + `
uniform highp sampler2D traceSampler;
uniform highp sampler2D previousSampler;
uniform vec2 direction;

const int TAPS = 8;

vec4 reflectionAt(ivec2 px, float lod) {
    return textureLod(previousSampler, (vec2(px) + 0.5) / bufferSize, lod);
}

void main(void) {
    gl_FragColor = vec4(0.0);
    ivec2 px = ivec2(gl_FragCoord.xy);
    float rayDistance = texelFetch(traceSampler, px, 0).z;
    if (rayDistance <= 0.0) return;

    float depth = texelFetch(guideSampler, px, 0).r;
    vec4 normalRoughness = texelFetch(normalSampler, px, 0);

    // Footprint of the specular lobe at the virtual image of the hit point, in pixels.
    // It vanishes at contact points, so reflections sharpen where objects touch.
    float alpha = normalRoughness.a * normalRoughness.a;
    float radius = rayDistance * alpha / pixelWorldSize(depth + rayDistance);
    radius = min(radius, bufferSize.y * 0.12);
    // Sharp mirrors keep a one pixel kernel: the buffers have no MSAA.
    radius = max(radius, 0.8);
    int taps = radius < 1.5 ? 1 : TAPS;

    float spacing = max(radius * 1.5 / float(TAPS), 1.0);
    float lod = max(log2(spacing), 0.0);
    float sigma = radius * 0.75;
    // Wide kernels skip pixels: shifting the taps per pixel hides the regular pattern this would leave.
    float jitter = spacing > 1.5 ? gradientNoise(gl_FragCoord.xy + direction.yx * 37.0) - 0.5 : 0.0;
    vec3 N = toViewDir(normalRoughness.xyz);
    vec3 position = viewPosition(gl_FragCoord.xy, depth);
    float planeTolerance = pixelWorldSize(depth) * (1.0 + radius * 0.25);
    ivec2 last = ivec2(bufferSize) - 1;

    vec4 sum = vec4(0.0);
    float weightSum = 0.0;
    for (int i = -taps; i <= taps; i++) {
        float offset = (float(i) + jitter) * spacing;
        ivec2 q = px + ivec2(floor(direction * offset + 0.5));
        if (q.x < 0 || q.y < 0 || q.x > last.x || q.y > last.y) continue;
        if (texelFetch(traceSampler, q, 0).z <= 0.0) continue;
        vec4 tapNormal = texelFetch(normalSampler, q, 0);
        vec3 tapPosition = viewPosition(vec2(q) + 0.5, texelFetch(guideSampler, q, 0).r);
        float weight = exp(-0.5 * offset * offset / (sigma * sigma))
            * exp(-abs(dot(N, tapPosition - position)) / planeTolerance)
            * pow(max(dot(tapNormal.xyz, normalRoughness.xyz), 0.0), 16.0)
            * exp(-8.0 * abs(tapNormal.a - normalRoughness.a));
        sum += reflectionAt(q, lod) * weight;
        weightSum += weight;
    }
    gl_FragColor = weightSum > 0.0 ? sum / weightSum : reflectionAt(px, lod);
}
`;

    const DEBUG = COMMON + `
uniform highp sampler2D colorSampler;
uniform highp sampler2D traceSampler;
uniform highp sampler2D resultSampler;
uniform float mode;
uniform float depthRange;
varying vec2 vUV;

vec3 encode(vec3 c) { return pow(c / (1.0 + c), vec3(1.0 / 2.2)); }

void main(void) {
    ivec2 px = ivec2(vUV * bufferSize);
    vec4 guide = texelFetch(guideSampler, px, 0);
    vec4 normalRoughness = texelFetch(normalSampler, px, 0);
    vec4 trace = texelFetch(traceSampler, px, 0);
    vec4 result = texelFetch(resultSampler, px, 0);
    bool covered = guide.r > 0.0;
    bool traced = trace.z > 0.0;
    vec3 c = vec3(0.0);
    if (mode < 1.5) c = encode(texelFetch(colorSampler, px, 0).rgb);
    else if (mode < 2.5) c = covered ? vec3(1.0 - clamp(guide.r / depthRange, 0.0, 1.0)) : vec3(0.0);
    else if (mode < 3.5) c = covered ? toViewDir(normalRoughness.xyz) * vec3(0.5, 0.5, -0.5) + 0.5 : vec3(0.0);
    else if (mode < 4.5) c = covered ? vec3(normalRoughness.a) : vec3(0.0);
    else if (mode < 5.5) {
        if (covered && guide.g > 0.0) {
            vec3 V = normalize(viewPosition(vUV * bufferSize, guide.r));
            c = reflect(V, toViewDir(normalRoughness.xyz)) * 0.5 + 0.5;
        }
    }
    else if (mode < 6.5) c = trace.a > 0.0 ? mix(vec3(0.0, 0.25, 1.0), vec3(1.0, 0.2, 0.0), clamp(trace.r, 0.0, 1.0)) * (0.35 + 0.65 * trace.g) : vec3(0.0);
    else if (mode < 7.5) c = traced ? (trace.w > 0.0 ? vec3(0.1, 0.8, 0.2) : vec3(0.85, 0.1, 0.1)) : vec3(0.0);
    else if (mode < 8.5) c = traced && trace.w > 0.0 ? vec3(trace.xy, 0.0) : vec3(0.0);
    else if (mode < 9.5) c = vec3(result.a);
    else c = encode(result.rgb);
    gl_FragColor = vec4(c, 1.0);
}
`;

    // Code injecté dans le shader PBR de Babylon (points d'injection vérifiés sur la version 7.54.2).
    const PBR = {
        CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef SSR_CAPTURE
layout(location = 1) out vec4 ssrNormalOut;
layout(location = 2) out vec4 ssrGuideOut;
vec3 ssrLinearColor;
#endif
#ifdef SSR_RECEIVE
uniform highp sampler2D ssrReflectionSampler;
uniform highp sampler2D ssrGuideSampler;
vec4 ssrFetchReflection(float viewDepth) {
    vec2 p = gl_FragCoord.xy * ssrScreen.xy * ssrScreen.zw - 0.5;
    ivec2 base = ivec2(floor(p));
    vec2 f = fract(p);
    ivec2 last = ivec2(ssrScreen.zw) - 1;
    vec4 sum = vec4(0.0);
    float weightSum = 0.0;
    for (int i = 0; i < 4; i++) {
        ivec2 o = ivec2(i & 1, i >> 1);
        ivec2 q = clamp(base + o, ivec2(0), last);
        vec2 b = mix(1.0 - f, f, vec2(o));
        vec4 guide = texelFetch(ssrGuideSampler, q, 0);
        // Neighbours that do not receive SSR hold no reflection: skip them, or contacts show a bright line.
        if (guide.g <= 0.0) continue;
        float gap = abs(guide.r - viewDepth) / viewDepth;
        float w = max(b.x * b.y, 1.0e-3) * (exp(-gap * 50.0) + 1.0e-4);
        sum += texelFetch(ssrReflectionSampler, q, 0) * w;
        weightSum += w;
    }
    return sum / max(weightSum, 1.0e-6);
}
#endif
`,
        // Le SSR remplace la part de radiance venant de la HDRI, avec la même réflectance (Fresnel, F0, rugosité).
        // Avec un clear coat, le reflet net est celui du vernis : c'est cette couche qui reçoit le SSR.
        CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: `
#if defined(SSR_RECEIVE) && !defined(UNLIT)
{
    vec4 ssrValue = ssrFetchReflection(1.0 / gl_FragCoord.w) * ssrParams.z;
    vec3 ssrReflectance = subSurfaceOut.specularEnvironmentReflectance;
#if defined(ENVIRONMENTBRDF) && defined(MS_BRDF_ENERGY_CONSERVATION)
    ssrReflectance *= energyConservationFactor;
#endif
#if defined(SHEEN) && defined(ENVIRONMENTBRDF) && defined(SHEEN_ALBEDOSCALING)
    ssrReflectance *= sheenOut.sheenAlbedoScaling;
#endif
    bool ssrOnCoat = false;
#ifdef CLEARCOAT
    ssrOnCoat = clearcoatOut.clearCoatIntensity > 0.5;
    if (ssrOnCoat) {
        float ssrCoatNdotV = absEps(dot(clearcoatOut.clearCoatNormalW, viewDirectionW));
#if defined(ENVIRONMENTBRDF) && !defined(REFLECTIONMAP_SKYBOX)
        ssrReflectance = getReflectanceFromBRDFLookup(vec3(vClearCoatRefractionParams.x), getBRDFLookup(ssrCoatNdotV, clearcoatOut.clearCoatRoughness));
#else
        ssrReflectance = getReflectanceFromAnalyticalBRDFLookup_Jones(ssrCoatNdotV, vec3(1.0), vec3(1.0), sqrt(1.0 - clearcoatOut.clearCoatRoughness));
#endif
        ssrReflectance *= clearcoatOut.clearCoatIntensity;
    }
#endif
    vec3 ssrRadiance = ssrValue.rgb * ssrReflectance;
#ifdef REFLECTION
    if (ssrOnCoat) {
#ifdef CLEARCOAT
        clearcoatOut.finalClearCoatRadianceScaled = clearcoatOut.finalClearCoatRadianceScaled * (1.0 - ssrValue.a) + ssrRadiance;
#endif
    } else {
        finalRadianceScaled = finalRadianceScaled * (1.0 - ssrValue.a) + ssrRadiance;
    }
#else
    finalEmissive += ssrRadiance;
#endif
}
#endif
`,
        // Couleur linéaire, avant tone mapping et gamma.
        CUSTOM_FRAGMENT_BEFORE_FOG: `
#ifdef SSR_CAPTURE
ssrLinearColor = clamp(finalColor.rgb, 0.0, 32.0);
#endif
`,
        CUSTOM_FRAGMENT_MAIN_END: `
#ifdef SSR_CAPTURE
{
    vec3 ssrNormal = normalW;
    float ssrRoughness = 1.0;
#ifndef UNLIT
    ssrRoughness = roughness;
#ifdef CLEARCOAT
    if (clearcoatOut.clearCoatIntensity > 0.5) {
        ssrNormal = clearcoatOut.clearCoatNormalW;
        ssrRoughness = clearcoatOut.clearCoatRoughness;
    }
#endif
#endif
    if (dot(geometricNormalW, viewDirectionW) < 0.0) ssrNormal = -ssrNormal;
    gl_FragColor = vec4(ssrLinearColor, 1.0);
    ssrNormalOut = vec4(ssrNormal, ssrRoughness);
    ssrGuideOut = vec4(1.0 / gl_FragCoord.w, ssrParams.x, ssrParams.y, ssrParams.w);
}
#endif
`
    };

    window.SSRShaders = { TRACE, RESOLVE, BLUR, DEBUG, PBR };
})();
