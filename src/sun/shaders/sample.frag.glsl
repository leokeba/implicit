#version 300 es
// One batch of samples per pixel of a structure standing on level ground:
// each sample follows its own ray from the eye, then asks one point of the
// sun's disc and one direction of the sky whether they are in view. Means go
// into two running averages, in shares of the open sun and the open sky, so
// the light's strength and colour are applied when shown.
//
// Everything is in scene units; the ground is y = uGroundY.
precision highp float;
precision highp int;

uniform sampler2D uPreviousSun;
uniform sampler2D uPreviousSky;
// Weight of this batch in the running averages.
uniform float uSunWeight;
uniform float uSkyWeight;
uniform int uSamples;
uniform uint uSampleIndex;

// 0: perspective, from uEye. 1: straight down; uEye is the middle of the view.
uniform int uProjection;
uniform vec3 uEye;
uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
// Half extents: tangents for the perspective, scene units for the plan.
uniform vec2 uHalfExtent;
uniform vec2 uResolution;

uniform vec3 uSunDirection;
uniform float uSunRadius;
uniform float uGroundY;
uniform float uGroundReflectance;
// Light from the ground towards a downward-facing surface, over the open sky's.
uniform float uGroundOverSky;
uniform float uUnitsPerMetre;
uniform bool uShowStructure;
uniform bool uShowGrid;
uniform bool uShowFigure;
uniform vec2 uFigure;
// Leaves the surfaces' reflectance out: illuminance rather than luminance.
uniform bool uIlluminance;

uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uStepScale;
uniform vec2 uBandRange;
uniform vec4 uBands[STEP_BAND_COUNT];

layout(location = 0) out vec4 outSun;
layout(location = 1) out vec4 outSky;

__GEOMETRY_GLSL__

const float PI = 3.14159265359;
const float FAR = 1e9;
const float STRUCTURE_REFLECTANCE = 0.5;
const float FIGURE_REFLECTANCE = 0.18;
const int MAX_STEPS = 320;

uint hash(uint x) {
    x = (x ^ 61u) ^ (x >> 16u);
    x *= 9u;
    x ^= x >> 4u;
    x *= 0x27d4eb2du;
    return x ^ (x >> 15u);
}

// Six evenly filling sequences, each shifted by its own amount in every pixel.
const uint STRIDES[6] = uint[6](__STRIDES__);

float draw(uint pixel, uint index, int dimension) {
    uint value = hash(pixel + uint(dimension) * 0x9e3779b9u) + index * STRIDES[dimension];
    return float(value >> 8u) / 16777216.0;
}

bool boxSpan(vec3 ro, vec3 rd, out float near, out float far) {
    vec3 inverse = 1.0 / mix(rd, vec3(1e-9), lessThan(abs(rd), vec3(1e-9)));
    vec3 a = (uBoxMin - ro) * inverse;
    vec3 b = (uBoxMax - ro) * inverse;
    vec3 low = min(a, b);
    vec3 high = max(a, b);
    near = max(max(low.x, low.y), max(low.z, 0.0));
    far = min(high.x, min(high.y, high.z));
    return far > near;
}

// The safe step from p, d away: by its height band's bound, ending before a
// band with a larger one (gl/step-bands.ts).
float safeStep(vec3 p, vec3 rd, float d) {
    float band = floor((p.y - uBandRange.x) / uBandRange.y);
    if (band < 0.0 || band >= float(STEP_BAND_COUNT)) {
        return d * uStepScale;
    }
    vec4 bounds = uBands[int(band)];
    float stepLength = d * bounds.x;
    if (abs(rd.y) > 1e-6) {
        float room = rd.y > 0.0 ? bounds.z - p.y : p.y - bounds.y;
        stepLength = min(stepLength, room / abs(rd.y));
    }
    return stepLength;
}

// Distance to the structure along the ray, or FAR. `epsilon` grows with the distance by `spread`.
float hitStructure(vec3 ro, vec3 rd, float epsilon, float spread, out bool atBox) {
    float t;
    float end;
    atBox = false;
    if (!boxSpan(ro, rd, t, end)) {
        return FAR;
    }
    float start = t;
    for (int i = 0; i < MAX_STEPS; i++) {
        vec3 p = ro + rd * t;
        float d = __ENTRY__(p);
        float close = epsilon + spread * t;
        if (d < close) {
            // The box cuts the field: where the ray enters inside it, the cut is the surface.
            atBox = t == start && start > 0.0;
            return t;
        }
        t += max(safeStep(p, rd, d), close * 0.5);
        if (t > end) {
            return FAR;
        }
    }
    return FAR;
}

