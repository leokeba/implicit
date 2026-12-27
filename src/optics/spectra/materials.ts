/**
 * Material values that depend on wavelength: reflectance, transmittance and
 * medium coefficients given as curves over the band, and reflectance curves
 * made from sRGB colours.
 */

import { BAND_BINS, BAND_MAX_NM, BAND_MIN_NM, bandWavelength, cieX, cieY, cieZ, XYZ_TO_SRGB, type SpectralBand } from './spectra';

/** Points (nm, value), nm increasing: linear between them, constant beyond the ends. */
export interface SpectralCurve {
    kind: 'spectralCurve';
    points: Array<[number, number]>;
}

/** The same at every wavelength, or a curve. */
export type SpectralValue = number | SpectralCurve;

export function spectralAt(value: SpectralValue, nm: number): number {
    if (typeof value === 'number') {
        return value;
    }
    const { points } = value;
    if (nm <= points[0][0]) {
        return points[0][1];
    }
    for (let index = 1; index < points.length; index++) {
        const [x1, y1] = points[index];
        if (nm <= x1) {
            const [x0, y0] = points[index - 1];
            return y0 + ((y1 - y0) * (nm - x0)) / (x1 - x0);
        }
    }
    return points[points.length - 1][1];
}

/** The value at the centre of each of the band's bins: what the tracer reads. */
export function spectralBins(value: SpectralValue, band: SpectralBand): Float32Array {
    return Float32Array.from({ length: BAND_BINS }, (_, bin) => spectralAt(value, bandWavelength(band, bin + 0.5)));
}

export function spectralPeak(value: SpectralValue): number {
    return typeof value === 'number' ? value : Math.max(...value.points.map((point) => point[1]));
}

/**
 * One number standing for the curve: its mean weighted by ȳ. The tracer uses
 * it as a scale that cancels out, so it only has to be above 0 where the
 * curve is (hence the floor).
 */
export function spectralScale(value: SpectralValue): number {
    if (typeof value === 'number') {
        return value;
    }
    let total = 0;
    let weighted = 0;
    spectralBins(value, 'visible').forEach((sample, bin) => {
        const weight = cieY(BAND_MIN_NM + bin + 0.5);
        total += weight;
        weighted += weight * sample;
    });
    return Math.max(weighted / total, 1e-3 * spectralPeak(value));
}

// --- Reflectance from a colour ------------------------------------------------------

/** CIE standard illuminant D65, relative power every 10 nm from 380 to 780 nm. */
const D65_START_NM = 380;
const D65_STEP_NM = 10;
const D65 = [
    49.98, 54.65, 82.75, 91.49, 93.43, 86.68, 104.86, 117.01, 117.81, 114.86, 115.92,
    108.81, 109.35, 107.80, 104.79, 107.69, 104.41, 104.05, 100.00, 96.33, 95.79, 88.69,
    90.01, 89.60, 87.70, 83.29, 83.70, 80.03, 80.21, 82.28, 78.28, 69.72, 71.61,
    74.35, 61.60, 69.89, 75.09, 63.59, 46.42, 66.81, 63.38,
];

type Triple = [number, number, number];

/** What each sample wavelength adds to a D65-lit surface's linear sRGB, a white one coming out (1, 1, 1). */
const SAMPLE_STEP_NM = 5;
let responseCache: Array<{ nm: number; rgb: Triple }> | null = null;

function surfaceResponse(): Array<{ nm: number; rgb: Triple }> {
    if (responseCache) {
        return responseCache;
    }
    const rows: Array<{ nm: number; rgb: Triple }> = [];
    const white: Triple = [0, 0, 0];
    for (let nm = D65_START_NM; nm <= D65_START_NM + D65_STEP_NM * (D65.length - 1); nm += SAMPLE_STEP_NM) {
        const at = (nm - D65_START_NM) / D65_STEP_NM;
        const low = Math.min(D65.length - 2, Math.floor(at));
        const power = D65[low] + (D65[low + 1] - D65[low]) * (at - low);
        const xyz = [cieX(nm) * power, cieY(nm) * power, cieZ(nm) * power];
        const rgb = XYZ_TO_SRGB.map((row) => row[0] * xyz[0] + row[1] * xyz[1] + row[2] * xyz[2]) as Triple;
        rgb.forEach((value, channel) => { white[channel] += value; });
        rows.push({ nm, rgb });
    }
    responseCache = rows.map(({ nm, rgb }) => ({ nm, rgb: rgb.map((value, channel) => value / white[channel]) as Triple }));
    return responseCache;
}

