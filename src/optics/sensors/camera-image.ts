/**
 * How a camera's CIE XYZ becomes a picture: the colour matrix and tone curve
 * that picture.frag.glsl applies. Display only: the readout, its CSV and
 * every figure keep the measured XYZ.
 */

import { XYZ_TO_SRGB } from '../spectra/spectra';

type Matrix = number[][];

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
export const SHOULDER_KNEE = 0.6;
/** The shoulder reaches white this many times past the exposure's white (4 EV). */
export const SHOULDER_WHITE = 16;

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

/** XYZ to linear sRGB, by rows, adapting `white` (null: none) to D65 first (von Kries in Bradford's cone space). */
export function displayMatrix(white: { x: number; y: number } | null): Matrix {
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
