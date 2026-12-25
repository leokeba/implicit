import { defineScene } from 'implicit/scene';
import { box } from 'implicit/shape';

// The swatch for measuring a filament's optics (the Filament swatch light
// study): a square tube, one bead thick. Cut along its corners it gives four
// flat panels 60 mm wide and high, to stack on a lux meter.
//
// Print it with the filament, line width and layer height of the lamps it
// stands for: set them below or in the Slice tab.

/** Taller than the slice, so only the walls are printed. */
const tube = box({ halfSize: [1, 1.2, 1], rounding: 0.05 });

export default defineScene({
    title: 'Filament Swatch Tube',
    shape: tube,

    slicer: {
        minY: -1,
        maxY: 1,
        maxRadius: 1.5,
        // 62 mm across: 60 mm of flat wall between the rounded corners, near enough.
        modelScale: 31,
        lineWidth: 0.42,
        layerHeight: 0.2,
        bottomLayers: 0,
    },
});
