import { analytic, defineStudy, farField, farFieldReadout, glslBody, lambert, sphereSource, whiteLed } from 'implicit/study';

// Validation V22 (OPTICS-PLAN.md section 6): local bounds. V4's integrating
// sphere, its field multiplied by a smooth factor g ≥ 1 that is 1 over the
// upper half and rises to `steepness` at the bottom. Multiplying by a
// positive factor moves no surface, so V4's expectation holds unchanged, but
// the field is no longer a distance: its gradient reaches g + |d| |∇g|, and
// the bound the study declares for it covers the whole box (about 16 at the
// defaults). That bound alone would make the march crawl and fatten the
// surface by OPT_HIT_EPS L (the port's edge moving in, as V4 run with a
// large declared bound shows); the tracer's local bounds (measured per cell,
// the march loop compiled with them from a bound of 3) bring both back to
// what the field's actual gradient allows, about 1 around the port.
//
// The sphere is four times V4's: a path still restarts off the surface by
// the declared bound (OPTICS-PLAN.md, Local bounds), 0.1 mm here, and in an
// integrating sphere that raises the port's share seen from each bounce by
// about offset / R, which at V4's 50 mm would show as +5σ.
const SHELL_GLSL = `
float field(vec3 p) {
    float r = uRadiusMm + 0.5 * uWallMm;
    float shell = abs(length(p) - r) - 0.5 * uWallMm;
    // The port is everything above the cut.
    float d = max(shell, p.y - uCutMm);
    float g = 1.0 + (uSteepness - 1.0) * (1.0 - smoothstep(-uRadiusMm, 0.0, p.y));
    return d * g;
}
`;

export default defineStudy({
    title: 'Validation V22: local bounds',
    description: 'V4\'s integrating sphere with its field multiplied by a smooth factor that steepens its lower half, under a loose declared bound. Checks the flux leaving through the port against V4\'s f / (1 − ρ(1 − f)): the local bounds must keep the march both quick and exact.',

    params: {
        radiusMm: { default: 200, min: 10, max: 500, step: 1, unit: 'mm', label: 'Sphere radius (inside)', section: 'Setup' },
        portHalfAngleDeg: { default: 30, min: 2, max: 90, step: 1, unit: '°', label: 'Port half-angle', section: 'Setup', description: 'Seen from the centre; the port is the cap above it.' },
        reflectance: { default: 0.8, min: 0, max: 0.95, step: 0.01, label: 'Wall reflectance', section: 'Setup' },
        steepness: { default: 4, min: 1, max: 8, step: 0.5, label: 'Steepness', section: 'Setup', description: 'The factor the field is multiplied by at the bottom of the sphere.' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 22, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const wall = 0.05;
        const outer = params.radiusMm + wall;
        const cut = params.radiusMm * Math.cos((params.portHalfAngleDeg * Math.PI) / 180);
        // |∇(g d)| ≤ g |∇d| + |d| |∇g|: |∇d| ≤ 1, |d| at most the box's
        // corner distance plus the cut's, |∇g| at most (steepness − 1) times
        // smoothstep's steepest slope, 1.5 over its width.
        const largestField = outer * Math.sqrt(3) + Math.abs(cut);
        const lipschitz = params.steepness + (largestField * (params.steepness - 1) * 1.5) / params.radiusMm;
        return {
            bodies: [
                glslBody({
                    id: 'sphere',
                    glsl: SHELL_GLSL,
                    uniforms: { uRadiusMm: params.radiusMm, uWallMm: wall, uCutMm: cut, uSteepness: params.steepness },
                    boundsMm: { min: [-outer, -outer, -outer], max: [outer, outer, outer] },
                    material: lambert({ reflectance: params.reflectance }),
                    lipschitz,
                }),
            ],
            emitters: [sphereSource({
                center: [0, 0, 0],
                radiusMm: 0.1,
                spectrum: whiteLed(4000),
                power: { luminousLm: 1000 },
            })],
            sensors: [farField()],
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
