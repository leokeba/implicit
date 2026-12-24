import { box, sphere } from 'implicit/shape';
import { camera, defineStudy, dielectric, lambert, led, mirror, pinnedScene, room, shapeBody, srgb, type SurfaceMaterial, type Vec3 } from 'implicit/study';

// Colour carried from surface to surface: a white niche with one painted
// side wall on each side, and on its floor a printed vase, a mirror ball and
// a glass drop, under one LED panel.
//
// - The white vase and floor pick up the side walls' colours: every bounce
//   weighs a photon's four wavelengths by the paint's reflectance.
// - The mirror ball and the glass show the painted walls and the vase
//   through the camera's own pass, read from the light left on each body.
// - Flow Vase and Fluted Drop are the bundled scenes, pinned: one read as its
//   printed wall, the other as solid glass.
const WIDTH = 460;
const HEIGHT = 330;
const DEPTH = 400;
const PALETTES = [
    { name: 'Red and green', left: '#c2402f', right: '#3f8f55' },
    { name: 'Orange and blue', left: '#e08a2e', right: '#2f6fb0' },
    { name: 'Pink and teal', left: '#d9638c', right: '#2f9a96' },
    { name: 'White', left: '#eeeeee', right: '#eeeeee' },
];

export default defineStudy({
    title: 'Still life',
    description: 'A printed vase, a mirror ball and a glass drop in a niche with painted side walls. Shows colours bleeding from wall to object, and mirrors and glass in the camera\'s picture. Compare runs the palettes.',

    params: {
        palette: { default: 0, options: PALETTES.map((entry) => entry.name), label: 'Side walls', section: 'Niche' },
        vase: { default: 0, options: ['White', 'Ochre', 'Mirror'], label: 'Vase', section: 'Objects' },
        lightLumens: { default: 400, min: 10, max: 5000, step: 10, unit: 'lm', label: 'Light', section: 'Light' },
        lightDiameterMm: { default: 90, min: 5, max: 200, step: 5, unit: 'mm', label: 'Panel Ø', section: 'Light', description: 'Smaller: sharper shadows and brighter threads under the glass.' },
        cct: { default: 4000, min: 2200, max: 6500, step: 100, unit: 'K', label: 'CCT', section: 'Light' },
        photonBudgetM: { default: 100, min: 1, max: 5000, step: 1, unit: 'M', label: 'Photon budget', section: 'Trace' },
        seed: { default: 1, min: 0, max: 100000, step: 1, label: 'Seed', section: 'Trace' },
    },

    variants: Object.fromEntries(PALETTES.map((entry, index) => [entry.name, { palette: index }])),

    build({ params, scenes }) {
        const palette = PALETTES[params.palette];
        const white = lambert({ reflectance: srgb('#eeeae2') });
        const vaseMaterial: SurfaceMaterial = [lambert({ reflectance: 0.85 }), lambert({ reflectance: srgb('#d19a3a') }), mirror({ reflectance: 0.9 })][params.vase];
        // Just off the floor, so no two surfaces coincide.
        const standing = (scene: string, x: number, z: number): Vec3 => [x, 0.2 - scenes.info(scene).boundsMm.min[1], z];
        const side = (id: string, x: number, hex: string) => shapeBody({
            id,
            shape: box({ halfSize: [1, HEIGHT / 2 - 0.5, DEPTH / 2 - 0.5] }),
            boundsMm: { min: [-1, -HEIGHT / 2, -DEPTH / 2], max: [1, HEIGHT / 2, DEPTH / 2] },
            material: lambert({ reflectance: srgb(hex) }),
            transform: { translateMm: [x, HEIGHT / 2, 0] },
        });
        const ball = 46;
        return {
            bodies: [
                room({ sizeMm: [WIDTH, HEIGHT, DEPTH], wallMm: 5, open: ['+z'], floor: white, walls: white, ceiling: white }),
                // The camera looks along -z with +x on its left.
                side('left', WIDTH / 2 - 1.5, palette.left),
                side('right', -WIDTH / 2 + 1.5, palette.right),
                pinnedScene({ scene: 'flow_vase', id: 'vase', material: vaseMaterial, transform: { translateMm: standing('flow_vase', 95, -70) } }),
                shapeBody({
                    id: 'ball',
                    shape: sphere({ radius: ball }),
                    boundsMm: { min: [-ball, -ball, -ball], max: [ball, ball, ball] },
                    material: mirror({ reflectance: 0.92 }),
                    transform: { translateMm: [-100, ball + 0.2, -60] },
                }),
                pinnedScene({ scene: 'fluted_drop', id: 'drop', form: 'solid', material: dielectric({ ior: 1.52, abbe: 45 }), transform: { translateMm: standing('fluted_drop', 5, 75) } }),
            ],
            emitters: [led.die({ center: [0, HEIGHT - 1, 0], diameterMm: params.lightDiameterMm, cct: params.cct, power: { luminousLm: params.lightLumens } })],
            sensors: [camera({ position: [0, 165, 690], target: [0, 138, 0], fovDeg: 31, resolution: [440, 340] })],
            trace: { maxBounces: 48, photonBudget: params.photonBudgetM * 1e6, seed: params.seed },
        };
    },
});
