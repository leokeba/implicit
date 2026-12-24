import { box } from 'implicit/shape';
import { camera, defineStudy, dielectric, lambert, led, medium, pinnedScene, portal, shapeBody, spectral, type SpectralValue, type Vec3 } from 'implicit/study';

// Caustics: Fluted Drop as solid glass on a white sheet, lit from the side by
// a small LED. Its flutes gather the light into bright threads, and the
// glass's dispersion splits their edges into colours.
//
// - The index follows Cauchy's formula through the Abbe number: lower
//   spreads the colours further (crown glass 60, dense flint 30).
// - Tinted glass absorbs by wavelength inside the body (a medium with
//   spectral() coefficients), so thick parts come out deeper in colour.
// - Most photons are aimed at the part of the sheet in view (a portal),
//   weighted so that the picture stays unbiased.
const TINTS: Array<{ name: string; absorptionPerMm: SpectralValue | null }> = [
    { name: 'Clear', absorptionPerMm: null },
    { name: 'Cobalt', absorptionPerMm: spectral([[400, 0.002], [470, 0.003], [530, 0.03], [600, 0.07], [660, 0.05], [700, 0.015]]) },
    { name: 'Amber', absorptionPerMm: spectral([[400, 0.12], [480, 0.07], [540, 0.02], [600, 0.004], [700, 0.001]]) },
    { name: 'Emerald', absorptionPerMm: spectral([[400, 0.07], [470, 0.03], [520, 0.004], [560, 0.008], [620, 0.05], [700, 0.05]]) },
];

export default defineStudy({
    title: 'Glass drop',
    description: 'Fluted Drop as solid glass on a white sheet, lit from the side: the threads of light it throws, their coloured edges, and tinted glass that deepens with thickness. Compare runs the tints.',

    params: {
        tint: { default: 0, options: TINTS.map((entry) => entry.name), label: 'Glass', section: 'Glass' },
        ior: { default: 1.62, min: 1.3, max: 2.2, step: 0.01, label: 'Index', section: 'Glass', description: 'At 587.6 nm: acrylic 1.49, crown glass 1.52, flint 1.62, diamond 2.42.' },
        abbe: { default: 30, min: 10, max: 90, step: 1, label: 'Abbe number', section: 'Glass', description: 'Lower spreads colours more.' },
        fluteDepth: { default: 0.045, min: 0, max: 0.1, step: 0.005, label: 'Flute depth', section: 'Glass', description: 'The scene\'s own uniform.' },
        elevationDeg: { default: 38, min: 15, max: 75, step: 1, unit: '°', label: 'Light height', section: 'Light', description: 'Above the horizon, seen from the drop.' },
        lightDiameterMm: { default: 3, min: 0.5, max: 40, step: 0.5, unit: 'mm', label: 'Light Ø', section: 'Light', description: 'Larger blurs the threads.' },
        lightLumens: { default: 1000, min: 10, max: 10000, step: 10, unit: 'lm', label: 'Flux', section: 'Light' },
        photonBudgetM: { default: 150, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: Object.fromEntries(TINTS.map((entry, index) => [entry.name, { tint: index }])),
    sweeps: {
        dispersion: { param: 'abbe', values: [15, 30, 60], label: 'Abbe number' },
    },

    build({ params, scenes }) {
        const uniforms = { fluteDepth: params.fluteDepth };
        const { boundsMm } = scenes.info('fluted_drop', { uniforms });
        const heightMm = boundsMm.max[1] - boundsMm.min[1];
        const middle: Vec3 = [0, heightMm / 2, 0];
        const elevation = (params.elevationDeg * Math.PI) / 180;
        // From behind on the camera's left, so the threads fall forward to the right.
        const azimuth = (-50 * Math.PI) / 180;
        const toLight: Vec3 = [Math.cos(elevation) * Math.cos(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.sin(azimuth)];
        const light: Vec3 = [middle[0] + 400 * toLight[0], middle[1] + 400 * toLight[1], middle[2] + 400 * toLight[2]];
        const { absorptionPerMm } = TINTS[params.tint];
        return {
            bodies: [
                pinnedScene({
                    scene: 'fluted_drop',
                    id: 'drop',
                    form: 'solid',
                    uniforms,
                    material: dielectric({ ior: params.ior, abbe: params.abbe, interior: absorptionPerMm === null ? undefined : medium({ absorptionPerMm }) }),
                    transform: { translateMm: [0, 0.2 - boundsMm.min[1], 0] },
                }),
                shapeBody({
                    id: 'sheet',
                    shape: box({ halfSize: [900, 2, 900] }),
                    boundsMm: { min: [-900, -2, -900], max: [900, 2, 900] },
                    material: lambert({ reflectance: 0.85 }),
                    transform: { translateMm: [0, -2, 0] },
                }),
            ],
            emitters: [led.die({ center: light, normal: [-toLight[0], -toLight[1], -toLight[2]], diameterMm: params.lightDiameterMm, cct: 5000, power: { luminousLm: params.lightLumens } })],
            sensors: [camera({ position: [0, 210, 300], target: [-25, 12, 15], fovDeg: 36, resolution: [480, 340] })],
            trace: { maxBounces: 32, photonBudget: params.photonBudgetM * 1e6, seed: params.seed, portal: portal({ center: [0, 0, 0], radiusMm: 400, share: 0.9 }) },
        };
    },
});
