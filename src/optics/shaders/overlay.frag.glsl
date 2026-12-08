#version 300 es
precision highp float;

in vec2 vUv;

uniform sampler2D uMap;
uniform int uMode;      // 0 textured map, 1 flat colour, 2 round glow point
uniform vec4 uColor;

out vec4 fragColor;

void main() {
    if (uMode == 0) {
        vec4 texel = texture(uMap, vUv);
        fragColor = vec4(texel.rgb * uColor.a, uColor.a);
        return;
    }
    if (uMode == 2) {
        vec2 q = gl_PointCoord * 2.0 - 1.0;
        float falloff = clamp(1.0 - dot(q, q), 0.0, 1.0);
        float alpha = uColor.a * falloff * falloff;
        fragColor = vec4(uColor.rgb * alpha, alpha);
        return;
    }
    fragColor = vec4(uColor.rgb * uColor.a, uColor.a);
}
