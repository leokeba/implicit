import { defineScene } from 'implicit/scene';
import { abs, add, endFade, mul, noise, radial, sub, uniform } from 'implicit/shape';

// Ridged noise that tiles exactly, around and up.
//
// - `around: 12` closes the texture around the axis.
// - `period: [0, 2, 0]` tiles it along the height: the noise is sampled at
//   y · scale, which runs over 4 noise units here (±1 · 2), so a period of
//   2 repeats the band exactly twice. Periods must be whole numbers.
// - `rotation` is a plain uniform: dragging Morph reshapes the ridges
//   smoothly while keeping both tilings (and it could be animated).
// - 1 − |noise| turns the noise's zero crossings into sharp ridges.

const halfHeight = 1;

const radius = uniform({ default: 0.7, min: 0.45, max: 0.9, step: 0.01, label: 'Radius', section: 'Shape' });
const depth = uniform({ default: 0.04, min: 0, max: 0.1, step: 0.005, label: 'Ridge depth', section: 'Texture' });
const morph = uniform({ default: 0, min: -180, max: 180, step: 1, label: 'Morph', section: 'Texture', description: 'Turns every noise gradient by this many degrees: the ridges change shape, the tiling stays.' });

const ridges = sub(1, abs(noise.simplex({ around: 12, scale: 2, period: [0, 2, 0], rotation: morph })));

const tumbler = radial({ radius: add(radius, mul(ridges, depth, endFade({ halfHeight, length: 0.12 }))), halfHeight });

export default defineScene({
    title: 'Knurled Tumbler',
    shape: tumbler,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.05,
        modelScale: 45,
        layerHeight: 0.2,
    },
});
