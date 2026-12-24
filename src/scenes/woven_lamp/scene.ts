import { defineScene } from 'implicit/scene';
import { add, curve, endFade, glsl, mul, radial, uniform } from 'implicit/shape';

// A table lamp shade woven like a basket: bands run round the wall, passing
// over and under upright stakes, one row out of step with the next.
//
// The weave is a GLSL function (scene.glsl) used as a field. No distance
// bound can be computed through it, so the Shape tab and the light studies
// measure one on the GPU instead.
//
// Lit up in the Evening room light study.

const halfHeight = 1;

const radius = uniform({ default: 0.72, min: 0.5, max: 0.9, step: 0.01, label: 'Radius', section: 'Shape' });
const stakes = uniform({ default: 18, min: 6, max: 30, step: 2, label: 'Stakes', section: 'Weave', description: 'Uprights around the wall; an even number, so the weave closes.' });
const rows = uniform({ default: 13, min: 5, max: 24, step: 1, label: 'Rows', section: 'Weave' });
const weaveDepth = uniform({ default: 0.034, min: 0, max: 0.06, step: 0.002, label: 'Weave depth', section: 'Weave', description: 'How far the bands move in and out. Deeper weaves overhang more.' });

const profile = curve.y({ points: [[0, 0.84], [0.35, 1.06], [0.8, 0.82], [1, 0.72]], halfHeight });
const weave = glsl.field('basketWeave', { space: 'surface', halfHeight });

const shade = radial({
    radius: add(mul(radius, profile), mul(weave, weaveDepth, endFade({ halfHeight, length: 0.12 }))),
    halfHeight,
});

export default defineScene({
    title: 'Woven Lamp',
    shape: shade,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.1,
        modelScale: 70,
        layerHeight: 0.2,
    },
});