vec3 boxNormal(vec3 p) {
    vec3 middle = 0.5 * (uBoxMin + uBoxMax);
    vec3 offset = (p - middle) / (0.5 * (uBoxMax - uBoxMin));
    vec3 size = abs(offset);
    if (size.x > size.y && size.x > size.z) { return vec3(sign(offset.x), 0.0, 0.0); }
    if (size.y > size.z) { return vec3(0.0, sign(offset.y), 0.0); }
    return vec3(0.0, 0.0, sign(offset.z));
}

vec3 structureNormal(vec3 p, float e) {
    vec2 h = vec2(e, -e);
    return normalize(
        h.xyy * __ENTRY__(p + h.xyy) + h.yyx * __ENTRY__(p + h.yyx)
        + h.yxy * __ENTRY__(p + h.yxy) + h.xxx * __ENTRY__(p + h.xxx) + vec3(1e-12));
}

float hitSphere(vec3 ro, vec3 rd, vec3 centre, float radius) {
    vec3 offset = ro - centre;
    float b = dot(offset, rd);
    float h = b * b - dot(offset, offset) + radius * radius;
    if (h < 0.0) { return FAR; }
    float t = -b - sqrt(h);
    return t > 1e-5 ? t : FAR;
}

// An upright capsule standing from low to high (the centres of its ends).
float hitCapsule(vec3 ro, vec3 rd, vec3 low, float height, float radius) {
    float best = min(hitSphere(ro, rd, low, radius), hitSphere(ro, rd, low + vec3(0.0, height, 0.0), radius));
    vec2 o = ro.xz - low.xz;
    float a = dot(rd.xz, rd.xz);
    float b = dot(o, rd.xz);
    float h = b * b - a * (dot(o, o) - radius * radius);
    if (a > 1e-9 && h >= 0.0) {
        float t = (-b - sqrt(h)) / a;
        float y = ro.y + rd.y * t - low.y;
        if (t > 1e-5 && y > 0.0 && y < height) { best = min(best, t); }
    }
    return best;
}

// Somebody 1.75 m tall, for scale.
float hitFigure(vec3 ro, vec3 rd, out vec3 normal) {
    normal = vec3(0.0, 1.0, 0.0);
    if (!uShowFigure) { return FAR; }
    float m = uUnitsPerMetre;
    vec3 feet = vec3(uFigure.x, uGroundY, uFigure.y);
    vec3 head = feet + vec3(0.0, 1.62, 0.0) * m;
    vec3 body = feet + vec3(0.0, 0.2, 0.0) * m;
    float tHead = hitSphere(ro, rd, head, 0.13 * m);
    float tBody = hitCapsule(ro, rd, body, 1.08 * m, 0.2 * m);
    float t = min(tHead, tBody);
    if (t < FAR) {
        vec3 p = ro + rd * t;
        vec3 centre = tHead < tBody ? head : vec3(body.x, clamp(p.y, body.y, body.y + 1.08 * m), body.z);
        normal = normalize(p - centre);
    }
    return t;
}

float openness(vec3 p, vec3 direction, float epsilon) {
    vec3 unused;
    if (hitFigure(p, direction, unused) < FAR) { return 0.0; }
    bool atBox;
    return hitStructure(p, direction, epsilon, 0.0, atBox) < FAR ? 0.0 : 1.0;
}

void basis(vec3 n, out vec3 tangent, out vec3 bitangent) {
    tangent = normalize(abs(n.y) < 0.9 ? cross(n, vec3(0.0, 1.0, 0.0)) : cross(n, vec3(1.0, 0.0, 0.0)));
    bitangent = cross(n, tangent);
}

// A point of the sun's disc, as often as it is bright: the limb, darkened as
// I = 0.4 + 0.6 cos, gets fewer. With m the cosine, the share outside is (m² + m³) / 2.
vec3 sunPoint(vec2 xi) {
    float target = 2.0 * (1.0 - xi.x);
    float m = sqrt(1.0 - xi.x);
    for (int i = 0; i < 4; i++) {
        m = clamp(m - (m * m * (1.0 + m) - target) / max(m * (2.0 + 3.0 * m), 1e-4), 0.0, 1.0);
    }
    float radius = uSunRadius * sqrt(max(0.0, 1.0 - m * m));
    float turn = 2.0 * PI * xi.y;
    vec3 tangent;
    vec3 bitangent;
    basis(uSunDirection, tangent, bitangent);
    return normalize(uSunDirection + radius * (cos(turn) * tangent + sin(turn) * bitangent));
}

