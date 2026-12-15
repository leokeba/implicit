/**
 * Illuminance along a line across a plane sensor (the panel's line-profile
 * tool, and `measure.lineProfile` for a study's results()).
 */

import type { PlaneSensorSpec } from '../world/types';
import type { PlaneReadout } from './readout';

/** A point on a plane sensor: millimetres along its u and v axes from its centre. */
export type PlanePointMm = [number, number];

export interface LineProfileSample {
    /** From the line's start, mm. */
    distanceMm: number;
    lux: number;
    /** Standard error of `lux` (Infinity for an empty bin). */
    sigma: number;
}

export interface LineProfile {
    lengthMm: number;
    samples: LineProfileSample[];
}

/**
 * Samples the bins under the line from `fromMm` to `toMm`, two per bin
 * crossed, each reading the bin it falls in (no interpolation: the profile
 * shows the binning). Points outside the sensor clamp to its edge bins.
 */
export function lineProfile(readout: PlaneReadout, sensor: PlaneSensorSpec, fromMm: PlanePointMm, toMm: PlanePointMm): LineProfile {
    const [sizeU, sizeV] = sensor.sizeMm;
    const du = toMm[0] - fromMm[0];
    const dv = toMm[1] - fromMm[1];
    const lengthMm = Math.hypot(du, dv);
    const lengthBins = Math.hypot((du / sizeU) * readout.binsU, (dv / sizeV) * readout.binsV);
    const count = Math.max(2, Math.ceil(lengthBins * 2) + 1);
    const samples: LineProfileSample[] = [];
    for (let index = 0; index < count; index++) {
        const t = index / (count - 1);
        const u = fromMm[0] + du * t;
        const v = fromMm[1] + dv * t;
        const binU = clampBin(Math.floor(((u + sizeU / 2) / sizeU) * readout.binsU), readout.binsU);
        const binV = clampBin(Math.floor(((v + sizeV / 2) / sizeV) * readout.binsV), readout.binsV);
        const bin = binV * readout.binsU + binU;
        const lux = readout.lux[bin];
        samples.push({ distanceMm: lengthMm * t, lux, sigma: lux * readout.relativeError[bin] });
    }
    return { lengthMm, samples };
}

function clampBin(bin: number, bins: number): number {
    return Math.min(bins - 1, Math.max(0, bin));
}
