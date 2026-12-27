import { defineScene } from 'implicit/scene';
import { box, cylinder, repeatLinear, repeatPolar, rotate, translate, uniform, union } from 'implicit/shape';

// Two slat roofs, one above the other, their slats almost but not quite the
// same distance apart. The sun shines through both, and where the gaps line
// up a wide bright band falls on the ground. As the sun moves, the upper
// roof's shadow slides over the lower one's, and the bands run many times
// faster than either. 1 scene unit is 1 m.
const lowerPitch = uniform({ default: 0.12, min: 0.06, max: 0.4, step: 0.001, label: 'Lower pitch', section: 'Slats', description: 'Metres between the lower roof\'s slats. The bands are lower × upper / (upper − lower) apart.' });
const upperPitch = uniform({ default: 0.13, min: 0.06, max: 0.4, step: 0.001, label: 'Upper pitch', section: 'Slats' });
const skew = uniform({ default: 2, min: -15, max: 15, step: 0.1, label: 'Skew', section: 'Slats', description: 'Degrees the upper roof is turned; it slants the bands.' });
const lowerHeight = uniform({ default: 2.8, min: 2.2, max: 3.2, step: 0.05, label: 'Lower roof', section: 'Heights' });
const upperHeight = uniform({ default: 3.9, min: 3.3, max: 4.4, step: 0.05, label: 'Upper roof', section: 'Heights', description: 'The wider the gap between the roofs, the faster the bands, and the softer.' });

const lowerSlat = box({ halfSize: [0.03, 0.015, 2.6] });
const upperSlat = box({ halfSize: [0.0325, 0.015, 2.6] });
const lowerRoof = translate(repeatLinear(lowerSlat, 'x', { spacing: lowerPitch, count: 41 }), [0, lowerHeight, 0]);
const upperRoof = translate(rotate(repeatLinear(upperSlat, 'x', { spacing: upperPitch, count: 38 }), { y: skew }), [0, upperHeight, 0]);
const beam = box({ halfSize: [2.6, 0.04, 0.03] });
const beams = union(
    translate(repeatLinear(beam, 'z', { spacing: 4.6, count: 2 }), [0, 2.74, 0]),
    translate(repeatLinear(beam, 'z', { spacing: 4.6, count: 2 }), [0, 3.84, 0]),
);
const posts = repeatPolar(translate(cylinder({ radius: 0.05, halfHeight: 1.95 }), [3.2, 1.95, 0]), { count: 4 });

export default defineScene({
    title: 'Sun Screens',
    shape: union(lowerRoof, upperRoof, beams, rotate(posts, { y: 45 })),
    slicer: { minY: 0, maxY: 4, maxRadius: 2.8, modelScale: 25 },
    site: {
        latitude: 51.4779,
        longitude: 0,
        timeZone: 'Europe/London',
        heightM: 4,
        bearingDeg: 0,
        date: '2026-06-21',
        time: '14:30',
    },
});
