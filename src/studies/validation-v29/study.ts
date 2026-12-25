import { defineStudy, glslBody, lambertDisc, planeReadout, portal, printedSheet, slice, whiteLed } from 'implicit/study';

// Validation V29 (OPTICS-PLAN.md section 6): a stack of printed panels under
// a distant lamp, as a filament's swatch is measured. The panels are thin
// sheets from Kubelka-Munk's formula; light bounces between them, and n of
// them must let through what one layer n beads thick does. That is what the
// fit in optical-materials/ rests on.
//
// - Just under the stack: all the light through it.
// - 100 mm under it: the straight part (T (1 − d))^n whole, and the diffuse
//   rest as from a glowing square, by quadrature.
//
// The panels are wide and close together: at the edges light leaves sideways
// between them, which the formula knows nothing of.
const SHEET_GLSL = `
float field(vec3 p) {
    return p.y;
}
`;

const HALF_PANEL_MM = 250;
const LAMP_MM = 1000;
const LAMP_RADIUS_MM = 5;
const LAMP_LM = 1000;
const GAP_MM = 0.2;
const SLICE_MM = 40;
const NEAR_MM = 1;
const AWAY_MM = 100;

/** Illuminance `depthMm` under the square's centre per lux through its middle, lit by the lamp's cos⁴ falloff. */
function glowShare(depthMm: number): number {
    const steps = 1000;
    let total = 0;
    // Rings in the angle from the vertical; past the inscribed circle, the part of each ring on the square.
    const last = Math.atan((HALF_PANEL_MM * Math.SQRT2) / depthMm);
    for (let i = 0; i < steps; i++) {
        const psi = ((i + 0.5) / steps) * last;
        const r = depthMm * Math.tan(psi);
        const onSquare = r <= HALF_PANEL_MM ? 1 : 1 - (4 / Math.PI) * Math.acos(HALF_PANEL_MM / r);
        total += 2 * Math.sin(psi) * Math.cos(psi) * onSquare * (1 + (r / LAMP_MM) ** 2) ** -2;
    }
    return total * (last / steps);
}

export default defineStudy({
    title: 'Validation V29: stacked panels',
    description: 'Printed panels stacked under a distant lamp. Checks the light just under the stack against one layer as thick as all of them, and 100 mm away against its straight and diffuse parts.',

    params: {
        panels: { default: 3, min: 1, max: 4, step: 1, label: 'Panels', section: 'Setup' },
        scattering: { default: 2, min: 0.1, max: 10, step: 0.1, unit: '/mm', label: 'Scattering', section: 'Setup' },
        absorption: { default: 0.1, min: 0, max: 5, step: 0.01, unit: '/mm', label: 'Absorption', section: 'Setup' },
        diffusion: { default: 0.5, min: 0, max: 1, step: 0.01, label: 'Diffusion', section: 'Setup' },
        beadMm: { default: 0.42, min: 0.2, max: 1.2, step: 0.02, unit: 'mm', label: 'Bead width', section: 'Setup' },
        photonBudgetM: { default: 200, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 29, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const half = HALF_PANEL_MM;
        const { beadMm } = params;
        const material = printedSheet({ scatteringPerMm: params.scattering, absorptionPerMm: params.absorption, diffusion: params.diffusion, beadMm });
        const under = (id: string, depthMm: number) => slice({ id, measure: 'irradiance', center: [0, -depthMm, 0], normal: [0, 1, 0], sizeMm: [SLICE_MM, SLICE_MM], bins: [2, 2] });
        return {
            bodies: Array.from({ length: params.panels }, (_, index) => glslBody({
                id: `panel${index + 1}`,
                glsl: SHEET_GLSL,
                shellMm: beadMm,
                boundsMm: { min: [-half, -beadMm, -half], max: [half, beadMm, half] },
                material,
                transform: { translateMm: [0, beadMm / 2 + index * (beadMm + GAP_MM), 0] },
            })),
            emitters: [lambertDisc({ center: [0, LAMP_MM, 0], normal: [0, -1, 0], radiusMm: LAMP_RADIUS_MM, spectrum: whiteLed(3000), power: { luminousLm: LAMP_LM } })],
            sensors: [under('near', NEAR_MM), under('away', AWAY_MM)],
            trace: { maxBounces: 128, photonBudget: params.photonBudgetM * 1e6, seed: params.seed, portal: portal({ center: [0, 0, 0], radiusMm: half * Math.SQRT2, share: 0.9 }) },
        };
    },

    checks({ params, readout }) {
        const shares = (beads: number): { reflectance: number; transmittance: number } => {
            const sheet = printedSheet({ scatteringPerMm: params.scattering, absorptionPerMm: params.absorption, beadMm: params.beadMm * beads });
            if (sheet.kind !== 'thinSheet' || typeof sheet.transmittance !== 'number' || typeof sheet.reflectance !== 'number') {
                throw new Error('printedSheet() is a grey thin sheet.');
            }
            return { reflectance: sheet.reflectance, transmittance: sheet.transmittance };
        };
        const straight = (shares(1).transmittance * (1 - params.diffusion)) ** params.panels;
        const diffuse = shares(params.panels).transmittance - straight;
        const lampLux = (mm: number): number => LAMP_LM / (Math.PI * (mm * mm + LAMP_RADIUS_MM ** 2) * 1e-6);
        // The lamp lights the topmost face, a little nearer to it than the slices.
        const topMm = params.panels * params.beadMm + (params.panels - 1) * GAP_MM;
        const check = (label: string, id: string, depthMm: number) => {
            const plane = planeReadout(readout, id);
            const perLumen = 1e6 / SLICE_MM ** 2;
            return {
                label,
                expected: straight * lampLux(LAMP_MM + depthMm) + diffuse * lampLux(LAMP_MM - topMm) * glowShare(depthMm),
                measured: plane.lumens * perLumen,
                sigma: plane.lumensSigma * perLumen,
                unit: 'lx',
            };
        };
        return [check('Just under the stack', 'near', NEAR_MM), check('100 mm under it', 'away', AWAY_MM)];
    },
});
