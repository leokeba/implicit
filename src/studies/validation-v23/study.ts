import { box, intersect, shell, sphere, translate } from 'implicit/shape';
import { analytic, defineStudy, farField, farFieldReadout, lambert, planck, shapeBody, spectral, sphereSource } from 'implicit/study';

// Validation V23 (OPTICS-PLAN.md section 6): V4's integrating sphere with a
// wall whose reflectance climbs from 0.1 in the blue to 0.95 in the red. Each
// wavelength escapes by its own f / (1 − ρ(λ) (1 − f)), after its own number
// of bounces, so the flux through the port is that averaged over the light.
// A tracer that gave the four wavelengths of a photon one common fate, or
// used a mean reflectance, would miss it by many percent.
const WALL = spectral([[430, 0.1], [520, 0.4], [600, 0.8], [660, 0.95]]);
const SOURCE = planck(3000);
const PORT_HALF_ANGLE_DEG = 30;
const RADIUS_MM = 50;

export default defineStudy({
    title: 'Validation V23: coloured integrating sphere',
    description: 'A small source at the centre of a sphere whose Lambertian wall reflects red far better than blue, with a port at the top. Checks the flux through the port against f / (1 − ρ(λ)(1 − f)) averaged over the spectrum, and that all light is accounted for.',

    params: {
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 23, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const wall = 0.05;
        const outer = RADIUS_MM + wall;
        const cut = RADIUS_MM * Math.cos((PORT_HALF_ANGLE_DEG * Math.PI) / 180);
        return {
            bodies: [
                shapeBody({
                    id: 'sphere',
                    shape: intersect(
                        shell(sphere({ radius: RADIUS_MM + wall / 2 }), { thickness: wall / 2 }),
                        translate(box({ halfSize: [outer, 2 * outer, outer] }), [0, cut - 2 * outer, 0]),
                    ),
                    boundsMm: { min: [-outer, -outer, -outer], max: [outer, outer, outer] },
                    material: lambert({ reflectance: WALL }),
                }),
            ],
            emitters: [sphereSource({ center: [0, 0, 0], radiusMm: 0.1, spectrum: SOURCE, power: { luminousLm: 1000 } })],
            sensors: [farField()],
            trace: { maxBounces: 256, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const far = farFieldReadout(readout);
        const portFraction = (1 - Math.cos((PORT_HALF_ANGLE_DEG * Math.PI) / 180)) / 2;
        const undecided = readout.events
            .filter((share) => share.key === 'bounces' || share.key === 'lost')
            .reduce((total, share) => total + share.lumens, 0);
        const escape = analytic.luminousAverage(SOURCE, (nm) => analytic.integratingSphereEscape(portFraction, analytic.spectralAt(WALL, nm)));
        return [
            {
                label: 'Flux through the port',
                expected: emission.luminousLm * escape,
                measured: far.lumens,
                sigma: Math.hypot(far.lumensSigma, undecided),
                unit: 'lm',
            },
            // Escaped and absorbed light together: the reweighting loses none.
            { label: 'All light accounted for', expected: emission.luminousLm, measured: readout.tracedLm, sigma: readout.tracedLmSigma, unit: 'lm' },
        ];
    },
});
