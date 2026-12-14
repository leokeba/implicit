/**
 * CPU-side tallies for one accumulation run, in float64 (OPTICS-PLAN.md
 * section 4.9, "Fold"): the GPU atlas is read back every few hundred
 * milliseconds, added here and cleared, so float32 sums on the GPU stay
 * small and totals here stay exact.
 */

import { COUNTER_ROWS, EVENT_COUNTER_SLOTS } from '../tracer/events';
import type { AtlasLayout } from './atlas';

export class TallyAccumulator {
    /** Per atlas texel: ΣX, ΣY, ΣZ, count (interleaved by 4). */
    public readonly tally: Float64Array;
    /** Per atlas texel: ΣY². */
    public readonly tallySquared: Float64Array;
    /** Per event kind: photon count, ΣY and ΣY² (interleaved by 3). */
    public readonly events: Float64Array;
    public photons = 0;

    constructor(public readonly layout: AtlasLayout) {
        const texels = layout.width * layout.height;
        this.tally = new Float64Array(texels * 4);
        this.tallySquared = new Float64Array(texels);
        this.events = new Float64Array(EVENT_COUNTER_SLOTS * 3);
    }

    /**
     * `counters` is the EVENT_COUNTER_SLOTS × COUNTER_ROWS target: photons
     * are spread over its rows so no float32 texel sums a whole batch.
     */
    public add(tally: Float32Array, tallySquared: Float32Array, counters: Float32Array, photons: number): void {
        for (let index = 0; index < this.tally.length; index++) {
            this.tally[index] += tally[index];
        }
        for (let texel = 0; texel < this.tallySquared.length; texel++) {
            this.tallySquared[texel] += tallySquared[texel * 4];
        }
        for (let row = 0; row < COUNTER_ROWS; row++) {
            for (let slot = 0; slot < EVENT_COUNTER_SLOTS; slot++) {
                const texel = (row * EVENT_COUNTER_SLOTS + slot) * 4;
                this.events[slot * 3] += counters[texel];
                this.events[slot * 3 + 1] += counters[texel + 1];
                this.events[slot * 3 + 2] += counters[texel + 2];
            }
        }
        this.photons += photons;
    }
}
