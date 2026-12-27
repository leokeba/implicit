import { defineScene } from 'implicit/scene';
import { add, height01, mix, mul, radial, smoothstep, sub, thread, uniform } from 'implicit/shape';

// A jar with a threaded neck, sized in millimetres.
//
// - `height01` gives 0 at the foot and 1 at the rim; `smoothstep` over it
//   blends the body into the neck and masks the thread to a band.
// - `thread` is a helical 0–1 profile; scaled by its depth it stands out of
//   the neck as a single-wall ridge, which vase mode prints in one pass.
// - The manifest's `params` are in millimetres, and `preprocess` turns them
//   into the model's units: the model scale, the thread pitch uniform and
//   the slicing box. Uniforms keep their sliders for exploring; params are
//   what a print is specified by.
// - `variants` names the sizes that get printed. Pick one beside the scene
//   in the top bar, or slice them all from the Output tab.

const halfHeight = 1;

const bodyRadius = uniform({ default: 0.62, min: 0.4, max: 0.9, step: 0.01, label: 'Body radius', section: 'Shape' });
const neckRadius = uniform({ default: 0.44, min: 0.25, max: 0.7, step: 0.01, label: 'Neck radius', section: 'Shape' });
const pitch = uniform({ default: 0.08, min: 0.03, max: 0.2, step: 0.005, label: 'Thread pitch', section: 'Thread', description: 'Axial advance per turn, in model units (set from the pitch param by preprocess).' });
const threadDepth = uniform({ default: 0.035, min: 0, max: 0.06, step: 0.002, label: 'Thread depth', section: 'Thread' });

const t = height01({ halfHeight });

// Body below 0.62, neck above 0.74, an S-curve shoulder between.
const wall = mix(bodyRadius, neckRadius, smoothstep(0.62, 0.74, t));

// The thread runs on the neck from 0.79 to 0.96 of the height, eased in and out.
const band = mul(smoothstep(0.77, 0.81, t), sub(1, smoothstep(0.94, 0.98, t)));
const ridge = mul(thread({ pitch, crest: 1.5 }), threadDepth, band);

const jar = radial({ radius: add(wall, ridge), halfHeight });

export default defineScene({
    title: 'Threaded Jar',
    shape: jar,

    params: {
        heightMm: { default: 90, min: 50, max: 180, step: 5, section: 'Size', label: 'Height (mm)' },
        pitchMm: { default: 3.5, min: 2, max: 6, step: 0.25, section: 'Size', label: 'Thread pitch (mm)' },
    },

    slicer: {
        layerHeight: 0.2,
    },

    variants: {
        'Spice jar': {
            params: { heightMm: 60, pitchMm: 3 },
        },
        'Tall jar': {
            params: { heightMm: 140, pitchMm: 4 },
        },
    },

    preprocess({ params }) {
        const modelScale = params.heightMm / (2 * halfHeight);
        return {
            slicer: { modelScale, minY: -halfHeight, maxY: halfHeight, maxRadius: 1 },
            uniforms: { pitch: params.pitchMm / modelScale },
        };
    },
});
