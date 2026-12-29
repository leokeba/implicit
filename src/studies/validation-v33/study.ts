import { sphere } from 'implicit/shape';
import { absorber, bodyGlow, defineStudy, emissiveBody, glowReadout, shapeBody, thinSheet, whiteLed } from 'implicit/study';

// Validation V33 (OPTICS-PLAN.md section 6): the glow of an emissive body,
// and of a wall's inner face lit by its own reflections. A black ball glows
// evenly in the middle of a closed opal globe. The ball's luminance is
// Φ / (π A). Of what the globe reflects, the share F = (r / R)² lands on the
// ball and stays there, so Φ / (1 − ρ (1 − F)) lands on the globe in all, and
// it sends ρ times that back.
const BALL_MM = 15;
const GLOBE_MM = 50;
const WALL_MM = 1;
const REFLECTANCE = 0.4;

export default defineStudy({
    title: 'Validation V33: glow inside a globe',
    description: 'A glowing black ball in the middle of a closed opal globe. Checks the luminance of the ball, and of the globe\'s inner face with the light going back and forth inside.',

    params: {
        photonBudgetM: { default: 20, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 33, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    build({ params }) {
        const bounds = (radius: number) => ({ min: [-radius, -radius, -radius] as [number, number, number], max: [radius, radius, radius] as [number, number, number] });
        return {
            bodies: [
                shapeBody({ id: 'ball', shape: sphere({ radius: BALL_MM }), boundsMm: bounds(BALL_MM + 1), material: absorber() }),
                shapeBody({
                    id: 'globe',
                    shape: sphere({ radius: GLOBE_MM }),
                    shellMm: WALL_MM,
                    boundsMm: bounds(GLOBE_MM + 2),
                    material: thinSheet({ reflectance: REFLECTANCE, transmittance: 0.5 }),
                }),
            ],
            emitters: [emissiveBody({ body: 'ball', spectrum: whiteLed(3000), power: { luminousLm: 1000 } })],
            sensors: [bodyGlow({ body: 'ball', bins: [12, 12] }), bodyGlow({ body: 'globe', side: 'inside', bins: [24, 24] })],
            trace: { maxBounces: 64, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },

    checks({ readout, emission }) {
        const inner = GLOBE_MM - WALL_MM / 2;
        const onBall = (BALL_MM / inner) ** 2;
        const landing = emission.luminousLm / (1 - REFLECTANCE * (1 - onBall));
        const area = (radius: number): number => 4 * Math.PI * radius ** 2 * 1e-6;
        const ball = glowReadout(readout, 'ball');
        const globe = glowReadout(readout, 'globe');
        return [
            { label: 'Ball', expected: emission.luminousLm / (Math.PI * area(BALL_MM)), measured: ball.meanLuminance, sigma: ball.meanLuminanceSigma, unit: 'cd/m²' },
            { label: 'Globe, inner face', expected: (REFLECTANCE * landing) / (Math.PI * area(inner)), measured: globe.meanLuminance, sigma: globe.meanLuminanceSigma, unit: 'cd/m²' },
            { label: 'Light leaving the inner face', expected: REFLECTANCE * landing, measured: globe.lumens, sigma: globe.lumensSigma, unit: 'lm' },
        ];
    },
});
