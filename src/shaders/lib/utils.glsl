vec2 cartopol(vec2 p) {
    return vec2(length(p), atan(p.y, p.x));
}

float sceneLineWidth() {
    return uLineWidth / max(uScale, 1e-6);
}

float sceneLayerHeight() {
    return uLayerHeight / max(uScale, 1e-6);
}

vec2 poltocar(vec2 polar) {
    return vec2(cos(polar.y), sin(polar.y)) * polar.x;
}

float angleUnit(vec2 p) {
    return atan(p.y, p.x) / 6.28318530718;
}

float sin01(float t01) {
    float radians = fract(t01) * 6.28318530718;
    return 0.5 + 0.5 * sin(radians);
}

float cos01(float t01) {
    float radians = fract(t01) * 6.28318530718;
    return 0.5 + 0.5 * cos(radians);
}

vec2 cylinderSurfaceToPlane(vec3 p) {
    float u = fract(angleUnit(p.xz) + 1.0);
    float v = clamp(p.y, 0.0, 1.0);
    return vec2(u, v);
}

float spiralPosition(vec3 p) {
    float angle = angleUnit(p.xz);
    float layer = p.y / max(sceneLayerHeight(), 1e-6);
    return angle + layer;
}

// psrdnoise, 3D (Stefan Gustavson and Ian McEwan, "Tiling simplex flow noise
// in two and three dimensions", JCGT 11(1), 2022). Copyright (c) 2021-2022
// Stefan Gustavson and Ian McEwan, published under the MIT license.
//
// - Continuous with a continuous gradient: its corner kernels end inside
//   their simplex (radius² 0.5).
// - `period`: tiles along each axis with a period > 0. Periods must be whole
//   numbers (the lattice is body-centred cubic with a cube of side 1), else
//   the tiling leaves seams.
// - `alpha`: turns every corner's gradient by alpha radians towards a fixed
//   pseudo-random perpendicular, so the pattern flows continuously as alpha
//   changes (0 is the plain noise). The perpendicular is chosen here, in a
//   different form from the paper's.
// - Bounds, over all alpha (src/core/shape/bounds.ts): |n| ≤ 1.043,
//   |∇n| ≤ 6.27, |∂n/∂alpha| ≤ 1.04.
vec4 psrdPermute(vec4 i) {
    vec4 im = mod(i, 289.0);
    return mod(((im * 34.0) + 10.0) * im, 289.0);
}

