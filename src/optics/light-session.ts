/**
 * One light-workbench session: follows the active scene through the
 * geometry contract, resolves the study into a world, runs the tracer
 * progressively and publishes readouts. Any change to geometry or
 * parameters restarts accumulation; a structural geometry change also
 * recompiles the trace program in the background.
 *
 * The state is a Svelte-compatible store (`subscribe`), but this module
 * does not depend on Svelte.
 */

import type {
    GeometryBounds,
    GeometryFeed,
    GeometryModule,
    GeometrySubscription,
    GeometryValues,
    Vec3,
} from './geometry/contract';
import { SensorAccumulator } from './sensors/accumulator';
import { renderFalseColour, type MapScale } from './sensors/false-colour';
import { isotropicCentreLux, readSensor, type EmissionSummary, type SensorReadout } from './sensors/readout';
import { greyBodySpectrum } from './spectra/spectra';
import {
    buildFirstLightWorld,
    firstLightBodyForm,
    FIRST_LIGHT_PARAMS,
    FIRST_LIGHT_TITLE,
} from './study/first-light';
import { clampStudyParam, resolveStudyParams, type StudyParamSpec, type StudyParamValues } from './study/params';
import { LightTracer, PHOTONS_PER_BATCH, type OverlayCamera, type TraceBody } from './tracer/light-tracer';
import { composeTraceFragmentSource, traceProgramKey } from './world/compose';
import type { BodyFormRequest, LightWorld } from './world/types';

export interface LightSessionHost {
    geometryFeed(form: BodyFormRequest): GeometryFeed;
    camera(): OverlayCamera | null;
    /** The element the viewport canvases live in; the overlay canvas is added to it. */
    viewportElement(): HTMLElement | null;
}

export type LightSessionStatus = 'starting' | 'compiling' | 'tracing' | 'paused' | 'done' | 'error';

export interface ValidationCheck {
    label: string;
    expectedLux: number;
    measuredLux: number;
    sigmaLux: number;
    /** (measured − expected) / σ. */
    deviationSigma: number;
}

export interface LightSessionState {
    status: LightSessionStatus;
    message: string;
    studyTitle: string;
    params: StudyParamValues;
    paramSpecs: StudyParamSpec[];
    overriddenKeys: string[];
    geometryTitle: string | null;
    geometryHash: string | null;
    emission: EmissionSummary | null;
    readout: SensorReadout | null;
    photonBudget: number;
    photonsPerSecond: number;
    scale: MapScale;
    validation: ValidationCheck | null;
    /** Increments whenever `mapPixels()` changes. */
    mapVersion: number;
}

type Listener = (state: LightSessionState) => void;

/** Fold (read back) at most this often, in ms; readouts publish at the same rate. */
const FOLD_INTERVAL_MS = 250;
/** Keep float32 tallies far below 2^24 between folds. */
const MAX_PHOTONS_PER_FOLD = 4_000_000;
const MAX_BATCHES_PER_FRAME = 48;

export class LightSession {
    private readonly listeners = new Set<Listener>();
    private state: LightSessionState;
    private overrides: StudyParamValues = {};

    private tracer: LightTracer | null = null;
    private overlayCanvas: HTMLCanvasElement | null = null;
    private frameHandle: number | null = null;
    private disposed = false;

    private subscription: GeometrySubscription | null = null;
    private subscribedForm: BodyFormRequest | null = null;
    private module: GeometryModule | null = null;
    /** Errors by source; any of them stops tracing until it clears. */
    private geometryError: string | null = null;
    private compileError: string | null = null;
    private fatalError: string | null = null;

    private world: LightWorld | null = null;
    private body: TraceBody | null = null;
    private worldCenter: Vec3 = [0, 0, 0];
    private worldRadius = 1;
    private emission: EmissionSummary | null = null;
    private spectrumKey: number | null = null;

    private accumulator: SensorAccumulator | null = null;
    private batchIndex = 0;
    private photonsSinceFold = 0;
    private lastFoldMs = 0;
    private runStartMs = 0;
    private batchesPerFrame = 2;
    private paused = false;
    private pixels: Uint8ClampedArray | null = null;
    private overlayKey = '';

