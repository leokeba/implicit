import { box, cylinder } from 'implicit/shape';
import { analytic, camera, cameraReadout, cameraSensor, defineStudy, glslBody, lambert, led, measure, mirror, regions, shapeBody, spectral, sphereSource, thinSheet, whiteLed, type SpectralValue, type Vec3 } from 'implicit/study';

// Validation V25 (OPTICS-PLAN.md section 6): colour through the camera pass.
// V21's floor, seen only in a tilted mirror, with three colours that each
// meet the light once:
//
// - the floor's near part is painted: its luminance in the grey mirror is
//   ρm ⟨ρ(λ)⟩ E / π, ⟨⟩ the mean over the light by luminous flux;
// - the rest is grey, seen through a tinted clear sheet as well:
//   ⟨T(λ)⟩ ρm ρ E / π;
// - a small source beside the mirror, seen in a second, golden one, straight
//   from the camera's rays: ⟨ρg(λ)⟩ Φ / (4π² R²).
//
// E is the floor's irradiance from the die (V21); the small source adds a
// ten-thousandth of it.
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
/** Where the floor's paint ends (z, mm), several grid cells from both points checked. */
const PAINT_TO_Z_MM = 15;

const LIGHT = whiteLed(4000);
const PAINT = spectral([[450, 0.05], [560, 0.3], [620, 0.8]]);
const TINT = spectral([[470, 0.8], [550, 0.5], [620, 0.1]]);
const GOLD = spectral([[450, 0.35], [500, 0.5], [550, 0.8], [650, 0.95]]);

// The golden mirror faces the camera squarely beside the tilted one; the
// source hangs between them, off the line of sight to its own image.
const GOLD_AT: Vec3 = [-100, 400, -95];
const GOLD_HALF_MM = 30;
const BEAD_RADIUS_MM = 8;
const BEAD_AT: Vec3 = [60, 400, -110];
const BEAD_LM = 1;
const DIE_LM = 1000;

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
    title: 'Validation V25: colour in the camera pass',
    description: 'A painted floor in a mirror, a grey one through a tinted sheet, and a source in a golden mirror. Checks the luminance of each against the mean of its reflectance or transmittance over the light.',

    params: {
        floorReflectance: { default: 0.5, min: 0.05, max: 1, step: 0.01, label: 'Floor reflectance', section: 'Setup' },
        mirrorReflectance: { default: 0.9, min: 0.05, max: 1, step: 0.01, label: 'Mirror reflectance', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 25, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const tilt = mirrorTilt();
        return {
            bodies: [
                shapeBody({
                    id: 'floor',
                    shape: cylinder({ radius: FLOOR_RADIUS_MM, halfHeight: 0.5 }),
                    boundsMm: { min: [-FLOOR_RADIUS_MM, -0.5, -FLOOR_RADIUS_MM], max: [FLOOR_RADIUS_MM, 0.5, FLOOR_RADIUS_MM] },
                    material: regions({
                        glsl: 'int region(vec3 p) { return p.z < uPaintTo ? 1 : 0; }',
                        uniforms: { uPaintTo: PAINT_TO_Z_MM },
                        materials: [lambert({ reflectance: params.floorReflectance }), lambert({ reflectance: PAINT })],
                    }),
                    transform: { translateMm: [0, -0.5, 0] },
                }),
                shapeBody({
                    id: 'mirror',
                    shape: box({ halfSize: [60, 0.5, 60] }),
                    boundsMm: { min: [-60, -0.5, -60], max: [60, 0.5, 60] },
                    material: mirror({ reflectance: params.mirrorReflectance }),
                    transform: { translateMm: MIRROR_AT, rotateDeg: [0, 0, tilt.degrees] },
                }),
                shapeBody({
                    id: 'gold',
                    shape: box({ halfSize: [0.5, GOLD_HALF_MM, GOLD_HALF_MM] }),
                    boundsMm: { min: [-0.5, -GOLD_HALF_MM, -GOLD_HALF_MM], max: [0.5, GOLD_HALF_MM, GOLD_HALF_MM] },
                    material: mirror({ reflectance: GOLD }),
                    transform: { translateMm: GOLD_AT },
                }),
                glslBody({
                    id: 'sheet',
                    glsl: SHEET_GLSL,
                    shellMm: 1,
                    boundsMm: { min: [-1, -100, -75], max: [1, 100, 75] },
                    material: thinSheet({ reflectance: 0, transmittance: TINT, diffusion: 0 }),
                    transform: { translateMm: [SHEET_X_MM, MIRROR_AT[1], SHEET_FROM_Z_MM + 75] },
                }),
            ],
            emitters: [sphereSource({ center: BEAD_AT, radiusMm: BEAD_RADIUS_MM, spectrum: LIGHT, power: { luminousLm: BEAD_LM } }), led.die({ center: [0, DIE_HEIGHT_MM, 0], normal: [0, -1, 0], diameterMm: 2 * DIE_RADIUS_MM, cct: 4000, power: { luminousLm: DIE_LM } })],
            sensors: [camera({ position: CAMERA_AT, target: MIRROR_AT, fovDeg: 30, resolution: [160, 120] })],
            trace: { maxBounces: 8, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout }) {
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const tilt = mirrorTilt();
        // Lux at r mm off the die's axis on the floor, lengths in metres.
        const irradiance = (rMm: number): number => {
            const [a, h, r] = [DIE_RADIUS_MM * 1e-3, DIE_HEIGHT_MM * 1e-3, rMm * 1e-3];
            const exitance = DIE_LM / (Math.PI * a * a);
            return (exitance / 2) * (1 - (h * h + r * r - a * a) / Math.sqrt((h * h + r * r + a * a) ** 2 - 4 * r * r * a * a));
        };
        const luminance = (rMm: number): number => (params.mirrorReflectance * irradiance(rMm)) / Math.PI;
        const mean = (value: SpectralValue): number => analytic.luminousAverage(LIGHT, (nm) => analytic.spectralAt(value, nm));
        const at = (label: string, image: Vec3, expected: number) => {
            const pixel = analytic.cameraPixel(sensor, image);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - 1, Math.round(pixel[1]) - 1];
            const measured = measure.cameraBlock(picture, block[0], block[1], 2);
            return { label, expected, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        };
        return [
            at('Painted floor in the mirror', reflectPoint([0, 0, 0], tilt.normal), mean(PAINT) * luminance(0)),
            at('Grey floor in the mirror, through the tinted sheet', reflectPoint([0, 0, OFF_CENTRE_MM], tilt.normal), mean(TINT) * params.floorReflectance * luminance(OFF_CENTRE_MM)),
            // Its image lies as far behind the golden mirror's front face.
            at('Source in the golden mirror', [2 * (GOLD_AT[0] + 0.5) - BEAD_AT[0], BEAD_AT[1], BEAD_AT[2]], (mean(GOLD) * BEAD_LM) / (4 * Math.PI ** 2 * (BEAD_RADIUS_MM * 1e-3) ** 2)),
        ];
    },
});
