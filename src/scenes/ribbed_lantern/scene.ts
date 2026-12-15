import { defineScene } from 'implicit/scene';
import { capsule, cylinder, intersect, repeatPolar, rotate, smoothSubtract, smoothUnion, sphere, torus, translate, twist, uniform } from 'implicit/shape';

// A shape program built from primitives and CSG: a barrel (a cylinder
// with its ends rounded off by a sphere), a waist carved in by a torus,
// then slanted ribs repeated around it, twisted into a spiral and
// filleted on, and a rim. Every
// layer stays one closed outline, so it prints in vase mode.

const halfHeight = 0.85;

const ribCount = uniform({ default: 7, min: 3, max: 12, step: 1, label: 'Ribs', section: 'Ribs' });
const ribSlant = uniform({ default: 18, min: -30, max: 30, step: 1, label: 'Rib slant', section: 'Ribs', description: 'Degrees each rib leans round the wall.' });
const ribTwist = uniform({ default: 25, min: -90, max: 90, step: 1, label: 'Rib twist', section: 'Ribs', description: 'Degrees the ribs turn per unit of height, spiralling them round the wall.' });
const fillet = uniform({ default: 0.06, min: 0.02, max: 0.2, step: 0.01, label: 'Fillet', section: 'Ribs', description: 'How wide the ribs blend into the wall.' });

// The barrel: straight walls, ends rounded in by the sphere.
const barrel = intersect(cylinder({ radius: 0.75, halfHeight }), sphere({ radius: 1.05 }));

// A broad torus pulls the waist in; carved first, so the ribs span it.
const waist = torus({ radius: 1.3, thickness: 0.58 });
const waisted = smoothSubtract({ blend: 0.05 }, barrel, waist);

// One rib on +x, leaning about the radial axis, then repeated round y and twisted.
const rib = translate(rotate(capsule({ radius: 0.07, halfHeight: 0.55 }), { x: ribSlant }), [0.78, 0, 0]);
const ribs = twist(repeatPolar(rib, { count: ribCount }), { rate: ribTwist });

const rim = translate(torus({ radius: 0.6, thickness: 0.06 }), [0, 0.79, 0]);
const lantern = smoothUnion({ blend: fillet }, waisted, ribs, rim);

export default defineScene({
    title: 'Ribbed Lantern',
    shape: lantern,

    slicer: {
        minY: -halfHeight,
        maxY: halfHeight,
        maxRadius: 1.1,
        modelScale: 40,
        layerHeight: 0.2,
    },
});