    constructor(private readonly host: LightSessionHost) {
        this.state = {
            status: 'starting',
            message: 'Starting the light tracer…',
            studyTitle: FIRST_LIGHT_TITLE,
            params: resolveStudyParams(FIRST_LIGHT_PARAMS, {}),
            paramSpecs: FIRST_LIGHT_PARAMS,
            overriddenKeys: [],
            geometryTitle: null,
            geometryHash: null,
            emission: null,
            readout: null,
            photonBudget: 0,
            photonsPerSecond: 0,
            scale: 'linear',
            validation: null,
            mapVersion: 0,
        };
    }

    // --- Store contract ---------------------------------------------------------

    public subscribe(listener: Listener): () => void {
        this.listeners.add(listener);
        listener(this.state);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private publish(patch: Partial<LightSessionState>): void {
        this.state = { ...this.state, ...patch };
        for (const listener of this.listeners) {
            listener(this.state);
        }
    }

    // --- Lifetime -----------------------------------------------------------------

    public start(): void {
        const viewport = this.host.viewportElement();
        if (!viewport) {
            this.fail('The viewport is not ready.');
            return;
        }
        const canvas = document.createElement('canvas');
        canvas.className = 'optics-overlay';
        viewport.appendChild(canvas);
        this.overlayCanvas = canvas;
        try {
            this.tracer = new LightTracer(canvas);
        } catch (error) {
            this.fail(error instanceof Error ? error.message : String(error));
            return;
        }
        canvas.addEventListener('webglcontextlost', () => {
            this.fail('The GPU reset the light tracer (WebGL context lost). Switch to Slice and back to restart it.');
        });

        this.rebuild();
        this.frameHandle = requestAnimationFrame(this.frame);
    }

    public dispose(): void {
        this.disposed = true;
        if (this.frameHandle !== null) {
            cancelAnimationFrame(this.frameHandle);
            this.frameHandle = null;
        }
        this.subscription?.close();
        this.subscription = null;
        this.tracer?.dispose();
        this.tracer = null;
        this.overlayCanvas?.remove();
        this.overlayCanvas = null;
        this.listeners.clear();
    }

    // --- Parameters ----------------------------------------------------------------

    public setParam(key: string, value: number): void {
        const spec = FIRST_LIGHT_PARAMS.find((candidate) => candidate.key === key);
        if (!spec) {
            return;
        }
        const clamped = clampStudyParam(spec, value);
        if (clamped === spec.defaultValue) {
            delete this.overrides[key];
        } else {
            this.overrides[key] = clamped;
        }
        this.rebuild();
    }

    public resetParam(key: string): void {
        delete this.overrides[key];
        this.rebuild();
    }

    public resetAllParams(): void {
        this.overrides = {};
        this.rebuild();
    }

    public setScale(scale: MapScale): void {
        this.publish({ scale });
        this.refreshPixels();
    }

    public togglePause(): void {
        this.paused = !this.paused;
        this.publish({ status: this.currentStatus() });
    }

    public restart(): void {
        this.paused = false;
        this.resetAccumulation();
    }

    /** The current map as RGBA8 pixels, row-major with v rows of u bins. */
    public mapPixels(): { pixels: Uint8ClampedArray; width: number; height: number } | null {
        const readout = this.state.readout;
        if (!this.pixels || !readout) {
            return null;
        }
        return { pixels: this.pixels, width: readout.binsU, height: readout.binsV };
    }

    /** The map as CSV with a reproducibility header (OPTICS-PLAN.md section 4.12). */
    public exportCsv(): string | null {
        const readout = this.state.readout;
        const world = this.world;
        if (!readout || !world) {
            return null;
        }
        const { sensor } = world;
        const lines = [
            '# implicit light study',
            `# study = ${FIRST_LIGHT_TITLE}`,
            `# params = ${JSON.stringify(this.state.params)}`,
            `# overrides = ${JSON.stringify(this.overrides)}`,
            `# geometry = ${world.body && this.module ? `${this.module.id} ${this.module.hash} (${world.body.form})` : 'none'}`,
            `# geometry_uniforms = ${world.body && this.module ? JSON.stringify(this.module.uniforms) : '{}'}`,
            `# photons = ${readout.photons}`,
            `# seed = ${world.trace.seed}`,
            `# emitted_in_band_w = ${this.emission?.inBandW ?? 0}`,
            `# emitted_lm = ${this.emission?.luminousLm ?? 0}`,
            `# sensor_center_mm = ${sensor.center.join(' ')}`,
            `# sensor_u_axis = ${sensor.uAxis.join(' ')}`,
            `# sensor_v_axis = ${sensor.vAxis.join(' ')}`,
            'u_mm,v_mm,lux,relative_error',
        ];
        const binU = sensor.sizeMm[0] / readout.binsU;
        const binV = sensor.sizeMm[1] / readout.binsV;
        for (let v = 0; v < readout.binsV; v++) {
            for (let u = 0; u < readout.binsU; u++) {
                const bin = v * readout.binsU + u;
                const error = readout.relativeError[bin];
                lines.push([
                    ((u + 0.5) * binU - sensor.sizeMm[0] / 2).toFixed(3),
                    ((v + 0.5) * binV - sensor.sizeMm[1] / 2).toFixed(3),
                    readout.lux[bin].toPrecision(6),
                    Number.isFinite(error) ? error.toPrecision(4) : '',
                ].join(','));
            }
        }
        return `${lines.join('\n')}\n`;
    }

    // --- World ----------------------------------------------------------------------

    /** Re-resolves params and the world; restarts accumulation. */
    private rebuild(): void {
        if (this.disposed || !this.tracer) {
            return;
        }
        const params = resolveStudyParams(FIRST_LIGHT_PARAMS, this.overrides);
        const form = firstLightBodyForm(params) ?? 'printed';
        if (form !== this.subscribedForm) {
            // Even with no body, the feed gives the scale the viewport uses.
            this.subscription?.close();
            this.subscribedForm = form;
            this.module = null;
            this.subscription = this.host.geometryFeed(form).subscribe({
                onModule: (module) => this.onModule(module),
                onValues: (values) => this.onValues(values),
                onError: (message) => {
                    this.geometryError = message;
                    this.publish({ status: 'error', message });
                },
            });
        }

        const hasBody = firstLightBodyForm(params) !== null;
        const boundsMm = this.module ? scaleBounds(this.module.bounds, this.module.unitsToMm) : null;
        const world = buildFirstLightWorld(params, hasBody ? boundsMm : null);
        this.world = world;
        this.body = world.body && this.module && boundsMm
            ? { uniforms: this.module.uniforms, unitsToMm: this.module.unitsToMm, boundsMm, form: this.module.form }
            : null;
        this.updateWorldBounds(world, boundsMm);

        const emitter = world.emitter;
        const spectrum = greyBodySpectrum(emitter.temperatureK);
        if (this.spectrumKey !== emitter.temperatureK) {
            this.tracer.setSpectrum(spectrum.cdf);
            this.spectrumKey = emitter.temperatureK;
        }
        const inBandW = emitter.electricalW * emitter.radiatedFraction * spectrum.inBandFraction;
        this.emission = {
            inBandW,
            luminousLm: inBandW * spectrum.inBandEfficacy,
            inBandFraction: spectrum.inBandFraction,
        };

        const traceModule = world.body ? this.module : null;
        if (!world.body || this.module) {
            // A failed compile is retried with whatever source comes next.
            this.compileError = null;
            this.tracer.requestTraceProgram(traceProgramKey(traceModule), composeTraceFragmentSource(traceModule));
        }

        this.tracer.setSensorBins(world.sensor.bins[0], world.sensor.bins[1]);
        this.publish({
            params,
            overriddenKeys: Object.keys(this.overrides),
            geometryTitle: this.module?.title ?? null,
            geometryHash: this.module?.hash ?? null,
            emission: this.emission,
            photonBudget: world.trace.photonBudget,
        });
        this.resetAccumulation();
    }

    private onModule(module: GeometryModule): void {
        this.geometryError = null;
        this.module = module;
        this.rebuild();
    }

    private onValues(values: GeometryValues): void {
        if (!this.module) {
            return;
        }
        this.geometryError = null;
        this.module = { ...this.module, ...values };
        this.rebuild();
    }

    private updateWorldBounds(world: LightWorld, bodyBoundsMm: GeometryBounds | null): void {
        const points: Vec3[] = [];
        if (bodyBoundsMm) {
            points.push(bodyBoundsMm.min, bodyBoundsMm.max);
        }
        const { emitter, sensor } = world;
        if (emitter.kind === 'tube') {
            points.push(emitter.a, emitter.b);
        } else {
            points.push(emitter.center);
        }
        for (const su of [-1, 1]) {
            for (const sv of [-1, 1]) {
                points.push([0, 1, 2].map((axis) => sensor.center[axis]
                    + (sensor.uAxis[axis] * su * sensor.sizeMm[0] + sensor.vAxis[axis] * sv * sensor.sizeMm[1]) / 2) as Vec3);
            }
        }
        const lo: Vec3 = [Infinity, Infinity, Infinity];
        const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
        for (const point of points) {
            for (let axis = 0; axis < 3; axis++) {
                lo[axis] = Math.min(lo[axis], point[axis]);
                hi[axis] = Math.max(hi[axis], point[axis]);
            }
        }
        this.worldCenter = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
        this.worldRadius = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) * 0.55 + 1;
    }

