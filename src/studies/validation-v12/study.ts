import { analytic, defineStudy, farField, farFieldReadout, glslBody, lambert, measure, planeReadout, planeSensor, slice, sphereSource, whiteLed, type PlaneSensorSpec } from 'implicit/study';

// Validation V12 (OPTICS-PLAN.md section 6): the wavefront tracer. A small
// isotropic sphere hangs over a Lambertian disc floor; three slices share
// one plane between them, and a far field catches what leaves. Each photon
// can register on the three slices on its way down, on them again on its way
// back up, and then on the far field, so a batch needs a second pass.
//
// - `down`, irradiance from above: the source alone, E = Φ d / (4π R³).
// - `up`, irradiance from below: the floor alone. The floor's radiance is
//   L(r') = ρ E_floor(r') / π with E_floor = Φ h / (4π (h² + r'²)^{3/2}), and
//   E_up = ∫ L cos α dΩ over the floor.
// - `fluence`, both ways: Φ / (4π R²) from the source plus ∫ L dΩ.
// - the far field: Φ/2 straight up plus ρ Φ Ω / 4π reflected (Ω the floor's
//   solid angle from the source) above, Φ (1/2 − Ω / 4π) below.
const FLOOR_GLSL = `
float field(vec3 p) {
    vec2 d = vec2(length(p.xz) - uRadiusMm, abs(p.y) - uHalfThicknessMm);
    return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}
`;

interface FloorSetup {
    luminousLm: number;
    reflectance: number;
    sourceHeightMm: number;
    sliceHeightMm: number;
    floorRadiusMm: number;
}

/**
 * The floor's contribution at distance r (mm) from the slice centre, by
 * quadrature over the directions below the point: α from straight down
 * (the floor point lies s tan α from the point's foot), φ around it.
 * Returns the irradiance on a plane facing down and the fluence rate, lx.
 */
function floorLight(setup: FloorSetup, rMm: number): { irradiance: number; fluence: number } {
    const h = setup.sourceHeightMm;
    const s = setup.sliceHeightMm;
    const alphaSteps = 1200;
    const phiSteps = 24;
    let irradiance = 0;
    let fluence = 0;
    for (let i = 0; i < alphaSteps; i++) {
        const alpha = ((i + 0.5) / alphaSteps) * (Math.PI / 2);
        const reach = s * Math.tan(alpha);
        // φ from 0 to π, doubled: the floor is symmetric about the line to its centre.
        let radiance = 0;
        for (let j = 0; j < phiSteps; j++) {
            const phi = ((j + 0.5) / phiSteps) * Math.PI;
            const radius = Math.sqrt(rMm * rMm + reach * reach + 2 * rMm * reach * Math.cos(phi));
            if (radius <= setup.floorRadiusMm) {
                const floorLux = (setup.luminousLm * h * 1e-3) / (4 * Math.PI * ((h * h + radius * radius) * 1e-6) ** 1.5);
                radiance += (setup.reflectance * floorLux) / Math.PI;
            }
        }
        const dAlphaDPhi = (Math.PI / 2 / alphaSteps) * (Math.PI / phiSteps) * 2;
        irradiance += radiance * Math.cos(alpha) * Math.sin(alpha) * dAlphaDPhi;
        fluence += radiance * Math.sin(alpha) * dAlphaDPhi;
    }
    return { irradiance, fluence };
}

/** Centre averages of the floor's contributions; the quadrature is slow enough to keep the last one. */
let cached: { key: string; irradiance: number; fluence: number } | null = null;

function floorCentre(setup: FloorSetup, sensor: PlaneSensorSpec): { irradiance: number; fluence: number } {
    const key = JSON.stringify([setup, sensor.sizeMm, sensor.bins]);
    if (cached?.key !== key) {
        const byRadius = new Map<number, { irradiance: number; fluence: number }>();
        const at = (rMm: number) => {
            const known = byRadius.get(rMm) ?? floorLight(setup, rMm);
            byRadius.set(rMm, known);
            return known;
        };
        cached = {
            key,
            irradiance: analytic.centreAverage(sensor, (rMm) => at(rMm).irradiance),
            fluence: analytic.centreAverage(sensor, (rMm) => at(rMm).fluence),
        };
    }
    return cached;
}

