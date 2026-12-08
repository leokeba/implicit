#version 300 es
precision highp float;

// Never runs: the point sampler draws with RASTERIZER_DISCARD and reads its
// results from transform feedback. A program still needs a fragment stage.
out vec4 fragColor;

void main() {
    fragColor = vec4(0.0);
}