    // --- Accumulation -----------------------------------------------------------

    private resetAccumulation(): void {
        if (!this.world || !this.tracer) {
            return;
        }
        const [binsU, binsV] = this.world.sensor.bins;
        this.accumulator = new SensorAccumulator(binsU, binsV);
        this.tracer.clearTallies();
        this.tracer.clearMap();
        this.batchIndex = 0;
        this.photonsSinceFold = 0;
        this.lastFoldMs = performance.now();
        this.runStartMs = this.lastFoldMs;
        this.pixels = null;
        this.overlayKey = '';
        this.publish({
            readout: null,
            validation: null,
            photonsPerSecond: 0,
            status: this.currentStatus(),
            message: this.statusMessage(),
            mapVersion: this.state.mapVersion + 1,
        });
    }

    private currentError(): string | null {
        return this.fatalError ?? this.compileError ?? this.geometryError;
    }

    private currentStatus(): LightSessionStatus {
        if (this.currentError()) {
            return 'error';
        }
        if (!this.tracer?.hasTraceProgram || this.tracer.isCompiling) {
            return 'compiling';
        }
        if (this.accumulator && this.world && this.accumulator.photons >= this.world.trace.photonBudget) {
            return 'done';
        }
        return this.paused ? 'paused' : 'tracing';
    }

