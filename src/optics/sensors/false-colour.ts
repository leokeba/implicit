/**
 * False-colour maps for sensor readouts. One ramp serves the panel canvas,
 * the legend and the viewport overlay texture, so they always agree.
 */

export type MapScale = 'linear' | 'log';

/** Decades shown below the maximum on the log scale. */
export const LOG_DECADES = 3;

/** Inferno: dark to bright, perceptually uniform; reads as "more light". */
const STOPS: ReadonlyArray<readonly [number, number, number]> = [
    '#000004', '#1b0c41', '#4a0c6b', '#781c6d', '#a52c60',
    '#cf4446', '#ed6925', '#fb9b06', '#f7d13d', '#fcffa4',
].map((hex) => {
    const value = Number.parseInt(hex.slice(1), 16);
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff] as const;
});

export function rampColour(t: number): [number, number, number] {
    const x = Math.min(1, Math.max(0, t)) * (STOPS.length - 1);
    const index = Math.min(STOPS.length - 2, Math.floor(x));
    const f = x - index;
    const a = STOPS[index];
    const b = STOPS[index + 1];
    return [
        Math.round(a[0] + (b[0] - a[0]) * f),
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
    ];
}

export function rampGradient(steps = 16): string {
    const parts: string[] = [];
    for (let step = 0; step <= steps; step++) {
        const [r, g, b] = rampColour(step / steps);
        parts.push(`rgb(${r} ${g} ${b}) ${((step / steps) * 100).toFixed(1)}%`);
    }
    return `linear-gradient(to right, ${parts.join(', ')})`;
}

/** Position of a value on the ramp, 0 to 1. */
export function rampPosition(value: number, max: number, scale: MapScale): number {
    if (!(max > 0) || !(value > 0)) {
        return 0;
    }
    if (scale === 'linear') {
        return value / max;
    }
    return 1 + Math.log10(value / max) / LOG_DECADES;
}

/** RGBA8 pixels, row-major with v rows of u bins, as the readout stores them. */
export function renderFalseColour(values: Float64Array, binsU: number, binsV: number, max: number, scale: MapScale): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(binsU * binsV * 4);
    for (let bin = 0; bin < binsU * binsV; bin++) {
        const [r, g, b] = rampColour(rampPosition(values[bin], max, scale));
        pixels[bin * 4] = r;
        pixels[bin * 4 + 1] = g;
        pixels[bin * 4 + 2] = b;
        pixels[bin * 4 + 3] = 255;
    }
    return pixels;
}

/** Blue through white to red, for signed differences: −1 to +1. */
const DIVERGING_STOPS: ReadonlyArray<readonly [number, number, number]> = [
    '#2166ac', '#67a9cf', '#d1e5f0', '#f7f7f7', '#fddbc7', '#ef8a62', '#b2182b',
].map((hex) => {
    const value = Number.parseInt(hex.slice(1), 16);
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff] as const;
});

export function divergingColour(t: number): [number, number, number] {
    const x = ((Math.min(1, Math.max(-1, Number.isFinite(t) ? t : 0)) + 1) / 2) * (DIVERGING_STOPS.length - 1);
    const index = Math.min(DIVERGING_STOPS.length - 2, Math.floor(x));
    const f = x - index;
    const a = DIVERGING_STOPS[index];
    const b = DIVERGING_STOPS[index + 1];
    return [
        Math.round(a[0] + (b[0] - a[0]) * f),
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
    ];
}

export function divergingGradient(steps = 16): string {
    const parts: string[] = [];
    for (let step = 0; step <= steps; step++) {
        const [r, g, b] = divergingColour((step / steps) * 2 - 1);
        parts.push(`rgb(${r} ${g} ${b}) ${((step / steps) * 100).toFixed(1)}%`);
    }
    return `linear-gradient(to right, ${parts.join(', ')})`;
}

/** RGBA8 pixels of signed values against ±`limit`, row-major as the readout stores them. */
export function renderDiverging(values: Float64Array, binsU: number, binsV: number, limit: number): Uint8ClampedArray {
    const pixels = new Uint8ClampedArray(binsU * binsV * 4);
    const scale = limit > 0 ? 1 / limit : 0;
    for (let bin = 0; bin < binsU * binsV; bin++) {
        const [r, g, b] = divergingColour(values[bin] * scale);
        pixels[bin * 4] = r;
        pixels[bin * 4 + 1] = g;
        pixels[bin * 4 + 2] = b;
        pixels[bin * 4 + 3] = 255;
    }
    return pixels;
}
