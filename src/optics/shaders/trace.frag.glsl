#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

// Trace pass (OPTICS-PLAN.md section 4.9): one fragment is one photon. It
// leaves the emitter with one wavelength, bounces off the body up to
// uOptMaxBounces times and ends in exactly one terminal event, written as
// (sensor u, sensor v, event code, wavelength in nm). The code packs the
// event kind and the sensor: kind + 16 · (sensor index + 1), 0 for none.
//
// Everything is in millimetres, y up. The bodies (the followed scene, a
// study's own GLSL) are sphere-traced together through the minimum of their
// fields; the composer prefixes each module's globals and generates
// optModuleField(body, p). The emitter, the sensor planes and the world
// boundary are intersected analytically. A photon crossing the boundary
// lands on the far-field sensor, when the world has one, binned by its
// direction in C-γ: u = C / 360° from +X towards +Z, v = γ / 180° from −Y.

__GEOMETRY_GLSL__

// Event kinds; keep in step with EVENT_KINDS in tracer/events.ts.
const float OPT_EVENT_SENSOR = 0.0;
const float OPT_EVENT_BODY = 1.0;
const float OPT_EVENT_ESCAPED = 2.0;
const float OPT_EVENT_EMITTER = 3.0;
const float OPT_EVENT_BOUNCES = 4.0;
const float OPT_EVENT_LOST = 5.0;

const float OPT_PI = 3.14159265358979;
const float OPT_INF = 1e30;
const int OPT_MAX_STEPS = 768;
const float OPT_HIT_EPS = 0.002;   // mm
const float OPT_RAY_EPS = 1e-4;    // mm, minimum analytic hit distance
const float OPT_SENSOR_STRIDE = 16.0;
const float OPT_COIL_EPS = 1e-4;   // mm, hit tolerance on the coil's wire
const int OPT_COIL_STEPS = 160;
#define OPT_MAX_PLANES 4

uniform int uOptSeed;
uniform int uOptBatch;
uniform int uOptGridWidth;

uniform sampler2D uOptSpectrumCdf;    // BAND_BINS + 1 texels, R32F
uniform float uOptBandMinNm;
uniform int uOptBandBins;

uniform int uOptEmitterKind;          // 0 tube, 1 sphere, 2 disc, 3 coil
uniform vec3 uOptEmitterA;            // tube or coil axis start, or sphere / disc centre
uniform vec3 uOptEmitterB;            // tube or coil axis end
uniform vec3 uOptEmitterNormal;       // disc front
uniform float uOptEmitterRadius;      // wire, sphere or disc radius
uniform float uOptCoilRadius;         // coil: radius of the wire's centreline
uniform float uOptCoilPitch;          // coil: axial advance per turn

uniform int uOptPlaneCount;
uniform int uOptPlaneSensor[OPT_MAX_PLANES];  // index in the world's sensors
uniform vec3 uOptPlaneCenter[OPT_MAX_PLANES];
uniform vec3 uOptPlaneNormal[OPT_MAX_PLANES];
uniform vec3 uOptPlaneU[OPT_MAX_PLANES];
uniform vec3 uOptPlaneV[OPT_MAX_PLANES];
uniform vec2 uOptPlaneHalfSize[OPT_MAX_PLANES];
uniform int uOptFarFieldSensor;               // index in the world's sensors, -1 for none

