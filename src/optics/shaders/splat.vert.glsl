#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

// Splat pass: one point per event output of each photon, no vertex buffers.
// The point lands on its sensor's bin in the atlas (uMode 0) or on its event
// kind's counter (uMode 1), and additive float blending accumulates the
// channels there, each scaled by the event's weight (the photon's weight, 1
// unless a portal biased emission; a fluence slice divides it by |cos θ|).

#define OPT_MAX_SENSORS 8

uniform highp sampler2DArray uEvents;   // one layer per event output: (u, v, code, weight)
uniform sampler2D uState;               // the pass's photon state A: w is the wavelength
uniform int uGridWidth;
uniform ivec2 uTargetSize;
uniform int uMode;
uniform int uSensorCount;
uniform vec4 uSensorSlot[OPT_MAX_SENSORS];   // x, y, width, height in atlas texels
uniform int uCounterRows;

out vec4 vTally;
out vec4 vTallySquared;

// Keep in step with EVENT_SENSOR_STRIDE in tracer/events.ts.
const int OPT_SENSOR_STRIDE = 16;

// CIE 1931 colour matching, Wyman-Sloan-Shirley fit (same as spectra.ts).
float optLobe(float x, float mu, float invLow, float invHigh) {
    float t = (x - mu) * (x < mu ? invLow : invHigh);
    return exp(-0.5 * t * t);
}

vec3 optCie(float nm) {
    float x = 0.362 * optLobe(nm, 442.0, 0.0624, 0.0374)
        + 1.056 * optLobe(nm, 599.8, 0.0264, 0.0323)
        - 0.065 * optLobe(nm, 501.1, 0.0490, 0.0382);
    float y = 0.821 * optLobe(nm, 568.8, 0.0213, 0.0247)
        + 0.286 * optLobe(nm, 530.9, 0.0613, 0.0322);
    float z = 1.217 * optLobe(nm, 437.0, 0.0845, 0.0278)
        + 0.681 * optLobe(nm, 459.0, 0.0385, 0.0725);
    return vec3(x, y, z);
}

void optHidePoint() {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0); // clipped away
    vTally = vec4(0.0);
    vTallySquared = vec4(0.0);
}

void main() {
    int photons = uGridWidth * uGridWidth;
    int photon = gl_VertexID % photons;
    ivec2 texel = ivec2(photon % uGridWidth, photon / uGridWidth);
    vec4 event = texelFetch(uEvents, ivec3(texel, gl_VertexID / photons), 0);
    gl_PointSize = 1.0;
    if (event.z < 0.0) {
        optHidePoint();
        return;
    }
    float weight = event.w;
    int code = int(event.z + 0.5);
    int kind = code % OPT_SENSOR_STRIDE;
    int sensor = code / OPT_SENSOR_STRIDE - 1;
    vec3 xyz = optCie(texelFetch(uState, texel, 0).w);

    vec2 cell;
    if (uMode == 1) {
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
        cell = slot.xy + clamp(floor(event.xy * slot.zw), vec2(0.0), slot.zw - 1.0);
        vTally = vec4(xyz * weight, weight);
        vTallySquared = vec4(xyz.y * xyz.y * weight * weight, 0.0, 0.0, 0.0);
    }
    gl_Position = vec4((cell + 0.5) / vec2(uTargetSize) * 2.0 - 1.0, 0.0, 1.0);
}
