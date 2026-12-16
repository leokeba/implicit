import { box, intersect, shell, sphere, translate } from 'implicit/shape';
import { analytic, defineStudy, farField, farFieldReadout, lambert, shapeBody, sphereSource, whiteLed } from 'implicit/study';

// Validation V4 (OPTICS-PLAN.md section 6): an integrating sphere. A small
// source at the centre of a Lambertian sphere with a round port at the top;
// the share of the light leaving through the port follows from the sphere
// spreading reflected light evenly over its inside. Exercises shape bodies,
// Lambertian bounces over many generations and the bounce bookkeeping.
export default defineStudy({
    title: 'Validation V4: integrating sphere',
    description: 'A small source at the centre of a Lambertian sphere with a port at the top. Checks the flux leaving through the port against f / (1 − ρ(1 − f)), f being the port\'s share of the sphere.',

    params: {
        radiusMm: { default: 50, min: 10, max: 500, step: 1, unit: 'mm', label: 'Sphere radius (inside)', section: 'Setup' },
        portHalfAngleDeg: { default: 30, min: 2, max: 90, step: 1, unit: '°', label: 'Port half-angle', section: 'Setup', description: 'Seen from the centre; the port is the cap above it.' },
        reflectance: { default: 0.8, min: 0, max: 0.95, step: 0.01, label: 'Wall reflectance', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 4, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const wall = 0.05;
        const outer = params.radiusMm + wall;
        const cut = params.radiusMm * Math.cos((params.portHalfAngleDeg * Math.PI) / 180);
        return {
            bodies: [
                shapeBody({
                    id: 'sphere',
                    // The wall is centred half a wall outside the inner radius;
                    // the port is everything above the cut.
                    shape: intersect(
                        shell(sphere({ radius: params.radiusMm + wall / 2 }), { thickness: wall / 2 }),
                        translate(box({ halfSize: [outer, 2 * outer, outer] }), [0, cut - 2 * outer, 0]),
                    ),
                    boundsMm: { min: [-outer, -outer, -outer], max: [outer, outer, outer] },
                    material: lambert({ reflectance: params.reflectance }),
                }),
            ],
            emitters: [sphereSource({
                center: [0, 0, 0],
                radiusMm: 0.1,
                spectrum: whiteLed(4000),
                power: { luminousLm: 1000 },
            })],
            sensors: [farField()],
            // Survival after n bounces is ρⁿ: at 0.95, 256 bounces leave 2e-6.
            trace: { maxBounces: 256, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ params, readout, emission }) {
        const far = farFieldReadout(readout);
        const portFraction = (1 - Math.cos((params.portHalfAngleDeg * Math.PI) / 180)) / 2;
        // Photons stopped by the bounce or march-step limit could have gone
        // either way: their flux widens the error instead of biasing it.
        const undecided = readout.events
            .filter((share) => share.key === 'bounces' || share.key === 'lost')
            .reduce((total, share) => total + share.lumens, 0);
        return [
            {
                label: 'Flux through the port',
                expected: emission.luminousLm * analytic.integratingSphereEscape(portFraction, params.reflectance),
                measured: far.lumens,
                sigma: Math.hypot(far.lumensSigma, undecided),
                unit: 'lm',
            },
        ];
    },
});