    private statusMessage(): string {
        const error = this.currentError();
        if (error) {
            return error;
        }
        switch (this.currentStatus()) {
            case 'compiling':
                return 'Compiling the trace shader…';
            case 'done':
                return 'Photon budget reached.';
            case 'paused':
                return 'Paused.';
            default:
                return 'Tracing.';
        }
    }

    private readonly frame = (nowMs: number): void => {
        if (this.disposed) {
            return;
        }
        this.frameHandle = requestAnimationFrame(this.frame);
        const tracer = this.tracer;
        const world = this.world;
        if (!tracer || !world || this.fatalError) {
            return;
        }

        const compile = tracer.pollCompile();
        if (compile.kind === 'swapped') {
            this.compileError = null;
            this.resetAccumulation();
        } else if (compile.kind === 'failed') {
            this.compileError = `Trace shader: ${compile.message}`;
        }

        const status = this.currentStatus();
        if (status !== this.state.status || (status === 'error' && this.state.message !== this.statusMessage())) {
            this.publish({ status, message: this.statusMessage() });
        }

        if (status === 'tracing' && this.accumulator) {
            // Submit only when the GPU has drained last frame's work, so the
            // queue never builds up and the UI stays responsive.
            if (tracer.isGpuIdle()) {
                this.batchesPerFrame = Math.min(MAX_BATCHES_PER_FRAME, this.batchesPerFrame + 1);
                const remaining = world.trace.photonBudget - this.accumulator.photons - this.photonsSinceFold;
                const batches = Math.max(0, Math.min(this.batchesPerFrame, Math.ceil(remaining / PHOTONS_PER_BATCH)));
                if (batches > 0) {
                    tracer.trace({ world, body: this.body, worldCenter: this.worldCenter, worldRadius: this.worldRadius }, this.batchIndex, batches);
                    this.batchIndex += batches;
                    this.photonsSinceFold += batches * PHOTONS_PER_BATCH;
                    tracer.markSubmitted();
                }
            } else {
                this.batchesPerFrame = Math.max(1, Math.floor(this.batchesPerFrame * 0.75));
            }

            const budgetReached = this.accumulator.photons + this.photonsSinceFold >= world.trace.photonBudget;
            if (this.photonsSinceFold > 0 && (nowMs - this.lastFoldMs >= FOLD_INTERVAL_MS || this.photonsSinceFold >= MAX_PHOTONS_PER_FOLD || budgetReached)) {
                this.fold(nowMs);
            }
        }

        this.drawOverlay();
    };

