import { add, angle, cylinder, mul, radial, sin, twist } from 'implicit/shape';
import { camera, defineStudy, farField, lambert, led, mirror, room, shapeBody, srgb, thinSheet } from 'implicit/study';

// A pendant shade written as a shape program (implicit/shape) rather than
// GLSL: a ribbed body of revolution, twisted into a spiral and read as a
// printed wall of translucent plastic, with a mirror disc under its top
// sending an LED die's light down and out through the wall.
//
// Setting 'Room' hangs it in a living room (room()), seen from eye height:
// the light it throws on the floor and walls, and what the room returns to
// the shade. A closed room lets no light out, so it has no far field. Its
// surfaces are grey, or painted: an oak floor, sage walls and an off-white
// ceiling, whose colours the light carries from one to the next.
//
// The ribs and the twist stretch the field, so it is a bound on the distance
// rather than the distance itself. shapeBody() computes that bound from the
// shape at the current values (the Light panel's geometry line shows it),
// so the tracer steps safely without a declared lipschitz, and moving a
// slider uploads new values without recompiling.
export default defineStudy({
    title: 'Pendant shade',
    description: 'A ribbed, twisted translucent shade written with implicit/shape, a mirror disc under its top and an LED die facing down. Shows a study body built from a shape program, its distance bound computed from the shape. Setting: Room hangs it in a living room, seen from eye height.',

    params: {
        radiusMm: { default: 60, min: 20, max: 150, step: 1, unit: 'mm', label: 'Radius', section: 'Shade' },
        heightMm: { default: 120, min: 30, max: 300, step: 1, unit: 'mm', label: 'Height', section: 'Shade' },
        ribs: { default: 12, min: 0, max: 40, step: 1, label: 'Ribs', section: 'Shade' },
        ribDepthMm: { default: 4, min: 0, max: 15, step: 0.5, unit: 'mm', label: 'Rib depth', section: 'Shade' },
        twistDeg: { default: 0.6, min: -3, max: 3, step: 0.05, unit: '°/mm', label: 'Twist', section: 'Shade', description: 'Degrees the ribs turn per millimetre of height.' },
        wallMm: { default: 0.8, min: 0.2, max: 3, step: 0.05, unit: 'mm', label: 'Wall', section: 'Shade', description: 'The printed bead\'s width.' },
        wallReflectance: { default: 0.3, min: 0, max: 1, step: 0.01, label: 'Wall reflectance', section: 'Shade' },
        wallTransmittance: { default: 0.5, min: 0, max: 1, step: 0.01, label: 'Wall transmittance', section: 'Shade', description: 'With the reflectance at most 1; the rest is absorbed.' },
        wallDiffusion: { default: 0.9, min: 0, max: 1, step: 0.01, label: 'Wall diffusion', section: 'Shade', description: 'The share of the light through that leaves diffusely (0 clear, 1 opal).' },
        setting: { default: 0, options: ['Void', 'Room'], label: 'Setting', section: 'Shade', description: 'Alone, measured by its far field, or hung in a room and seen from eye height.' },
        hangMm: { default: 1900, min: 500, max: 2500, step: 10, unit: 'mm', label: 'Hanging height', section: 'Room', description: 'The shade\'s centre above the floor.' },
        finish: { default: 0, options: ['Grey', 'Painted'], label: 'Finish', section: 'Room', description: 'Grey at the reflectances below, or an oak floor, sage walls and an off-white ceiling.' },
        roomFloor: { default: 0.2, min: 0, max: 1, step: 0.01, label: 'Floor', section: 'Room' },
        roomWalls: { default: 0.5, min: 0, max: 1, step: 0.01, label: 'Walls', section: 'Room' },
        roomCeiling: { default: 0.7, min: 0, max: 1, step: 0.01, label: 'Ceiling', section: 'Room' },
        capReflectance: { default: 0.9, min: 0, max: 1, step: 0.01, label: 'Reflector', section: 'Shade', description: 'The mirror disc under the top.' },

        ledLumens: { default: 800, min: 1, max: 20000, step: 10, unit: 'lm', label: 'Luminous flux', section: 'LED' },
        ledCct: { default: 2700, min: 2200, max: 6500, step: 100, unit: 'K', label: 'CCT', section: 'LED' },
        ledDiameterMm: { default: 6, min: 0.5, max: 30, step: 0.5, unit: 'mm', label: 'Die Ø', section: 'LED' },

        maxBounces: { default: 32, min: 1, max: 128, step: 1, label: 'Max bounces', section: 'Trace' },
        photonBudgetM: { default: 50, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: {
        Opal: { wallDiffusion: 1 },
        Clear: { wallDiffusion: 0.2 },
        Smooth: { ribs: 0, twistDeg: 0 },
    },

    build({ params }) {
        const half = params.heightMm / 2;
        const outer = params.radiusMm + params.ribDepthMm + params.wallMm + 1;

        // The wall's radius rides on the ribs: a field over the angle round y.
        const ribbed = radial({
            radius: add(params.radiusMm, mul(params.ribDepthMm, sin(mul(angle, params.ribs)))),
            halfHeight: half,
        });
        const shade = twist(ribbed, { rate: params.twistDeg });

        // Under the top, inside the ribs' narrowest radius.
        const reflectorRadius = params.radiusMm - params.ribDepthMm - 1;
        const reflectorY = half - 4;

        const shadeBodies = [
            shapeBody({
                id: 'shade',
                shape: shade,
                shellMm: params.wallMm,
                // Short of ±half, so the flat ends of the radial are not wall: the shade is open.
                boundsMm: { min: [-outer, -half + 0.5, -outer], max: [outer, half - 0.5, outer] },
                material: thinSheet({ reflectance: params.wallReflectance, transmittance: params.wallTransmittance, diffusion: params.wallDiffusion }),
            }),
            shapeBody({
                id: 'reflector',
                shape: cylinder({ radius: reflectorRadius, halfHeight: 0.5 }),
                boundsMm: { min: [-reflectorRadius, -0.5, -reflectorRadius], max: [reflectorRadius, 0.5, reflectorRadius] },
                material: mirror({ reflectance: params.capReflectance }),
                transform: { translateMm: [0, reflectorY + 0.5, 0] },
            }),
        ];
        const emitters = [led.die({ center: [0, reflectorY - 2, 0], normal: [0, -1, 0], diameterMm: params.ledDiameterMm, cct: params.ledCct, power: { luminousLm: params.ledLumens } })];
        const trace = { maxBounces: params.maxBounces, photonBudget: params.photonBudgetM * 1e6, seed: params.seed };

        if (params.setting === 1) {
            // A 4 × 3.5 m living room, 2.7 m high, seen from a standing eye
            // 1.6 m above the floor, about 2 m from the shade towards a
            // corner, looking a little down: the shade near the top of the
            // picture, the floor under it near the bottom, two walls behind.
            const floorY = -params.hangMm;
            const eyeY = floorY + 1600;
            const painted = params.finish === 1;
            return {
                bodies: [
                    ...shadeBodies,
                    room({
                        sizeMm: [4000, 2700, 3500],
                        floorMm: [0, floorY, 0],
                        floor: lambert({ reflectance: painted ? srgb('#b5814f') : params.roomFloor }),
                        walls: lambert({ reflectance: painted ? srgb('#8fa58c') : params.roomWalls }),
                        ceiling: lambert({ reflectance: painted ? srgb('#f4efe6') : params.roomCeiling }),
                    }),
                ],
                emitters,
                sensors: [camera({ position: [1400, eyeY, 1500], target: [0, eyeY - 550, 0], fovDeg: 60, resolution: [480, 320] })],
                trace,
            };
        }

        return {
            bodies: shadeBodies,
            emitters,
            sensors: [
                camera({ position: [0, -0.6 * params.heightMm, 4 * outer], target: [0, -0.1 * params.heightMm, 0], fovDeg: 45, resolution: [240, 180] }),
                farField(),
            ],
            trace,
        };
    },
});
