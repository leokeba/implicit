/**
 * A camera readout as a picture: CIE XYZ per pixel to sRGB, exposed so that
 * the readout's 99th-percentile luminance is white at 0 EV.
 */

import type { CameraReadout } from './readout';

/** XYZ to linear sRGB (D65, IEC 61966-2-1). */
const XYZ_TO_SRGB = [
    [3.2406, -1.5372, -0.4986],
    [-0.9689, 1.8758, 0.0415],
    [0.0557, -0.204, 1.057],
];

function encode(linear: number): number {
    const clamped = Math.min(1, Math.max(0, linear));
    const value = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(value * 255);
}

/** RGBA pixels, row 0 at the bottom like the readout. `exposureEv` brightens (+) or darkens (−) by powers of two. */
export function renderCameraImage(readout: CameraReadout, exposureEv: number): Uint8ClampedArray {
    const pixels = readout.width * readout.height;
    const out = new Uint8ClampedArray(pixels * 4);
    const white = readout.scaleLuminance > 0 ? readout.scaleLuminance / 2 ** exposureEv : 1;
    for (let pixel = 0; pixel < pixels; pixel++) {
        const x = readout.xyz[pixel * 3] / white;
        const y = readout.xyz[pixel * 3 + 1] / white;
        const z = readout.xyz[pixel * 3 + 2] / white;
        for (let channel = 0; channel < 3; channel++) {
            const row = XYZ_TO_SRGB[channel];
            out[pixel * 4 + channel] = encode(row[0] * x + row[1] * y + row[2] * z);
        }
        out[pixel * 4 + 3] = 255;
    }
    return out;
}
