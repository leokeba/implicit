// The weave of woven_lamp's glsl.field step, from -1 (behind a stake) to 1
// (in front of one). uv is (turn in [0, 1), height in [0, 1]).
float basketWeave(vec2 uv) {
    float row = uv.y * rows;
    float across = fract(row);
    // Each band bulges in its middle and meets the next one flat.
    float band = 4.0 * across * (1.0 - across);
    float evenStakes = 2.0 * floor(stakes * 0.5 + 0.5);
    return band * cos(3.14159265 * (uv.x * evenStakes + floor(row)));
}