// Lines every metre and heavier ones every ten.
float gridShade(vec2 metres) {
    vec2 one = abs(fract(metres + 0.5) - 0.5);
    vec2 ten = abs(fract(metres / 10.0 + 0.5) - 0.5) * 10.0;
    return min(ten.x, ten.y) < 0.03 ? 0.55 : min(one.x, one.y) < 0.012 ? 0.78 : 1.0;
}

void main() {
    ivec2 pixel = ivec2(gl_FragCoord.xy);
    uint seed = hash(uint(pixel.x) + hash(uint(pixel.y) + 7u));
    vec3 size = uBoxMax - uBoxMin;
    float epsilon = 5e-6 * max(size.x, size.y);
    float sun = 0.0;
    vec2 sky = vec2(0.0);

    for (int index = 0; index < uSamples; index++) {
        uint n = uSampleIndex + uint(index);
        vec2 place = (vec2(pixel) + vec2(draw(seed, n, 0), draw(seed, n, 1))) / uResolution * 2.0 - 1.0;
        vec2 offset = place * uHalfExtent;
        vec3 ro = uEye;
        vec3 rd = uForward;
        float spread = 0.0;
        float near = epsilon;
        if (uProjection == 0) {
            rd = normalize(uForward + uRight * offset.x + uUp * offset.y);
            spread = 0.5 * uHalfExtent.y / uResolution.y;
        } else {
            ro += uRight * offset.x + uUp * offset.y;
            near = max(epsilon, 0.5 * uHalfExtent.y / uResolution.y);
        }

        float t = rd.y < -1e-7 ? (uGroundY - ro.y) / rd.y : FAR;
        vec3 normal = vec3(0.0, 1.0, 0.0);
        float reflectance = uGroundReflectance;
        bool ground = true;
        vec3 figureNormal;
        float tFigure = uShowStructure ? hitFigure(ro, rd, figureNormal) : FAR;
        if (tFigure < t) {
            t = tFigure;
            normal = figureNormal;
            reflectance = FIGURE_REFLECTANCE;
            ground = false;
        }
        if (uShowStructure) {
            bool atBox;
            float tStructure = hitStructure(ro, rd, near, spread, atBox);
            if (tStructure < t) {
                t = tStructure;
                vec3 p = ro + rd * t;
                normal = atBox ? boxNormal(p) : structureNormal(p, max(near + spread * t, epsilon * 4.0));
                normal = dot(normal, rd) > 0.0 ? -normal : normal;
                reflectance = STRUCTURE_REFLECTANCE;
                ground = false;
            }
        }
        if (t >= FAR) { continue; }

        vec3 p = ro + rd * t;
        if (ground) {
            p.y = uGroundY;
            if (uShowGrid) { reflectance *= gridShade(p.xz / uUnitsPerMetre); }
        } else {
            p += normal * 3.0 * (near + spread * t);
        }
        if (uIlluminance) { reflectance = 1.0; }

        vec3 toSun = sunPoint(vec2(draw(seed, n, 2), draw(seed, n, 3)));
        float facing = dot(normal, toSun);
        if (facing > 0.0 && toSun.y > 0.0) {
            sun += reflectance * facing * openness(p, toSun, epsilon);
        }

        // A direction as likely as the light it brings from an even sky.
        float lift = draw(seed, n, 4);
        float turn = 2.0 * PI * draw(seed, n, 5);
        vec3 tangent;
        vec3 bitangent;
        basis(normal, tangent, bitangent);
        vec3 toSky = normalize(sqrt(lift) * (cos(turn) * tangent + sin(turn) * bitangent) + sqrt(1.0 - lift) * normal);
        float open = openness(p, toSky, epsilon);
        sky += vec2(reflectance * open * (toSky.y > 0.0 ? 1.0 : uGroundOverSky), 1.0);
    }

    float scale = 1.0 / float(uSamples);
    outSun = vec4(mix(texelFetch(uPreviousSun, pixel, 0).r, sun * scale, uSunWeight), 0.0, 0.0, 1.0);
    outSky = vec4(mix(texelFetch(uPreviousSky, pixel, 0).rg, sky * scale, uSkyWeight), 0.0, 1.0);
}
