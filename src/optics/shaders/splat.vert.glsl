#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

// Splat pass: one point per event output of each photon, no vertex buffers.
// The point lands on its sensor's bin in the atlas (uMode 0), on its event
// kind's counter (uMode 1), or in the irradiance grid (uMode 2: a grid event
// on its patch, a terminal event on one of the ended-photon counters after
// the patches), and additive float blending accumulates the channels there,
// each scaled by the event's weight (the mean of the photon's four
// wavelength weights, 1 on average unless a portal biased emission; a
// fluence slice divides it by |cos θ|).

#define OPT_MAX_SENSORS 8

uniform highp usampler2DArray uEvents;  // one layer per event output (trace.frag.glsl, optPushBin)
uniform int uGridWidth;
uniform ivec2 uTargetSize;
uniform int uMode;
uniform int uSensorCount;
uniform vec4 uSensorSlot[OPT_MAX_SENSORS];   // x, y, width, height in atlas texels
uniform int uHeatSensors;   // a bit per sensor that measures power, not light: its squares are of the weights
uniform int uCounterRows;
uniform int uIrrPatches;    // the grid's patches; its ended-photon counters follow them
uniform int uIrrWidth;      // texels per row of the grid target

out vec4 vTally;
out vec4 vTallySquared;

// Keep in step with EVENT_SENSOR_STRIDE in tracer/events.ts.
const uint OPT_NO_EVENT = 0xffffffffu;
const int OPT_SENSOR_STRIDE = 16;
// Keep in step with trace.frag.glsl: the last terminal kind, the grid's kind, its counters.
const int OPT_LAST_TERMINAL = 6;
const int OPT_EVENT_GRID = 9;
const int OPT_IRR_COUNTERS = 64;
const int OPT_COUNTER_KINDS = 9;   // grid and glow events come after the counted ones

void optHidePoint() {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0); // clipped away
    vTally = vec4(0.0);
    vTallySquared = vec4(0.0);
}

void main() {
    int photons = uGridWidth * uGridWidth;
    int photon = gl_VertexID % photons;
    ivec2 texel = ivec2(photon % uGridWidth, photon / uGridWidth);
    uvec4 event = texelFetch(uEvents, ivec3(texel, gl_VertexID / photons), 0);
    gl_PointSize = 1.0;
    if (event.x == OPT_NO_EVENT) {
        optHidePoint();
        return;
    }
    float weight = uintBitsToFloat(event.y);
    int code = int(event.x & 0xffu);
    int bin = int(event.x >> 8u);
    int kind = code % OPT_SENSOR_STRIDE;
    int sensor = code / OPT_SENSOR_STRIDE - 1;
    // Per unit of weight, over the photon's wavelengths.
    vec3 xyz = 2.0 * vec3(unpackUnorm2x16(event.z), unpackUnorm2x16(event.w).x);

    vec2 cell;
    if (uMode == 2) {
        int texelIndex;
        if (kind == OPT_EVENT_GRID) {
            texelIndex = bin;
            float y = xyz.y * weight;
            vTally = vec4(xyz * weight, y * y);
        } else if (kind <= OPT_LAST_TERMINAL) {
            // One ended photon, on a counter of its own so no float32 texel counts them all.
            texelIndex = uIrrPatches + photon % OPT_IRR_COUNTERS;
            vTally = vec4(1.0, 0.0, 0.0, 0.0);
        } else {
            optHidePoint();
            return;
        }
        vTallySquared = vec4(0.0);
        cell = vec2(float(texelIndex % uIrrWidth), float(texelIndex / uIrrWidth));
    } else if (uMode == 1) {
        if (kind >= OPT_COUNTER_KINDS) {
            optHidePoint();
            return;
        }
        // Spread over rows so no float32 texel sums a whole batch.
        cell = vec2(float(kind), float(photon % uCounterRows));
        // Count, ΣY, ΣY², Σw: the count closes the bookkeeping exactly, Σw estimates the share.
        float y = xyz.y * weight;
        vTally = vec4(1.0, y, y * y, weight);
        vTallySquared = vec4(0.0);
    } else {
        if (sensor < 0 || sensor >= uSensorCount) {
            optHidePoint();
            return;
        }
        vec4 slot = uSensorSlot[sensor];
        int width = int(slot.z);
        cell = slot.xy + vec2(float(bin % width), float(bin / width));
        vTally = vec4(xyz * weight, weight);
        float counted = (uHeatSensors >> sensor & 1) == 1 ? weight : xyz.y * weight;
        vTallySquared = vec4(counted * counted, 0.0, 0.0, 0.0);
    }
    gl_Position = vec4((cell + 0.5) / vec2(uTargetSize) * 2.0 - 1.0, 0.0, 1.0);
}