    private fold(nowMs: number): void {
        const tracer = this.tracer;
        const world = this.world;
        const accumulator = this.accumulator;
        if (!tracer || !world || !accumulator || !this.emission) {
            return;
        }
        tracer.fold(accumulator, this.photonsSinceFold);
        this.photonsSinceFold = 0;
        this.lastFoldMs = nowMs;

        const readout = readSensor(accumulator, world.sensor, this.emission);
        const elapsedS = Math.max(1e-3, (nowMs - this.runStartMs) / 1000);
        this.publish({
            readout,
            photonsPerSecond: accumulator.photons / elapsedS,
            validation: this.validate(readout, world),
            status: this.currentStatus(),
            message: this.statusMessage(),
        });
        this.refreshPixels();
    }

    private refreshPixels(): void {
        const readout = this.state.readout;
        if (!readout || !this.tracer) {
            return;
        }
        this.pixels = renderFalseColour(readout.lux, readout.binsU, readout.binsV, readout.maxLux, this.state.scale);
        this.tracer.setMapPixels(this.pixels, readout.binsU, readout.binsV);
        this.overlayKey = '';
        this.publish({ mapVersion: this.state.mapVersion + 1 });
    }

    /** Validation V1: an isotropic sphere over a plane, with nothing else in the world. */
    private validate(readout: SensorReadout, world: LightWorld): ValidationCheck | null {
        if (world.body || world.emitter.kind !== 'sphere' || !this.emission || readout.centreLuxSigma <= 0) {
            return null;
        }
        const center = world.emitter.center;
        const distanceMm = Math.abs(
            (world.sensor.center[0] - center[0]) * world.sensor.normal[0]
            + (world.sensor.center[1] - center[1]) * world.sensor.normal[1]
            + (world.sensor.center[2] - center[2]) * world.sensor.normal[2],
        );
        const expectedLux = isotropicCentreLux(this.emission.luminousLm, world.sensor, distanceMm);
        return {
            label: 'V1 inverse square, centre bins',
            expectedLux,
            measuredLux: readout.centreLux,
            sigmaLux: readout.centreLuxSigma,
            deviationSigma: (readout.centreLux - expectedLux) / readout.centreLuxSigma,
        };
    }

    // --- Overlay --------------------------------------------------------------------

    private drawOverlay(): void {
        const tracer = this.tracer;
        const canvas = this.overlayCanvas;
        const world = this.world;
        const camera = this.host.camera();
        if (!tracer || !canvas || !world || !camera || tracer.isContextLost) {
            return;
        }
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
        const height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
            this.overlayKey = '';
        }
        const key = `${width}x${height}:${JSON.stringify(camera)}:${this.state.mapVersion}`;
        if (key === this.overlayKey) {
            return;
        }
        this.overlayKey = key;
        const mmToScene = 1 / (this.module?.unitsToMm ?? 1);
        tracer.drawOverlay(camera, world, mmToScene);
    }

    private fail(message: string): void {
        this.fatalError = message;
        this.publish({ status: 'error', message });
    }
}

function scaleBounds(bounds: GeometryBounds, scale: number): GeometryBounds {
    return {
        min: [bounds.min[0] * scale, bounds.min[1] * scale, bounds.min[2] * scale],
        max: [bounds.max[0] * scale, bounds.max[1] * scale, bounds.max[2] * scale],
    };
}
