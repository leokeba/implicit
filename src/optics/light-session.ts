/**
 * One light-workbench session: runs the selected study (from a StudyCatalog)
 * against the active scene (through the geometry contract), traces
 * progressively and publishes readouts and the study's checks. Any change to
 * the study source, its parameters or the geometry restarts accumulation; a
 * structural geometry change also recompiles the trace program in the
 * background.
 *
 * The state is a Svelte-compatible store (`subscribe`), but this module
 * does not depend on Svelte.
 */

import type {
    GeometryBounds,
    GeometryFeed,
    GeometryLibrary,
    GeometryModule,
    GeometrySubscription,
    GeometryValues,
    Vec3,
} from './geometry/contract';
import { cameraView, dollyCamera, orbitCamera, panCamera, type CameraView } from './camera-moves';
import { TallyAccumulator, type CameraTallies } from './sensors/accumulator';
import { layoutAtlas } from './sensors/atlas';
import { displayMatrix } from './sensors/camera-image';
import { renderFalseColour, type MapScale } from './sensors/false-colour';
import { farFieldToEulumdat, farFieldToIes } from './sensors/photometry-files';
import { binCamera, litPercentile, readWorld, sensorMap, type CameraReadout, type PlaneReadout, type SensorReadout, type WorldReadout } from './sensors/readout';
import { correlatedColourTemperature, LUMENS_PER_WATT_AT_PEAK, type SpectralBand } from './spectra/spectra';
import type { StudyCatalog, StudyEntry } from './study/catalog';
import { clampStudyParam, resolveStudyParams, type StudyParamSpec, type StudyParamValues } from './study/params';
import { buildStudyRecord, compareWithRecord, formatStudyRecord, runFigures, STUDY_RECORD_FILE, type RecordComparison, type RecordFigure } from './study/record';
import { normalizeStudyWorld, type StudySceneInfo, type StudyScenes } from './study/runtime';
import { LightTracer, LOCAL_BOUNDS_FROM, PHOTONS_PER_BATCH, type OverlayCamera, type PictureLook, type TraceFrame } from './tracer/light-tracer';
import { bodiesBounds, resolveBodies, scaleBounds, type TraceBody } from './world/bodies';
import { composeTraceFragmentSource, traceProgramKey } from './world/compose';
import { emissionSpectrum, emissionSummary, spectrumKey, type EmissionSummary } from './world/emission';
import { eventOutputsNeeded, irradianceGridNeeded, type BodyFormRequest, type CameraSensorSpec, type LightWorld, type PlaneSensorSpec, type SensorSpec } from './world/types';

export interface LightSessionHost {
    studies: StudyCatalog;
    geometryFeed(form: BodyFormRequest): GeometryFeed;
    /** Scenes by id, for pinnedScene() bodies. */
    geometryLibrary: GeometryLibrary;
    camera(): OverlayCamera | null;
    /** The element the viewport canvases live in; the overlay canvas is added to it. */
    viewportElement(): HTMLElement | null;
}

export type LightSessionStatus = 'starting' | 'compiling' | 'tracing' | 'paused' | 'done' | 'error';

/** A study check, judged: pass means within 3 σ. */
export interface CheckResult {
    label: string;
    unit: string;
    expected: number;
    measured: number;
    sigma: number;
    /** (measured − expected) / σ. */
    deviationSigma: number;
}

export interface ResultValue {
    label: string;
    unit: string;
    value: number;
    sigma: number | null;
}

export interface StudyOption {
    id: string;
    title: string;
    error: string | null;
}

/** One study's run in the validation suite. */
export interface SuiteEntry {
    id: string;
    title: string;
    status: 'pending' | 'running' | 'passed' | 'failed' | 'error';
    checks: CheckResult[];
    message: string | null;
}

export interface SuiteState {
    running: boolean;
    entries: SuiteEntry[];
}

/** A comparison the open study declares (its variants, or one sweep). */
export interface ComparisonOption {
    id: string;
    label: string;
    runs: number;
}

/** One run of a comparison and what it measured. */
export interface ComparisonRun {
    label: string;
    /** The swept param's value; null for variants. */
    x: number | null;
    /** The params the run set on top of the study defaults (session overrides included). */
    overrides: StudyParamValues;
    status: 'pending' | 'running' | 'done' | 'error';
    message: string | null;
    photons: number;
    figures: RecordFigure[];
    /** The plane sensors' final readouts, for difference maps. */
    planes: PlaneReadout[];
}

/** A comparison's batch: its runs, in the order declared. */
export interface ComparisonState {
    studyId: string;
    id: string;
    label: string;
    kind: 'variants' | 'sweep';
    /** The swept param; null for variants. */
    param: StudyParamSpec | null;
    /** The session overrides every run started from. */
    base: StudyParamValues;
    running: boolean;
    runs: ComparisonRun[];
}

/** One study run inside a batch (the validation suite, or a comparison). */
interface BatchJob {
    studyId: string;
    overrides: StudyParamValues;
    start(): void;
    /** The run reached its photon budget. */
    done(): void;
    failed(message: string): void;
}

/** Studies whose id starts with this make up the validation suite. */
export const VALIDATION_PREFIX = 'validation-';
/** A check passes within this many standard errors. */
export const CHECK_TOLERANCE_SIGMA = 3;

/** The camera whose picture the viewport can show. */
export interface PictureState {
    width: number;
    height: number;
    /** Vertical field of view, degrees. */
    fovDeg: number;
    /** Whether it has left the viewpoint the study gives it. */
    moved: boolean;
    /** Whether the study has no camera and this one came from the viewport. */
    given: boolean;
    /** Whether the picture can follow the camera at once, from the light stored on the surfaces. */
    live: boolean;
    /** The luminance shown as white at 0 EV: the picture's 99th percentile, cd/m². */
    whiteNits: number;
}

export interface LightSessionState {
    status: LightSessionStatus;
    message: string;
    studies: StudyOption[];
    studyId: string | null;
    studyTitle: string;
    studyDescription: string;
    params: StudyParamValues;
    paramSpecs: StudyParamSpec[];
    overriddenKeys: string[];
    /** Which scenes the world traces: the followed one and any pinned ones. */
    geometryLabel: string | null;
    emission: EmissionSummary | null;
    /** The wavelengths the study traces. */
    band: SpectralBand;
    readout: WorldReadout | null;
    photonBudget: number;
    photonsPerSecond: number;
    scale: MapScale;
    /** Camera pictures: stops above (+) or below (−) the exposure that makes the 99th-percentile luminance white. */
    exposureEv: number;
    /** Camera pictures: 'source' shows the emitted light (all sources mixed) as white, 'none' shows sRGB's D65 as white. */
    whiteBalance: CameraWhiteBalance;
    /** Camera pictures: roll highlights off past the exposure's white instead of clipping them. */
    shoulder: boolean;
    /** Camera pictures: smooth away the traced picture's noise. */
    denoise: boolean;
    /** Camera pictures: a multiple of the resolution the study gives, instead of just that. */
    fullPicture: boolean;
    /** Whether the viewport shows the camera's picture instead of the model. */
    pictureOpen: boolean;
    /** The world's camera as it stands; null without one. */
    picture: PictureState | null;
    checks: CheckResult[];
    /** Set when the study's checks() threw; tracing goes on. */
    checksError: string | null;
    /** The study's reported figures (results()), and the error when it threw. */
    results: ResultValue[];
    resultsError: string | null;
    /** The world's sensors, as built. */
    sensors: SensorSpec[];
    /** The sensor the panel shows (and whose plane carries the viewport map). */
    selectedSensorId: string | null;
    /** The validation suite's progress and results, once started. */
    suite: SuiteState | null;
    /** The variants and sweeps the open study declares. */
    comparisons: ComparisonOption[];
    /** The last comparison run (or running) on the open study. */
    comparison: ComparisonState | null;
    /** The live run against the study's committed `result.json`, when it has one. */
    record: RecordComparison | null;
    /** Why the committed `result.json` could not be read. */
    recordError: string | null;
    /** Increments whenever `mapPixels()` changes. */
    mapVersion: number;
}

type Listener = (state: LightSessionState) => void;

/** Fold (read back) at most this often, in ms; readouts publish at the same rate. */
const FOLD_INTERVAL_MS = 500;
/** The same for a full-resolution picture, whose tallies take longer to read back. */
const FULL_FOLD_INTERVAL_MS = 1500;
/** Keep float32 tallies far below 2^24 between folds: at most this many passes' worth of launches. */
const MAX_PHOTONS_PER_FOLD = 4_000_000;
const MAX_PASSES_PER_FRAME = 48;
/**
 * One camera pass (a sample per camera pixel through mirrors, dielectrics
 * and thin sheets) per this many trace passes, counted up to the photon
 * quota so a run's sample count does not depend on frame timing.
 */
const CAMERA_PASS_EVERY = 4;
/** Submitted frames of trace work allowed in flight before backing off. */
const MAX_FRAMES_IN_FLIGHT = 3;
const DEFAULT_STUDY_ID = 'first-light';
/** What a camera picture shows as white: the emitted light, or sRGB's D65 (no adaptation). */
export type CameraWhiteBalance = 'source' | 'none';

