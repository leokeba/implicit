#version 300 es
precision highp float;

in vec4 vTally;
in vec4 vTallySquared;

// Atlas: channels (ΣwX, ΣwY, ΣwZ, Σw) and (Σ(wY)², -, -, -). Counters use
// only the first: (count, ΣwY, Σ(wY)², Σw).
layout(location = 0) out vec4 outTally;
layout(location = 1) out vec4 outTallySquared;

void main() {
    outTally = vTally;
    outTallySquared = vTallySquared;
}
