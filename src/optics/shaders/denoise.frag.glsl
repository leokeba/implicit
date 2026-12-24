#version 300 es
precision highp float;

// The picture's denoiser: an edge-avoiding à-trous filter (Dammertz et al.
// 2010; Schied et al. 2017 for the variance). Each pass averages a pixel
// with neighbours that lie on the same surface and differ by no more than
// their noise explains, so a clean picture passes through unchanged. Display
// only: readings, figures and the CSV never see it.

uniform sampler2D uPicture;     // XYZ in cd/m², and the variance of Y
uniform sampler2D uGuide;       // Σ over samples of (normal, plane offset / camera distance)
uniform float uGuideSamples;
uniform ivec2 uSize;
uniform int uStep;              // pixels between taps; 0: only smooth the variance

out vec4 fragColor;

// How much of a difference counts as noise, in σ.
const float SIGMAS = 3.0;
const float NORMAL_SHARPNESS = 40.0;
const float OFFSET_SCALE = 0.02;

float sameSurface(vec4 a, vec4 b) {
    vec3 turn = a.xyz - b.xyz;
    return exp(-NORMAL_SHARPNESS * dot(turn, turn) - abs(a.w - b.w) / OFFSET_SCALE);
}

void main() {
    ivec2 at = ivec2(gl_FragCoord.xy);
    vec4 centre = texelFetch(uPicture, at, 0);
    vec4 guide = texelFetch(uGuide, at, 0) / uGuideSamples;
    int reach = uStep == 0 ? 3 : 2;
    vec4 sum = vec4(0.0);
    float total = 0.0;
    float mean = 0.0;
    for (int y = -reach; y <= reach; y++) {
        for (int x = -reach; x <= reach; x++) {
            ivec2 tap = at + ivec2(x, y) * max(uStep, 1);
            if (any(lessThan(tap, ivec2(0))) || any(greaterThanEqual(tap, uSize))) {
                continue;
            }
            vec4 other = texelFetch(uPicture, tap, 0);
            float weight = sameSurface(guide, texelFetch(uGuide, tap, 0) / uGuideSamples);
            if (uStep == 0) {
                // A pixel's own variance is as noisy as the pixel: 0 where no photon fell.
                sum.w += weight * other.w;
            } else {
                // The B3 spline, (1, 4, 6, 4, 1) / 16 each way.
                ivec2 off = abs(ivec2(x, y));
                weight *= (off.x == 0 ? 6.0 : off.x == 1 ? 4.0 : 1.0) * (off.y == 0 ? 6.0 : off.y == 1 ? 4.0 : 1.0) / 256.0;
                float noise = sqrt(centre.w + other.w);
                weight *= noise > 0.0 ? exp(-abs(centre.y - other.y) / (SIGMAS * noise)) : (centre.y == other.y ? 1.0 : 0.0);
                sum += vec4(other.xyz * weight, other.w * weight * weight);
                mean += other.w * weight;
            }
            total += weight;
        }
    }
    // The centre always counts, so `total` is never 0.
    if (uStep == 0) {
        fragColor = vec4(centre.xyz, sum.w / total);
        return;
    }
    // From the second pass on the taps share pixels: the variance falls by
    // about 4 a pass, not by the 13 that independent ones would give.
    float shared = uStep == 1 ? 1.0 : 3.3;
    fragColor = vec4(sum.xyz / total, min(shared * sum.w / (total * total), mean / total));
}
