#version 300 es
precision highp float;

// The camera's picture on screen (or into a PNG): CIE XYZ in cd/m² to sRGB.
// Two estimates of the same view are mixed: the live one, which reads the
// irradiance grid and follows a moving camera at once, and the traced one,
// sharper and free of the grid's coarseness, once its noise has come down.
// Display only: readings, figures and the CSV come from the traced one.

uniform sampler2D uTraced;      // XYZ, cd/m²
uniform sampler2D uLive;        // (ΣX, ΣY, ΣZ, samples)
uniform float uLiveNits;        // the live sums' unit, cd/m² (0: no live picture)
uniform float uTracedShare;     // 0 to 1
uniform ivec2 uPixels;          // both textures' size
uniform vec4 uRect;             // where the picture goes in the target: x, y, width, height
uniform vec3 uToRgb[3];         // XYZ (white adapted) to linear sRGB, by rows
uniform float uWhite;           // cd/m² shown as white
uniform int uShoulder;
uniform vec2 uShoulderShape;    // (knee, white as a multiple of the exposure's)

out vec4 fragColor;

float shoulder(float x) {
    if (x <= uShoulderShape.x) {
        return x;
    }
    // Reinhard's extended curve on the excess: the same slope at the knee.
    float span = 1.0 - uShoulderShape.x;
    float t = (x - uShoulderShape.x) / span;
    float tWhite = (uShoulderShape.y - uShoulderShape.x) / span;
    return min(1.0, uShoulderShape.x + span * t * (1.0 + t / (tWhite * tWhite)) / (1.0 + t));
}

float encode(float linear) {
    float x = clamp(linear, 0.0, 1.0);
    return x <= 0.0031308 ? 12.92 * x : 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}

vec3 pixelColour(ivec2 pixel) {
    ivec2 p = clamp(pixel, ivec2(0), uPixels - 1);
    vec3 xyz = texelFetch(uTraced, p, 0).xyz;
    vec4 live = texelFetch(uLive, p, 0);
    if (uLiveNits > 0.0 && live.w > 0.0) {
        xyz = mix(live.xyz / live.w * uLiveNits, xyz, uTracedShare);
    }
    xyz /= uWhite;
    vec3 rgb;
    for (int i = 0; i < 3; i++) {
        // Out-of-gamut colours have a negative channel: clamp before the curve.
        float linear = max(0.0, dot(uToRgb[i], xyz));
        rgb[i] = encode(uShoulder == 1 ? shoulder(linear) : linear);
    }
    return rgb;
}

void main() {
    vec2 at = (gl_FragCoord.xy - uRect.xy) / uRect.zw;
    if (any(lessThan(at, vec2(0.0))) || any(greaterThanEqual(at, vec2(1.0)))) {
        fragColor = vec4(0.03, 0.035, 0.045, 1.0);
        return;
    }
    // Bilinear between displayed colours, so a bright pixel does not bleed.
    vec2 texel = at * vec2(uPixels) - 0.5;
    ivec2 corner = ivec2(floor(texel));
    vec2 f = texel - vec2(corner);
    fragColor = vec4(mix(
        mix(pixelColour(corner), pixelColour(corner + ivec2(1, 0)), f.x),
        mix(pixelColour(corner + ivec2(0, 1)), pixelColour(corner + ivec2(1, 1)), f.x),
        f.y), 1.0);
}
