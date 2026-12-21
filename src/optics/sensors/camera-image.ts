/**
 * A camera readout as a picture: CIE XYZ per pixel to sRGB, exposed so that
 * the readout's 99th-percentile luminance is the white at 0 EV. Display
 * only: the readout, its CSV and every figure keep the measured XYZ.
 */

import type { CameraReadout } from './readout';

type Matrix = number[][];

/** XYZ to linear sRGB (D65, IEC 61966-2-1). */
const XYZ_TO_SRGB: Matrix = [
    [3.2406, -1.5372, -0.4986],
    [-0.9689, 1.8758, 0.0415],
    [0.0557, -0.204, 1.057],
];

/** XYZ to the Bradford cone space, and back. */
const BRADFORD: Matrix = [
    [0.8951, 0.2664, -0.1614],
    [-0.7502, 1.7135, 0.0367],
    [0.0389, -0.0685, 1.0296],
];
const BRADFORD_INVERSE: Matrix = [
    [0.9869929, -0.1470543, 0.1599627],
    [0.4323053, 0.5183603, 0.0492912],
    [-0.0085287, 0.0400428, 0.9684867],
];

/** sRGB's white, D65. */
const D65 = { x: 0.31271, y: 0.32902 };

/** Below this share of the exposure's white the shoulder leaves the picture linear. */
const SHOULDER_KNEE = 0.6;
/** The shoulder reaches white this many times past the exposure's white (4 EV). */
const SHOULDER_WHITE = 16;

export interface CameraDisplay {
    /** Stops above (+) or below (−) the exposure that puts the 99th-percentile luminance at white. */
    exposureEv: number;
    /** The chromaticity shown as white (Bradford adaptation to sRGB's D65); null for none. */
    white: { x: number; y: number } | null;
    /** Roll the highlights off to white 4 EV past the exposure's white, instead of clipping at it. */
    shoulder: boolean;
}

function multiply(a: Matrix, b: Matrix): Matrix {
    return a.map((row) => [0, 1, 2].map((column) => row[0] * b[0][column] + row[1] * b[1][column] + row[2] * b[2][column]));
}

function apply(m: Matrix, v: number[]): number[] {
    return m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
}

/** XYZ of a chromaticity at Y = 1. */
function whiteXyz(white: { x: number; y: number }): number[] {
    return [white.x / white.y, 1, (1 - white.x - white.y) / white.y];
}

/** XYZ to linear sRGB, adapting `white` to D65 first (von Kries in Bradford's cone space). */
function displayMatrix(white: { x: number; y: number } | null): Matrix {
    if (!white || !(white.y > 0)) {
        return XYZ_TO_SRGB;
    }
    const from = apply(BRADFORD, whiteXyz(white));
    const to = apply(BRADFORD, whiteXyz(D65));
    const gains: Matrix = [
        [to[0] / from[0], 0, 0],
        [0, to[1] / from[1], 0],
        [0, 0, to[2] / from[2]],
    ];
    return multiply(XYZ_TO_SRGB, multiply(BRADFORD_INVERSE, multiply(gains, BRADFORD)));
}

/**
 * The shoulder: linear up to the knee, then Reinhard's extended curve on the
 * excess, with the same slope at the knee and white at SHOULDER_WHITE.
 */
function shoulder(x: number): number {
    if (x <= SHOULDER_KNEE) {
        return x;
    }
    const span = 1 - SHOULDER_KNEE;
    const t = (x - SHOULDER_KNEE) / span;
    const tWhite = (SHOULDER_WHITE - SHOULDER_KNEE) / span;
    return Math.min(1, SHOULDER_KNEE + span * t * (1 + t / (tWhite * tWhite)) / (1 + t));
}

function encode(linear: number): number {
    const clamped = Math.min(1, Math.max(0, linear));
    const value = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(value * 255);
}

/** RGBA pixels, row 0 at the bottom like the readout. */
export function renderCameraImage(readout: CameraReadout, display: CameraDisplay): Uint8ClampedArray {
    const pixels = readout.width * readout.height;
    const out = new Uint8ClampedArray(pixels * 4);
    const white = readout.scaleLuminance > 0 ? readout.scaleLuminance / 2 ** display.exposureEv : 1;
    const matrix = displayMatrix(display.white);
    for (let pixel = 0; pixel < pixels; pixel++) {
        const x = readout.xyz[pixel * 3] / white;
        const y = readout.xyz[pixel * 3 + 1] / white;
        const z = readout.xyz[pixel * 3 + 2] / white;
        for (let channel = 0; channel < 3; channel++) {
            const row = matrix[channel];
            // Out-of-gamut colours have a negative channel: clamp before the curve.
            const linear = Math.max(0, row[0] * x + row[1] * y + row[2] * z);
            out[pixel * 4 + channel] = encode(display.shoulder ? shoulder(linear) : linear);
        }
        out[pixel * 4 + 3] = 255;
    }
    return out;
}