export default defineStudy({
    title: 'Validation V12: slices',
    description: 'A small isotropic sphere over a Lambertian disc floor, three slices between them and a far field around it all. Checks the light crossing the slices down (source), up (floor) and both ways (fluence), and the far field the same photons reach afterwards.',

    params: {
        sourceHeightMm: { default: 100, min: 20, max: 500, step: 1, unit: 'mm', label: 'Source height', section: 'Setup' },
        sliceHeightMm: { default: 50, min: 5, max: 400, step: 1, unit: 'mm', label: 'Slice height', section: 'Setup', description: 'Below the source.' },
        floorRadiusMm: { default: 400, min: 50, max: 2000, step: 10, unit: 'mm', label: 'Floor radius', section: 'Setup' },
        reflectance: { default: 0.6, min: 0, max: 1, step: 0.01, label: 'Floor reflectance', section: 'Setup' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 12, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const radius = params.floorRadiusMm;
        const at = (id: string, measure: 'irradiance' | 'fluence', normal: [number, number, number]) => slice({
            id,
            measure,
            center: [0, params.sliceHeightMm, 0],
            normal,
            sizeMm: [40, 40],
            bins: [20, 20],
        });
        return {
            bodies: [
                glslBody({
                    id: 'floor',
                    glsl: FLOOR_GLSL,
                    uniforms: { uRadiusMm: radius, uHalfThicknessMm: 0.5 },
                    boundsMm: { min: [-radius, -0.5, -radius], max: [radius, 0.5, radius] },
                    material: lambert({ reflectance: params.reflectance }),
                    transform: { translateMm: [0, -0.5, 0] },
                }),
            ],
            emitters: [sphereSource({
                center: [0, params.sourceHeightMm, 0],
                radiusMm: 0.5,
                spectrum: whiteLed(4000),
                power: { luminousLm: 1000 },
            })],
            sensors: [
                at('down', 'irradiance', [0, 1, 0]),
                at('up', 'irradiance', [0, -1, 0]),
                at('fluence', 'fluence', [0, 1, 0]),
                farField(),
            ],
            // One bounce: the flat floor cannot send light back to itself.
            trace: { maxBounces: 1, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, world, readout, emission }) {
        const phi = emission.luminousLm;
        const distance = params.sourceHeightMm - params.sliceHeightMm;
        const sensor = planeSensor(world, 'fluence');
        const floor = floorCentre({
            luminousLm: phi,
            reflectance: params.reflectance,
            sourceHeightMm: params.sourceHeightMm,
            sliceHeightMm: params.sliceHeightMm,
            floorRadiusMm: params.floorRadiusMm,
        }, sensor);
        const down = planeReadout(readout, 'down');
        const up = planeReadout(readout, 'up');
        const fluence = planeReadout(readout, 'fluence');

        const h = params.sourceHeightMm;
        const floorShare = (1 - h / Math.hypot(h, params.floorRadiusMm)) / 2;
        const far = farFieldReadout(readout);
        const below = measure.farFieldBand(far, 0, 90);
        const above = measure.farFieldBand(far, 90, 180);
        const back = readout.events.find((share) => share.key === 'emitter');
        const backLm = back?.lumens ?? 0;
        const backSigma = back && back.photons > 0 ? backLm / Math.sqrt(back.photons) : 0;
        return [
            {
                label: 'Down: centre illuminance',
                expected: analytic.isotropicCentreLux(phi, planeSensor(world, 'down'), distance),
                measured: down.centreLux,
                sigma: down.centreLuxSigma,
                unit: 'lx',
            },
            {
                label: 'Up: centre illuminance',
                expected: floor.irradiance,
                measured: up.centreLux,
                sigma: up.centreLuxSigma,
                unit: 'lx',
            },
            {
                label: 'Centre fluence rate',
                expected: analytic.isotropicCentreFluence(phi, sensor, distance) + floor.fluence,
                measured: fluence.centreLux,
                sigma: fluence.centreLuxSigma,
                unit: 'lx',
            },
            {
                label: 'Far field, lower half',
                expected: phi * (0.5 - floorShare),
                measured: below.lumens,
                sigma: below.lumensSigma,
                unit: 'lm',
            },
            {
                label: 'Far field, upper half',
                expected: phi * (0.5 + params.reflectance * floorShare),
                measured: above.lumens + backLm,
                sigma: Math.hypot(above.lumensSigma, backSigma),
                unit: 'lm',
            },
        ];
    },
});
