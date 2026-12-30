// Shaders GLSL du paramètre Gem (WebGL 2), injectés dans le shader PBR de Babylon 7.54.2.
//
// Trois blocs indépendants : GEOMETRY (intersections), OPTICS (lois physiques), ENVIRONMENT (HDRI).
// TRACE les assemble. Remplacer GEOMETRY suffit pour changer de méthode d'intersection.
//
// Les trois canaux R, G, B sont trois rayons suivis ensemble : chaque colonne d'une mat3 est un rayon,
// chaque composante d'un vec3 est la grandeur de ce rayon. Les facettes ne sont donc lues qu'une fois.
//
// Pas d'accents dans les chaînes GLSL (certains pilotes les refusent).
(function () {
    const GEOMETRY = `
uniform highp sampler2D gemFacetSampler;
vec4 gemTexel(int i) {
    return texelFetch(gemFacetSampler, ivec2(i & 1023, i >> 10), 0);
}
// Facet the surface point belongs to: the plane it is closest to, among those facing the eye.
// On the outline, a pixel center can fall just outside the stone, where a back facet is closer:
// margin is the size of a pixel. Returns 0 on the back side of the stone.
vec3 gemSurfaceNormal(int first, int count, vec3 p, vec3 I, float margin) {
    vec3 normal = vec3(0.0);
    float best = -1.0e9;
    float front = -1.0e9;
    for (int i = 0; i < ${window.GemGeometry.MAX_FACETS}; i++) {
        if (i >= count) break;
        vec4 facet = gemTexel(first + i);
        float height = dot(facet.xyz, p) - facet.w;
        best = max(best, height);
        if (height > front && dot(facet.xyz, I) < 0.0) { front = height; normal = facet.xyz; }
    }
    return front < min(best, 0.0) - margin ? vec3(0.0) : normal;
}
// Convex volume: a ray leaves through the nearest plane it is heading to.
void gemIntersect(int first, int count, mat3 P, mat3 D, out vec3 t, out mat3 N) {
    t = vec3(4.0);      // longer than any path: the stone fits in a sphere of radius 1
    vec3 hit = vec3(0.0);
    for (int i = 0; i < ${window.GemGeometry.MAX_FACETS}; i++) {
        if (i >= count) break;
        vec4 facet = gemTexel(first + i);
        vec3 slope = facet.xyz * D;
        vec3 travel = (facet.w - facet.xyz * P) / max(slope, 1.0e-5);
        travel = mix(vec3(4.0), travel, greaterThan(slope, vec3(1.0e-5)));
        // mix() with booleans selects a value. The float version blends, which rounds the distance.
        bvec3 closer = lessThan(travel, t);
        t = mix(t, travel, closer);
        hit = mix(hit, vec3(float(i)), closer);
    }
    N = mat3(
        gemTexel(first + int(hit.x + 0.5)).xyz,
        gemTexel(first + int(hit.y + 0.5)).xyz,
        gemTexel(first + int(hit.z + 0.5)).xyz
    );
    // Rounding can leave a point just outside, near an edge.
    t = clamp(t, 0.0, 2.0);
}
`;

    const OPTICS = `
// Exact Fresnel for unpolarized light. eta = n1 / n2. Returns 1 on total internal reflection.
vec3 gemFresnel(vec3 cosI, vec3 eta, out vec3 cosT) {
    vec3 sin2T = eta * eta * (1.0 - cosI * cosI);
    cosT = sqrt(max(1.0 - sin2T, 0.0));
    vec3 rs = (eta * cosI - cosT) / max(eta * cosI + cosT, 1.0e-5);
    vec3 rp = (eta * cosT - cosI) / max(eta * cosT + cosI, 1.0e-5);
    return mix(0.5 * (rs * rs + rp * rp), vec3(1.0), step(1.0, sin2T));
}
// Snell-Descartes. N points against I, cosI = -dot(I, N).
vec3 gemRefract(vec3 I, vec3 N, float eta, float cosI, float cosT) {
    return normalize(eta * I + (eta * cosI - cosT) * N);
}
// Beer-Lambert, on one segment.
vec3 gemTransmittance(vec3 absorption, vec3 path) {
    return exp(-absorption * path);
}
`;

    const ENVIRONMENT = `
// Direction from the stone to the eye.
vec3 gemToEye;
// The observer stands in front of the light: rays going back to him are dark.
// This is what draws the dark star of a well cut diamond seen from above.
float gemObserverShade(vec3 gemDirection) {
    float shade = smoothstep(gemObserver.y, gemObserver.z, dot(gemDirection, gemToEye));
    return 1.0 - gemObserver.x * shade;
}
vec3 gemEnvironment(vec3 gemDirection) {
    vec3 coords = vec3(reflectionMatrix * vec4(gemRotation * gemDirection, 0.0));
#ifdef INVERTCUBICMAP
    coords.y *= -1.0;
#endif
#ifdef REFLECTIONMAP_OPPOSITEZ
    coords.z *= -1.0;
#endif
    vec4 texel = textureLod(reflectionSampler, coords, 0.0);
#ifdef RGBDREFLECTION
    texel.rgb = fromRGBD(texel);
#endif
#ifdef GAMMAREFLECTION
    texel.rgb = toLinearSpace(texel.rgb);
#endif
    return texel.rgb * vReflectionInfos.x * vReflectionColor * gemObserverShade(gemDirection);
}
// One direction per channel.
vec3 gemEnvironmentRGB(mat3 D) {
    return vec3(gemEnvironment(D[0]).r, gemEnvironment(D[1]).g, gemEnvironment(D[2]).b);
}
`;

    const TRACE = `
struct GemLight {
    vec3 reflected;     // outer reflection, already weighted by Fresnel
    vec3 inside;        // light leaving the stone after its inner path
    vec3 fresnel;
};
#ifdef GEM_DEBUG
vec3 gemDebugColor;
#endif
GemLight gemTrace(int first, int count, vec3 surface, vec3 eye, float margin, int bounces) {
    GemLight light;
    light.reflected = vec3(0.0);
    light.inside = vec3(0.0);
    light.fresnel = vec3(0.0);
    vec3 I = normalize(surface - eye);
    gemToEye = -I;
    vec3 facet = gemSurfaceNormal(first, count, surface, I, margin);
    float cosI = -dot(I, facet);
    // Back side of the stone: hidden by its front, no need to trace.
    if (cosI <= 0.0) return light;

    vec3 cosT;
    light.fresnel = gemFresnel(vec3(cosI), 1.0 / gemIor, cosT);
    light.reflected = light.fresnel * gemEnvironment(reflect(I, facet));

    mat3 P = mat3(surface, surface, surface);
    mat3 D = mat3(
        gemRefract(I, facet, 1.0 / gemIor.r, cosI, cosT.r),
        gemRefract(I, facet, 1.0 / gemIor.g, cosI, cosT.g),
        gemRefract(I, facet, 1.0 / gemIor.b, cosI, cosT.b)
    );
    vec3 energy = 1.0 - light.fresnel;
#ifdef GEM_DEBUG
    vec3 debugEntry = D[1];
    vec3 debugFirst = vec3(0.0);
    float debugFirstPath = 0.0;
    float debugBounces = 0.0;
    float debugTotal = 0.0;
    float debugPath = 0.0;
    vec3 debugAbsorption = vec3(1.0);
#endif
    for (int i = 0; i < 12; i++) {
        if (i >= bounces) break;
        vec3 t;
        mat3 N;
        gemIntersect(first, count, P, D, t, N);
        P += mat3(D[0] * t.x, D[1] * t.y, D[2] * t.z);
        vec3 transmittance = gemTransmittance(gemAbsorption.rgb, t);
        energy *= transmittance;

        vec3 cosOut = clamp(vec3(dot(D[0], N[0]), dot(D[1], N[1]), dot(D[2], N[2])), 0.0, 1.0);
        vec3 F = gemFresnel(cosOut, gemIor, cosT);
        mat3 outside = mat3(
            gemRefract(D[0], -N[0], gemIor.r, cosOut.r, cosT.r),
            gemRefract(D[1], -N[1], gemIor.g, cosOut.g, cosT.g),
            gemRefract(D[2], -N[2], gemIor.b, cosOut.b, cosT.b)
        );
        light.inside += energy * (1.0 - F) * gemEnvironmentRGB(outside);
        energy *= F;
#ifdef GEM_DEBUG
        if (i == 0) { debugFirst = N[1]; debugFirstPath = t.g; }
        debugBounces += 1.0;
        debugTotal += step(1.0, F.g);
        debugPath += t.g;
        debugAbsorption *= transmittance;
#endif
        D = mat3(reflect(D[0], N[0]), reflect(D[1], N[1]), reflect(D[2], N[2]));
        if (max(energy.r, max(energy.g, energy.b)) < 0.01) break;
    }
    // Approximation: light still trapped after the last bounce leaves in its current direction.
    // Dropping it would darken the stone as the bounce count goes down.
    light.inside += energy * gemEnvironmentRGB(D);

#ifdef GEM_DEBUG
    if (gemDebug < 1.5) gemDebugColor = facet * 0.5 + 0.5;
    else if (gemDebug < 2.5) gemDebugColor = 0.5 + 0.5 * cos(float(first) * 2.4 + vec3(0.0, 2.1, 4.2));
    else if (gemDebug < 3.5) gemDebugColor = debugEntry * 0.5 + 0.5;
    else if (gemDebug < 4.5) gemDebugColor = debugFirst * 0.5 + 0.5;
    else if (gemDebug < 5.5) gemDebugColor = vec3(debugFirstPath * 0.5);
    else if (gemDebug < 6.5) gemDebugColor = vec3(debugBounces / float(bounces));
    else if (gemDebug < 7.5) gemDebugColor = vec3(debugTotal / float(bounces));
    else if (gemDebug < 8.5) gemDebugColor = vec3(debugPath / float(bounces));
    else gemDebugColor = debugAbsorption;
#endif
    return light;
}
`;

    const GUARD = '#if defined(GEM) && defined(REFLECTION) && defined(REFLECTIONMAP_CUBIC) && !defined(UNLIT)';

    window.GemShaders = {
        VERTEX: {
            CUSTOM_VERTEX_DEFINITIONS: `
#ifdef GEM
attribute vec2 gemStone;
varying vec2 vGemStone;
#endif
`,
            CUSTOM_VERTEX_MAIN_END: `
#ifdef GEM
vGemStone = gemStone;
#endif
`
        },
        FRAGMENT: {
            CUSTOM_FRAGMENT_DEFINITIONS: `
#ifdef GEM
varying vec2 vGemStone;
#endif
${GUARD}
uniform mat3 gemRotation;
uniform vec3 gemOrigin;
uniform vec3 gemIor;
uniform vec3 gemAbsorption;
uniform vec2 gemQuality;
uniform vec3 gemObserver;   // strength, cosine of the outer edge, cosine of the inner edge
uniform float gemDebug;
uniform float gemCaptureBounces;
${GEOMETRY}
${OPTICS}
${ENVIRONMENT}
${TRACE}
#endif
`,
            CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: `
${GUARD}
{
    int gemFirst = int(vGemStone.x + 0.5);
    int gemCount = int(vGemStone.y + 0.5);
    if (gemCount > 0) {
        vec4 gemHeader = gemTexel(gemFirst);
        vec3 gemSurface = ((vPositionW - gemOrigin) * gemRotation - gemHeader.xyz) / gemHeader.w;
        vec3 gemEye = ((vEyePosition.xyz - gemOrigin) * gemRotation - gemHeader.xyz) / gemHeader.w;
        vec3 gemDx = dFdx(gemSurface);
        vec3 gemDy = dFdy(gemSurface);
        float gemMargin = length(gemDx) + length(gemDy) + 0.001;
        int gemBounces = int(gemQuality.x + 0.5);
        int gemSamples = int(gemQuality.y + 0.5);
#ifdef SSR_CAPTURE
        // This image only feeds screen-space reflections: a lighter version is enough.
        gemBounces = min(gemBounces, int(gemCaptureBounces + 0.5));
        gemSamples = 1;
#endif
        GemLight gemSum;
        gemSum.reflected = vec3(0.0);
        gemSum.inside = vec3(0.0);
        gemSum.fresnel = vec3(0.0);
        for (int i = 0; i < 4; i++) {
            if (i >= gemSamples) break;
            // Sub-pixel positions (R2 sequence). MSAA only smooths the outline, not the inner facets.
            vec2 offset = fract(float(i) * vec2(0.7548777, 0.5698403) + 0.5) - 0.5;
            GemLight gemSample = gemTrace(gemFirst + 1, gemCount, gemSurface + gemDx * offset.x + gemDy * offset.y, gemEye, gemMargin, gemBounces);
            gemSum.reflected += gemSample.reflected;
            gemSum.inside += gemSample.inside;
            gemSum.fresnel += gemSample.fresnel;
        }
        float gemWeight = 1.0 / float(gemSamples);
        finalIrradiance = vec3(0.0);
        finalDiffuse = vec3(0.0);
        finalAmbient = vec3(0.0);
        // Outer reflection stays in the radiance term, so that SSR can replace it.
        finalRadianceScaled = gemSum.reflected * gemWeight * vLightingIntensity.z;
        subSurfaceOut.specularEnvironmentReflectance = gemSum.fresnel * gemWeight;
        finalEmissive += gemSum.inside * gemWeight * vLightingIntensity.z;
#ifdef GEM_DEBUG
        if (gemDebug < 9.5) finalEmissive = toLinearSpace(gemDebugColor);
        if (gemDebug < 9.5 || gemDebug > 10.5) finalRadianceScaled = vec3(0.0);
        else finalEmissive = vec3(0.0);
#endif
    }
}
#endif
`
        }
    };
})();