/** A smooth reflectance between 0 and 1: a sigmoid of a quadratic in wavelength (Jakob and Hanika 2019). */
function sigmoidReflectance(c: Triple, nm: number): number {
    const x = (nm - 580) / 200;
    const q = c[0] + c[1] * x + c[2] * x * x;
    return 0.5 + q / (2 * Math.sqrt(1 + q * q));
}

function surfaceRgb(c: Triple): Triple {
    const out: Triple = [0, 0, 0];
    for (const { nm, rgb } of surfaceResponse()) {
        const value = sigmoidReflectance(c, nm);
        out[0] += value * rgb[0];
        out[1] += value * rgb[1];
        out[2] += value * rgb[2];
    }
    return out;
}

function solve3(matrix: number[][], rhs: number[]): Triple | null {
    const m = matrix.map((row, index) => [...row, rhs[index]]);
    for (let column = 0; column < 3; column++) {
        const pivot = [0, 1, 2].slice(column).reduce((best, row) => (Math.abs(m[row][column]) > Math.abs(m[best][column]) ? row : best), column);
        if (Math.abs(m[pivot][column]) < 1e-18) {
            return null;
        }
        [m[column], m[pivot]] = [m[pivot], m[column]];
        for (let row = 0; row < 3; row++) {
            if (row !== column) {
                const factor = m[row][column] / m[column][column];
                for (let k = column; k < 4; k++) {
                    m[row][k] -= factor * m[column][k];
                }
            }
        }
    }
    return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}

/** The sigmoid coefficients whose D65-lit colour is `target` (linear sRGB), or as near as they get: Levenberg-Marquardt. */
function fitSigmoid(target: Triple, start: Triple): Triple {
    const residual = (c: Triple): number[] => surfaceRgb(c).map((value, channel) => value - target[channel]);
    const size = (r: number[]): number => r.reduce((total, value) => total + value * value, 0);
    let c = start;
    let r = residual(c);
    let damping = 1e-4;
    for (let step = 0; step < 60 && size(r) > 1e-14; step++) {
        const columns = [0, 1, 2].map((k) => {
            const moved = [...c] as Triple;
            const h = 1e-4 * Math.max(1, Math.abs(c[k]));
            moved[k] += h;
            return residual(moved).map((value, channel) => (value - r[channel]) / h);
        });
        const normal = [0, 1, 2].map((i) => [0, 1, 2].map((j) => columns[i].reduce((total, value, channel) => total + value * columns[j][channel], 0)));
        const gradient = columns.map((column) => -column.reduce((total, value, channel) => total + value * r[channel], 0));
        const move = solve3(normal.map((row, i) => row.map((value, j) => (i === j ? value * (1 + damping) + 1e-12 : value))), gradient);
        const next = move && (c.map((value, k) => value + move[k]) as Triple);
        const nextResidual = next && next.every(Number.isFinite) ? residual(next) : null;
        if (next && nextResidual && size(nextResidual) < size(r)) {
            c = next;
            r = nextResidual;
            damping = Math.max(1e-9, damping / 5);
        } else {
            damping *= 8;
            if (damping > 1e9) {
                break;
            }
        }
    }
    return c;
}

/**
 * The smooth reflectance curve that, lit by D65, has the sRGB colour `hex`
 * ('#rrggbb'); a plain number for a grey. Many spectra share a colour: this
 * is a typical paint-like one, not a measurement. The most saturated colours
 * are beyond any smooth reflectance and give the nearest one.
 */
export function srgbReflectance(hex: string): SpectralValue {
    const match = /^#?([0-9a-f]{6})$/i.exec(hex);
    if (!match) {
        throw new Error(`srgb() needs a colour as '#rrggbb' (got '${String(hex)}').`);
    }
    const target = [0, 2, 4].map((at) => {
        const value = parseInt(match[1].slice(at, at + 2), 16) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    }) as Triple;
    if (target[0] === target[1] && target[1] === target[2]) {
        return target[0];
    }
    // From the grey of the same mean towards the colour, each fit starting at the last.
    const grey = Math.min(0.98, Math.max(0.02, (target[0] + target[1] + target[2]) / 3));
    const centred = 2 * grey - 1;
    let c: Triple = [centred / Math.sqrt(1 - centred * centred), 0, 0];
    const stages = 8;
    for (let stage = 1; stage <= stages; stage++) {
        c = fitSigmoid(target.map((value) => grey + ((value - grey) * stage) / stages) as Triple, c);
    }
    const points: Array<[number, number]> = [];
    for (let nm = BAND_MIN_NM; nm <= BAND_MAX_NM; nm += SAMPLE_STEP_NM) {
        points.push([nm, sigmoidReflectance(c, nm)]);
    }
    return { kind: 'spectralCurve', points };
}
