import { defineScene } from 'implicit/scene';
import { clipY, curve, mul, polar, sweep, uniform } from 'implicit/shape';

// A star section carried up the axis: `sweep` with a `polar` section.
//
// - The section is a circle with harmonics: five lobes, plus a fifth of the
//   tenth harmonic to pinch the valleys.
// - Its radius is a curve over height, so the star swells and narrows.
// - `orbit` swings the section's centre round a small circle once over the
//   height, and `spin` turns the section with it: the lobes twist.
// - `sweep` is open at both ends; `clipY` caps it.
//
// The polar harmonics have no analytic distance bound yet, so the Shape tab
// shows a measured one: an example of the fallback.

const halfHeight = 1;

const radius = uniform({ default: 0.55, min: 0.3, max: 0.75, step: 0.01, label: 'Radius', section: 'Shape' });
const lobes = uniform({ default: 0.14, min: 0, max: 0.3, step: 0.01, label: 'Lobe depth', section: 'Shape', description: 'Amplitude of the five-fold harmonic, as a fraction of the radius.' });
const spin = uniform({ default: 0.6, min: -2, max: 2, step: 0.05, label: 'Twist', section: 'Sweep', description: 'Section turns per orbit turn.' });
const sway = uniform({ default: 0.05, min: 0, max: 0.15, step: 0.005, label: 'Sway', section: 'Sweep', description: 'Radius of the circle the section centre follows.' });

const swell = curve.y({ points: [[0, 0.85], [0.45, 1.12], [1, 0.9]], halfHeight });

const section = polar({ radius: mul(radius, swell), harmonics: [[5, lobes, 0], [10, 0.025, 0]] });

const star = clipY(sweep(section, { halfHeight, orbit: { radius: sway, turns: 1 }, spin }), { halfHeight });

export default defineScene({
    title: 'Swept Star',
    shape: star,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.1,
        modelScale: 40,
        layerHeight: 0.2,
    },
});