/** The camera a study without one gets, from the viewport: its sensor id and the pixels along its longer side. */
const VIEW_CAMERA_ID = 'view';
const VIEW_CAMERA_PIXELS = 480;
/** A camera that has not moved for this long, ms, has come to rest: the photons then trace its picture. */
const CAMERA_REST_MS = 250;
/** A full-resolution picture has at most this many pixels, and this many along a side. */
const FULL_PICTURE_PIXELS = 1_600_000;
const FULL_PICTURE_SIDE = 1440;
/** Samples per pixel of the live picture. */
const LIVE_SAMPLES = 64;
/** The live picture's typical relative error (its cells' coarseness): the traced one, at this error, shows half and half with it. */
const LIVE_PICTURE_ERROR = 0.15;
const STUDY_STORAGE_KEY = 'implicit.lightStudy.v1';

export class LightSession {
    private readonly listeners = new Set<Listener>();
    private state: LightSessionState;
    /** Sparse session overrides, per study id. */
    private readonly overridesByStudy = new Map<string, StudyParamValues>();
    private catalogUnsubscribe: (() => void) | null = null;
    private study: StudyEntry | null = null;

    private tracer: LightTracer | null = null;
    private overlayCanvas: HTMLCanvasElement | null = null;
    private frameHandle: number | null = null;
    private disposed = false;

    private subscription: GeometrySubscription | null = null;
    private libraryUnsubscribe: (() => void) | null = null;
    private subscribedForm: BodyFormRequest | null = null;
    private module: GeometryModule | null = null;
    /** Errors by source; any of them stops tracing until it clears. */
    private geometryError: string | null = null;
    private studyError: string | null = null;
    private compileError: string | null = null;
    private fatalError: string | null = null;
    /** The world waits for a scene's distance bound (GeometryModule.lipschitz); it is rebuilt once measured. */
    private measuringBound = false;

    private world: LightWorld | null = null;
    private bodies: TraceBody[] = [];
    private worldCenter: Vec3 = [0, 0, 0];
    private worldRadius = 1;
    private emission: EmissionSummary | null = null;
    private spectrumKey: string | null = null;

    private accumulator: TallyAccumulator | null = null;
    /** Trace passes submitted in this run, and since the last fold. */
    private passesIssued = 0;
    /** Photons the run launches: the study's budget, and more once the camera has moved. */
    private targetPhotons = 0;
    /** Camera passes run so far, which key their random numbers. */
    private cameraPassesIssued = 0;
    /** The trace pass the camera took its viewpoint at, and its camera passes since: one per CAMERA_PASS_EVERY, up to the photon quota, so a run's count is fixed. */
    private cameraPassesFrom = 0;
    private cameraPassesSince = 0;
    private passesSinceFold = 0;
    private lastFoldMs = 0;
    /** When the last fold's numbers came in. */
    private lastReadoutMs = 0;
    /** Time spent tracing this run, s. */
    private traceSeconds = 0;
    private passesPerFrame = 2;
    private paused = false;
    private pixels: Uint8ClampedArray | null = null;
    private overlayKey = '';
    /** The world's camera as it stands, as the study placed it, and as the tallies saw it. */
    private camera: CameraSensorSpec | null = null;
    private studyCamera: CameraSensorSpec | null = null;
    private tracedCamera: CameraSensorSpec | null = null;
    /** How many times finer than the study's the picture is, and the world as the study wrote it, for its own checks and results. */
    private pictureScale = 1;
    private writtenWorld: LightWorld | null = null;
    /** Where the user moved it, kept through rebuilds and comparisons while the study is open; null at the study's viewpoint. */
    private movedCamera: CameraSensorSpec | null = null;
    /** The camera a study without one was given from the viewport, kept while the study is open. */
    private givenCamera: CameraSensorSpec | null = null;
    /** The camera moved and its picture has not started again yet; and when it last moved. */
    private cameraPending = false;
    private cameraMovedMs = 0;
    /** What the study's own viewpoint had gathered when the camera left it. */
    private studyTallies: CameraTallies | null = null;
    private studyCameraReadout: CameraReadout | null = null;
    /** The live picture: samples per pixel so far, passes ever run, and the photons its grids held when it began. */
    private liveSamples = 0;
    private livePasses = 0;
    private livePhotons = 0;
    /** The live picture's samples when its exposure was last metered. */
    private meteredSamples = 0;
    private tracedShare = 0;
    /** The luminance shown as white at 0 EV: as metered, and as shown while it eases there. */
    private targetWhite = 0;
    private shownWhite = 0;
    /** A study was just opened: show its picture if it has a camera, the model if not. */
    private chooseView = true;

    /** The batch's queue, the job it is on, and where to return afterwards. */
    private jobQueue: BatchJob[] = [];
    private job: BatchJob | null = null;
    private jobRunStarted = false;
    private batchReturnTo: string | null = null;
    private batchEnded: (() => void) | null = null;