#if OPT_BODY_COUNT > 0
// Per body. Local = rows · (p − translate), in mm; the module reads local / scale.
uniform vec3 uOptBodyTranslate[OPT_BODY_COUNT];
uniform vec3 uOptBodyRow0[OPT_BODY_COUNT];
uniform vec3 uOptBodyRow1[OPT_BODY_COUNT];
uniform vec3 uOptBodyRow2[OPT_BODY_COUNT];
uniform float uOptBodyScale[OPT_BODY_COUNT];       // module units to mm
uniform vec3 uOptBodyMin[OPT_BODY_COUNT];          // local mm: the box the material is kept in
uniform vec3 uOptBodyMax[OPT_BODY_COUNT];
uniform vec3 uOptBodyWorldMin[OPT_BODY_COUNT];     // world mm, around the placed box
uniform vec3 uOptBodyWorldMax[OPT_BODY_COUNT];
uniform int uOptBodyForm[OPT_BODY_COUNT];          // 0 solid, 1 printed wall, 2 sheet
uniform float uOptShellHalfThickness[OPT_BODY_COUNT];
uniform float uOptFloorThickness[OPT_BODY_COUNT];  // printed wall only, 0 = open bottom
uniform int uOptMaterial[OPT_BODY_COUNT];          // 0 absorber, 1 lambert, 2 mirror
uniform float uOptReflectance[OPT_BODY_COUNT];
uniform float uOptStepScale[OPT_BODY_COUNT];       // 1 / Lipschitz bound
// Per height band of the module's bounds (gl/step-bands.ts), module units:
// (minY, band height), and per band (1 / L, cap below, cap above, 0).
uniform vec2 uOptStepBandRange[OPT_BODY_COUNT];
uniform vec4 uOptStepBands[OPT_BODY_COUNT * STEP_BAND_COUNT];
uniform vec3 uOptBodiesMin;                        // world mm, all bodies
uniform vec3 uOptBodiesMax;
#endif

uniform int uOptMaxBounces;
uniform vec3 uOptWorldCenter;
uniform float uOptWorldRadius;

layout(location = 0) out vec4 outEvent;

// --- Random numbers: PCG hash, keyed on (seed, batch, photon) -------------

uint optState;

uint optPcg(uint v) {
    uint state = v * 747796405u + 2891336453u;
    uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    return (word >> 22u) ^ word;
}

float optRandom() {
    optState = optPcg(optState);
    return float(optState >> 8) * (1.0 / 16777216.0);
}

// --- Sampling --------------------------------------------------------------

void optBasis(vec3 n, out vec3 t, out vec3 b) {
    // Duff et al. 2017, branchless orthonormal basis.
    float s = n.z >= 0.0 ? 1.0 : -1.0;
    float a = -1.0 / (s + n.z);
    float c = n.x * n.y * a;
    t = vec3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
    b = vec3(c, s + n.y * n.y * a, -n.y);
}

vec3 optCosineDirection(vec3 n) {
    float u1 = optRandom();
    float u2 = optRandom();
    float r = sqrt(u1);
    float phi = 2.0 * OPT_PI * u2;
    vec3 t;
    vec3 b;
    optBasis(n, t, b);
    return normalize(t * (r * cos(phi)) + b * (r * sin(phi)) + n * sqrt(max(0.0, 1.0 - u1)));
}

vec3 optSphereDirection() {
    float z = 1.0 - 2.0 * optRandom();
    float r = sqrt(max(0.0, 1.0 - z * z));
    float phi = 2.0 * OPT_PI * optRandom();
    return vec3(r * cos(phi), r * sin(phi), z);
}

