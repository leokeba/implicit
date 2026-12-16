import { analytic, camera, cameraReadout, cameraSensor, defineStudy, farField, farFieldReadout, glslBody, measure, planeReadout, planeSensor, slice, sphereSource, thinSheet, whiteLed, type CameraSensorSpec, type Vec3 } from 'implicit/study';

// Validation V19 (OPTICS-PLAN.md section 6): a thin sheet. A small isotropic
// source hangs over a wide horizontal sheet that reflects a share R of the
// light hitting it diffusely, lets a share T through (straight on, or
// diffusely for the share d of it) and absorbs the rest.
//
// - Far field: above, the source's upper half plus R Φ_hit; below, the
//   light passing the sheet's edges plus T Φ_hit. Φ_hit = Φ Ω / 4π, Ω the
//   square's solid angle seen from the source (exact for a sphere source).
// - A slice D under the sheet: the straight part as from a source H + D
//   above it (the wall's thickness is crossed along its normal), plus the
//   diffuse part, the sheet's underside glowing with M = T d E_top, by
//   quadrature.
// - A camera under the sheet: the underside's luminance T d E_top / π.
const SHEET_GLSL = `
float field(vec3 p) {
    return p.y;
}
`;

const SHEET_MM = 1;
const HALF_SIZE_MM = 1000;
const SLICE_DEPTH_MM = 50;

/** The underside's mean luminance over a block of pixels, each sampled 4 × 4. */
function undersideBlockLuminance(sensor: CameraSensorSpec, block: [number, number], size: number, luminanceAt: (rMm: number) => number): number {
    const underside = -SHEET_MM / 2;
    let total = 0;
    let count = 0;
    for (let pu = 0; pu < size; pu++) {
        for (let pv = 0; pv < size; pv++) {
            for (let su = 0; su < 4; su++) {
                for (let sv = 0; sv < 4; sv++) {
                    const ray = analytic.cameraRay(sensor, block[0] + pu + (su + 0.5) / 4, block[1] + pv + (sv + 0.5) / 4);
                    const t = (underside - sensor.position[1]) / ray[1];
                    total += luminanceAt(Math.hypot(sensor.position[0] + ray[0] * t, sensor.position[2] + ray[2] * t));
                    count += 1;
                }
            }
        }
    }
    return total / count;
}

/**
 * Illuminance at a point D under a plane glowing as a Lambertian surface of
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
    title: 'Validation V19: thin sheet',
    description: 'A small source over a wide thin sheet that reflects diffusely, lets light through straight on or diffusely, and absorbs the rest. Checks the far field above and below, the illuminance on a slice under the sheet, and the sheet\'s glowing underside seen by a camera.',

    params: {
        sourceHeightMm: { default: 50, min: 10, max: 200, step: 1, unit: 'mm', label: 'Source over the sheet', section: 'Setup' },
        reflectance: { default: 0.3, min: 0, max: 1, step: 0.01, label: 'Reflectance', section: 'Setup' },
        transmittance: { default: 0.5, min: 0, max: 1, step: 0.01, label: 'Transmittance', section: 'Setup' },
        diffusion: { default: 0.6, min: 0, max: 1, step: 0.01, label: 'Diffusion', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 19, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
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
                    material: thinSheet({ reflectance: params.reflectance, transmittance: params.transmittance, diffusion: params.diffusion }),
                }),
            ],
            emitters: [sphereSource({ center: [0, top + params.sourceHeightMm, 0], radiusMm: 0.2, spectrum: whiteLed(4000), power: { luminousLm: 1000 } })],
            sensors: [
                slice({ id: 'below', measure: 'irradiance', center: [0, -top - SLICE_DEPTH_MM, 0], normal: [0, 1, 0], sizeMm: [40, 40], bins: [8, 8] }),
                camera({ position: [0, -200, -120], target: [0, -top, 30], fovDeg: 40, resolution: [160, 120] }),
                farField(),
            ],
            // Light the sheet sends back up meets nothing but the source.
            trace: { maxBounces: 4, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const phi = emission.luminousLm;
        const h = params.sourceHeightMm;
        const a = HALF_SIZE_MM;
        const hitShare = (4 * Math.asin((a * a) / (a * a + h * h))) / (4 * Math.PI);
        const hit = phi * hitShare;
        const far = farFieldReadout(readout);
        const below = measure.farFieldBand(far, 0, 90);
        const above = measure.farFieldBand(far, 90, 180);
        // Photons back on the source, or lost on the sheet's cut edges, could
        // have gone either way: their flux widens the error instead.
        const undecided = readout.events
            .filter((share) => share.key === 'emitter' || share.key === 'lost' || share.key === 'bounces')
            .reduce((total, share) => total + share.lumens, 0);

        // Illuminance on the sheet's top, lux, r mm from the point under the source.
        const topLux = (rMm: number) => (phi * h * 1e-3) / (4 * Math.PI * ((h * h + rMm * rMm) * 1e-6) ** 1.5);
        const diffuseShare = params.transmittance * params.diffusion;
        const exitance = (x: number, z: number) => (Math.abs(x) > a || Math.abs(z) > a ? 0 : diffuseShare * topLux(Math.hypot(x, z)));
        const straightDepth = (h + SLICE_DEPTH_MM) * 1e-3;
        const sliceSensor = planeSensor(world, 'below');
        const sliceLux = analytic.centreAverage(sliceSensor, (rMm) => {
            const r = rMm * 1e-3;
            const straight = (params.transmittance * (1 - params.diffusion) * phi * straightDepth) / (4 * Math.PI * (straightDepth ** 2 + r * r) ** 1.5);
            return straight + diffuseIlluminance(rMm, SLICE_DEPTH_MM, exitance);
        });
        const sliceReadout = planeReadout(readout, 'below');

        const sensor = cameraSensor(world);
        const picture = cameraReadout(readout);
        const size = 4;
        const underside = (label: string, point: Vec3) => {
            const pixel = analytic.cameraPixel(sensor, point);
            if (!pixel) {
                throw new Error(`${label}: the point lies outside the picture.`);
            }
            const block: [number, number] = [Math.round(pixel[0]) - size / 2, Math.round(pixel[1]) - size / 2];
            const measured = measure.cameraBlock(picture, block[0], block[1], size);
            return {
                label,
                expected: undersideBlockLuminance(sensor, block, size, (rMm) => (diffuseShare * topLux(rMm)) / Math.PI),
                measured: measured.luminance,
                sigma: measured.luminanceSigma,
                unit: 'cd/m²',
            };
        };

        return [
            { label: 'Far field above', expected: phi / 2 + params.reflectance * hit, measured: above.lumens, sigma: Math.hypot(above.lumensSigma, undecided), unit: 'lm' },
            { label: 'Far field below', expected: phi / 2 - hit + params.transmittance * hit, measured: below.lumens, sigma: Math.hypot(below.lumensSigma, undecided), unit: 'lm' },
            { label: 'Slice under the sheet, centre', expected: sliceLux, measured: sliceReadout.centreLux, sigma: sliceReadout.centreLuxSigma, unit: 'lx' },
            underside('Underside, under the source', [0, -SHEET_MM / 2, 0]),
            underside('Underside, 60 mm off', [60, -SHEET_MM / 2, 0]),
        ];
    },
});