    constructor(private readonly host: LightSessionHost) {
        this.state = {
            status: 'starting',
            message: 'Starting the light tracer…',
            studies: [],
            studyId: null,
            studyTitle: 'Light study',
            studyDescription: '',
            params: {},
            paramSpecs: [],
            overriddenKeys: [],
            geometryLabel: null,
            emission: null,
            readout: null,
            photonBudget: 0,
            band: 'visible',
            photonsPerSecond: 0,
            scale: 'linear',
            exposureEv: 0,
            whiteBalance: 'source',
            shoulder: true,
            denoise: true,
            fullPicture: false,
            pictureOpen: false,
            picture: null,
            checks: [],
            checksError: null,
            results: [],
            resultsError: null,
            sensors: [],
            selectedSensorId: null,
            suite: null,
            comparisons: [],
            comparison: null,
            record: null,
            recordError: null,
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

        // Studies first, so the geometry's first delivery builds the real study.
        this.catalogUnsubscribe = this.host.studies.subscribe((entries) => this.onCatalog(entries));
        this.subscribeGeometry('printed');
        // A pinned scene's files (or the presets) changed: build again.
        this.libraryUnsubscribe = this.host.geometryLibrary.subscribe(() => this.rebuild());
        this.frameHandle = requestAnimationFrame(this.frame);
    }

    public dispose(): void {
        this.disposed = true;
        if (this.frameHandle !== null) {
            cancelAnimationFrame(this.frameHandle);
            this.frameHandle = null;
        }
        this.catalogUnsubscribe?.();
        this.catalogUnsubscribe = null;
        this.subscription?.close();
        this.subscription = null;
        this.libraryUnsubscribe?.();
        this.libraryUnsubscribe = null;
        this.tracer?.dispose();
        this.tracer = null;
        this.overlayCanvas?.remove();
        this.overlayCanvas = null;
        this.listeners.clear();
    }

    // --- Studies and parameters --------------------------------------------------

    public selectStudy(id: string): void {
        if (id === this.study?.id || this.job) {
            return;
        }
        storeStudyId(id);
        this.publish({ comparison: null });
        this.onCatalog(this.catalogEntries, id);
    }

    public selectSensor(id: string): void {
        if (id === this.state.selectedSensorId || !this.state.sensors.some((sensor) => sensor.id === id)) {
            return;
        }
        this.publish({ selectedSensorId: id });
        this.refreshPixels();
    }

    // --- Batches: the validation suite and comparisons ------------------------------

    /**
     * Runs jobs in turn, each to its photon budget, then returns to `returnTo`.
     * The panel's study and param controls are locked meanwhile.
     */
    private startBatch(jobs: BatchJob[], returnTo: string | null, ended: () => void): void {
        this.jobQueue = jobs;
        this.batchReturnTo = returnTo;
        this.batchEnded = ended;
        this.paused = false;
        this.advanceBatch();
    }

    private advanceBatch(): void {
        const next = this.jobQueue.shift();
        if (next === undefined) {
            this.endBatch();
            return;
        }
        this.job = next;
        this.jobRunStarted = false;
        next.start();
        this.onCatalog(this.catalogEntries, next.studyId);
    }

    private endBatch(): void {
        const returnTo = this.batchReturnTo;
        const ended = this.batchEnded;
        this.job = null;
        this.jobQueue = [];
        this.batchReturnTo = null;
        this.batchEnded = null;
        ended?.();
        this.onCatalog(this.catalogEntries, returnTo ?? undefined);
    }

    /** Stops the running batch; the job in progress reports `Stopped.` */
    public stopBatch(): void {
        if (!this.job) {
            return;
        }
        this.job.failed('Stopped.');
        this.jobQueue = [];
        this.endBatch();
    }

    /** Called every frame while a batch runs: closes the current job once it is done or broken. */
    private pollBatch(status: LightSessionStatus): void {
        const job = this.job;
        if (!job) {
            return;
        }
        if (status === 'error') {
            job.failed(this.statusMessage());
            this.advanceBatch();
            return;
        }
        if (status !== 'done' || !this.jobRunStarted) {
            return;
        }
        job.done();
        this.advanceBatch();
    }

    /**
     * Runs every `validation-*` study in turn, each with its committed
     * defaults (session overrides are set aside) to its photon budget, and
     * collects the checks (OPTICS-PLAN.md section 6). Returns to the study
     * that was open when it finishes.
     */
    public runValidationSuite(): void {
        const ids = this.catalogEntries.map((entry) => entry.id).filter((id) => id.startsWith(VALIDATION_PREFIX));
        if (ids.length === 0 || this.job) {
            return;
        }
        this.publish({
            suite: {
                running: true,
                entries: ids.map((id) => ({
                    id,
                    title: this.catalogEntries.find((entry) => entry.id === id)?.title ?? id,
                    status: 'pending',
                    checks: [],
                    message: null,
                })),
            },
        });
        const jobs = ids.map((id): BatchJob => ({
            studyId: id,
            overrides: {},
            start: () => this.updateSuiteEntry(id, { status: 'running' }),
            failed: (message) => this.updateSuiteEntry(id, { status: 'error', message }),
            done: () => {
                const { checks, checksError } = this.state;
                const passed = !checksError && checks.length > 0 && checks.every((check) => Math.abs(check.deviationSigma) <= CHECK_TOLERANCE_SIGMA);
                this.updateSuiteEntry(id, {
                    status: passed ? 'passed' : 'failed',
                    checks,
                    message: checksError ?? (checks.length === 0 ? 'The study declares no checks.' : null),
                });
            },
        }));
        this.startBatch(jobs, this.study?.id ?? null, () => {
            if (this.state.suite) {
                this.publish({ suite: { ...this.state.suite, running: false } });
            }
        });
    }

    private updateSuiteEntry(id: string, patch: Partial<SuiteEntry>): void {
        const suite = this.state.suite;
        if (!suite) {
            return;
        }
        this.publish({
            suite: {
                ...suite,
                entries: suite.entries.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
            },
        });
    }

    /**
     * Runs the open study's variants, or one of its sweeps, each run on top
     * of the session's params and to its photon budget, keeping every run's
     * figures and plane readouts for the side-by-side view.
     */
    public runComparison(id: string): void {
        const study = this.study;
        const comparison = study?.definition?.comparisons.find((candidate) => candidate.id === id);
        if (!study || !comparison || this.job) {
            return;
        }
        const base = { ...(this.overrides() ?? {}) };
        const param = comparison.param ? this.paramSpecs().find((spec) => spec.key === comparison.param) ?? null : null;
        this.publish({
            comparison: {
                studyId: study.id,
                id: comparison.id,
                label: comparison.label,
                kind: comparison.kind,
                param,
                base,
                running: true,
                runs: comparison.runs.map((run) => ({
                    label: run.label,
                    x: run.x,
                    overrides: { ...base, ...run.params },
                    status: 'pending',
                    message: null,
                    photons: 0,
                    figures: [],
                    planes: [],
                })),
            },
        });
        const jobs = comparison.runs.map((run, index): BatchJob => ({
            studyId: study.id,
            overrides: { ...base, ...run.params },
            start: () => this.updateComparisonRun(index, { status: 'running' }),
            failed: (message) => this.updateComparisonRun(index, { status: 'error', message }),
            done: () => {
                const readout = this.state.readout;
                this.updateComparisonRun(index, {
                    status: 'done',
                    photons: readout?.photons ?? 0,
                    figures: readout ? this.figures(readout) : [],
                    planes: (readout?.sensors ?? []).filter((sensor): sensor is PlaneReadout => sensor.kind === 'plane'),
                    message: this.state.resultsError ?? this.state.checksError,
                });
            },
        }));
        this.startBatch(jobs, study.id, () => {
            if (this.state.comparison) {
                this.publish({ comparison: { ...this.state.comparison, running: false } });
            }
        });
    }

    private updateComparisonRun(index: number, patch: Partial<ComparisonRun>): void {
        const comparison = this.state.comparison;
        if (!comparison) {
            return;
        }
        this.publish({
            comparison: {
                ...comparison,
                runs: comparison.runs.map((run, candidate) => (candidate === index ? { ...run, ...patch } : run)),
            },
        });
    }

    /** The comparison as JSON: the base, and each run's params and figures. */
    public exportComparison(): { name: string; json: string } | null {
        const comparison = this.state.comparison;
        const study = this.catalogEntries.find((entry) => entry.id === comparison?.studyId);
        if (!comparison || !study) {
            return null;
        }
        const record = {
            study: study.id,
            comparison: comparison.id,
            files: Object.fromEntries(study.files.map((file) => [file.name, `fnv1a:${file.hash}`])),
            base: comparison.base,
            runs: comparison.runs.map((run) => ({
                label: run.label,
                ...(run.x !== null ? { x: run.x } : {}),
                params: resolveStudyParams(study.definition?.params ?? [], run.overrides),
                status: run.status,
                photons: run.photons,
                figures: run.figures,
            })),
        };
        const slug = comparison.id.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
        return { name: `light-${study.id}-${slug}.json`, json: `${JSON.stringify(record, null, 4)}\n` };
    }

    public setParam(key: string, value: number): void {
        const spec = this.paramSpecs().find((candidate) => candidate.key === key);
        const overrides = this.overrides();
        if (!spec || !overrides || this.job) {
            return;
        }
        const clamped = clampStudyParam(spec, value);
        if (clamped === spec.defaultValue) {
            delete overrides[key];
        } else {
            overrides[key] = clamped;
        }
        this.rebuild();
    }

    public resetParam(key: string): void {
        const overrides = this.overrides();
        if (overrides) {
            delete overrides[key];
            this.rebuild();
        }
    }

    public resetAllParams(): void {
        if (this.study) {
            this.overridesByStudy.set(this.study.id, {});
            this.rebuild();
        }
    }

    /**
     * The session's overrides as code to paste into the study's params, which
     * is how an exploration becomes a committed study (OPTICS-PLAN.md 4.10).
     */
    public overridesAsCode(): string | null {
        const overrides = this.overrides();
        if (!this.study || !overrides || Object.keys(overrides).length === 0) {
            return null;
        }
        const lines = Object.entries(overrides).map(([key, value]) => `    ${key}: { default: ${formatNumber(value)} },`);
        return [`// studies/${this.study.id}/study.ts: new defaults for these params`, ...lines].join('\n');
    }

    private catalogEntries: StudyEntry[] = [];

    private onCatalog(entries: StudyEntry[], requestedId?: string): void {
        this.catalogEntries = entries;
        const preferred = requestedId ?? this.study?.id ?? readStoredStudyId() ?? DEFAULT_STUDY_ID;
        const entry = entries.find((candidate) => candidate.id === preferred)
            ?? entries.find((candidate) => candidate.id === DEFAULT_STUDY_ID)
            ?? entries[0]
            ?? null;
        if (entry?.id !== this.study?.id) {
            this.camera = null;
            this.studyCamera = null;
            this.movedCamera = null;
            this.givenCamera = null;
            this.targetWhite = 0;
            this.shownWhite = 0;
            this.chooseView = true;
        }
        this.study = entry;
        if (entry && !this.overridesByStudy.has(entry.id)) {
            this.overridesByStudy.set(entry.id, {});
        }
        // A changed source keeps overrides whose params still exist.
        const overrides = this.overrides();
        if (overrides && entry?.definition) {
            const keys = new Set(entry.definition.params.map((spec) => spec.key));
            for (const key of Object.keys(overrides)) {
                if (!keys.has(key)) {
                    delete overrides[key];
                }
            }
        }
        this.publish({
            studies: entries.map((candidate) => ({ id: candidate.id, title: candidate.title, error: candidate.error })),
            studyId: entry?.id ?? null,
            studyTitle: entry?.title ?? 'No study',
            studyDescription: entry?.definition?.description ?? '',
            recordError: entry?.recordError ?? null,
            comparisons: (entry?.definition?.comparisons ?? []).map((comparison) => ({ id: comparison.id, label: comparison.label, runs: comparison.runs.length })),
        });
        this.rebuild();
    }

    /** Sets the params to the committed record's, so the next run reproduces it. */
    public useRecordParams(): void {
        const record = this.study?.record;
        if (!this.study || !record || this.job) {
            return;
        }
        const overrides: StudyParamValues = {};
        for (const spec of this.paramSpecs()) {
            const value = record.params[spec.key];
            if (typeof value === 'number' && value !== spec.defaultValue) {
                overrides[spec.key] = clampStudyParam(spec, value);
            }
        }
        this.overridesByStudy.set(this.study.id, overrides);
        this.rebuild();
    }

    /**
     * The run's figures as a result record (OPTICS-PLAN.md section 4.12);
     * committed as `studies/<id>/result.json`, later runs compare against it.
     */
    public exportRecord(): { name: string; json: string } | null {
        const readout = this.state.readout;
        if (!this.study || !readout || !this.emission) {
            return null;
        }
        return {
            name: STUDY_RECORD_FILE,
            json: formatStudyRecord(buildStudyRecord({
                study: this.study.id,
                files: this.study.files,
                params: this.state.params,
                photons: readout.photons,
                figures: this.figures(readout),
            })),
        };
    }

    private figures(readout: WorldReadout): ReturnType<typeof runFigures> {
        return this.emission
            ? runFigures({ readout, emission: this.emission, results: this.state.results, checks: this.state.checks })
            : [];
    }

    private compareRecord(readout: WorldReadout | null): RecordComparison | null {
        const record = this.study?.record;
        if (!this.study || !record) {
            return null;
        }
        return compareWithRecord(record, {
            files: this.study.files,
            params: this.state.params,
            photons: readout?.photons ?? 0,
            figures: readout ? this.figures(readout) : [],
        });
    }

    private overrides(): StudyParamValues | null {
        return this.study ? this.overridesByStudy.get(this.study.id) ?? null : null;
    }

    /** What the run uses: the session's overrides, or the batch job's while one runs. */
    private activeOverrides(): StudyParamValues {
        return this.job ? this.job.overrides : this.overrides() ?? {};
    }

    private paramSpecs(): StudyParamSpec[] {
        return this.study?.definition?.params ?? [];
    }

    public setScale(scale: MapScale): void {
        this.publish({ scale });
        this.refreshPixels();
    }

    public setExposure(exposureEv: number): void {
        this.publish({ exposureEv });
        this.overlayKey = '';
    }

    public setWhiteBalance(whiteBalance: CameraWhiteBalance): void {
        this.publish({ whiteBalance });
        this.overlayKey = '';
    }

    public setShoulder(shoulder: boolean): void {
        this.publish({ shoulder });
        this.overlayKey = '';
    }

    public setDenoise(denoise: boolean): void {
        this.publish({ denoise });
        this.refreshPicture();
    }

    /** Draft (the study's resolution) or full; the run starts again. */
    public setFullPicture(fullPicture: boolean): void {
        if (fullPicture !== this.state.fullPicture && !this.job) {
            this.publish({ fullPicture });
            this.rebuild();
        }
    }

    public togglePause(): void {
        this.paused = !this.paused;
        this.publish({ status: this.currentStatus() });
    }

    public restart(): void {
        this.paused = false;
        this.resetAccumulation();
    }

    /** The selected plane's or body sensor's false-colour map as RGBA8 pixels, row-major with v rows of u bins. */
    public mapPixels(): { pixels: Uint8ClampedArray; width: number; height: number } | null {
        const map = sensorMap(this.selectedReadout());
        return this.pixels && map ? { pixels: this.pixels, width: map.binsU, height: map.binsV } : null;
    }

    private selectedReadout(): SensorReadout | null {
        return this.state.readout?.sensors.find((sensor) => sensor.id === this.state.selectedSensorId) ?? null;
    }

    private selectedPlaneSpec(): PlaneSensorSpec | null {
        const sensor = this.world?.sensors.find((candidate) => candidate.id === this.state.selectedSensorId);
        return sensor?.kind === 'plane' ? sensor : null;
    }

    /**
     * The selected sensor as CSV with a reproducibility header (OPTICS-PLAN.md
     * section 4.12): a plane's bins in lx, the far field's in cd, a body's
     * heat in W/m² or glow in cd/m², or a camera's pixels in cd/m² with their CIE XYZ.
     */
    public exportCsv(): { name: string; csv: string } | null {
        const world = this.world;
        const readout = this.selectedReadout();
        const declared = world?.sensors.find((candidate) => candidate.id === readout?.id);
        const sensor = declared?.kind === 'camera' ? this.tracedCamera : declared;
        if (!world || !readout || !sensor || !this.state.readout) {
            return null;
        }
        const lines = [
            '# implicit light study',
            `# study = ${this.study?.id ?? 'none'} (${this.state.studyTitle})`,
            ...(this.study?.files ?? []).map((file) => `# study_file = studies/${this.study?.id}/${file.name} fnv1a:${file.hash}`),
            `# params = ${JSON.stringify(this.state.params)}`,
            `# overrides = ${JSON.stringify(this.activeOverrides())}`,
            ...(this.bodies.length > 0
                ? this.bodies.map((body) => `# body = ${body.id}: ${body.provenance} ${JSON.stringify({ material: body.material, uniforms: body.uniforms, translateMm: body.translateMm })}`)
                : ['# bodies = none']),
            `# photons = ${readout.kind === 'camera' ? this.accumulator?.cameraPhotons ?? 0 : this.state.readout.photons}`,
            `# seed = ${world.trace.seed}`,
            `# band = ${world.trace.band}`,
            `# portal = ${JSON.stringify(world.trace.portal)}`,
            ...world.emitters.map((emitter) => `# emitter = ${JSON.stringify(emitter)}`),
            `# emitted_in_band_w = ${this.emission?.inBandW ?? 0}`,
            `# emitted_lm = ${this.emission?.luminousLm ?? 0}`,
            `# sensor = ${JSON.stringify(sensor)}`,
            ...this.state.results.map((result) => `# result = ${result.label}: ${result.value}${result.sigma !== null ? ` ± ${result.sigma}` : ''} ${result.unit}`.trimEnd()),
        ];
        if (readout.kind === 'plane' && sensor.kind === 'plane') {
            lines.push('u_mm,v_mm,lux,relative_error');
            const binU = sensor.sizeMm[0] / readout.binsU;
            const binV = sensor.sizeMm[1] / readout.binsV;
            for (let v = 0; v < readout.binsV; v++) {
                for (let u = 0; u < readout.binsU; u++) {
                    const bin = v * readout.binsU + u;
                    lines.push([
                        ((u + 0.5) * binU - sensor.sizeMm[0] / 2).toFixed(3),
                        ((v + 0.5) * binV - sensor.sizeMm[1] / 2).toFixed(3),
                        readout.lux[bin].toPrecision(6),
                        formatError(readout.relativeError[bin]),
                    ].join(','));
                }
            }
        } else if (readout.kind === 'farField') {
            lines.push('gamma_from_deg,gamma_to_deg,c_from_deg,c_to_deg,candela,relative_error');
            for (let row = 0; row < readout.gammaBins; row++) {
                for (let column = 0; column < readout.cBins; column++) {
                    const bin = row * readout.cBins + column;
                    lines.push([
                        formatNumber(row * readout.gammaStepDeg),
                        formatNumber((row + 1) * readout.gammaStepDeg),
                        formatNumber(column * readout.cStepDeg),
                        formatNumber((column + 1) * readout.cStepDeg),
                        readout.candela[bin].toPrecision(6),
                        formatError(readout.relativeError[bin]),
                    ].join(','));
                }
            }
        } else if (readout.kind === 'heat' || readout.kind === 'glow') {
            const values = readout.kind === 'heat' ? readout.wattsPerM2 : readout.luminance;
            lines.push(`from_deg,to_deg,height_from,height_to,${readout.kind === 'heat' ? 'absorbed_w_m2' : 'luminance_cd_m2'},relative_error`);
            for (let row = 0; row < readout.binsV; row++) {
                for (let column = 0; column < readout.binsU; column++) {
                    const bin = row * readout.binsU + column;
                    lines.push([
                        formatNumber((column * 360) / readout.binsU),
                        formatNumber(((column + 1) * 360) / readout.binsU),
                        (row / readout.binsV).toFixed(4),
                        ((row + 1) / readout.binsV).toFixed(4),
                        values[bin].toPrecision(6),
                        formatError(readout.relativeError[bin]),
                    ].join(','));
                }
            }
        } else if (readout.kind === 'camera') {
            lines.push('u_px,v_px,luminance_cd_m2,x,y,z,relative_error');
            for (let v = 0; v < readout.height; v++) {
                for (let u = 0; u < readout.width; u++) {
                    const pixel = v * readout.width + u;
                    lines.push([
                        u,
                        v,
                        readout.luminance[pixel].toPrecision(6),
                        readout.xyz[pixel * 3].toPrecision(6),
                        readout.xyz[pixel * 3 + 1].toPrecision(6),
                        readout.xyz[pixel * 3 + 2].toPrecision(6),
                        formatError(readout.relativeError[pixel]),
                    ].join(','));
                }
            }
        }
        return { name: `light-${this.study?.id ?? 'study'}-${readout.id}.csv`, csv: `${lines.join('\n')}\n` };
    }

    /** The selected far field as IES LM-63 or EULUMDAT photometry. */
    public exportPhotometry(format: 'ies' | 'ldt'): { name: string; text: string } | null {
        const world = this.world;
        const readout = this.selectedReadout();
        if (!world || !this.emission || readout?.kind !== 'farField') {
            return null;
        }
        const { chromaticity } = this.emission;
        const meta = {
            studyId: this.study?.id ?? 'study',
            title: this.state.studyTitle,
            sourceLumens: this.emission.luminousLm,
            inputWatts: world.emitters.reduce((total, emitter) => total + (emitter.power.kind === 'electrical' ? emitter.power.electricalW : 0), 0),
            cct: chromaticity.y > 0 ? correlatedColourTemperature(chromaticity.x, chromaticity.y) : null,
            photons: readout.photons,
            date: new Date().toISOString().slice(0, 10),
        };
        return {
            name: `light-${meta.studyId}-${readout.id}.${format}`,
            text: format === 'ies' ? farFieldToIes(readout, meta) : farFieldToEulumdat(readout, meta),
        };
    }

    // --- World ----------------------------------------------------------------------

    /** Re-runs the study's build(); restarts accumulation. */
    private rebuild(): void {
        if (this.disposed || !this.tracer) {
            return;
        }
        const definition = this.study?.definition ?? null;
        if (!definition) {
            this.studyError = this.study ? `Study '${this.study.id}': ${this.study.error ?? 'not loaded.'}` : 'No light studies were found.';
            this.dropWorld();
            this.publish({ status: 'error', message: this.studyError, paramSpecs: [], params: {}, overriddenKeys: [], checks: [], results: [] });
            return;
        }
        const overrides = this.activeOverrides();
        const params = resolveStudyParams(definition.params, overrides);
        this.publish({ params, paramSpecs: definition.params, overriddenKeys: Object.keys(overrides) });
        if (!this.module) {
            // Waiting for the geometry feed; it delivers on subscribe.
            return;
        }

        const library = this.host.geometryLibrary;
        const scenes: StudyScenes = {
            info: (sceneId, options) => sceneInfo(library.resolve({ sceneId, form: 'solid', uniforms: { ...(options?.uniforms ?? {}) }, beadMm: options?.beadMm ?? null })),
        };
        let world: LightWorld;
        try {
            world = normalizeStudyWorld(definition.build({ params: { ...params }, scene: sceneInfo(this.module), scenes }));
        } catch (error) {
            this.studyError = `studies/${this.study?.id}: build() ${error instanceof Error ? error.message : String(error)}`;
            this.dropWorld();
            this.publish({ status: 'error', message: this.studyError, checks: [], results: [] });
            return;
        }
        this.studyError = null;
        this.measuringBound = false;
        world = this.placeCamera(world);

        // The printed and solid readings come from different feeds; switching
        // re-delivers the module, which rebuilds again.
        const sceneBody = world.bodies.find((body) => body.source.kind === 'scene');
        if (sceneBody?.source.kind === 'scene' && sceneBody.source.form !== this.subscribedForm) {
            this.subscribeGeometry(sceneBody.source.form);
            return;
        }

        try {
            const bodies = resolveBodies(world.bodies, this.module, library);
            if (!bodies) {
                this.measuringBound = true;
                this.dropWorld();
                this.publish({ status: this.currentStatus(), message: this.statusMessage(), checks: [] });
                return;
            }
            this.bodies = bodies;
        } catch (error) {
            this.studyError = `studies/${this.study?.id}: ${error instanceof Error ? error.message : String(error)}`;
            this.dropWorld();
            this.publish({ status: 'error', message: this.studyError, checks: [], results: [] });
            return;
        }
        this.world = world;
        // The tracer finds emissive bodies' cells again on its next pass.
        this.tracer.surfaceError = null;
        this.updateWorldBounds(world, bodiesBounds(this.bodies));

        const key = world.emitters.map((emitter) => spectrumKey(emitter.spectrum, world.trace.band)).join('|');
        if (this.spectrumKey !== key) {
            this.tracer.setSpectra(world.emitters.map((emitter) => emissionSpectrum(emitter.spectrum, world.trace.band).cdf), world.trace.band);
            this.spectrumKey = key;
        }
        this.emission = emissionSummary(world.emitters, world.trace.band);

        const programs = this.bodies.map((body) => body.program);
        // A failed compile is retried with whatever source comes next.
        this.compileError = null;
        const localBounds = this.bodies.some((body) => body.lipschitz >= LOCAL_BOUNDS_FROM);
        const glow = world.sensors.some((sensor) => sensor.kind === 'glow');
        this.tracer.requestTraceProgram(
            traceProgramKey(programs, this.tracer.eventOutputs, localBounds, glow),
            composeTraceFragmentSource(programs, this.tracer.eventOutputs, localBounds, glow),
            localBounds,
        );

        try {
            const needed = eventOutputsNeeded(world);
            if (needed > this.tracer.eventOutputs) {
                throw new Error(`This world's sensors need ${needed} event outputs per trace pass; this GPU offers ${this.tracer.eventOutputs} (each slice takes one, a camera two, its irradiance grid one, glow sensors one, and one is always kept).`);
            }
            this.tracer.setAtlasLayout(layoutAtlas(world.sensors));
        } catch (error) {
            this.studyError = `studies/${this.study?.id}: ${error instanceof Error ? error.message : String(error)}`;
            this.dropWorld();
            this.publish({ status: 'error', message: this.studyError, checks: [], results: [] });
            return;
        }
        const selected = world.sensors.some((sensor) => sensor.id === this.state.selectedSensorId)
            ? this.state.selectedSensorId
            : world.sensors[0]?.id ?? null;
        this.publish({
            geometryLabel: geometryLabel(this.bodies),
            emission: this.emission,
            photonBudget: world.trace.photonBudget,
            band: world.trace.band,
            sensors: world.sensors,
            selectedSensorId: selected,
        });
        this.resetAccumulation();
    }

    /**
     * Sets the picture's camera for a world just built: the study's, or for
     * a study without one, while the picture is open, one looking as the
     * viewport does. A viewpoint the user moved to stays, and a full picture
     * multiplies the camera's resolution. Suite and comparison runs trace the
     * study as written.
     */
    private placeCamera(world: LightWorld): LightWorld {
        let placed = world;
        let camera = world.sensors.find((sensor): sensor is CameraSensorSpec => sensor.kind === 'camera') ?? null;
        const fits = (candidate: LightWorld): boolean => eventOutputsNeeded(candidate) <= (this.tracer?.eventOutputs ?? 0);
        if (!this.job && this.chooseView) {
            this.chooseView = false;
            this.publish({ pictureOpen: camera !== null });
        }
        if (!camera && !this.job && (this.givenCamera || this.state.pictureOpen)) {
            const given = this.givenCamera ?? this.viewportCamera();
            const withCamera = given && { ...world, sensors: [...world.sensors, given] };
            if (withCamera && fits(withCamera)) {
                this.givenCamera = given;
                camera = given;
                placed = withCamera;
            }
        }
        if (camera && !this.job && fits({ ...placed, liveView: true }) && irradianceGridNeeded({ ...placed, liveView: true })) {
            placed = { ...placed, liveView: true };
        }
        this.writtenWorld = placed;
        this.pictureScale = camera && !this.job && this.state.fullPicture ? fullPictureScale(camera.resolution) : 1;
        if (camera && this.pictureScale > 1) {
            const written = camera;
            const finer: CameraSensorSpec = { ...written, resolution: [written.resolution[0] * this.pictureScale, written.resolution[1] * this.pictureScale] };
            placed = { ...placed, sensors: placed.sensors.map((sensor) => (sensor === written ? finer : sensor)) };
            camera = finer;
        }
        const moved = this.job ? null : this.movedCamera;
        this.studyCamera = camera;
        this.camera = camera && moved
            ? { ...camera, position: moved.position, forward: moved.forward, right: moved.right, up: moved.up, distanceMm: moved.distanceMm, fovDeg: moved.fovDeg }
            : camera;
        return placed;
    }

    private subscribeGeometry(form: BodyFormRequest): void {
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
        for (const emitter of world.emitters) {
            if (emitter.kind === 'surface') {
                // Inside its body's box, which is already in.
                continue;
            }
            if (emitter.kind === 'tube') {
                points.push(emitter.a, emitter.b);
            } else if (emitter.kind === 'arc') {
                const r = emitter.arcRadiusMm + emitter.radiusMm;
                points.push(
                    [emitter.center[0] - r, emitter.center[1] - r, emitter.center[2] - r],
                    [emitter.center[0] + r, emitter.center[1] + r, emitter.center[2] + r],
                );
            } else if (emitter.kind === 'helix') {
                const r = emitter.coilRadiusMm + emitter.radiusMm;
                for (const end of [emitter.a, emitter.b]) {
                    points.push([end[0] - r, end[1] - r, end[2] - r], [end[0] + r, end[1] + r, end[2] + r]);
                }
            } else {
                const r = emitter.radiusMm;
                points.push(
                    [emitter.center[0] - r, emitter.center[1] - r, emitter.center[2] - r],
                    [emitter.center[0] + r, emitter.center[1] + r, emitter.center[2] + r],
                );
            }
        }
        for (const sensor of world.sensors) {
            if (sensor.kind !== 'plane') {
                continue;
            }
            for (const su of [-1, 1]) {
                for (const sv of [-1, 1]) {
                    points.push([0, 1, 2].map((axis) => sensor.center[axis]
                        + (sensor.uAxis[axis] * su * sensor.sizeMm[0] + sensor.vAxis[axis] * sv * sensor.sizeMm[1]) / 2) as Vec3);
                }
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

    /** Forgets the traced world so no stale readout outlives a broken study. */
    private dropWorld(): void {
        this.world = null;
        this.bodies = [];
        this.emission = null;
        this.accumulator = null;
        this.pixels = null;
        this.overlayKey = '';
        this.tracer?.clearMap();
        this.publish({ readout: null, picture: null, sensors: [], emission: null, photonsPerSecond: 0, checksError: null, results: [], resultsError: null, record: null, mapVersion: this.state.mapVersion + 1 });
    }

    private resetAccumulation(): void {
        if (!this.world || !this.tracer) {
            return;
        }
        const { camera } = this;
        this.accumulator = new TallyAccumulator(layoutAtlas(this.world.sensors), camera ? camera.resolution[0] * camera.resolution[1] : 0);
        this.tracedCamera = camera;
        this.cameraPending = false;
        this.studyTallies = null;
        this.studyCameraReadout = null;
        this.targetPhotons = this.world.trace.photonBudget;
        this.liveSamples = 0;
        this.livePhotons = 0;
        this.tracedShare = 0;
        this.tracer.clearLive();
        if (this.job && this.study?.id === this.job.studyId) {
            this.jobRunStarted = true;
        }
        this.tracer.dropFold();
        this.tracer.clearTallies();
        this.tracer.resetPhotons();
        this.tracer.clearMap();
        this.passesIssued = 0;
        this.cameraPassesIssued = 0;
        this.cameraPassesFrom = 0;
        this.cameraPassesSince = 0;
        this.passesSinceFold = 0;
        this.lastFoldMs = performance.now();
        this.lastReadoutMs = this.lastFoldMs;
        this.traceSeconds = 0;
        this.pixels = null;
        this.overlayKey = '';
        this.publish({
            readout: null,
            photonBudget: this.targetPhotons,
            picture: this.pictureState(),
            checks: [],
            checksError: null,
            results: [],
            resultsError: null,
            photonsPerSecond: 0,
            status: this.currentStatus(),
            message: this.statusMessage(),
            mapVersion: this.state.mapVersion + 1,
        });
        this.publish({ record: this.compareRecord(null) });
    }

    private currentError(): string | null {
        return this.fatalError ?? this.studyError ?? this.compileError ?? this.geometryError ?? (this.tracer?.surfaceError ? `studies/${this.study?.id}: ${this.tracer.surfaceError}` : null);
    }

    private currentStatus(): LightSessionStatus {
        if (this.currentError()) {
            return 'error';
        }
        if (this.measuringBound || !this.tracer?.hasTraceProgram || this.tracer.isCompiling) {
            return 'compiling';
        }
        if (this.accumulator && this.world && this.accumulator.photons >= this.targetPhotons && this.accumulator.inFlight === 0) {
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
                return this.measuringBound ? 'Measuring the scene\'s distance bound…' : 'Compiling the trace shader…';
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
        if (!tracer || this.fatalError) {
            return;
        }
        if (!world) {
            // A batch moves on from a study that cannot be built.
            this.pollBatch(this.currentStatus());
            return;
        }

        const compile = tracer.pollCompile();
        if (compile.kind === 'swapped') {
            this.compileError = null;
            this.resetAccumulation();
        } else if (compile.kind === 'failed') {
            this.compileError = `Trace shader: ${compile.message}`;
        }

        if (this.accumulator && tracer.isFolding) {
            this.finishFold(this.accumulator, nowMs);
        }

        const moving = this.cameraPending && nowMs - this.cameraMovedMs < CAMERA_REST_MS;
        if (this.cameraPending && !moving && tracer.hasTraceProgram && !tracer.isCompiling) {
            this.settleCamera();
        }

        const status = this.currentStatus();
        if (status !== this.state.status || (status === 'error' && this.state.message !== this.statusMessage())) {
            this.publish({ status, message: this.statusMessage() });
        }
        this.pollBatch(status);
        // The batch may have moved on to another world.
        if (this.world !== world) {
            return;
        }
        const frame = this.traceFrame(world);
        // The live picture first: while the camera moves the photons wait.
        if (status === 'tracing' || status === 'paused' || status === 'done') {
            const before = this.liveSamples;
            this.traceLive(frame, tracer.pendingSubmissions(), moving);
            if (this.liveSamples !== before && (moving || status !== 'tracing')) {
                tracer.markSubmitted();
            }
        }

        // Passes queued behind a fold would hold up its copy, and the page with it.
        if (status === 'tracing' && !moving && this.accumulator && !tracer.isFolding) {
            // Keep a short queue of submitted frames: grow the per-frame pass
            // count while the queue runs dry, hold it while one extra frame is
            // in flight, and back off once the queue is full, so the GPU stays
            // busy without the UI falling behind.
            const pending = tracer.pendingSubmissions();
            // Each slot launches its share of the budget. When a photon writes
            // only its terminal event (no slices, no camera) it ends in the
            // pass that launched it, so `quota` passes run the budget exactly;
            // otherwise some photons need more passes, and the run goes on
            // until a fold finds every slot finished.
            const quota = Math.ceil(this.targetPhotons / PHOTONS_PER_BATCH);
            const multiPass = eventOutputsNeeded(world) > 1;
            if (pending >= MAX_FRAMES_IN_FLIGHT) {
                this.passesPerFrame = Math.max(1, Math.floor(this.passesPerFrame * 0.75));
            } else {
                if (pending < MAX_FRAMES_IN_FLIGHT - 1) {
                    this.passesPerFrame = Math.min(MAX_PASSES_PER_FRAME, Math.max(this.passesPerFrame + 1, Math.ceil(this.passesPerFrame * 1.25)));
                }
                const passes = multiPass ? this.passesPerFrame : Math.max(0, Math.min(this.passesPerFrame, quota - this.passesIssued));
                if (passes > 0) {
                    tracer.trace(frame, passes, quota);
                    this.passesIssued += passes;
                    this.passesSinceFold += passes;
                    const cameraPasses = Math.floor((Math.min(this.passesIssued, quota) - this.cameraPassesFrom) / CAMERA_PASS_EVERY) - this.cameraPassesSince;
                    if (cameraPasses > 0 && this.camera) {
                        tracer.traceCamera(frame, this.cameraPassesIssued, cameraPasses);
                        this.cameraPassesIssued += cameraPasses;
                        this.cameraPassesSince += cameraPasses;
                    }
                    tracer.markSubmitted();
                }
            }

            // Once every launch may have happened, fold as often as they come back to see the run finish.
            const interval = this.pictureScale > 1 ? FULL_FOLD_INTERVAL_MS : FOLD_INTERVAL_MS;
            if (this.passesSinceFold > 0
                && (nowMs - this.lastFoldMs >= interval || this.passesSinceFold * PHOTONS_PER_BATCH >= MAX_PHOTONS_PER_FOLD || this.passesIssued >= quota)) {
                tracer.beginFold();
                this.passesSinceFold = 0;
                this.lastFoldMs = nowMs;
            }
        }

        this.drawOverlay();
    };

    private traceFrame(world: LightWorld): TraceFrame {
        return {
            world,
            camera: this.camera,
            bodies: this.bodies,
            bodiesBounds: bodiesBounds(this.bodies),
            worldCenter: this.worldCenter,
            worldRadius: this.worldRadius,
            emitterInBandW: this.emission?.emitterInBandW ?? [],
            emissionXyz: this.emission?.xyzPerWatt ?? [0, 0, 0],
        };
    }

    /** Publishes the fold under way if it has come back. */
    private finishFold(accumulator: TallyAccumulator, nowMs: number): void {
        const before = accumulator.photons;
        if (!this.tracer?.finishFold(accumulator, false)) {
            return;
        }
        // Since the last fold: the time a moving camera held the photons back does not count.
        const elapsedS = Math.max(1e-3, (nowMs - this.lastReadoutMs) / 1000);
        this.traceSeconds += Math.min(elapsedS, 2);
        this.lastReadoutMs = nowMs;
        this.publishReadout();
        if (accumulator.photons > before) {
            this.publish({ photonsPerSecond: accumulator.photons / this.traceSeconds });
        }
    }

    private publishReadout(): void {
        const { world, accumulator, emission } = this;
        if (!world || !accumulator || !emission) {
            return;
        }
        const readout = readWorld(accumulator, world, emission, this.tracer?.surfaceAreas ?? new Map());
        const studied = this.studyReadout(readout);
        this.publish({
            readout,
            ...this.runChecks(studied, this.writtenWorld ?? world),
            ...this.runResults(studied, this.writtenWorld ?? world),
            status: this.currentStatus(),
            message: this.statusMessage(),
        });
        // After the publish: the figures read this fold's results and checks.
        this.publish({ record: this.compareRecord(readout) });
        this.refreshPixels();
        this.refreshPicture();
    }

    private refreshPixels(): void {
        const readout = this.selectedReadout();
        const map = sensorMap(readout);
        if (!this.tracer) {
            return;
        }
        this.pixels = map ? renderFalseColour(map.values, map.binsU, map.binsV, map.scale, this.state.scale) : null;
        if (this.pixels && map && readout?.kind === 'plane') {
            this.tracer.setMapPixels(this.pixels, map.binsU, map.binsV);
        } else {
            this.tracer.clearMap();
        }
        this.overlayKey = '';
        this.publish({ mapVersion: this.state.mapVersion + 1 });
    }

    /** The study's reported figures (benchmarks). */
    private runResults(readout: WorldReadout, world: LightWorld): Pick<LightSessionState, 'results' | 'resultsError'> {
        const results = this.study?.definition?.results;
        if (!results || !this.emission) {
            return { results: [], resultsError: null };
        }
        try {
            const values = results({ params: { ...this.state.params }, world, readout, emission: this.emission });
            if (!Array.isArray(values)) {
                return { results: [], resultsError: 'results() must return an array.' };
            }
            return {
                results: values
                    .filter((value) => value && typeof value.value === 'number')
                    .map((value) => ({
                        label: String(value.label),
                        unit: String(value.unit ?? ''),
                        value: value.value,
                        sigma: typeof value.sigma === 'number' && Number.isFinite(value.sigma) ? value.sigma : null,
                    })),
                resultsError: null,
            };
        } catch (error) {
            return { results: [], resultsError: `results(): ${error instanceof Error ? error.message : String(error)}` };
        }
    }

    /** The study's own checks (validation studies), judged in units of σ. */
    private runChecks(readout: WorldReadout, world: LightWorld): Pick<LightSessionState, 'checks' | 'checksError'> {
        const checks = this.study?.definition?.checks;
        if (!checks || !this.emission) {
            return { checks: [], checksError: null };
        }
        try {
            const results = checks({ params: { ...this.state.params }, world, readout, emission: this.emission });
            if (!Array.isArray(results)) {
                return { checks: [], checksError: 'checks() must return an array.' };
            }
            return {
                checks: results
                    .filter((check) => check && Number.isFinite(check.expected) && Number.isFinite(check.measured) && check.sigma > 0)
                    .map((check) => ({
                        label: String(check.label),
                        unit: String(check.unit ?? ''),
                        expected: check.expected,
                        measured: check.measured,
                        sigma: check.sigma,
                        deviationSigma: (check.measured - check.expected) / check.sigma,
                    })),
                checksError: null,
            };
        } catch (error) {
            return { checks: [], checksError: `checks(): ${error instanceof Error ? error.message : String(error)}` };
        }
    }

    // --- The picture --------------------------------------------------------------

    /** Shows the camera's picture in the viewport instead of the model. A study without a camera gets one, from the viewport. */
    public setPictureOpen(open: boolean): void {
        if (open === this.state.pictureOpen) {
            return;
        }
        this.publish({ pictureOpen: open });
        this.overlayKey = '';
        if (open && this.world && !this.camera && !this.job) {
            this.rebuild();
        } else {
            this.refreshPicture();
        }
    }

    /** Turns the picture's camera about its target, radians. */
    public orbitPicture(yaw: number, pitch: number): void {
        this.moveCamera((camera) => orbitCamera(camera, yaw, pitch));
    }

    /** Shifts the picture's camera sideways, in picture heights. */
    public panPicture(right: number, up: number): void {
        this.moveCamera((camera) => panCamera(camera, right, up));
    }

    public dollyPicture(factor: number): void {
        this.moveCamera((camera) => dollyCamera(camera, factor));
    }

    /** The lens: the vertical field of view, degrees. */
    public setPictureFov(fovDeg: number): void {
        this.moveCamera((camera) => ({ ...camera, fovDeg: Math.max(5, Math.min(120, fovDeg)) }));
    }

    /** Back to where the study put its camera; what it had gathered there comes back too. */
    public resetPictureCamera(): void {
        this.moveCamera(() => this.studyCamera);
    }

    /** Looks from where the model viewport does. */
    public pictureFromViewport(): void {
        this.moveCamera((camera) => {
            const view = this.viewportCamera();
            return view && { ...view, id: camera.id, resolution: camera.resolution };
        });
    }

    /** The camera to write into the study's source, and the one the source places now. */
    public cameraToSave(): { studyId: string; from: CameraView; to: CameraView } | null {
        const { study, studyCamera, camera } = this;
        return study && studyCamera && camera && !this.job
            ? { studyId: study.id, from: cameraView(studyCamera), to: cameraView(camera) }
            : null;
    }

    private moveCamera(move: (camera: CameraSensorSpec) => CameraSensorSpec | null): void {
        const next = this.camera && !this.job ? move(this.camera) : null;
        if (!next) {
            return;
        }
        this.camera = next;
        this.movedCamera = sameView(next, this.studyCamera) ? null : next;
        this.cameraMovedMs = performance.now();
        this.cameraPending = !sameView(next, this.tracedCamera);
        this.liveSamples = 0;
        this.overlayKey = '';
        this.publish({ picture: this.pictureState() });
    }

    /**
     * The camera has come to rest somewhere new: its picture starts again
     * there, while every other sensor goes on gathering. The study's own
     * viewpoint is set aside and put back on return, so its figures and
     * checks never mix two viewpoints (studyReadout()).
     */
    private settleCamera(): void {
        const { world, accumulator, tracer, camera } = this;
        const index = world?.sensors.findIndex((sensor) => sensor.kind === 'camera') ?? -1;
        if (!world || !accumulator || !tracer || !camera || index < 0) {
            return;
        }
        this.cameraPending = false;
        tracer.finishFold(accumulator, true);
        if (this.passesSinceFold > 0) {
            tracer.beginFold();
            tracer.finishFold(accumulator, true);
            this.passesSinceFold = 0;
        }
        this.lastFoldMs = performance.now();
        this.lastReadoutMs = this.lastFoldMs;
        const wasStudy = sameView(this.tracedCamera, this.studyCamera);
        const slot = accumulator.layout.slots[index];
        if (wasStudy && this.emission && accumulator.cameraPhotons > 0) {
            const seen = readWorld(accumulator, world, this.emission, this.tracer?.surfaceAreas ?? new Map()).sensors[index];
            this.studyCameraReadout = seen.kind === 'camera' ? binCamera(seen, this.pictureScale) : null;
        }
        const taken = accumulator.takeCamera(slot);
        if (wasStudy) {
            this.studyTallies = taken;
        }
        this.tracedCamera = camera;
        if (sameView(camera, this.studyCamera) && this.studyTallies) {
            accumulator.restoreCamera(slot, this.studyTallies);
            this.studyTallies = null;
        }
        // The picture gets the study's photon budget wherever it looks from.
        this.targetPhotons = accumulator.photons + Math.max(0, world.trace.photonBudget - accumulator.cameraPhotons);
        this.passesIssued = Math.ceil(accumulator.photons / PHOTONS_PER_BATCH);
        this.cameraPassesFrom = this.passesIssued;
        this.cameraPassesSince = 0;
        this.tracedShare = 0;
        if (this.pictureScale > 1) {
            // The moving picture was drawn at the study's resolution.
            this.liveSamples = 0;
        }
        this.publish({ photonBudget: this.targetPhotons, status: this.currentStatus(), message: this.statusMessage() });
        if (accumulator.cameraPhotons > 0) {
            this.publishReadout();
        }
    }

    /** The readout the study's own figures and checks see: its camera's picture where, and as coarse as, the study placed it, or none. */
    private studyReadout(readout: WorldReadout): WorldReadout {
        const atStudy = sameView(this.tracedCamera, this.studyCamera);
        if (atStudy && this.pictureScale === 1) {
            return readout;
        }
        return {
            ...readout,
            sensors: readout.sensors.flatMap((sensor): SensorReadout[] => {
                if (sensor.kind !== 'camera') {
                    return [sensor];
                }
                const seen = atStudy ? binCamera(sensor, this.pictureScale) : this.studyCameraReadout;
                return seen ? [seen] : [];
            }),
        };
    }

    private pictureState(): PictureState | null {
        const { camera } = this;
        if (!camera) {
            return null;
        }
        return {
            width: camera.resolution[0],
            height: camera.resolution[1],
            fovDeg: camera.fovDeg,
            moved: !sameView(camera, this.studyCamera),
            given: this.givenCamera !== null,
            live: this.world?.liveView ?? false,
            whiteNits: this.targetWhite,
        };
    }

    /** The traced picture at the camera's present viewpoint, for readings; null while it moves or before any light. */
    public pictureReadout(): CameraReadout | null {
        if (this.cameraPending) {
            return null;
        }
        const readout = this.state.readout?.sensors.find((sensor) => sensor.kind === 'camera');
        return readout?.kind === 'camera' ? readout : null;
    }

    /** The viewport camera as a camera sensor in mm, framed like the viewport (its shorter side spans 2 / focal). */
    private viewportCamera(): CameraSensorSpec | null {
        const camera = this.host.camera();
        const canvas = this.overlayCanvas;
        if (!camera || !canvas || !this.module || canvas.clientWidth <= 0 || canvas.clientHeight <= 0) {
            return null;
        }
        const aspect = canvas.clientWidth / canvas.clientHeight;
        const long = VIEW_CAMERA_PIXELS;
        const resolution: [number, number] = aspect >= 1
            ? [long, Math.max(8, Math.round(long / aspect))]
            : [Math.max(8, Math.round(long * aspect)), long];
        const tanV = 1 / (camera.focalLength * Math.min(aspect, 1));
        const unit = (v: { x: number; y: number; z: number }): Vec3 => {
            const length = Math.hypot(v.x, v.y, v.z) || 1;
            return [v.x / length, v.y / length, v.z / length];
        };
        const mm = this.module.unitsToMm;
        const position: Vec3 = [camera.position.x * mm, camera.position.y * mm, camera.position.z * mm];
        const forward = unit(camera.forward);
        const { min, max } = this.module.bounds;
        const ahead = [0, 1, 2].reduce((sum, axis) => sum + (((min[axis] + max[axis]) / 2) * mm - position[axis]) * forward[axis], 0);
        return {
            kind: 'camera',
            id: VIEW_CAMERA_ID,
            position,
            forward,
            right: unit(camera.right),
            up: unit(camera.up),
            distanceMm: Math.max(1, ahead),
            fovDeg: (2 * Math.atan(tanV) * 180) / Math.PI,
            resolution,
        };
    }

    /** Hands the traced picture to the tracer, weighs it against the live one, and meters the exposure. */
    private refreshPicture(): void {
        const { tracer, world, camera, emission } = this;
        if (!tracer || !world || !camera || !this.state.pictureOpen) {
            return;
        }
        const readout = this.pictureReadout();
        if (readout) {
            tracer.setTracedPicture(readout);
            const error = this.state.denoise ? tracer.denoisePicture(this.traceFrame(world)) : medianLitError(readout);
            this.tracedShare = 1 / (1 + (error / LIVE_PICTURE_ERROR) ** 2);
        }
        let white = this.liveSamples > 0 ? 0 : readout?.scaleLuminance ?? 0;
        if (this.liveSamples > 0 && this.liveSamples !== this.meteredSamples && emission) {
            this.meteredSamples = this.liveSamples;
            const sums = tracer.readLive();
            if (sums) {
                const nits = LUMENS_PER_WATT_AT_PEAK * emission.inBandW * 1e6;
                const luminance = new Float64Array(sums.length / 4);
                for (let pixel = 0; pixel < luminance.length; pixel++) {
                    luminance[pixel] = sums[pixel * 4 + 3] > 0 ? (sums[pixel * 4 + 1] / sums[pixel * 4 + 3]) * nits : 0;
                }
                white = litPercentile(luminance, 0.99, 0);
            }
        }
        if (white > 0) {
            this.targetWhite = white;
        }
        this.overlayKey = '';
        this.publish({ picture: this.pictureState() });
    }

    private pictureLook(): PictureLook {
        return {
            tracedShare: this.cameraPending ? 0 : this.tracedShare,
            evenError: this.state.denoise ? LIVE_PICTURE_ERROR : 0,
            toRgb: displayMatrix(this.state.whiteBalance === 'source' ? this.emission?.chromaticity ?? null : null),
            whiteNits: this.shownWhite / 2 ** this.state.exposureEv,
            shoulder: this.state.shoulder,
            liveNits: this.liveSamples > 0 ? LUMENS_PER_WATT_AT_PEAK * (this.emission?.inBandW ?? 0) * 1e6 : 0,
        };
    }

    /** Adds to the live picture: from nothing after a move, and over again as the grids it reads fill up. */
    private traceLive(frame: TraceFrame, pending: number, moving: boolean): void {
        const { tracer, accumulator } = this;
        if (!tracer || !accumulator || !frame.world.liveView || !frame.camera || !this.state.pictureOpen || pending >= MAX_FRAMES_IN_FLIGHT || accumulator.photons === 0) {
            return;
        }
        if (this.liveSamples >= LIVE_SAMPLES && accumulator.photons > this.livePhotons * 1.5) {
            this.liveSamples = 0;
        }
        if (this.liveSamples >= LIVE_SAMPLES) {
            return;
        }
        if (this.liveSamples === 0) {
            tracer.clearLive();
            this.livePhotons = accumulator.photons;
        }
        const count = pending === 0 ? 4 : 2;
        // Moving, a full picture is drawn at the study's resolution, to keep up.
        const scale = moving ? this.pictureScale : 1;
        const camera = { ...frame.camera, resolution: frame.camera.resolution.map((size) => size / scale) as [number, number] };
        tracer.traceLive({ ...frame, camera }, this.livePasses, count);
        this.livePasses += count;
        this.liveSamples += count;
        this.overlayKey = '';
        if (this.liveSamples >= LIVE_SAMPLES) {
            this.refreshPicture();
        }
    }

    /** The picture as shown, as a PNG's pixels (row 0 at the top), at least 1024 across. */
    public exportPicture(): { name: string; pixels: Uint8ClampedArray; width: number; height: number } | null {
        const { tracer, camera } = this;
        if (!tracer || !camera) {
            return null;
        }
        const factor = Math.max(1, Math.ceil(1024 / Math.max(...camera.resolution)));
        const [width, height] = camera.resolution.map((size) => size * factor);
        const upward = tracer.readPicture(camera, this.pictureLook(), width, height);
        const pixels = new Uint8ClampedArray(upward.length);
        for (let row = 0; row < height; row++) {
            pixels.set(upward.subarray(row * width * 4, (row + 1) * width * 4), (height - 1 - row) * width * 4);
        }
        const { exposureEv, whiteBalance, shoulder } = this.state;
        return {
            name: `light-${this.study?.id ?? 'study'}-${camera.id}-${exposureEv >= 0 ? '+' : ''}${exposureEv}ev-${whiteBalance === 'source' ? 'source' : 'd65'}-${shoulder ? 'shoulder' : 'clip'}.png`,
            pixels,
            width,
            height,
        };
    }

    private drawPicture(canvas: HTMLCanvasElement): void {
        const { tracer, camera } = this;
        if (!tracer || !camera) {
            return;
        }
        if (this.targetWhite > 0 && this.shownWhite !== this.targetWhite) {
            // The exposure eases to a new reading instead of jumping.
            const step = Math.log(this.targetWhite / (this.shownWhite || this.targetWhite));
            this.shownWhite = this.shownWhite > 0 && Math.abs(step) > 0.005 ? this.shownWhite * Math.exp(step * 0.12) : this.targetWhite;
            this.overlayKey = '';
        }
        const key = `picture:${canvas.width}x${canvas.height}`;
        if (key === this.overlayKey) {
            return;
        }
        this.overlayKey = key;
        tracer.drawPicture(camera, this.pictureLook(), fitPicture(canvas.width, canvas.height, camera.resolution));
    }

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
        if (this.state.pictureOpen && this.camera) {
            this.drawPicture(canvas);
            return;
        }
        const key = `${width}x${height}:${JSON.stringify(camera)}:${this.state.mapVersion}`;
        if (key === this.overlayKey) {
            return;
        }
        this.overlayKey = key;
        const mmToScene = 1 / (this.module?.unitsToMm ?? 1);
        tracer.drawOverlay(camera, world, this.camera, this.bodies, this.selectedPlaneSpec(), mmToScene, this.worldCenter);
    }

    private fail(message: string): void {
        this.fatalError = message;
        this.publish({ status: 'error', message });
    }
}

/** Where a camera's picture sits in a box of this size: as large as fits, centred (x, y, width, height). */
export function fitPicture(width: number, height: number, resolution: readonly number[]): [number, number, number, number] {
    const scale = Math.min(width / resolution[0], height / resolution[1]);
    const [w, h] = [resolution[0] * scale, resolution[1] * scale];
    return [(width - w) / 2, (height - h) / 2, w, h];
}

/** The largest whole multiple of a resolution within the full picture's limits. */
function fullPictureScale([width, height]: readonly number[]): number {
    return Math.max(1, Math.floor(Math.min(FULL_PICTURE_SIDE / Math.max(width, height), Math.sqrt(FULL_PICTURE_PIXELS / (width * height)))));
}

function sameView(a: CameraSensorSpec | null, b: CameraSensorSpec | null): boolean {
    return a === b || (a !== null && b !== null && a.fovDeg === b.fovDeg
        && [0, 1, 2].every((axis) => a.position[axis] === b.position[axis] && a.forward[axis] === b.forward[axis] && a.up[axis] === b.up[axis]));
}

/** The median relative error over a sample of the picture's lit pixels; infinite when none is. */
function medianLitError(readout: CameraReadout): number {
    const errors: number[] = [];
    for (let pixel = 0; pixel < readout.luminance.length; pixel += 7) {
        if (readout.luminance[pixel] > 0) {
            errors.push(readout.relativeError[pixel]);
        }
    }
    errors.sort((a, b) => a - b);
    return errors.length > 0 ? errors[errors.length >> 1] : Infinity;
}

/** "following Sphere, bound 1.00 · pinned …": the scenes and shapes a world traces, for the panel header. */
function geometryLabel(bodies: TraceBody[]): string | null {
    const parts = new Set<string>();
    for (const body of bodies) {
        if (body.sceneTitle !== null) {
            parts.add(`${body.followsScene ? 'following' : 'pinned'} ${body.sceneTitle}, bound ${body.lipschitz.toFixed(2)}`);
        } else if (body.fromShape) {
            parts.add(`shape '${body.id}', bound ${body.lipschitz.toFixed(2)}`);
        }
    }
    return parts.size > 0 ? [...parts].join(' · ') : null;
}

function sceneInfo(module: GeometryModule): StudySceneInfo {
    const boundsMm = scaleBounds(module.bounds, module.unitsToMm);
    return {
        title: module.title,
        boundsMm,
        centerMm: [0, 1, 2].map((axis) => (boundsMm.min[axis] + boundsMm.max[axis]) / 2) as Vec3,
        sizeMm: [0, 1, 2].map((axis) => boundsMm.max[axis] - boundsMm.min[axis]) as Vec3,
    };
}

function formatError(error: number): string {
    return Number.isFinite(error) ? error.toPrecision(4) : '';
}

function formatNumber(value: number): string {
    return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(10)));
}

function readStoredStudyId(): string | null {
    try {
        return localStorage.getItem(STUDY_STORAGE_KEY);
    } catch {
        return null;
    }
}

function storeStudyId(id: string): void {
    try {
        localStorage.setItem(STUDY_STORAGE_KEY, id);
    } catch {
        // Storage can be unavailable (private mode); the choice is then per session.
    }
}
