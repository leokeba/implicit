#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

// Splat pass: one point per photon, no vertex buffers. The point lands on
// its sensor bin (uMode 0) or its event-kind counter (uMode 1), and additive
// float blending accumulates the channels there.

uniform sampler2D uEvents;
uniform int uGridWidth;
uniform ivec2 uTargetSize;
uniform int uMode;

out vec4 vTally;
out vec4 vTallySquared;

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

void main() {
    ivec2 texel = ivec2(gl_VertexID % uGridWidth, gl_VertexID / uGridWidth);
    vec4 event = texelFetch(uEvents, texel, 0);
    int kind = int(event.z + 0.5);
    vec3 xyz = optCie(event.w);
    gl_PointSize = 1.0;

    vec2 cell;
    if (uMode == 1) {
        cell = vec2(float(kind), 0.0);
        vTally = vec4(1.0, xyz.y, 0.0, 0.0);
        vTallySquared = vec4(0.0);
    } else {
        if (kind != 0) {
            gl_Position = vec4(2.0, 2.0, 0.0, 1.0); // clipped away
            vTally = vec4(0.0);
            vTallySquared = vec4(0.0);
            return;
        }
        cell = clamp(floor(event.xy * vec2(uTargetSize)), vec2(0.0), vec2(uTargetSize - 1));
        vTally = vec4(xyz, 1.0);
        vTallySquared = vec4(xyz.y * xyz.y, 0.0, 0.0, 0.0);
    }
    gl_Position = vec4((cell + 0.5) / vec2(uTargetSize) * 2.0 - 1.0, 0.0, 1.0);
}
