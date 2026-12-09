/**
 * Turns photon tallies into physical quantities (OPTICS-PLAN.md section
 * 4.8). Every photon leaves the source with weight 1 and represents
 * Φ / N watts at its wavelength, Φ being the source's in-band flux and N
 * the photons emitted so far, so a bin's illuminance is
 * 683 · (Φ / N) · Σȳ(λ) / A.
 */

import { chromaticity, correlatedColourTemperature, LUMENS_PER_WATT_AT_PEAK } from '../spectra/spectra';
import { EVENT_KINDS, type EventKindKey } from '../tracer/events';
import type { PlaneSensorSpec } from '../world/types';
import type { SensorAccumulator } from './accumulator';

export interface EmissionSummary {
    /** Radiant flux inside the band, W. */
    inBandW: number;
    /** Luminous flux, lm. */
    luminousLm: number;
    /** Share of the radiated power inside the band. */
    inBandFraction: number;
}

export interface EventShare {
    key: EventKindKey;
    label: string;
    photons: number;
    fraction: number;
    lumens: number;
}

export interface SensorReadout {
    photons: number;
    binsU: number;
    binsV: number;
    /** Illuminance per bin, lx; row-major, v rows of u bins. */
    lux: Float64Array;
    /** Relative standard error of each bin's illuminance (Infinity when empty). */
    relativeError: Float64Array;
    binAreaM2: number;
    maxLux: number;
    meanLux: number;
    /** Mean of the bins around the sensor centre, with its standard error. */
    centreLux: number;
    centreLuxSigma: number;
    /** Luminous and in-band radiant flux reaching the sensor. */
    sensorLm: number;
    /** Standard error of `sensorLm`. */
    sensorLmSigma: number;
    sensorW: number;
    /** Median relative error over the bins above 10 % of the maximum. */
    medianRelativeError: number | null;
    chromaticity: { x: number; y: number } | null;
    cct: number | null;
    events: EventShare[];
    /** True when every emitted photon is accounted for by exactly one event. */
    bookkeepingCloses: boolean;
}

export function readSensor(
    accumulator: SensorAccumulator,
    sensor: PlaneSensorSpec,
    emission: EmissionSummary,
): SensorReadout {
    const { binsU, binsV, photons } = accumulator;
    const bins = binsU * binsV;
    const binAreaM2 = (sensor.sizeMm[0] / binsU) * (sensor.sizeMm[1] / binsV) * 1e-6;
    const wattsPerPhoton = photons > 0 ? emission.inBandW / photons : 0;
    const luxPerY = (LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton) / binAreaM2;

    const lux = new Float64Array(bins);
    const relativeError = new Float64Array(bins);
    let maxLux = 0;
    let sumY = 0;
    let sumX = 0;
    let sumZ = 0;
    let sumCount = 0;
    let sumY2 = 0;
    for (let bin = 0; bin < bins; bin++) {
        sumY2 += accumulator.tallySquared[bin];
        const y = accumulator.tally[bin * 4 + 1];
        sumX += accumulator.tally[bin * 4];
        sumY += y;
        sumZ += accumulator.tally[bin * 4 + 2];
        sumCount += accumulator.tally[bin * 4 + 3];
        lux[bin] = y * luxPerY;
        relativeError[bin] = y > 0 ? binStandardError(y, accumulator.tallySquared[bin], photons) / y : Infinity;
        maxLux = Math.max(maxLux, lux[bin]);
    }

    // The 2 × 2 (even) or 1 × 1 (odd) bins straddling the centre.
    const centreBins: number[] = [];
    for (const u of centreIndices(binsU)) {
        for (const v of centreIndices(binsV)) {
            centreBins.push(v * binsU + u);
        }
    }
    let centreY = 0;
    let centreVariance = 0;
    for (const bin of centreBins) {
        const y = accumulator.tally[bin * 4 + 1];
        centreY += y;
        const sigma = binStandardError(y, accumulator.tallySquared[bin], photons);
        centreVariance += sigma * sigma;
    }

    const brightErrors: number[] = [];
    for (let bin = 0; bin < bins; bin++) {
        if (lux[bin] >= maxLux * 0.1 && Number.isFinite(relativeError[bin])) {
            brightErrors.push(relativeError[bin]);
        }
    }
    brightErrors.sort((a, b) => a - b);

    const events: EventShare[] = EVENT_KINDS.map((kind, slot) => {
        const count = accumulator.events[slot * 2];
        return {
            key: kind.key,
            label: kind.label,
            photons: count,
            fraction: photons > 0 ? count / photons : 0,
            lumens: LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton * accumulator.events[slot * 2 + 1],
        };
    });
    const accounted = events.reduce((total, share) => total + share.photons, 0);

    const xy = chromaticity(sumX, sumY, sumZ);
    return {
        photons,
        binsU,
        binsV,
        lux,
        relativeError,
        binAreaM2,
        maxLux,
        meanLux: bins > 0 ? (sumY * luxPerY) / bins : 0,
        centreLux: (centreY * luxPerY) / centreBins.length,
        centreLuxSigma: (Math.sqrt(centreVariance) * luxPerY) / centreBins.length,
        sensorLm: LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton * sumY,
        sensorLmSigma: LUMENS_PER_WATT_AT_PEAK * wattsPerPhoton * binStandardError(sumY, sumY2, photons),
        sensorW: wattsPerPhoton * sumCount,
        medianRelativeError: brightErrors.length > 0 ? brightErrors[Math.floor(brightErrors.length / 2)] : null,
        chromaticity: xy,
        cct: xy ? correlatedColourTemperature(xy.x, xy.y) : null,
        events,
        bookkeepingCloses: photons > 0 && accounted === photons,
    };
}

/**
 * Standard error of a bin's Σȳ as an estimate over N photons, each
 * contributing ȳ or 0: sqrt(ΣY² − (ΣY)²/N).
 */
function binStandardError(sumY: number, sumY2: number, photons: number): number {
    if (photons <= 0) {
        return 0;
    }
    return Math.sqrt(Math.max(0, sumY2 - (sumY * sumY) / photons));
}

function centreIndices(count: number): number[] {
    return count % 2 === 0 ? [count / 2 - 1, count / 2] : [(count - 1) / 2];
}

/**
 * Illuminance on a plane at distance d from a small isotropic source,
 * at radial offset r (validation V1): E = Φv d / (4π (d² + r²)^{3/2}).
 * Averaged over the bins the readout calls "centre".
 */
export function isotropicCentreLux(luminousLm: number, sensor: PlaneSensorSpec, distanceMm: number): number {
    const [binsU, binsV] = sensor.bins;
    const binU = sensor.sizeMm[0] / binsU;
    const binV = sensor.sizeMm[1] / binsV;
    const d = distanceMm * 1e-3;
    let total = 0;
    let count = 0;
    for (const u of centreIndices(binsU)) {
        for (const v of centreIndices(binsV)) {
            // Midpoint of the bin, sampled 4 × 4 for the curvature of E(r).
            for (let su = 0; su < 4; su++) {
                for (let sv = 0; sv < 4; sv++) {
                    const x = ((u + (su + 0.5) / 4) * binU - sensor.sizeMm[0] / 2) * 1e-3;
                    const y = ((v + (sv + 0.5) / 4) * binV - sensor.sizeMm[1] / 2) * 1e-3;
                    total += (luminousLm * d) / (4 * Math.PI * (d * d + x * x + y * y) ** 1.5);
                    count += 1;
                }
            }
        }
    }
    return total / count;
}
