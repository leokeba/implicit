import { box } from 'implicit/shape';
import { analytic, camera, cameraReadout, cameraSensor, defineStudy, glslBody, measure, mirror, planeReadout, planeSensor, shapeBody, slice, spectral, sphereSource, thinSheet, whiteLed, type SpectralValue, type Vec3 } from 'implicit/study';

// Validation V26 (OPTICS-PLAN.md section 6): a thin sheet of coloured
// plastic. A small isotropic source hangs over a wide opal sheet that
// reflects blue and lets red through.
//
// - A slice over the sheet counts the light coming up through it: the top
//   glowing with M = ⟨R⟩ E_top (V19's quadrature), ⟨⟩ the mean over the light
//   by luminous flux.
// - A camera under it sees its underside directly (the photons' shadow
//   rays) and in a small, dim mirror (the irradiance grid): ⟨T⟩ E_top / π,
//   and ρm times that. The mirror sends back under 0.1 % of the sheet's light.
const SHEET_GLSL = `
float field(vec3 p) {
    return p.y;
}
`;

const SHEET_MM = 1;
const HALF_SIZE_MM = 600;
const SOURCE_HEIGHT_MM = 150;
const LIGHT = whiteLed(4000);
const REFLECTANCE = spectral([[460, 0.7], [560, 0.35], [640, 0.05]]);
const TRANSMITTANCE = spectral([[460, 0.05], [560, 0.35], [640, 0.8]]);

const SLICE_OVER_MM = 50;

const MIRROR_REFLECTANCE = 0.2;
const MIRROR_AT: Vec3 = [0, -300, 0];
const CAMERA_AT: Vec3 = [0, -150, -100];

/**
 * Illuminance at a point D from a plane glowing as a Lambertian surface of
 * exitance M(x, z) (lm/m², zero off the square), r mm from the point under
 * the source: (1/π) ∫∫ M sin ψ cos ψ dψ dφ, ρ = D tan ψ away on the plane.
 */
function diffuseIlluminance(rMm: number, depthMm: number, exitanceAt: (x: number, z: number) => number): number {
    const psiSteps = 200;
    const phiSteps = 32;
    let total = 0;
    for (let i = 0; i < psiSteps; i++) {
        const psi = ((i + 0.5) / psiSteps) * (Math.PI / 2);
        const rho = depthMm * Math.tan(psi);
        const weight = Math.sin(psi) * Math.cos(psi);
        let ring = 0;
        for (let j = 0; j < phiSteps; j++) {
            const phi = ((j + 0.5) / phiSteps) * 2 * Math.PI;
            ring += exitanceAt(rMm + rho * Math.cos(phi), rho * Math.sin(phi));
        }
        total += (ring / phiSteps) * 2 * Math.PI * weight;
    }
    return (total * (Math.PI / 2 / psiSteps)) / Math.PI;
}

export default defineStudy({
    title: 'Validation V26: coloured thin sheet',
    description: 'A small source over a wide opal sheet that reflects blue and lets red through. Checks the light it sends back up through a slice, and its underside seen by a camera directly and in a mirror, against means of its reflectance and transmittance over the light.',

    params: {
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 26, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const half = HALF_SIZE_MM;
        const top = SHEET_MM / 2;
        return {
            bodies: [
                glslBody({
                    id: 'sheet',
                    glsl: SHEET_GLSL,
                    shellMm: SHEET_MM,
                    boundsMm: { min: [-half, -SHEET_MM, -half], max: [half, SHEET_MM, half] },
                    material: thinSheet({ reflectance: REFLECTANCE, transmittance: TRANSMITTANCE, diffusion: 1 }),
                }),
                shapeBody({
                    id: 'mirror',
                    shape: box({ halfSize: [30, 0.5, 30] }),
                    boundsMm: { min: [-30, -0.5, -30], max: [30, 0.5, 30] },
                    material: mirror({ reflectance: MIRROR_REFLECTANCE }),
                    transform: { translateMm: MIRROR_AT },
                }),
            ],
            emitters: [sphereSource({ center: [0, top + SOURCE_HEIGHT_MM, 0], radiusMm: 0.2, spectrum: LIGHT, power: { luminousLm: 1000 } })],
            // Level, looking along +z: the underside above the horizon, the mirror below it.
            sensors: [
                camera({ position: CAMERA_AT, target: [0, CAMERA_AT[1], 0], fovDeg: 130, resolution: [160, 160] }),
                slice({ id: 'above', measure: 'irradiance', center: [0, SHEET_MM / 2 + SLICE_OVER_MM, 0], normal: [0, -1, 0], sizeMm: [40, 40], bins: [8, 8] }),
            ],
            trace: { maxBounces: 8, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ world, readout, emission }) {
        const phi = emission.luminousLm;
        const mean = (value: SpectralValue): number => analytic.luminousAverage(LIGHT, (nm) => analytic.spectralAt(value, nm));
        const reflected = mean(REFLECTANCE);
        const transmitted = mean(TRANSMITTANCE);
        const h = SOURCE_HEIGHT_MM;
        /** Lux on the sheet's top, r mm from the point under the source. */
        const topLux = (rMm: number) => (phi * h * 1e-3) / (4 * Math.PI * ((h * h + rMm * rMm) * 1e-6) ** 1.5);
        const above = planeReadout(readout, 'above');
        const aboveLux = analytic.centreAverage(planeSensor(world, 'above'), (rMm) => diffuseIlluminance(rMm, SLICE_OVER_MM, (x, z) => (
            Math.max(Math.abs(x), Math.abs(z)) > HALF_SIZE_MM ? 0 : reflected * topLux(Math.hypot(x, z)))));

        const underside = -SHEET_MM / 2;
        const luminance = (rMm: number) => (transmitted * topLux(rMm)) / Math.PI;
        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const size = 4;
        /** `ceilingY`: the underside, or its image in the mirror; both level, so a ray's (x, z) there is the sheet's. */
        const seen = (label: string, point: Vec3, ceilingY: number, factor: number) => {
            const pixel = analytic.cameraPixel(sensor, [point[0], ceilingY, point[2]]);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - size / 2, Math.round(pixel[1]) - size / 2];
            let total = 0;
            for (let pu = 0; pu < size * 4; pu++) {
                for (let pv = 0; pv < size * 4; pv++) {
                    const ray = analytic.cameraRay(sensor, block[0] + (pu + 0.5) / 4, block[1] + (pv + 0.5) / 4);
                    const t = (ceilingY - sensor.position[1]) / ray[1];
                    total += luminance(Math.hypot(sensor.position[0] + ray[0] * t, sensor.position[2] + ray[2] * t));
                }
            }
            const measured = measure.cameraBlock(picture, block[0], block[1], size);
            return { label, expected: (factor * total) / (size * 4) ** 2, measured: measured.luminance, sigma: measured.luminanceSigma, unit: 'cd/m²' };
        };
        const mirrorTop = MIRROR_AT[1] + 0.5;
        return [
            { label: 'Slice over the sheet, centre', expected: aboveLux, measured: above.centreLux, sigma: above.centreLuxSigma, unit: 'lx' },
            seen('Underside', [0, 0, 0], underside, 1),
            // The ray meets the mirror near its centre on its way to the image.
            seen('Underside in the mirror', [0, 0, 200], 2 * mirrorTop - underside, MIRROR_REFLECTANCE),
        ];
    },
});
