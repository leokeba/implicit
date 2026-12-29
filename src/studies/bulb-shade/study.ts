import { add, angle, cos, mul, radial } from 'implicit/shape';
import { bodyGlow, bulb, camera, defineStudy, farField, glowReadout, shapeBody, thinSheet, type SurfaceMaterial } from 'implicit/study';

// What does the bulb do to the shade's glow? A ribbed printed shade around a
// filament bulb with a clear, frosted or opal globe, or none. A straight
// filament sends little light along its own axis, so through a clear globe
// the shade has two dim sides, where it is seen end-on; a globe that
// scatters fills them in.
//
// The glow map is the shade's outer face unrolled: around it from left to
// right, up it from bottom to top. The frosted and opal globes and the
// shade's wall are guesses; a wall measured on a swatch goes in as
// materials.get(id).wall(beadMm).
const ENVELOPES: Array<{ name: string; envelope: SurfaceMaterial | null | undefined }> = [
    { name: 'Clear', envelope: undefined },
    { name: 'Frosted', envelope: thinSheet({ reflectance: 0.12, transmittance: 0.85 }) },
    { name: 'Opal', envelope: thinSheet({ reflectance: 0.4, transmittance: 0.52 }) },
    { name: 'Bare filament', envelope: null },
];

export default defineStudy({
    title: 'Bulb in a shade',
    description: 'A ribbed printed shade around a filament bulb: how evenly its outer face glows all around with a clear, frosted or opal globe. Compare runs the four. The materials are guesses.',

    params: {
        envelope: { default: 0, options: ENVELOPES.map((entry) => entry.name), label: 'Globe', section: 'Bulb' },
        base: { default: 0, options: ['Up', 'Down'], label: 'Base', section: 'Bulb', description: 'Up hangs it from the top, down stands it in the shade.' },
        diameterMm: { default: 60, min: 40, max: 95, step: 1, unit: 'mm', label: 'Globe Ø', section: 'Bulb' },
        filamentW: { default: 40, min: 1, max: 100, step: 1, unit: 'W', label: 'Power', section: 'Bulb' },
        temperatureK: { default: 2700, min: 1800, max: 3200, step: 50, unit: 'K', label: 'Filament temperature', section: 'Bulb' },
        bulbHeightMm: { default: 0, min: -60, max: 60, step: 1, unit: 'mm', label: 'Bulb height', section: 'Bulb', description: 'The filament, from the shade\'s middle.' },
        radiusMm: { default: 65, min: 55, max: 150, step: 1, unit: 'mm', label: 'Radius', section: 'Shade' },
        heightMm: { default: 170, min: 60, max: 400, step: 1, unit: 'mm', label: 'Height', section: 'Shade' },
        ribs: { default: 16, min: 0, max: 60, step: 1, label: 'Ribs', section: 'Shade' },
        ribDepthMm: { default: 3, min: 0, max: 6, step: 0.5, unit: 'mm', label: 'Rib depth', section: 'Shade' },
        maxBounces: { default: 48, min: 1, max: 128, step: 1, label: 'Max bounces', section: 'Trace' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: Object.fromEntries(ENVELOPES.map((entry, index) => [entry.name, { envelope: index }])),

    build({ params }) {
        const half = params.heightMm / 2;
        const outer = params.radiusMm + params.ribDepthMm + 2;
        const { envelope } = ENVELOPES[params.envelope];
        const lamp = bulb({
            center: [0, params.bulbHeightMm, 0],
            base: params.base === 0 ? 'up' : 'down',
            diameterMm: params.diameterMm,
            envelope,
            // The filament's surface follows its power, so it stays as bright as tungsten at that temperature is.
            filamentMm: { length: 24, diameter: (0.5 * params.filamentW) / 40 },
            temperatureK: params.temperatureK,
            power: { electricalW: params.filamentW, radiatedFraction: 0.9 },
        });
        return {
            bodies: [
                ...lamp.bodies,
                shapeBody({
                    id: 'shade',
                    shape: radial({ radius: add(params.radiusMm, mul(params.ribDepthMm, cos(mul(angle, params.ribs)))), halfHeight: half + 5 }),
                    shellMm: 0.8,
                    boundsMm: { min: [-outer, -half, -outer], max: [outer, half, outer] },
                    material: thinSheet({ reflectance: 0.45, transmittance: 0.4, diffusion: 0.95 }),
                }),
            ],
            emitters: lamp.emitters,
            sensors: [
                bodyGlow({ body: 'shade', bins: [96, 64] }),
                camera({ position: [0, -0.5 * params.heightMm, 5 * outer], target: [0, 0, 0], fovDeg: 40, resolution: [240, 220] }),
                farField(),
            ],
            trace: { maxBounces: params.maxBounces, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    results({ readout }) {
        const glow = glowReadout(readout, 'shade');
        // The eighth of a turn around each end of the filament (local ±X), and around each side, over the full height.
        const sector = (centreDeg: number): number => {
            let sum = 0;
            let count = 0;
            glow.luminance.forEach((value, bin) => {
                const degrees = (((bin % glow.binsU) + 0.5) * 360) / glow.binsU;
                if (Math.abs(((((degrees - centreDeg) % 180) + 270) % 180) - 90) < 22.5) {
                    sum += value;
                    count += 1;
                }
            });
            return sum / count;
        };
        const ends = sector(0);
        return [
            { label: 'Mean glow', value: glow.meanLuminance, sigma: glow.meanLuminanceSigma, unit: 'cd/m²' },
            { label: 'Glow beside the filament ÷ off its ends', value: ends > 0 ? sector(90) / ends : 0, unit: '×' },
        ];
    },
});
