import { defineScene } from 'implicit/scene';
import { add, angle, cos, curve, height, height01, mul, pow, radial, sub, uniform } from 'implicit/shape';

// A pendant shade that opens like a flower: a narrow neck for the bulb
// holder, petals that swell towards the mouth and fine veins between them.
// It prints mouth down in vase mode and hangs as printed.
//
// Lit up in the Evening room light study.

const halfHeight = 1;

const size = uniform({ default: 1, min: 0.8, max: 1.15, step: 0.01, label: 'Width', section: 'Shape' });
const petalCount = uniform({ default: 8, min: 3, max: 14, step: 1, label: 'Petals', section: 'Petals' });
const petalDepth = uniform({ default: 0.13, min: 0, max: 0.2, step: 0.005, label: 'Petal depth', section: 'Petals', description: 'How far the petals stand out at the mouth; they fade towards the neck.' });
const petalTwist = uniform({ default: 0.7, min: -2, max: 2, step: 0.05, label: 'Petal twist', section: 'Petals', description: 'Radians of petal phase per unit of height: the flower turns as it opens.' });
const veinDepth = uniform({ default: 0.012, min: 0, max: 0.03, step: 0.001, label: 'Vein depth', section: 'Petals' });

// The outline, from the mouth up to the neck (25 mm in radius, for a bulb holder).
const profile = curve.y({ points: [[0, 1.08], [0.25, 0.93], [0.6, 0.62], [1, 0.42]], halfHeight });

// 1 at the mouth, 0 at the neck.
const openness = pow(sub(1, height01({ halfHeight })), 1.5);

const turn = add(mul(angle, petalCount), mul(height, petalTwist));
const petals = mul(petalDepth, cos(turn));
const veins = mul(veinDepth, cos(mul(turn, 5)));

const shade = radial({ radius: add(mul(size, profile), mul(openness, add(petals, veins))), halfHeight });

export default defineScene({
    title: 'Bloom Pendant',
    shape: shade,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.5,
        modelScale: 60,
        layerHeight: 0.2,
    },
});
