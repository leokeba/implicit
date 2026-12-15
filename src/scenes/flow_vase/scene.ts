import { defineScene, usePostprocess } from 'implicit/scene';
import { add, curve, endFade, height, mul, noise, radial, uniform } from 'implicit/shape';

// Noise wrapped around the axis, evolving as it rises.
//
// - `around` samples the noise by angle with a whole number of cells per
//   turn, so the texture closes on itself without a seam.
// - `rotation` turns the noise's gradients; driven by height, the pattern
//   flows continuously from the foot to the rim instead of just scrolling.
// - The texture also feeds a scene field, which the oscillating-normal
//   postprocess reads to make its fine surface wave deeper where the
//   noise is high: one field, used by the shape and by the toolpath.

const halfHeight = 1;

const radius = uniform({ default: 0.62, min: 0.4, max: 0.9, step: 0.01, label: 'Radius', section: 'Shape' });
const cells = uniform({ default: 7, min: 3, max: 16, step: 1, label: 'Cells around', section: 'Texture', description: 'Noise cells per turn. A whole number, so the texture closes without a seam.' });
const grain = uniform({ default: 1.6, min: 0.5, max: 4, step: 0.1, label: 'Grain', section: 'Texture', description: 'Noise frequency along the height (and through the wall).' });
const depth = uniform({ default: 0.06, min: 0, max: 0.15, step: 0.005, label: 'Depth', section: 'Texture', description: 'How far the texture moves the wall, either way.' });
const flow = uniform({ default: 140, min: -360, max: 360, step: 5, label: 'Flow', section: 'Texture', description: 'Degrees the noise gradients turn per unit of height: how fast the pattern evolves as it rises.' });

const profile = curve.y({ points: [[0, 0.8], [0.3, 1.1], [0.75, 0.88], [1, 1]], halfHeight });

const texture = noise.simplex({ around: cells, scale: grain, rotation: mul(height, flow) });

// Eased out over the last 0.2 at both ends, so the foot and the rim stay round.
const relief = mul(texture, depth, endFade({ halfHeight, length: 0.2 }));

const vase = radial({ radius: add(mul(radius, profile), relief), halfHeight });

export default defineScene({
    title: 'Flow Vase',
    shape: vase,

    fields: {
        // oscillating-normal reads a field named `noise`, in [0, 1].
        noise: { fn: add(mul(texture, 0.476), 0.5), min: 0, max: 1, label: 'Noise', description: 'The wall texture, 0 to 1, for the postprocess.' },
    },

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.2,
        modelScale: 40,
        layerHeight: 0.2,
    },

    postprocess: [
        usePostprocess('oscillating-normal', { amplitudeMm: 0.2, frequency: 40, sceneFieldInfluence: 1, sceneFieldDepth: 1 }),
    ],
});
