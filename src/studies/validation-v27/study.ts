import { box, sphere } from 'implicit/shape';
import { absorber, analytic, camera, cameraReadout, cameraSensor, defineStudy, lambert, led, measure, mirror, room, shapeBody, type Vec3 } from 'implicit/study';

// Validation V27 (OPTICS-PLAN.md section 6): a small curved body in a wide
// room keeps a fine irradiance grid. A Lambertian ball of 40 mm radius under
// an LED die hangs in a black 4 × 3.5 m room; a camera sees it only in a
// tilted mirror above the die (V21's layout: the die lights nothing above
// it), so its luminance is read from the grid of the ball's own box. One
// grid over the room would have cells as large as the ball.
//
// - A small Lambertian die facing down lights a point at a distance d with
//   E = Φ cos α cos β / (π d²), α from the die's axis, β from the ball's
//   normal; its luminance in the mirror is ρ_m ρ E / π.
// - Both points checked have a normal well inside the +y bin (45° ends it),
//   the second 25° off the top towards the mirror. Over the blocks of pixels
//   averaged there the luminance is even to about 0.2 %. What the ball gets
//   back from the mirror is under 0.1 %, left out.
const BALL_RADIUS_MM = 40;
const DIE_HEIGHT_MM = 200;
const DIE_DIAMETER_MM = 1;
const MIRROR_AT: Vec3 = [-100, 400, 0];
const CAMERA_AT: Vec3 = [400, 400, 0];
const TILTED_POINT_DEG = 25;
const BLOCK_PIXELS = 6;

/** The mirror's face normal and its tilt about z, so that the camera, looking along −x, sees the ball's centre. */
function mirrorTilt(): { degrees: number; normal: Vec3 } {
    const length = Math.hypot(MIRROR_AT[0], MIRROR_AT[1]);
    const nx = -MIRROR_AT[0] / length + 1;
    const ny = -MIRROR_AT[1] / length;
    const norm = Math.hypot(nx, ny);
    // rotateDeg z turns +y to (−sin θ, cos θ).
    return { degrees: (Math.atan2(-nx / norm, ny / norm) * 180) / Math.PI, normal: [nx / norm, ny / norm, 0] };
}

/** A point's mirror image in the plane of the mirror's face. */
function reflectPoint(point: Vec3, normal: Vec3): Vec3 {
    const d = (point[0] - MIRROR_AT[0]) * normal[0] + (point[1] - MIRROR_AT[1]) * normal[1];
    return [point[0] - 2 * d * normal[0], point[1] - 2 * d * normal[1], point[2]];
}

export default defineStudy({
    title: 'Validation V27: a small body in a wide room',
    description: 'A Lambertian ball lit by an LED die in a black room, seen by a camera only in a mirror. Checks its luminance at the top and off it, read from the irradiance grid of the ball\'s own box, against ρ E / π.',

    params: {
        reflectance: { default: 0.3, min: 0.05, max: 1, step: 0.01, label: 'Ball reflectance', section: 'Setup' },
        mirrorReflectance: { default: 0.9, min: 0.05, max: 1, step: 0.01, label: 'Mirror reflectance', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 27, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const tilt = mirrorTilt();
        const r = BALL_RADIUS_MM;
        const black = absorber();
        return {
            bodies: [
                shapeBody({
                    id: 'ball',
                    shape: sphere({ radius: r }),
                    boundsMm: { min: [-r, -r, -r], max: [r, r, r] },
                    material: lambert({ reflectance: params.reflectance }),
                }),
                shapeBody({
                    id: 'mirror',
                    shape: box({ halfSize: [60, 0.5, 60] }),
                    boundsMm: { min: [-60, -0.5, -60], max: [60, 0.5, 60] },
                    material: mirror({ reflectance: params.mirrorReflectance }),
                    // Its face, not its middle, passes through MIRROR_AT: half a
                    // millimetre would move the tilted point's reading by over 1 %.
                    transform: { translateMm: MIRROR_AT.map((value, axis) => value - 0.5 * tilt.normal[axis]) as Vec3, rotateDeg: [0, 0, tilt.degrees] },
                }),
                room({ sizeMm: [4000, 2700, 3500], floorMm: [0, -1300, 0], floor: black, walls: black, ceiling: black }),
            ],
            emitters: [led.die({ center: [0, DIE_HEIGHT_MM, 0], normal: [0, -1, 0], diameterMm: DIE_DIAMETER_MM, cct: 4000, power: { luminousLm: 1000 } })],
            sensors: [camera({ position: CAMERA_AT, target: MIRROR_AT, fovDeg: 10, resolution: [160, 120] })],
            trace: { maxBounces: 8, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const { normal } = mirrorTilt();
        const at = (label: string, tiltDeg: number) => {
            const tilt = (tiltDeg * Math.PI) / 180;
            const surface: Vec3 = [-Math.sin(tilt), Math.cos(tilt), 0];
            const point: Vec3 = [BALL_RADIUS_MM * surface[0], BALL_RADIUS_MM * surface[1], 0];
            const drop = DIE_HEIGHT_MM - point[1];
            const distance = Math.hypot(point[0], drop);
            const cosDie = drop / distance;
            const cosBall = (-point[0] * surface[0] + drop * surface[1]) / distance;
            const illuminance = (emission.luminousLm * cosDie * cosBall) / (Math.PI * (distance * 1e-3) ** 2);
            const pixel = analytic.cameraPixel(sensor, reflectPoint(point, normal));
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const corner = pixel.map((value) => Math.round(value - BLOCK_PIXELS / 2));
            const measured = measure.cameraBlock(picture, corner[0], corner[1], BLOCK_PIXELS);
            return { label, expected: (params.mirrorReflectance * params.reflectance * illuminance) / Math.PI, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        };
        return [
            at('Top of the ball', 0),
            at(`${TILTED_POINT_DEG}° off the top`, TILTED_POINT_DEG),
        ];
    },
});
