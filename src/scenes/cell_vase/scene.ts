import { defineScene } from 'implicit/scene';
import { add, curve, endFade, glsl, mul, radial, smoothstep, sub, uniform } from 'implicit/shape';

// Raised cell borders over a vase: a pattern written in GLSL, used as a field.
//
// - `glsl.field('cellEdges', { space: 'surface', halfHeight })` calls the
//   function of that name in this folder's scene.glsl with the surface
//   coordinates (turn, height), so the pattern closes around the axis.
// - Everything around it stays a shape program: the sliders, the Shape tab
//   and its handles work as usual.
// - A glsl.field has no analytic distance bound, so the Shape tab measures
//   one and marches by it: an example of the fallback.

const halfHeight = 1;

const radius = uniform({ default: 0.6, min: 0.4, max: 0.85, step: 0.01, label: 'Radius', section: 'Shape' });
const ribHeight = uniform({ default: 0.035, min: 0, max: 0.08, step: 0.005, label: 'Border height', section: 'Cells' });
const ribWidth = uniform({ default: 0.18, min: 0.05, max: 0.4, step: 0.01, label: 'Border width', section: 'Cells', description: 'How far from a border, in cell units, the rib fades out.' });

const profile = curve.y({ points: [[0, 0.78], [0.5, 1.1], [1, 0.95]], halfHeight });

const edges = glsl.field('cellEdges', { space: 'surface', halfHeight });
const borders = sub(1, smoothstep(0, ribWidth, edges));

const vase = radial({
    radius: add(mul(radius, profile), mul(borders, ribHeight, endFade({ halfHeight, length: 0.1 }))),
    halfHeight,
});

export default defineScene({
    title: 'Cell Vase',
    shape: vase,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.1,
        modelScale: 40,
        layerHeight: 0.2,
    },
});
