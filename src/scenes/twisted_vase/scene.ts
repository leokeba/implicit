import { defineScene } from 'implicit/scene';
import { add, angle, curve, endFade, height, mul, radial, sin, uniform } from 'implicit/shape';

// A shape program (SHAPE-AUTHORING-PLAN.md): every step below compiles to
// GLSL, so this scene has no scene.glsl. Edit a number and the viewport
// updates without recompiling; change the steps and it recompiles once.

const halfHeight = 1;

const radius = uniform({ default: 0.7, min: 0.4, max: 1, step: 0.01, label: 'Radius', section: 'Shape' });
const ribDepth = uniform({ default: 0.035, min: 0, max: 0.08, step: 0.005, label: 'Rib depth', section: 'Ribs', description: 'How far the spiral ribs stand out from the wall.' });
const ribTwist = uniform({ default: 5, min: -12, max: 12, step: 0.5, label: 'Rib twist', section: 'Ribs', description: 'Radians the ribs turn per unit of height.' });

// Radius along the height, as a multiple of Radius.
const profile = curve.y({ points: [[0, 0.75], [0.35, 1.15], [0.8, 0.85], [1, 0.95]], halfHeight });

// Twelve ribs spiralling up the wall, eased out near the rim and the foot.
const ribs = mul(ribDepth, sin(add(mul(angle, 12), mul(height, ribTwist))), endFade({ halfHeight, length: 0.15 }));

const vase = radial({ radius: add(mul(radius, profile), ribs), halfHeight });

export default defineScene({
    title: 'Twisted Vase',
    shape: vase,

    fields: {
        ribs: { fn: ribs, min: -0.08, max: 0.08, label: 'Ribs', description: 'The rib offset, for postprocess scripts.' },
    },

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1,
        modelScale: 40,
        layerHeight: 0.2,
    },
});