float simplexNoise(vec3 x, vec3 period, float alpha, out vec3 gradient) {
    const mat3 M = mat3(0.0, 1.0, 1.0, 1.0, 0.0, 1.0, 1.0, 1.0, 0.0);
    const mat3 Mi = mat3(-0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, -0.5);

    // To the tetrahedral grid; i0 is the base corner of the simplex.
    vec3 uvw = M * x;
    vec3 i0 = floor(uvw);
    vec3 f0 = fract(uvw);

    // Rank u, v, w (ties in that order) for the offsets to the 2nd and 3rd corners.
    vec3 g_ = step(f0.xyx, f0.yzz);
    vec3 l_ = 1.0 - g_;
    vec3 g = vec3(l_.z, g_.xy);
    vec3 l = vec3(l_.xy, g_.z);
    vec3 o1 = min(g, l);
    vec3 o2 = max(g, l);

    vec3 i1 = i0 + o1;
    vec3 i2 = i0 + o2;
    vec3 i3 = i0 + vec3(1.0);

    vec3 v0 = Mi * i0;
    vec3 v1 = Mi * i1;
    vec3 v2 = Mi * i2;
    vec3 v3 = Mi * i3;
    vec3 x0 = x - v0;
    vec3 x1 = x - v1;
    vec3 x2 = x - v2;
    vec3 x3 = x - v3;

    if (any(greaterThan(period, vec3(0.0)))) {
        // Wrap the corners in texture space, so tiled corners hash alike.
        vec4 vx = vec4(v0.x, v1.x, v2.x, v3.x);
        vec4 vy = vec4(v0.y, v1.y, v2.y, v3.y);
        vec4 vz = vec4(v0.z, v1.z, v2.z, v3.z);
        if (period.x > 0.0) vx = mod(vx, period.x);
        if (period.y > 0.0) vy = mod(vy, period.y);
        if (period.z > 0.0) vz = mod(vz, period.z);
        i0 = floor(M * vec3(vx.x, vy.x, vz.x) + 0.5);
        i1 = floor(M * vec3(vx.y, vy.y, vz.y) + 0.5);
        i2 = floor(M * vec3(vx.z, vy.z, vz.z) + 0.5);
        i3 = floor(M * vec3(vx.w, vy.w, vz.w) + 0.5);
    }

    vec4 hash = psrdPermute(psrdPermute(psrdPermute(
        vec4(i0.z, i1.z, i2.z, i3.z))
        + vec4(i0.y, i1.y, i2.y, i3.y))
        + vec4(i0.x, i1.x, i2.x, i3.x));

    // Gradients on a Fibonacci spiral over the unit sphere.
    vec4 theta = hash * 3.883222077;
    vec4 sz = hash * -0.006920415 + 0.996539792;
    vec4 szPrime = sqrt(1.0 - sz * sz);
    vec4 Ct = cos(theta);
    vec4 St = sin(theta);
    vec4 gx = Ct * szPrime;
    vec4 gy = St * szPrime;
    vec4 gz = sz;
    if (alpha != 0.0) {
        // q is unit and perpendicular to the gradient: turned by psi from
        // (St, -Ct, 0) towards gradient × (St, -Ct, 0).
        vec4 psi = hash * 0.108705628;
        vec4 Cp = cos(psi);
        vec4 Sp = sin(psi);
        vec4 qx = Cp * St + Sp * sz * Ct;
        vec4 qy = -Cp * Ct + Sp * sz * St;
        vec4 qz = -Sp * szPrime;
        float Ca = cos(alpha);
        float Sa = sin(alpha);
        gx = Ca * gx + Sa * qx;
        gy = Ca * gy + Sa * qy;
        gz = Ca * gz + Sa * qz;
    }

    vec3 g0 = vec3(gx.x, gy.x, gz.x);
    vec3 g1 = vec3(gx.y, gy.y, gz.y);
    vec3 g2 = vec3(gx.z, gy.z, gz.z);
    vec3 g3 = vec3(gx.w, gy.w, gz.w);

    vec4 w = max(0.5 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
    vec4 w2 = w * w;
    vec4 w3 = w2 * w;
    vec4 gdotx = vec4(dot(g0, x0), dot(g1, x1), dot(g2, x2), dot(g3, x3));

    vec4 dw = -6.0 * w2 * gdotx;
    gradient = 39.5 * (w3.x * g0 + dw.x * x0 + w3.y * g1 + dw.y * x1 + w3.z * g2 + dw.z * x2 + w3.w * g3 + dw.w * x3);
    return 39.5 * dot(w3, gdotx);
}

float simplexNoise(vec3 x, vec3 period, float alpha) {
    vec3 gradient;
    return simplexNoise(x, period, alpha, gradient);
}

float simplexNoise(vec3 x) {
    vec3 gradient;
    return simplexNoise(x, vec3(0.0), 0.0, gradient);
}

float simplexNoise(vec2 v) {
    return simplexNoise(vec3(v, 0.0));
}

const int NOISE_MAX_OCTAVES = 8;

float fbm(vec3 p, int octaves, float lacunarity, float gain) {
    float sum = 0.0;
    float amp = 0.5;
    float freq = 1.0;
    float ampSum = 0.0;

    int count = min(octaves, NOISE_MAX_OCTAVES);
    for (int i = 0; i < count; i++) {
        sum += simplexNoise(p * freq) * amp;
        ampSum += amp;
        freq *= lacunarity;
        amp *= gain;
    }

    return (ampSum > 0.0) ? (sum / ampSum) : 0.0;
}

float fbm(vec2 p, int octaves, float lacunarity, float gain) {
    return fbm(vec3(p, 0.0), octaves, lacunarity, gain);
}

float fbm(vec3 p) {
    return fbm(p, 5, 2.0, 0.5);
}

float fbm(vec2 p) {
    return fbm(vec3(p, 0.0));
}

float turbulence(vec3 p, int octaves, float lacunarity, float gain) {
    float sum = 0.0;
    float amp = 0.5;
    float freq = 1.0;
    float ampSum = 0.0;

    int count = min(octaves, NOISE_MAX_OCTAVES);
    for (int i = 0; i < count; i++) {
        sum += abs(simplexNoise(p * freq)) * amp;
        ampSum += amp;
        freq *= lacunarity;
        amp *= gain;
    }

    return (ampSum > 0.0) ? (sum / ampSum) : 0.0;
}

float turbulence(vec2 p, int octaves, float lacunarity, float gain) {
    return turbulence(vec3(p, 0.0), octaves, lacunarity, gain);
}

float turbulence(vec3 p) {
    return turbulence(p, 5, 2.0, 0.5);
}

float turbulence(vec2 p) {
    return turbulence(vec3(p, 0.0));
}


const float SCREW_TAU = 6.28318530718;

// Helical phase: integer steps along p.y correspond to full turns.
float screwThreadPhase(vec3 p, float pitch) {
    float angleTurns = atan(p.z, p.x) / SCREW_TAU;
    return (p.y / max(pitch, 1e-4)) - angleTurns;
}

// Rounded sinusoidal cross-section: 1.0 on the crest, 0.0 in the trough.
float sinusoidalThreadProfile(vec3 p, float pitch) {
    float phase = screwThreadPhase(p, pitch);
    return 0.5 - 0.5 * cos(SCREW_TAU * phase);
}

// One-sided taper for a thread band that fades in from the cap and stays full
// height through the rest of the engagement.
float capThreadTaper(float distanceFromCap, float taperHeight) {
    return smoothstep(0.0, max(taperHeight, 1e-6), distanceFromCap);
}

// One-sided taper for a thread band that stays full height first, then fades
// out only at the inner end of engagement.
float innerThreadTaper(float distanceFromCap, float engagementHeight, float taperHeight) {
    float taperStart = max(engagementHeight - taperHeight, 0.0);
    return 1.0 - smoothstep(taperStart, engagementHeight, distanceFromCap);
}