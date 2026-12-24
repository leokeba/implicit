import { defineScene } from 'implicit/scene';
import { add, angle, cos, curve, endFade, height, mul, radial, uniform } from 'implicit/shape';

// A drop with soft flutes spiralling up to its tip. Sliced, it is a small
// ornament in vase mode; read as a solid, it is a piece of glass whose
// flutes gather the light into bright threads (the Glass drop light study).

const halfHeight = 1;

const fluteCount = uniform({ default: 7, min: 3, max: 16, step: 1, label: 'Flutes', section: 'Flutes' });
const fluteDepth = uniform({ default: 0.045, min: 0, max: 0.1, step: 0.005, label: 'Flute depth', section: 'Flutes' });
const fluteTwist = uniform({ default: 2.5, min: -8, max: 8, step: 0.25, label: 'Flute twist', section: 'Flutes', description: 'Radians of flute phase per unit of height.' });

const profile = curve.y({ points: [[0, 0.46], [0.3, 0.76], [0.65, 0.46], [1, 0.14]], halfHeight });
const flutes = mul(fluteDepth, cos(add(mul(angle, fluteCount), mul(height, fluteTwist))), endFade({ halfHeight, length: 0.8 }));

const drop = radial({ radius: add(profile, flutes), halfHeight });

export default defineScene({
    title: 'Fluted Drop',
    shape: drop,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1,
        modelScale: 35,
        layerHeight: 0.16,
    },
});
