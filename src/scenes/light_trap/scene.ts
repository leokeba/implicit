import { defineScene } from 'implicit/scene';

// The light-trap benchmark's enclosure (OPTICS-PLAN.md, Phase 1d), traced by
// the light-trap study. Sizes are in millimetres; the aperture is a uniform,
// so sweeping it in the Scene tab updates the light without a recompile.
export default defineScene({
    title: 'Light Trap',

    uniforms: {
        uTrapApertureMm: { default: 8, min: 1, max: 60, step: 0.5, label: 'Aperture Ø (mm)', section: 'Trap', description: 'Diameter of the neck: the opening the light leaves through.' },
        uTrapBodyDiameterMm: { default: 70, min: 20, max: 200, step: 1, label: 'Body Ø (mm)', section: 'Trap' },
        uTrapHeightMm: { default: 110, min: 30, max: 240, step: 1, label: 'Height (mm)', section: 'Trap' },
        uTrapNeckMm: { default: 6, min: 0.5, max: 40, step: 0.5, label: 'Neck length (mm)', section: 'Trap', description: 'Straight length of the neck above the 45° shoulder.' },
    },

    slicer: {
        layerHeight: 0.2,
        // A closed floor: light that reaches the bottom stays in the trap.
        bottomLayers: 3,
    },

    // Scene units span y -1 (bed) to +1 (top of the neck); the height and
    // body diameter set the scale and the slicing bounds.
    preprocess({ uniforms }) {
        const modelScale = uniforms.uTrapHeightMm / 2;
        return {
            slicer: {
                modelScale,
                minY: -1,
                maxY: 1,
                maxRadius: (uniforms.uTrapBodyDiameterMm / 2 + 2) / modelScale,
            },
        };
    },
});
