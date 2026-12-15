/**
 * Difference maps between two runs of one plane sensor (variants and
 * sweeps): B − A in lux, or in units of the two runs' combined standard
 * error, which shows where a difference is real rather than noise.
 */

import type { PlaneReadout } from './readout';

export type DifferenceMode = 'lux' | 'sigma';

/** The σ view's colour range: differences beyond this many σ saturate. */
export const DIFFERENCE_SIGMA_LIMIT = 5;

export interface PlaneDifference {
    binsU: number;
    binsV: number;
    /** B − A per bin, lx or σ by mode; row-major, v rows of u bins. */
    values: Float64Array;
    /** The colour range: ± the largest |B − A| in lux, ± DIFFERENCE_SIGMA_LIMIT in σ. */
    limit: number;
    /** Share of bins lit in either run whose difference exceeds 3 σ. */
    significantShare: number;
}

/** null when the two readouts do not share a bin layout. */
export function planeDifference(a: PlaneReadout, b: PlaneReadout, mode: DifferenceMode): PlaneDifference | null {
    if (a.binsU !== b.binsU || a.binsV !== b.binsV) {
        return null;
    }
    const count = a.binsU * a.binsV;
    const values = new Float64Array(count);
    let largest = 0;
    let lit = 0;
    let significant = 0;
    for (let bin = 0; bin < count; bin++) {
        const difference = b.lux[bin] - a.lux[bin];
        const sigma = Math.hypot(binSigma(a, bin), binSigma(b, bin));
        const inSigma = sigma > 0 ? difference / sigma : 0;
        if (a.lux[bin] > 0 || b.lux[bin] > 0) {
            lit++;
            if (Math.abs(inSigma) > 3) {
                significant++;
            }
        }
        values[bin] = mode === 'lux' ? difference : inSigma;
        largest = Math.max(largest, Math.abs(difference));
    }
    return {
        binsU: a.binsU,
        binsV: a.binsV,
        values,
        limit: mode === 'lux' ? largest : DIFFERENCE_SIGMA_LIMIT,
        significantShare: lit > 0 ? significant / lit : 0,
    };
}

/** A bin's standard error in lux; an empty bin counts as 0. */
function binSigma(readout: PlaneReadout, bin: number): number {
    const sigma = readout.lux[bin] * readout.relativeError[bin];
    return Number.isFinite(sigma) ? sigma : 0;
}
