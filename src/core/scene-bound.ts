/**
 * Measured distance bounds for scenes that have no analytic one (GLSL
 * scenes, shape programs with a `glsl.field` step), for the light tracer: it
 * steps by the bound, and one that is too small lets photons through walls.
 *
 * A bound is measured on the slicer's GPU grid at the scene's current values
 * and kept by content. Measuring takes a moment, so `boundFor()` answers
 * null until it is done and `subscribe()` tells when to ask again.
 */

import { hashString } from './script-host';
import { measureDistanceBound } from './shape/parity';
import type { VaseSlicerSettings } from './slicer/config';

export interface SceneBoundRequest {
    sceneId: string;
    settings: VaseSlicerSettings;
    uniformValues: Record<string, number>;
    /** Everything the field depends on: its source, its values and its box. */
    content: unknown;
}

type Measurement = { bound: number } | { error: string };

/** Most results kept; the oldest go first. */
const KEPT_BOUNDS = 128;
/** Slopes up to this are a distance field's own, plus rounding. */
const EXACT_UP_TO = 1.01;

export class SceneBoundMeter {
    private readonly measured = new Map<string, Measurement>();
    private readonly listeners = new Set<() => void>();
    private running: string | null = null;
    /** The latest request while one runs; older ones are asked for again if still needed. */
    private waiting: { key: string; request: SceneBoundRequest } | null = null;

    /** The scene's bound, or null while it is measured. Throws when it could not be. */
    public boundFor(request: SceneBoundRequest): number | null {
        const key = hashString(JSON.stringify(request.content));
        const known = this.measured.get(key);
        if (known) {
            if ('error' in known) {
                throw new Error(`Scene '${request.sceneId}': its distance bound could not be measured (${known.error}).`);
            }
            return known.bound;
        }
        if (this.running === null) {
            void this.measure(key, request);
        } else if (this.running !== key) {
            this.waiting = { key, request };
        }
        return null;
    }

    public subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private async measure(key: string, request: SceneBoundRequest): Promise<void> {
        this.running = key;
        let result: Measurement;
        try {
            const { max, robust } = await measureDistanceBound(request.sceneId, request.settings, request.uniformValues);
            // Never below the steepest slope seen: a wall that leaks spoils
            // every figure, a small step only costs time. Rounded up, so that
            // GPUs that differ in the last digits agree.
            result = { bound: max <= EXACT_UP_TO ? 1 : Math.ceil(Math.max(max, robust) * 20) / 20 };
        } catch (error) {
            result = { error: error instanceof Error ? error.message : String(error) };
        }
        this.measured.set(key, result);
        if (this.measured.size > KEPT_BOUNDS) {
            this.measured.delete(this.measured.keys().next().value as string);
        }
        this.running = null;
        const next = this.waiting;
        this.waiting = null;
        if (next) {
            void this.measure(next.key, next.request);
        }
        for (const listener of this.listeners) {
            listener();
        }
    }
}
