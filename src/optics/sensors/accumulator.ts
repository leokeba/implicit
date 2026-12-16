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
    /** Per event kind: photon count, ΣwY, Σ(wY)² and Σw (interleaved by 4). */
    public readonly events: Float64Array;
    /** Photons launched so far, the N of every estimate. */
    public photons = 0;
    /** Launched photons that have not ended yet: their remaining events are still to come. */
    public inFlight = 0;

    /**
     * The camera pass's sums, when the world has a camera: per pixel ΣX, ΣY,
     * ΣZ and the sample count (interleaved by 4), ΣY², and the sum of the
     * variances the irradiance grid's noise gives each sample's Y. Its
     * samples are normalized by their own count, not by the photons.
     */
    public readonly camera: { tally: Float64Array; squared: Float64Array; gridVariance: Float64Array } | null;

    constructor(public readonly layout: AtlasLayout, cameraPixels = 0) {
        const texels = layout.width * layout.height;
        this.tally = new Float64Array(texels * 4);
        this.tallySquared = new Float64Array(texels);
        this.events = new Float64Array(EVENT_COUNTER_SLOTS * 4);
        this.camera = cameraPixels > 0
            ? { tally: new Float64Array(cameraPixels * 4), squared: new Float64Array(cameraPixels), gridVariance: new Float64Array(cameraPixels) }
            : null;
    }

    /** Adds a fold of the camera pass's targets: (ΣX, ΣY, ΣZ, samples) and (ΣY², Σ grid variance, -, -) per pixel. */
    public addCamera(sums: Float32Array, squares: Float32Array): void {
        if (!this.camera) {
            return;
        }
        for (let index = 0; index < this.camera.tally.length; index++) {
            this.camera.tally[index] += sums[index];
        }
        for (let pixel = 0; pixel < this.camera.squared.length; pixel++) {
            this.camera.squared[pixel] += squares[pixel * 4];
            this.camera.gridVariance[pixel] += squares[pixel * 4 + 1];
        }
    }

    /**
     * `counters` is the EVENT_COUNTER_SLOTS × COUNTER_ROWS target: photons
     * are spread over its rows so no float32 texel sums a whole batch.
     */
    public add(tally: Float32Array, tallySquared: Float32Array, counters: Float32Array, launched: number, inFlight: number): void {
        for (let index = 0; index < this.tally.length; index++) {
            this.tally[index] += tally[index];
        }
        for (let texel = 0; texel < this.tallySquared.length; texel++) {
            this.tallySquared[texel] += tallySquared[texel * 4];
        }
        for (let row = 0; row < COUNTER_ROWS; row++) {
            for (let slot = 0; slot < EVENT_COUNTER_SLOTS; slot++) {
                const texel = (row * EVENT_COUNTER_SLOTS + slot) * 4;
                for (let channel = 0; channel < 4; channel++) {
                    this.events[slot * 4 + channel] += counters[texel + channel];
                }
            }
        }
        this.photons = launched;
        this.inFlight = inFlight;
    }
}
