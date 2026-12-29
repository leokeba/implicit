import { defineScene } from 'implicit/scene';
import {
    arc, arcTube, bezierTube, box, boxFrame, capsule, circle, cone, cylinder, ellipse, elongate, extrude, flat, intersect, mirror, mirrorAcross,
    octahedron, offset, plane, polygon, pyramid, rect, regularPolygon, repeatGrid, repeatPolar, revolve, ring, rotate, roundCone, roundCylinder,
    roundIntersect, roundSubtract, roundUnion, scale, segment, shell, smoothIntersect, smoothSubtract, smoothUnion, sphere, star, subtract, torus,
    translate, trapezoid, union,
} from 'implicit/shape';

// Every primitive and operator of implicit/shape, side by side: a
// reference to read and a scene to click through in the Shape tab (each
// step selects; steps only moved by translate show handles). Not meant
// for printing. (twist is in ribbed_lantern: its bound grows with the
// distance from the axis, so it belongs on a vase, not off to the side.)

// Top row: primitives, each at the origin of its own frame.
const ball = sphere({ radius: 0.17 });
const block = box({ halfSize: [0.15, 0.15, 0.15], rounding: 0.03 });
const hoop = torus({ radius: 0.15, thickness: 0.04 });
const tip = cone({ halfHeight: 0.17, bottomRadius: 0.17, topRadius: 0.05 });
const pill = capsule({ radius: 0.07, halfHeight: 0.2 });
const post = cylinder({ radius: 0.12, halfHeight: 0.17 });
const puck = roundCylinder({ radius: 0.17, halfHeight: 0.08, rounding: 0.04 });

const primitives = union(
    translate(ball, [-1.2, 0.45, 0]),
    translate(block, [-0.8, 0.45, 0]),
    translate(hoop, [-0.4, 0.45, 0]),
    translate(tip, [0, 0.45, 0]),
    translate(pill, [0.4, 0.45, 0]),
    translate(post, [0.8, 0.45, 0]),
    translate(puck, [1.2, 0.45, 0]),
);

// Middle row: boolean operators on the same two operands, each result moved into place.
const left = translate(block, [-0.08, 0, 0]);
const right = translate(ball, [0.08, 0, 0]);
const joined = translate(union(left, right), [-1.2, 0, 0]);
const filleted = translate(smoothUnion({ blend: 0.05 }, left, right), [-0.8, 0, 0]);
const carved = translate(subtract(left, right), [-0.4, 0, 0]);
const rounded = smoothSubtract({ blend: 0.04 }, left, right);
const shared = translate(intersect(left, right), [0.4, 0, 0]);
const softShared = translate(smoothIntersect({ blend: 0.04 }, left, right), [0.8, 0, 0]);
// A shell is a skin both sides of the surface: cut it open to see inside.
const hollow = translate(subtract(shell(ball, { thickness: 0.015 }), translate(block, [0.1, 0.1, -0.1])), [1.2, 0, 0]);

// Bottom row: frame operators.
const tilted = translate(rotate(pill, { x: 30, z: 45 }), [-0.8, -0.45, 0]);
const grown = translate(scale(tip, 1.4), [-0.3, -0.45, 0]);
const twins = translate(mirror(translate(ball, [0.12, 0.08, 0]), 'x'), [0.3, -0.45, 0]);
const crown = translate(repeatPolar(translate(rotate(tip, { z: -30 }), [0.15, 0, 0]), { count: 6 }), [0.9, -0.45, 0]);

// Last row: the round booleans (circular fillets), then a scale per axis.
const roundJoined = translate(roundUnion({ radius: 0.05 }, left, right), [-1.2, -0.82, 0]);
const roundCarved = translate(roundSubtract({ radius: 0.04 }, left, right), [-0.8, -0.82, 0]);
const roundShared = translate(roundIntersect({ radius: 0.04 }, left, right), [-0.4, -0.82, 0]);
const squashed = translate(scale(ball, [1.4, 0.7, 1]), [0.4, -0.82, 0]);

// An offset moves the surface out and rounds the edges; elongate draws the halves apart, here a ring into a chain link.
const swollen = translate(offset(tip, { distance: 0.03 }), [0.03, -0.95, 0]);
const link = translate(elongate(rotate(hoop, { x: 90 }), { x: 0.1 }), [-1.32, -0.45, 0]);

// Sections given a third dimension: extruded, and turned around the y axis
// (there x is the distance from the axis, so the outline is the profile).
const arrow = polygon({ points: [[0.17, 0], [0, 0.17], [0, 0.07], [-0.16, 0.07], [-0.16, -0.07], [0, -0.07], [0, -0.17]] });
const sign = translate(extrude(arrow, { halfHeight: 0.05 }), [0.9, -0.82, 0]);
const rim = rect({ halfSize: [0.17, 0.04], rounding: 0.02 });
const plate = translate(extrude(rim, { halfHeight: 0.12 }), [1.3, -0.82, 0]);
const profile = polygon({ points: [[0, -0.15], [0.12, -0.15], [0.05, -0.09], [0.05, 0.02], [0.17, 0.15], [0, 0.08]] });
const goblet = translate(revolve(profile), [1.45, -0.45, 0]);

