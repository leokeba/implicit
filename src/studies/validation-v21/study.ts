import { box, cylinder } from 'implicit/shape';
import { analytic, camera, cameraReadout, cameraSensor, defineStudy, glslBody, lambert, led, measure, mirror, shapeBody, thinSheet, type Vec3 } from 'implicit/study';

// Validation V21 (OPTICS-PLAN.md section 6): the irradiance grid. An LED die
// faces down onto a Lambertian floor, so nothing above it is lit; a camera
// level with a tilted mirror high above sees the floor only in the mirror,
// part of it through a clear thin sheet. Light tracing cannot connect a
// pinhole through either: the camera pass reads the floor's irradiance from
// the grid the photons fill.
//
// - The floor's irradiance is the die's alone (exact for a Lambertian disc of
//   radius a at height h, at a distance r off its axis):
//   E = M/2 (1 − (h² + r² − a²) / √((h² + r² + a²)² − 4 r² a²)), M = Φ / (π a²).
//   What the floor sends up and the mirror turns back runs far off the floor.
// - Its luminance in the mirror: ρ_m ρ E / π; through the sheet as well,
//   T ρ_m ρ E / π.
// - The grid gives each cell's mean irradiance; the points checked sit where
//   E varies slowly (the centre, and 30 mm off it at h = 250 mm), so that
//   mean differs from E at the point by under a tenth of a percent at the
//   centre and about half a percent off it.
const SHEET_GLSL = `
float field(vec3 p) {
    return p.x;
}
`;

const DIE_HEIGHT_MM = 250;
const DIE_RADIUS_MM = 0.5;
const FLOOR_RADIUS_MM = 150;
const MIRROR_AT: Vec3 = [-100, 400, 0];
const CAMERA_AT: Vec3 = [400, 400, 0];
const SHEET_X_MM = -20;
const SHEET_FROM_Z_MM = 6;
const OFF_CENTRE_MM = 30;

/**
 * The mirror's tilt about z (degrees, as transform.rotateDeg turns its +y
 * normal) so that the camera, looking along −x, sees the floor's centre.
 */
function mirrorTilt(): { degrees: number; normal: Vec3 } {
    // The normal halves the turn from the view (−x) to the mirror-to-centre direction.
    const down = [-MIRROR_AT[0], -MIRROR_AT[1]];
    const length = Math.hypot(down[0], down[1]);
    const nx = down[0] / length + 1;
    const ny = down[1] / length;
    const norm = Math.hypot(nx, ny);
    // rotateDeg z turns +y to (−sin θ, cos θ): the face pointing back at the view.
    const normal: Vec3 = [-nx / norm, -ny / norm, 0];
    return { degrees: (Math.atan2(-normal[0], normal[1]) * 180) / Math.PI, normal };
}

/** A point's mirror image in the plane through MIRROR_AT with this normal. */
function reflectPoint(point: Vec3, normal: Vec3): Vec3 {
    const d = (point[0] - MIRROR_AT[0]) * normal[0] + (point[1] - MIRROR_AT[1]) * normal[1] + (point[2] - MIRROR_AT[2]) * normal[2];
    return [point[0] - 2 * d * normal[0], point[1] - 2 * d * normal[1], point[2] - 2 * d * normal[2]];
}

export default defineStudy({
    title: 'Validation V21: irradiance grid',
    description: 'A Lambertian floor lit by an LED die, seen by a camera only in a mirror, part of it also through a clear sheet. Checks the floor\'s luminance there, which the camera pass reads from the photons\' irradiance grid, against ρ E / π.',

    params: {
        floorReflectance: { default: 0.5, min: 0.05, max: 1, step: 0.01, label: 'Floor reflectance', section: 'Setup' },
        mirrorReflectance: { default: 0.9, min: 0.05, max: 1, step: 0.01, label: 'Mirror reflectance', section: 'Setup' },
        sheetTransmittance: { default: 0.6, min: 0.05, max: 1, step: 0.01, label: 'Sheet transmittance', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 21, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const tilt = mirrorTilt();
        return {
            bodies: [
                shapeBody({
                    id: 'floor',
                    shape: cylinder({ radius: FLOOR_RADIUS_MM, halfHeight: 0.5 }),
                    boundsMm: { min: [-FLOOR_RADIUS_MM, -0.5, -FLOOR_RADIUS_MM], max: [FLOOR_RADIUS_MM, 0.5, FLOOR_RADIUS_MM] },
                    material: lambert({ reflectance: params.floorReflectance }),
                    transform: { translateMm: [0, -0.5, 0] },
                }),
                shapeBody({
                    id: 'mirror',
                    shape: box({ halfSize: [60, 0.5, 60] }),
                    boundsMm: { min: [-60, -0.5, -60], max: [60, 0.5, 60] },
                    material: mirror({ reflectance: params.mirrorReflectance }),
                    transform: { translateMm: MIRROR_AT, rotateDeg: [0, 0, tilt.degrees] },
                }),
                glslBody({
                    id: 'sheet',
                    glsl: SHEET_GLSL,
                    shellMm: 1,
                    boundsMm: { min: [-1, -100, -75], max: [1, 100, 75] },
                    material: thinSheet({ reflectance: 0, transmittance: params.sheetTransmittance, diffusion: 0 }),
                    transform: { translateMm: [SHEET_X_MM, MIRROR_AT[1], SHEET_FROM_Z_MM + 75] },
                }),
            ],
            emitters: [led.die({ center: [0, DIE_HEIGHT_MM, 0], normal: [0, -1, 0], diameterMm: 2 * DIE_RADIUS_MM, cct: 4000, power: { luminousLm: 1000 } })],
            sensors: [camera({ position: CAMERA_AT, target: MIRROR_AT, fovDeg: 30, resolution: [160, 120] })],
            trace: { maxBounces: 8, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const tilt = mirrorTilt();
        // Lux at r mm off the die's axis on the floor, lengths in metres.
        const irradiance = (rMm: number): number => {
            const [a, h, r] = [DIE_RADIUS_MM * 1e-3, DIE_HEIGHT_MM * 1e-3, rMm * 1e-3];
            const exitance = emission.luminousLm / (Math.PI * a * a);
            return (exitance / 2) * (1 - (h * h + r * r - a * a) / Math.sqrt((h * h + r * r + a * a) ** 2 - 4 * r * r * a * a));
        };
        const luminance = (rMm: number): number => (params.mirrorReflectance * params.floorReflectance * irradiance(rMm)) / Math.PI;
        const at = (label: string, floorPoint: Vec3, expected: number) => {
            const pixel = analytic.cameraPixel(sensor, reflectPoint(floorPoint, tilt.normal));
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - 1, Math.round(pixel[1]) - 1];
            const measured = measure.cameraBlock(picture, block[0], block[1], 2);
            return { label, expected, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        };
        return [
            at('Floor centre in the mirror', [0, 0, 0], luminance(0)),
            at('Floor in the mirror, through the sheet', [0, 0, OFF_CENTRE_MM], params.sheetTransmittance * luminance(OFF_CENTRE_MM)),
        ];
    },
});