float optSampleWavelength() {
    // Inverse CDF over 1 nm bins, uniform within a bin.
    float u = optRandom();
    int lo = 0;
    int hi = uOptBandBins;
    while (hi - lo > 1) {
        int mid = (lo + hi) / 2;
        if (texelFetch(uOptSpectrumCdf, ivec2(mid, 0), 0).r <= u) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    float c0 = texelFetch(uOptSpectrumCdf, ivec2(lo, 0), 0).r;
    float c1 = texelFetch(uOptSpectrumCdf, ivec2(lo + 1, 0), 0).r;
    float f = c1 > c0 ? clamp((u - c0) / (c1 - c0), 0.0, 1.0) : 0.5;
    return uOptBandMinNm + float(lo) + f;
}

// --- The coil ----------------------------------------------------------------
// In the coil's frame the wire's centreline is h(θ) = (R cos θ, R sin θ, c θ),
// c = pitch / 2π, for θ from 0 to θmax = 2π · axis length / pitch.

struct OptCoil {
    vec3 x;
    vec3 y;
    vec3 z;
    float axisLength;
    float thetaMax;
    float c;
};

OptCoil optCoil() {
    OptCoil coil;
    vec3 axis = uOptEmitterB - uOptEmitterA;
    coil.axisLength = length(axis);
    coil.z = axis / coil.axisLength;
    optBasis(coil.z, coil.x, coil.y);
    coil.c = uOptCoilPitch / (2.0 * OPT_PI);
    coil.thetaMax = coil.axisLength / coil.c;
    return coil;
}

vec3 optHelixPoint(float theta, float c) {
    return vec3(uOptCoilRadius * cos(theta), uOptCoilRadius * sin(theta), c * theta);
}

// Distance from q (coil frame) to the centreline: Newton on |q − h(θ)|²
// from the three turns nearest q's height; θ is clamped, so the wire ends
// are rounded.
float optHelixDistance(vec3 q, OptCoil coil) {
    float R = uOptCoilRadius;
    float c = coil.c;
    float phi = atan(q.y, q.x);
    float k0 = floor((q.z / c - phi) / (2.0 * OPT_PI) + 0.5);
    float best = OPT_INF;
    for (int dk = -1; dk <= 1; dk++) {
        float theta = clamp(phi + 2.0 * OPT_PI * (k0 + float(dk)), 0.0, coil.thetaMax);
        for (int i = 0; i < 3; i++) {
            vec3 e = q - optHelixPoint(theta, c);
            vec3 d1 = vec3(-R * sin(theta), R * cos(theta), c);
            vec3 d2 = vec3(-R * cos(theta), -R * sin(theta), 0.0);
            float g = -dot(e, d1);
            float gp = dot(d1, d1) - dot(e, d2);
            theta = clamp(theta - clamp(g / max(gp, 1e-12), -1.5, 1.5), 0.0, coil.thetaMax);
        }
        best = min(best, length(q - optHelixPoint(theta, c)));
    }
    return best;
}

// Marches the wire inside the coil's bounding cylinder.
float optCoilHit(vec3 ro, vec3 rd) {
    OptCoil coil = optCoil();
    vec3 q = ro - uOptEmitterA;
    vec3 o = vec3(dot(q, coil.x), dot(q, coil.y), dot(q, coil.z));
    vec3 d = vec3(dot(rd, coil.x), dot(rd, coil.y), dot(rd, coil.z));
    float r = uOptEmitterRadius;
    float bound = uOptCoilRadius + r + 2.0 * OPT_COIL_EPS;
    float t0 = -OPT_INF;
    float t1 = OPT_INF;
    float a = d.x * d.x + d.y * d.y;
    float b = o.x * d.x + o.y * d.y;
    float cc = o.x * o.x + o.y * o.y - bound * bound;
    if (a < 1e-12) {
        if (cc > 0.0) {
            return OPT_INF;
        }
    } else {
        float h = b * b - a * cc;
        if (h < 0.0) {
            return OPT_INF;
        }
        h = sqrt(h);
        t0 = (-b - h) / a;
        t1 = (-b + h) / a;
    }
    float zLo = -bound;
    float zHi = coil.axisLength + bound;
    if (abs(d.z) > 1e-12) {
        float za = (zLo - o.z) / d.z;
        float zb = (zHi - o.z) / d.z;
        t0 = max(t0, min(za, zb));
        t1 = min(t1, max(za, zb));
    } else if (o.z < zLo || o.z > zHi) {
        return OPT_INF;
    }
    float t = max(t0, 0.0);
    if (t > t1) {
        return OPT_INF;
    }
    // A hit is within a tenth of the tolerance of the wire, so grazing rays
    // barely inflate it; steps never drop below 0.9 of the tolerance, so a
    // ray that does hit steps into the wire instead of creeping up on it.
    for (int i = 0; i < OPT_COIL_STEPS; i++) {
        float dist = optHelixDistance(o + d * t, coil) - r;
        if (dist < 0.1 * OPT_COIL_EPS) {
            return max(t, OPT_RAY_EPS);
        }
        t += 0.9 * max(dist, OPT_COIL_EPS);
        if (t > t1) {
            return OPT_INF;
        }
    }
    return OPT_INF;
}

void optEmitCoil(out vec3 origin, out vec3 direction) {
    OptCoil coil = optCoil();
    float R = uOptCoilRadius;
    float r = uOptEmitterRadius;
    // Area-uniform on the tube: its area element is r (1 − κ r cos φ) per
    // unit length, φ measured from the principal normal (towards the axis),
    // κ = R / (R² + c²). Rejection keeps the inside of each turn from being
    // over-sampled.
    float kr = r * R / (R * R + coil.c * coil.c);
    float theta = 0.0;
    float phi = 0.0;
    for (int i = 0; i < 16; i++) {
        theta = coil.thetaMax * optRandom();
        phi = 2.0 * OPT_PI * optRandom();
        if (optRandom() * (1.0 + kr) <= 1.0 - kr * cos(phi)) {
            break;
        }
    }
    vec3 tangent = normalize(vec3(-R * sin(theta), R * cos(theta), coil.c));
    vec3 principal = vec3(-cos(theta), -sin(theta), 0.0);
    vec3 binormal = cross(tangent, principal);
    vec3 nLocal = principal * cos(phi) + binormal * sin(phi);
    vec3 n = coil.x * nLocal.x + coil.y * nLocal.y + coil.z * nLocal.z;
    vec3 h = optHelixPoint(theta, coil.c);
    // Start just off the wire, so the coil's own march sees the photon leave.
    origin = uOptEmitterA + coil.x * h.x + coil.y * h.y + coil.z * h.z + n * (r + 4.0 * OPT_COIL_EPS);
    direction = optCosineDirection(n);
}

void optEmit(out vec3 origin, out vec3 direction) {
    if (uOptEmitterKind == 3) {
        optEmitCoil(origin, direction);
        return;
    }
    if (uOptEmitterKind == 1) {
        vec3 n = optSphereDirection();
        origin = uOptEmitterA + n * uOptEmitterRadius;
        direction = optCosineDirection(n);
        return;
    }
    if (uOptEmitterKind == 2) {
        // Area-uniform on the disc, Lambertian about its front normal.
        vec3 t;
        vec3 b;
        optBasis(uOptEmitterNormal, t, b);
        float r = uOptEmitterRadius * sqrt(optRandom());
        float phi = 2.0 * OPT_PI * optRandom();
        origin = uOptEmitterA + (t * cos(phi) + b * sin(phi)) * r;
        direction = optCosineDirection(uOptEmitterNormal);
        return;
    }
    // Tube side, area-uniform; the end caps are negligible for a wire.
    vec3 axis = uOptEmitterB - uOptEmitterA;
    vec3 w = normalize(axis);
    vec3 t;
    vec3 b;
    optBasis(w, t, b);
    float along = optRandom();
    float phi = 2.0 * OPT_PI * optRandom();
    vec3 n = t * cos(phi) + b * sin(phi);
    origin = uOptEmitterA + axis * along + n * uOptEmitterRadius;
    direction = optCosineDirection(n);
}

// --- Analytic intersections --------------------------------------------------

// The nearest sensor plane hit; `sensor` is its index in the world's sensors.
float optSensorHit(vec3 ro, vec3 rd, out vec2 uv, out int sensor) {
    float best = OPT_INF;
    sensor = -1;
    uv = vec2(0.0);
    for (int i = 0; i < OPT_MAX_PLANES; i++) {
        if (i >= uOptPlaneCount) {
            break;
        }
        float denom = dot(rd, uOptPlaneNormal[i]);
        if (abs(denom) < 1e-9) {
            continue;
        }
        float t = dot(uOptPlaneCenter[i] - ro, uOptPlaneNormal[i]) / denom;
        if (t <= OPT_RAY_EPS || t >= best) {
            continue;
        }
        vec3 local = ro + rd * t - uOptPlaneCenter[i];
        vec2 q = vec2(dot(local, uOptPlaneU[i]), dot(local, uOptPlaneV[i])) / uOptPlaneHalfSize[i];
        if (abs(q.x) > 1.0 || abs(q.y) > 1.0) {
            continue;
        }
        best = t;
        uv = q * 0.5 + 0.5;
        sensor = uOptPlaneSensor[i];
    }
    return best;
}

/** C-γ coordinates of a direction, both as fractions of their full range. */
vec2 optFarFieldUv(vec3 rd) {
    float gamma = acos(clamp(-rd.y, -1.0, 1.0));
    float c = atan(rd.z, rd.x);
    c = c < 0.0 ? c + 2.0 * OPT_PI : c;
    return vec2(c / (2.0 * OPT_PI), gamma / OPT_PI);
}

float optEventCode(float kind, int sensor) {
    return kind + OPT_SENSOR_STRIDE * float(sensor + 1);
}

float optEmitterHit(vec3 ro, vec3 rd) {
    if (uOptEmitterKind == 3) {
        return optCoilHit(ro, rd);
    }
    if (uOptEmitterKind == 2) {
        // The disc is opaque from both sides.
        float denom = dot(rd, uOptEmitterNormal);
        if (abs(denom) < 1e-9) {
            return OPT_INF;
        }
        float t = dot(uOptEmitterA - ro, uOptEmitterNormal) / denom;
        vec3 local = ro + rd * t - uOptEmitterA;
        return t > OPT_RAY_EPS && dot(local, local) <= uOptEmitterRadius * uOptEmitterRadius ? t : OPT_INF;
    }
    if (uOptEmitterKind == 1) {
        vec3 oc = ro - uOptEmitterA;
        float b = dot(oc, rd);
        float c = dot(oc, oc) - uOptEmitterRadius * uOptEmitterRadius;
        float h = b * b - c;
        if (h < 0.0) {
            return OPT_INF;
        }
        float t = -b - sqrt(h);
        return t > OPT_RAY_EPS ? t : OPT_INF;
    }
    // Capsule (Quilez): the wire with rounded ends.
    vec3 ba = uOptEmitterB - uOptEmitterA;
    vec3 oa = ro - uOptEmitterA;
    float baba = dot(ba, ba);
    float bard = dot(ba, rd);
    float baoa = dot(ba, oa);
    float rdoa = dot(rd, oa);
    float oaoa = dot(oa, oa);
    float r = uOptEmitterRadius;
    float a = baba - bard * bard;
    float b = baba * rdoa - baoa * bard;
    float c = baba * oaoa - baoa * baoa - r * r * baba;
    float h = b * b - a * c;
    if (h >= 0.0 && a > 0.0) {
        float t = (-b - sqrt(h)) / a;
        float y = baoa + t * bard;
        if (y > 0.0 && y < baba) {
            return t > OPT_RAY_EPS ? t : OPT_INF;
        }
        vec3 oc = (y <= 0.0) ? oa : ro - uOptEmitterB;
        b = dot(rd, oc);
        c = dot(oc, oc) - r * r;
        h = b * b - c;
        if (h > 0.0) {
            t = -b - sqrt(h);
            return t > OPT_RAY_EPS ? t : OPT_INF;
        }
    }
    return OPT_INF;
}

float optWorldExit(vec3 ro, vec3 rd) {
    vec3 oc = ro - uOptWorldCenter;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - uOptWorldRadius * uOptWorldRadius;
    float h = b * b - c;
    if (h < 0.0) {
        return 0.0;
    }
    return max(0.0, -b + sqrt(h));
}

vec2 optBoxSpan(vec3 ro, vec3 rd, vec3 lo, vec3 hi) {
    vec3 inv = 1.0 / rd;
    vec3 t0 = (lo - ro) * inv;
    vec3 t1 = (hi - ro) * inv;
    vec3 tn = min(t0, t1);
    vec3 tf = max(t0, t1);
    return vec2(max(max(tn.x, tn.y), tn.z), min(min(tf.x, tf.y), tf.z));
}

// --- The bodies ----------------------------------------------------------------

float optBoxBound(vec3 p, vec3 lo, vec3 hi) {
    // Max of the six half-space distances: a lower bound on the distance to
    // the box, so intersecting with it keeps sphere tracing safe.
    vec3 outside = max(lo - p, p - hi);
    return max(max(outside.x, outside.y), outside.z);
}

#if OPT_BODY_COUNT > 0
vec3 optBodyLocal(int i, vec3 p) {
    vec3 x = p - uOptBodyTranslate[i];
    return vec3(dot(uOptBodyRow0[i], x), dot(uOptBodyRow1[i], x), dot(uOptBodyRow2[i], x));
}

// One body's field at local point q (mm), as a distance bound times its Lipschitz bound.
float optBodyLocalField(int i, vec3 q) {
    float scale = uOptBodyScale[i];
    float d = optModuleField(i, q / scale) * scale;
    vec3 lo = uOptBodyMin[i];
    vec3 hi = uOptBodyMax[i];
    float h = uOptShellHalfThickness[i];
    float field;
    if (uOptBodyForm[i] == 0) {
        field = max(d, optBoxBound(q, lo, hi));
    } else if (uOptBodyForm[i] == 2) {
        field = max(abs(d) - h, optBoxBound(q, lo, hi));
    } else {
        // The printed wall: one bead centred on the surface, clipped a full
        // bead inside the print height. Caps lying on the domain limits
        // (which vase mode does not print) would otherwise survive as a
        // sliver thinner than the hit tolerance and close the vase.
        float inset = 2.0 * h;
        vec3 wallMin = vec3(lo.x, lo.y + inset, lo.z);
        vec3 wallMax = vec3(hi.x, hi.y - inset, hi.z);
        field = max(abs(d) - h, optBoxBound(q, wallMin, wallMax));
        if (uOptFloorThickness[i] > 0.0) {
            vec3 floorMax = vec3(hi.x, lo.y + uOptFloorThickness[i], hi.z);
            field = min(field, max(d, optBoxBound(q, lo, floorMax)));
        }
    }
    return field;
}

float optBodyField(int i, vec3 p) {
    return optBodyLocalField(i, optBodyLocal(i, p));
}

// How far the march may go from p along rd for body i: the field over the
// height band's bound inside the body's box, capped before any band whose
// bound is larger (gl/step-bands.ts); elsewhere over the body's bound.
float optBodyStep(int i, vec3 p, vec3 rd) {
    vec3 q = optBodyLocal(i, p);
    float field = optBodyLocalField(i, q);
    float scale = uOptBodyScale[i];
    vec2 range = uOptStepBandRange[i];
    float y = q.y / scale;
    float band = floor((y - range.x) / range.y);
    bool inside = all(greaterThanEqual(q, uOptBodyMin[i])) && all(lessThanEqual(q, uOptBodyMax[i]));
    if (!inside || band < 0.0 || band >= float(STEP_BAND_COUNT)) {
        return field * uOptStepScale[i];
    }
    vec4 bounds = uOptStepBands[i * STEP_BAND_COUNT + int(band)];
    float stepLen = field * bounds.x;
    // The local y of rd: the rows are a rotation, so q moves as fast as p.
    float ry = dot(uOptBodyRow1[i], rd);
    if (stepLen > 0.0 && abs(ry) > 1e-6) {
        float room = (ry > 0.0 ? bounds.z - y : y - bounds.y) * scale;
        stepLen = min(stepLen, room / abs(ry));
    }
    return stepLen;
}

// The shortest safe step over the bodies, and the body it belongs to: a body
// whose world box is farther than the best so far cannot be nearer, so its
// (possibly costly) field is skipped.
float optWorldStep(vec3 p, vec3 rd, out int body) {
    float best = OPT_INF;
    body = -1;
    for (int i = 0; i < OPT_BODY_COUNT; i++) {
        if (optBoxBound(p, uOptBodyWorldMin[i], uOptBodyWorldMax[i]) >= best) {
            continue;
        }
        float d = optBodyStep(i, p, rd);
        if (d < best) {
            best = d;
            body = i;
        }
    }
    return best;
}

vec3 optBodyNormal(int i, vec3 p) {
    const float h = 0.002;
    const vec2 k = vec2(1.0, -1.0);
    return normalize(
        k.xyy * optBodyField(i, p + k.xyy * h) +
        k.yyx * optBodyField(i, p + k.yyx * h) +
        k.yxy * optBodyField(i, p + k.yxy * h) +
        k.xxx * optBodyField(i, p + k.xxx * h));
}
#endif

// Returns the hit distance and the body hit, OPT_INF when no body is hit
// before tLimit, or -1 when the march ran out of steps (counted as lost,
// never guessed).
float optTraceBodies(vec3 ro, vec3 rd, float tLimit, out int body) {
    body = -1;
#if OPT_BODY_COUNT > 0
    vec2 span = optBoxSpan(ro, rd, uOptBodiesMin, uOptBodiesMax);
    float t = max(span.x, 0.0);
    float tEnd = min(span.y, tLimit);
    if (t > tEnd) {
        return OPT_INF;
    }
    for (int i = 0; i < OPT_MAX_STEPS; i++) {
        float d = optWorldStep(ro + rd * t, rd, body);
        if (d < OPT_HIT_EPS) {
            return t;
        }
        t += d;
        if (t > tEnd) {
            body = -1;
            return OPT_INF;
        }
    }
    return -1.0;
#else
    return OPT_INF;
#endif
}

// --- One photon ------------------------------------------------------------------

void main() {
    ivec2 texel = ivec2(gl_FragCoord.xy);
    uint photon = uint(texel.y * uOptGridWidth + texel.x);
    optState = optPcg(uint(uOptSeed) ^ optPcg(uint(uOptBatch) ^ optPcg(photon)));

    float lambda = optSampleWavelength();
    vec3 ro;
    vec3 rd;
    optEmit(ro, rd);

    for (int bounce = 0; bounce <= uOptMaxBounces; bounce++) {
        vec2 uv;
        int sensor;
        float tSensor = optSensorHit(ro, rd, uv, sensor);
        // A photon leaving the tube, the sphere or the disc cannot re-hit it
        // straight away (they are convex); one leaving a coil can hit
        // another turn. Later segments can always hit the emitter.
        float tEmitter = bounce == 0 && uOptEmitterKind != 3 ? OPT_INF : optEmitterHit(ro, rd);
        float tWorld = optWorldExit(ro, rd);
        float tLimit = min(min(tSensor, tEmitter), tWorld);

        int body;
        float tBody = optTraceBodies(ro, rd, tLimit, body);
        if (tBody < 0.0) {
            outEvent = vec4(0.0, 0.0, optEventCode(OPT_EVENT_LOST, -1), lambda);
            return;
        }
#if OPT_BODY_COUNT > 0
        if (tBody < tLimit) {
            vec3 p = ro + rd * tBody;
            int material = uOptMaterial[body];
            if (material == 0 || optRandom() >= uOptReflectance[body]) {
                outEvent = vec4(0.0, 0.0, optEventCode(OPT_EVENT_BODY, -1), lambda);
                return;
            }
            vec3 n = optBodyNormal(body, p);
            n = dot(n, rd) > 0.0 ? -n : n;
            rd = material == 2 ? reflect(rd, n) : optCosineDirection(n);
            ro = p + n * (4.0 * OPT_HIT_EPS);
            continue;
        }
#endif
        if (tSensor <= tLimit && tSensor < OPT_INF) {
            outEvent = vec4(uv, optEventCode(OPT_EVENT_SENSOR, sensor), lambda);
            return;
        }
        if (tEmitter <= tLimit && tEmitter < OPT_INF) {
            outEvent = vec4(0.0, 0.0, optEventCode(OPT_EVENT_EMITTER, -1), lambda);
            return;
        }
        outEvent = vec4(optFarFieldUv(rd), optEventCode(OPT_EVENT_ESCAPED, uOptFarFieldSensor), lambda);
        return;
    }
    outEvent = vec4(0.0, 0.0, optEventCode(OPT_EVENT_BOUNCES, -1), lambda);
}