// 2D sections side by side in one plane, given depth once and stood up to face the front.
const sections = flat.union(
    flat.translate(circle({ radius: 0.15 }), [-1.2, 0]),
    flat.translate(ellipse({ halfSize: [0.17, 0.09] }), [-0.8, 0]),
    flat.translate(regularPolygon({ sides: 6, radius: 0.16 }), [-0.4, 0]),
    star({ points: 5, radius: 0.17, innerRadius: 0.08 }),
    flat.translate(ring({ radius: 0.12, thickness: 0.03 }), [0.4, 0]),
    flat.translate(arc({ radius: 0.12, thickness: 0.03, angle: 200 }), [0.8, 0]),
    flat.translate(trapezoid({ halfHeight: 0.12, bottomHalfWidth: 0.17, topHalfWidth: 0.08 }), [1.2, 0]),
);
const signs = translate(rotate(extrude(sections, { halfHeight: 0.04 }), { x: -90 }), [0, 0.88, 0]);

// The operations on sections: a nut, a lens, a star's outline, a rounded star, a turned plate.
const spark = star({ points: 5, radius: 0.15, innerRadius: 0.07 });
const plates = flat.union(
    flat.translate(flat.subtract(regularPolygon({ sides: 6, radius: 0.17 }), circle({ radius: 0.08 })), [-1.2, 0]),
    flat.translate(flat.intersect(flat.translate(circle({ radius: 0.17 }), [-0.07, 0]), flat.translate(circle({ radius: 0.17 }), [0.07, 0])), [-0.8, 0]),
    flat.translate(flat.shell(spark, { thickness: 0.012 }), [-0.4, 0]),
    flat.offset(spark, { distance: 0.03 }),
    flat.translate(flat.rotate(rect({ halfSize: [0.16, 0.06] }), { angle: 30 }), [0.4, 0]),
);
const cutouts = translate(rotate(extrude(plates, { halfHeight: 0.04 }), { x: -90 }), [0, 1.3, 0]);
// An ellipse turned around the axis is an exact spheroid.
const egg = translate(revolve(ellipse({ halfSize: [0.11, 0.17] })), [0.8, 1.3, 0]);

// Under the rest: a rod between two points, tubes along an arc and a Bézier curve, and a ball cut by a plane.
const rod = segment({ from: [-1.35, -1.45, 0.1], to: [-1, -1.25, -0.1], radius: 0.05 });
const handle = translate(rotate(arcTube({ radius: 0.17, thickness: 0.035, angle: 180 }), { x: 90, z: 90 }), [-0.45, -1.42, 0]);
const spout = bezierTube({ from: [0.1, -1.47, 0], control: [0.35, -1, 0.1], to: [0.6, -1.4, 0], thickness: 0.04 });
const bowl = translate(intersect(ball, plane({ normal: [0.4, 1, 0.3], offset: 0.03 })), [1.1, -1.38, 0]);

// Lowest: a profile turned part of the way round, a rod mirrored across a slanted plane, and a block of copies.
const wedge = translate(revolve(profile, { angle: 230 }), [-1.1, -1.85, 0]);
const chevron = translate(mirrorAcross(segment({ from: [0.02, -0.08, 0], to: [0.25, 0.1, 0], radius: 0.04 }), { normal: [1, 0.4, 0], offset: 0 }), [-0.2, -1.85, 0]);
const crumb = box({ halfSize: [0.055, 0.055, 0.055], rounding: 0.015 });
const grid = translate(repeatGrid(crumb, { spacing: [0.19, 0.19, 0.19], count: [3, 2, 2] }), [0.9, -1.85, 0]);

// Down the right side: more solids.
const gem = translate(octahedron({ radius: 0.18 }), [1.7, 1.3, 0]);
const roof = translate(pyramid({ halfHeight: 0.13, halfWidth: 0.15 }), [1.7, 0.88, 0]);
const frame = translate(boxFrame({ halfSize: [0.15, 0.15, 0.15], thickness: 0.015 }), [1.7, 0.45, 0]);
const limb = roundCone({ from: [1.65, -0.08, 0], to: [1.78, 0.16, 0], fromRadius: 0.1, toRadius: 0.04 });

const everything = union(
    primitives, joined, filleted, carved, rounded, shared, softShared, hollow, tilted, grown, twins, crown,
    roundJoined, roundCarved, roundShared, squashed, swollen, link, sign, plate, goblet, signs, cutouts, egg, rod, handle, spout, bowl, wedge, chevron, grid,
    gem, roof, frame, limb,
);
const gallery = translate(everything, [0, 0.3, 0]);

export default defineScene({
    title: 'Shape Gallery',
    shape: gallery,
    // The box the viewport draws, around every row.
    slicer: { minY: -1.8, maxY: 1.85, maxRadius: 2 },
});
