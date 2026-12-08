/**
 * CPU-side tallies for one accumulation run, in float64 (OPTICS-PLAN.md
 * section 4.9, "Fold"): the GPU atlas is read back every few hundred
 * milliseconds, added here and cleared, so float32 sums on the GPU stay
 * small and totals here stay exact.
 */

import { EVENT_COUNTER_SLOTS } from '../tracer/events';

export class SensorAccumulator {
    /** Per bin: ΣX, ΣY, ΣZ, count (interleaved by 4). */
    public readonly tally: Float64Array;
    /** Per bin: ΣY². */
    public readonly tallySquared: Float64Array;
    /** Per event kind: photon count and ΣY (interleaved by 2). */
    public readonly events: Float64Array;
    public photons = 0;

    constructor(public readonly binsU: number, public readonly binsV: number) {
        this.tally = new Float64Array(binsU * binsV * 4);
        this.tallySquared = new Float64Array(binsU * binsV);
        this.events = new Float64Array(EVENT_COUNTER_SLOTS * 2);
    }

    public add(tally: Float32Array, tallySquared: Float32Array, events: Float32Array, photons: number): void {
        for (let index = 0; index < this.tally.length; index++) {
            this.tally[index] += tally[index];
        }
        for (let bin = 0; bin < this.tallySquared.length; bin++) {
            this.tallySquared[bin] += tallySquared[bin * 4];
        }
        for (let slot = 0; slot < EVENT_COUNTER_SLOTS; slot++) {
            this.events[slot * 2] += events[slot * 4];
            this.events[slot * 2 + 1] += events[slot * 4 + 1];
        }
        this.photons += photons;
    }
}
