/**
 * The WebGL2 light tracer (OPTICS-PLAN.md section 4.9): trace, splat and
 * fold passes, plus the viewport overlay drawn from the same context.
 *
 * A wavefront over PHOTONS_PER_BATCH persistent photon slots: each trace
 * pass resumes every slot's photon, or launches the slot's next one once it
 * has ended, writing the state into one of two ping-pong target sets and up
 * to `eventOutputs` events into the layers of an event texture; a splat pass
 * after it draws one point per event into the sensor atlas and the event
 * counters with additive float blending. In a world without slices every
 * photon ends in the pass that launched it, so a pass is one batch. Every
 * few hundred milliseconds the session folds the atlas and the slots'
 * launch counts into float64 accumulators on the CPU and clears the atlas.
 */

import {
    abandonProgram,
    createProgram,
    finishProgram,
    isProgramReady,
    startProgram,
    type PendingProgram,
} from '../../core/gl/program';
import { packStepBands, STEP_BAND_COUNT, stepBandRange } from '../../core/gl/step-bands';
import { UniformBinder } from '../../core/gl/uniforms';
import type { GeometryBounds, Vec3 } from '../geometry/contract';
import type { TallyAccumulator } from '../sensors/accumulator';
import type { AtlasLayout } from '../sensors/atlas';
import type { CameraReadout, SurfaceAreas } from '../sensors/readout';
import { SHOULDER_KNEE, SHOULDER_WHITE } from '../sensors/camera-image';
import { spectralBins, spectralScale, type SpectralValue } from '../spectra/materials';
import { BAND_BINS, bandShape, bandWavelength, cieX, cieY, cieZ, type SpectralBand } from '../spectra/spectra';
import { BODY_FORM_SOLID, bodyCorners, type TraceBody } from '../world/bodies';
import { bodyUniformName, regionUniformName } from '../world/compose';
import { arcPoints, bodyInterior, cauchyCoefficients, emittingAreaMm2, eventOutputsNeeded, glossExponent, irradianceGridNeeded, keepsIrradiance, MAX_BODIES, MAX_EMITTERS, MAX_EVENT_OUTPUTS, MAX_MATERIALS, sensorBinGrid, type CameraSensorSpec, type EmitterSpec, type LightWorld, type MediumSpec, type PlaneSensorSpec, type SurfaceMaterial } from '../world/types';
import { PictureDenoiser } from './denoiser';
import { COUNTER_ROWS, EVENT_COUNTER_SLOTS } from './events';
import { createFloatTarget, createFramebuffer, requireObject, setNearest, type FloatTarget } from './float-target';
import fullscreenVertexSource from '../shaders/fullscreen.vert.glsl?raw';
import overlayFragmentSource from '../shaders/overlay.frag.glsl?raw';
import overlayVertexSource from '../shaders/overlay.vert.glsl?raw';
import pictureFragmentSource from '../shaders/picture.frag.glsl?raw';
import splatFragmentSource from '../shaders/splat.frag.glsl?raw';
import splatVertexSource from '../shaders/splat.vert.glsl?raw';

/** Samples per pixel of the denoiser's guide. */
const GUIDE_SAMPLES = 8;

/** Photon slots: a GRID × GRID trace target; a pass launches at most this many photons. */
export const PHOTON_GRID = 128;
export const PHOTONS_PER_BATCH = PHOTON_GRID * PHOTON_GRID;

/** Photon state targets per set (trace.frag.glsl outStateA, B, C). */
const STATE_TARGETS = 3;

/** An emissive body's cell grid: at most this many cells (trace.frag.glsl's cell pass target holds them). */
const MAX_SURFACE_CELLS = 64 * 64 * 64;
/** The cell pass target's width (OPT_CELL_PASS_WIDTH) and the cell list's (OPT_SURFACE_CELL_WIDTH). */
const CELL_PASS_WIDTH = 512;
const SURFACE_CELL_WIDTH = 1024;
/** The shell's half-width ε, in cells. */
const SHELL_EPS_CELLS = 0.2;
/** uOptBodyGlowSide and uOptCellSide per face. */
const GLOW_SIDES = { outside: 1, inside: -1 } as const;
/** Cell passes a body's area is averaged over; their scatter gives a body sensor's areas their own error. */
const AREA_PASSES = 16;

/**
 * The irradiance grids (trace.frag.glsl, "The irradiance grids"), one per
 * body with a diffuse surface: IRRADIANCE_CELLS_ACROSS cells along the
 * longest side of its box, fewer when the grids together would pass
 * IRRADIANCE_PATCHES patches (cells × 6 normal bins). Finer cells follow a
 * curved surface better but catch fewer photons each. The patches sit in one
 * target IRRADIANCE_WIDTH wide (OPT_IRR_WIDTH), followed by
 * IRRADIANCE_COUNTERS ended-photon counters (OPT_IRR_COUNTERS). 2²² patches
 * of RGBA32F are 64 MB.
 */
const IRRADIANCE_CELLS_ACROSS = 64;
const IRRADIANCE_PATCHES = 1 << 22;
const IRRADIANCE_WIDTH = 2048;
const IRRADIANCE_COUNTERS = 64;

/**
 * Local bounds (trace.frag.glsl, optLocalInvBound), compiled in only for a world
 * with a body whose bound is at least LOCAL_BOUNDS_FROM: below that the
 * steps they save do not pay for the code in the march loop (the Pendant
 * shade, bound 2.1, ran 10 % slower with them). Then a grid of at most
 * LOCAL_CELLS cubic cells over each body's box whose bound exceeds 1. The
 * bound pass measures each cell's largest gradient into a target
 * LOCAL_PASS_WIDTH wide (OPT_LOCAL_PASS_WIDTH); the cell's bound is the
 * largest over it and its 26 neighbours, times LOCAL_MARGIN, between 1 and
 * the body's own bound. The bounds of every body's grid sit in one texture
 * LOCAL_BOUNDS_WIDTH wide (OPT_LOCAL_BOUNDS_WIDTH).
 */
export const LOCAL_BOUNDS_FROM = 3;
const LOCAL_CELLS = 64 * 64 * 64;
const LOCAL_PASS_WIDTH = 512;
const LOCAL_BOUNDS_WIDTH = 1024;
const LOCAL_MARGIN = 1.25;

/** A body's grid of local bounds and where its cells sit in the bounds texture. */
interface LocalGrid {
    origin: Vec3;
    cell: number;
    dims: [number, number, number];
    offset: number;
}

/** A body's irradiance grid: cubic cells, `dims` of them, their patches from `offset` on. */
interface IrradianceGrid {
    origin: Vec3;
    cell: number;
    dims: [number, number, number];
    offset: number;
}

/** Per body, its irradiance grid, or null without a diffuse surface. */
interface IrradianceLayout {
    grids: Array<IrradianceGrid | null>;
    patches: number;
    rows: number;
}

/** The bodies' irradiance grids with cells `growth` times their finest. */
function irradianceLayout(bodies: TraceBody[], liveView: boolean, growth: number): IrradianceLayout {
    let patches = 0;
    const grids = bodies.map((body): IrradianceGrid | null => {
        if (!body.materials.some((material) => keepsIrradiance(material, liveView))) {
            return null;
        }
        const { min, max } = body.worldBounds;
        const extent = [0, 1, 2].map((axis) => max[axis] - min[axis]);
        const cell = (growth * Math.max(1e-3, ...extent)) / IRRADIANCE_CELLS_ACROSS;
        // Points move a tenth of a cell into the surface before their cell is
        // chosen: a margin of twice that keeps those of a thin body inside.
        const margin = 0.2 * cell;
        const dims = extent.map((length) => Math.ceil((length + 2 * margin) / cell)) as [number, number, number];
        const grid = { origin: min.map((value) => value - margin) as Vec3, cell, dims, offset: patches };
        patches += dims[0] * dims[1] * dims[2] * 6;
        return grid;
    });
    return { grids, patches, rows: Math.ceil((patches + IRRADIANCE_COUNTERS) / IRRADIANCE_WIDTH) };
}

/** The cell pass's grid over a body's box: cubic cells, and the half-width of the shell around the surface, mm. */
interface CellGrid {
    origin: Vec3;
    size: number;
    dims: [number, number, number];
    eps: number;
}

/** An emissive body's grid and where its cells sit in the cell list. */
interface SurfaceCells extends CellGrid {
    body: number;
    start: number;
    count: number;
    /** The body's emitting area, mm². */
    areaMm2: number;
}

export interface TraceFrame {
    world: LightWorld;
    /** The world's camera as it stands now: the picture's can be moved without rebuilding the world. */
    camera: CameraSensorSpec | null;
    /** The world's bodies, resolved, in the order the program was composed. */
    bodies: TraceBody[];
    /** Around all bodies, world mm; null without bodies. */
    bodiesBounds: GeometryBounds | null;
    worldCenter: Vec3;
    worldRadius: number;
    /** Per emitter, in the world's order: its in-band flux, W; photons are shared out in proportion. */
    emitterInBandW: number[];
    /** CIE XYZ of the emitted light per watt of in-band flux, all emitters mixed. */
    emissionXyz: [number, number, number];
}

/** A camera-sized pair of targets the camera pass adds samples to. */
interface CameraSums {
    targets: [FloatTarget, FloatTarget];
    fbo: WebGLFramebuffer;
}

/** How a picture is shown (picture.frag.glsl). */
export interface PictureLook {
    /** The traced picture's weight against the live one, 0 to 1. */
    tracedShare: number;
    /** Above 0: weigh them pixel by pixel instead, half and half where the traced one has this relative error. */
    evenError: number;
    /** XYZ to linear sRGB, by rows. */
    toRgb: number[][];
    /** The luminance shown as white, cd/m². */
    whiteNits: number;
    shoulder: boolean;
    /** cd/m² per unit of the live sums. */
    liveNits: number;
}

/** What the overlay needs from the viewport camera (core's CameraState fits). */
export interface OverlayCamera {
    position: { x: number; y: number; z: number };
    forward: { x: number; y: number; z: number };
    right: { x: number; y: number; z: number };
    up: { x: number; y: number; z: number };
    focalLength: number;
}

export type CompileState =
    | { kind: 'idle' }
    | { kind: 'compiling' }
    | { kind: 'swapped' }
    | { kind: 'failed'; message: string };

const OVERLAY_FLOATS_PER_VERTEX = 5;

export class LightTracer {
    private readonly gl: WebGL2RenderingContext;
    private readonly parallelCompile: object | null;
    private readonly emptyVao: WebGLVertexArrayObject;

    private traceProgram: WebGLProgram | null = null;
    private traceUniforms: UniformBinder | null = null;
    private traceKey: string | null = null;
    /** Whether the trace program has the local-bound march and bound pass (OPT_LOCAL_BOUNDS). */
    private traceLocalBounds = false;
    private pending: { key: string; program: PendingProgram; localBounds: boolean } | null = null;

    private readonly splatProgram: WebGLProgram;
    private readonly splatUniforms: UniformBinder;
    private readonly overlayProgram: WebGLProgram;
    private readonly overlayUniforms: UniformBinder;
    private readonly overlayVao: WebGLVertexArrayObject;
    private readonly overlayBuffer: WebGLBuffer;

    /** Events one pass writes per photon: the layers of `events`. */
    public readonly eventOutputs: number;
    /** Two sets of photon state, written in turn by successive passes. */
    private readonly states: [FloatTarget[], FloatTarget[]];
    /** One RGBA32UI layer per event output (trace.frag.glsl, optPushBin). */
    private readonly events: WebGLTexture;
    /** Per state set: the set's targets and every event layer. */
    private readonly passFbos: [WebGLFramebuffer, WebGLFramebuffer];
    /** Passes since the slots were reset; the next pass writes set passCount % 2. */
    private passCount = 0;
    private readonly counters: FloatTarget;
    private readonly countersFbo: WebGLFramebuffer;
    private atlas: [FloatTarget, FloatTarget] | null = null;
    private atlasFbo: WebGLFramebuffer | null = null;
    private layout: AtlasLayout | null = null;
    private readonly spectrumTexture: WebGLTexture;
    /** The materials' and media's curves (uOptSpectra), and the world they were written for. */
    private readonly spectraTexture: WebGLTexture;
    private spectraFor: LightWorld | null = null;
    private readonly mapTexture: WebGLTexture;
    /** Every emissive body's cells that can hold shell points, R32F, in turn. */
    private readonly surfaceCellsTexture: WebGLTexture;
    private cellPass: { target: FloatTarget; fbo: WebGLFramebuffer } | null = null;
    /**
     * The camera pass's sums, camera-sized: (ΣX, ΣY, ΣZ, samples) and
     * (ΣY², -, -, -) per pixel, cleared at every fold like the atlas.
     */
    private cameraSums: CameraSums | null = null;
    /** The live picture's sums, the same but kept until clearLive(). */
    private liveSums: CameraSums | null = null;
    /** The fold on its way back, and the pixel buffers it arrives in. */
    private pendingFold: { fence: WebGLSync; floats: number[] } | null = null;
    private readonly foldBuffers: Array<{ buffer: WebGLBuffer; floats: number }> = [];
    private readonly pictureProgram: WebGLProgram;
    private readonly pictureUniforms: UniformBinder;
    /** The traced picture, XYZ in cd/m² and the variance of Y, and what the display draws: that, or its denoised copy. */
    private traced: FloatTarget | null = null;
    private shown: FloatTarget | null = null;
    private readonly denoiser: PictureDenoiser;
    /** What each pixel of the picture sees (trace.frag.glsl's guide pass), and the world and camera it was drawn for. */
    private guide: { target: FloatTarget; fbo: WebGLFramebuffer; world: LightWorld; camera: CameraSensorSpec } | null = null;
    /**
     * The irradiance grids' sums, kept for the whole run (cleared with the
     * photons, not at folds: the camera pass reads them on the GPU), and the
     * layout they were made for; null when the world needs no grid.
     */
    private irradiance: { layout: IrradianceLayout; target: FloatTarget; fbo: WebGLFramebuffer } | null = null;
    /** The world and program the cell lists were made for, and the lists per emitter index. */
    private surfaceFor: { world: LightWorld; programKey: string | null } | null = null;
    private readonly localBoundsTexture: WebGLTexture;
    private localPass: { target: FloatTarget; fbo: WebGLFramebuffer } | null = null;
    private localFor: { bodies: TraceBody[]; programKey: string | null } | null = null;
    /** Per body, its grid of local bounds, or null where its own bound holds everywhere. */
    private localGrids: Array<LocalGrid | null> = [];
    private surfaceCells = new Map<number, SurfaceCells>();
    /** Per heat or glow sensor id, the surface area behind each of its bins. */
    public surfaceAreas: Map<string, SurfaceAreas> = new Map();
    /** Why an emissive body cannot emit, or null. */
    public surfaceError: string | null = null;
    private hasMap = false;

    /** One fence per submitted frame of work, oldest first. */
    private readonly fences: WebGLSync[] = [];

    constructor(private readonly canvas: HTMLCanvasElement) {
        const gl = canvas.getContext('webgl2', {
            alpha: true,
            premultipliedAlpha: true,
            antialias: true,
            depth: false,
            preserveDrawingBuffer: false,
        });
        if (!gl) {
            throw new Error('The light workbench needs WebGL2.');
        }
        // Float targets and float blending carry every tally; there is no
        // lower-precision fallback (OPTICS-PLAN.md section 4.9).
        for (const extension of ['EXT_color_buffer_float', 'EXT_float_blend']) {
            if (!gl.getExtension(extension)) {
                throw new Error(`The light workbench needs the ${extension} WebGL extension, which this browser or GPU does not offer.`);
            }
        }
        this.gl = gl;
        this.parallelCompile = gl.getExtension('KHR_parallel_shader_compile');
        this.emptyVao = requireObject(gl.createVertexArray(), 'vertex array');

        this.splatProgram = createProgram(gl, splatVertexSource, splatFragmentSource);
        this.splatUniforms = new UniformBinder(gl, this.splatProgram);
        this.overlayProgram = createProgram(gl, overlayVertexSource, overlayFragmentSource);
        this.overlayUniforms = new UniformBinder(gl, this.overlayProgram);

        this.pictureProgram = createProgram(gl, fullscreenVertexSource, pictureFragmentSource);
        this.pictureUniforms = new UniformBinder(gl, this.pictureProgram);
        this.denoiser = new PictureDenoiser(gl);

        // Three state targets plus the events, one draw buffer each.
        const drawBuffers = Math.min(gl.getParameter(gl.MAX_DRAW_BUFFERS) as number, gl.getParameter(gl.MAX_COLOR_ATTACHMENTS) as number);
        this.eventOutputs = Math.min(MAX_EVENT_OUTPUTS, drawBuffers - STATE_TARGETS);
        if (this.eventOutputs < 1) {
            throw new Error(`The light workbench needs at least ${STATE_TARGETS + 1} draw buffers; this GPU offers ${drawBuffers}.`);
        }
        this.states = [0, 1].map(() => Array.from({ length: STATE_TARGETS }, () => createFloatTarget(this.gl, PHOTON_GRID, PHOTON_GRID))) as [FloatTarget[], FloatTarget[]];
        this.events = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.events);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA32UI, PHOTON_GRID, PHOTON_GRID, this.eventOutputs);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
        this.passFbos = this.states.map((set) => createFramebuffer(this.gl, set, { texture: this.events, layers: this.eventOutputs })) as [WebGLFramebuffer, WebGLFramebuffer];
        this.counters = createFloatTarget(this.gl, EVENT_COUNTER_SLOTS, COUNTER_ROWS);
        this.countersFbo = createFramebuffer(this.gl, [this.counters]);

        this.spectrumTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        setNearest(gl);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, BAND_BINS + 1, 2 * MAX_EMITTERS, 0, gl.RGBA, gl.FLOAT, new Float32Array((BAND_BINS + 1) * 2 * MAX_EMITTERS * 4));

        this.spectraTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.spectraTexture);
        setNearest(gl);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, BAND_BINS, SPECTRA_ROWS);

        this.mapTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.mapTexture);
        setNearest(gl);

        this.surfaceCellsTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.surfaceCellsTexture);
        setNearest(gl);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, SURFACE_CELL_WIDTH, 1, 0, gl.RED, gl.FLOAT, new Float32Array(SURFACE_CELL_WIDTH));

        this.localBoundsTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.localBoundsTexture);
        setNearest(gl);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, LOCAL_BOUNDS_WIDTH, 1, 0, gl.RED, gl.FLOAT, new Float32Array(LOCAL_BOUNDS_WIDTH));

        this.overlayVao = requireObject(gl.createVertexArray(), 'vertex array');
        this.overlayBuffer = requireObject(gl.createBuffer(), 'buffer');
        gl.bindVertexArray(this.overlayVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayBuffer);
        const stride = OVERLAY_FLOATS_PER_VERTEX * 4;
        const position = gl.getAttribLocation(this.overlayProgram, 'aPosition');
        const uv = gl.getAttribLocation(this.overlayProgram, 'aUv');
        gl.enableVertexAttribArray(position);
        gl.vertexAttribPointer(position, 3, gl.FLOAT, false, stride, 0);
        if (uv >= 0) {
            gl.enableVertexAttribArray(uv);
            gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, stride, 12);
        }
        gl.bindVertexArray(null);
    }

    public get isContextLost(): boolean {
        return this.gl.isContextLost();
    }

    // --- Programs -------------------------------------------------------------

    /** Starts compiling a trace program unless it is current or already compiling. */
    public requestTraceProgram(key: string, fragmentSource: string, localBounds: boolean): void {
        if (key === this.pending?.key || (key === this.traceKey && !this.pending)) {
            return;
        }
        if (this.pending) {
            abandonProgram(this.gl, this.pending.program);
            this.pending = null;
        }
        if (key === this.traceKey) {
            return;
        }
        this.pending = { key, program: startProgram(this.gl, fullscreenVertexSource, fragmentSource), localBounds };
    }

    /** Finishes a background compile once the driver is done; the old program runs until then. */
    public pollCompile(): CompileState {
        if (!this.pending) {
            return { kind: 'idle' };
        }
        if (!isProgramReady(this.gl, this.pending.program, this.parallelCompile)) {
            return { kind: 'compiling' };
        }
        const { key, program, localBounds } = this.pending;
        this.pending = null;
        let linked: WebGLProgram;
        try {
            linked = finishProgram(this.gl, program);
        } catch (error) {
            return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
        }
        if (this.traceProgram) {
            this.gl.deleteProgram(this.traceProgram);
        }
        this.traceProgram = linked;
        this.traceUniforms = new UniformBinder(this.gl, linked);
        this.traceKey = key;
        this.traceLocalBounds = localBounds;
        return { kind: 'swapped' };
    }

    public get hasTraceProgram(): boolean {
        return this.traceProgram !== null;
    }

    public get isCompiling(): boolean {
        return this.pending !== null;
    }

    // --- State ------------------------------------------------------------------

    /** One wavelength CDF per emitter, in the world's order; each gets a guide row for the shader's search (optWavelengthAt). */
    public setSpectra(cdfs: Float32Array[], band: SpectralBand): void {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        cdfs.forEach((cdf, row) => {
            const table = new Float32Array(cdf.length * 4);
            cdf.forEach((share, bin) => {
                const nm = bandWavelength(band, bin + 0.5);
                table.set([share, cieX(nm), cieY(nm), cieZ(nm)], bin * 4);
            });
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, cdf.length, 1, gl.RGBA, gl.FLOAT, table);
            // Slot k: the last bin starting at or below the share k / BAND_BINS.
            const guide = new Float32Array(cdf.length * 4);
            let bin = 0;
            for (let slot = 0; slot < BAND_BINS; slot++) {
                while (bin < BAND_BINS - 1 && cdf[bin + 1] <= slot / BAND_BINS) {
                    bin += 1;
                }
                guide[slot * 4] = bin;
            }
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, MAX_EMITTERS + row, cdf.length, 1, gl.RGBA, gl.FLOAT, guide);
        });
    }

    /**
     * Writes the rows of the world's spectral materials and media: a surface
     * material's by its slot, then a body's medium by the body, then the air's.
     */
    private prepareSpectra(frame: TraceFrame): void {
        if (this.spectraFor === frame.world) {
            return;
        }
        this.spectraFor = frame.world;
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.spectraTexture);
        const write = (row: number, first: SpectralValue, second: SpectralValue): void => {
            const data = new Float32Array(BAND_BINS * 2);
            const [a, b] = [spectralBins(first, frame.world.trace.band), spectralBins(second, frame.world.trace.band)];
            for (let bin = 0; bin < BAND_BINS; bin++) {
                data[bin * 2] = a[bin];
                data[bin * 2 + 1] = b[bin];
            }
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, BAND_BINS, 1, gl.RG, gl.FLOAT, data);
        };
        const writeMedium = (row: number, medium: MediumSpec | null | undefined): void => {
            if (medium && isSpectralMedium(medium)) {
                write(MAX_MATERIALS + row, medium.scatteringPerMm, medium.absorptionPerMm);
            }
        };
        let slot = 0;
        frame.bodies.forEach((body, index) => {
            for (const material of body.materials) {
                if (isSpectralSurface(material)) {
                    write(slot, surfaceReflectance(material), surfaceTransmittance(material));
                }
                slot += 1;
            }
            writeMedium(index, bodyInterior(body.material)?.interior);
        });
        writeMedium(MAX_BODIES, frame.world.air);
        gl.bindTexture(gl.TEXTURE_2D, null);
    }

    /** (Re)allocates the sensor atlas when its size changes. Clears it either way. */
    public setAtlasLayout(layout: AtlasLayout): void {
        const limit = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
        if (layout.width > limit || layout.height > limit) {
            throw new Error(`The sensors need a ${layout.width} × ${layout.height} atlas; this GPU allows ${limit} per side. Use fewer bins.`);
        }
        if (!this.atlas || this.atlas[0].width !== layout.width || this.atlas[0].height !== layout.height) {
            this.releaseAtlas();
            this.atlas = [createFloatTarget(this.gl, layout.width, layout.height), createFloatTarget(this.gl, layout.width, layout.height)];
            this.atlasFbo = createFramebuffer(this.gl, this.atlas);
        }
        this.layout = layout;
        this.clearTallies();
    }

    public clearTallies(): void {
        const gl = this.gl;
        const zero = new Float32Array(4);
        if (this.atlasFbo) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.atlasFbo);
            gl.clearBufferfv(gl.COLOR, 0, zero);
            gl.clearBufferfv(gl.COLOR, 1, zero);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.countersFbo);
        gl.clearBufferfv(gl.COLOR, 0, zero);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (this.cameraSums) {
            this.clearCameraSums(this.cameraSums);
        }
    }

    // --- Trace and splat -------------------------------------------------------

    /** Ends every slot's photon and zeroes its launches and the irradiance grids: a new run starts from photon 0. */
    public resetPhotons(): void {
        const gl = this.gl;
        const ended = new Float32Array([-1, 0, 0, 0]);
        for (const framebuffer of this.passFbos) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
            gl.clearBufferfv(gl.COLOR, 2, ended);
        }
        if (this.irradiance) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.irradiance.fbo);
            gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4));
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this.passCount = 0;
    }

    /** Runs `passes` passes; each slot launches at most `launchQuota` photons in the run. */
    public trace(frame: TraceFrame, passes: number, launchQuota: number): void {
        const gl = this.gl;
        const uniforms = this.traceUniforms;
        const layout = this.layout;
        if (!this.traceProgram || !uniforms || !this.atlas || !this.atlasFbo || !layout) {
            return;
        }
        this.prepareSurfaces(frame, uniforms);
        this.prepareLocalBounds(frame, uniforms);
        const irradiance = this.prepareIrradiance(frame);
        // A pass fits a launch's camera event and one segment's events, so it
        // finishes at least one segment of every live photon.
        const eventsUsed = Math.min(this.eventOutputs, eventOutputsNeeded(frame.world));

        const splat = this.splatUniforms;
        gl.useProgram(this.splatProgram);
        splat.set1i('uSensorCount', layout.slots.length);
        layout.slots.forEach((slot, index) => {
            splat.set4f(`uSensorSlot[${index}]`, slot.x, slot.y, slot.width, slot.height);
        });
        splat.set1i('uHeatSensors', frame.world.sensors.reduce((mask, sensor, index) => (sensor.kind === 'heat' ? mask | (1 << index) : mask), 0));
        splat.set1i('uCounterRows', COUNTER_ROWS);
        splat.set1i('uGridWidth', PHOTON_GRID);
        splat.set1i('uEvents', SPLAT_EVENTS_UNIT);
        splat.set1i('uIrrPatches', irradiance?.layout.patches ?? 0);
        splat.set1i('uIrrWidth', IRRADIANCE_WIDTH);
        gl.activeTexture(gl.TEXTURE0 + SPLAT_EVENTS_UNIT);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.events);

        gl.bindVertexArray(this.emptyVao);
        gl.useProgram(this.traceProgram);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        gl.activeTexture(gl.TEXTURE0 + TRACE_SURFACE_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, this.surfaceCellsTexture);
        this.bindTraceUniforms(uniforms, frame);
        uniforms.set1i('uOptStateA', TRACE_STATE_UNIT);
        uniforms.set1i('uOptStateB', TRACE_STATE_UNIT + 1);
        uniforms.set1i('uOptStateC', TRACE_STATE_UNIT + 2);
        uniforms.set1i('uOptEventsUsed', eventsUsed);
        uniforms.set1i('uOptLaunchQuota', launchQuota);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendFunc(gl.ONE, gl.ONE);
        const points = PHOTONS_PER_BATCH * eventsUsed;

        for (let pass = 0; pass < passes; pass++) {
            // Trace: one fragment per slot, reading the other set's state.
            const written = this.passCount % 2;
            const read = this.states[1 - written];
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.passFbos[written]);
            gl.viewport(0, 0, PHOTON_GRID, PHOTON_GRID);
            gl.disable(gl.BLEND);
            gl.useProgram(this.traceProgram);
            read.forEach((target, index) => {
                gl.activeTexture(gl.TEXTURE0 + TRACE_STATE_UNIT + index);
                gl.bindTexture(gl.TEXTURE_2D, target.texture);
            });
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            this.passCount += 1;

            // Splat: one point per event output in use into the atlas, then the counters.
            gl.useProgram(this.splatProgram);
            gl.enable(gl.BLEND);

            gl.bindFramebuffer(gl.FRAMEBUFFER, this.atlasFbo);
            gl.viewport(0, 0, this.atlas[0].width, this.atlas[0].height);
            this.setSplatTarget(0, this.atlas[0].width, this.atlas[0].height);
            gl.drawArrays(gl.POINTS, 0, points);

            gl.bindFramebuffer(gl.FRAMEBUFFER, this.countersFbo);
            gl.viewport(0, 0, EVENT_COUNTER_SLOTS, COUNTER_ROWS);
            this.setSplatTarget(1, EVENT_COUNTER_SLOTS, COUNTER_ROWS);
            gl.drawArrays(gl.POINTS, 0, points);

            if (irradiance) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, irradiance.fbo);
                gl.viewport(0, 0, IRRADIANCE_WIDTH, irradiance.layout.rows);
                this.setSplatTarget(2, IRRADIANCE_WIDTH, irradiance.layout.rows);
                gl.drawArrays(gl.POINTS, 0, points);
            }
        }

        gl.disable(gl.BLEND);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindVertexArray(null);
        gl.flush();
    }

    /**
     * Runs `count` camera passes, numbered from `firstIndex` (which keys their
     * random numbers): one sample per pixel of the world's camera each, for
     * what it sees through mirrors, dielectrics and thin sheets.
     */
    public traceCamera(frame: TraceFrame, firstIndex: number, count: number): void {
        if (frame.camera && count > 0) {
            this.cameraSums = this.sizeCameraSums(this.cameraSums, frame.camera);
            this.runCameraPasses(frame, { ...this.cameraSums.targets[0], fbo: this.cameraSums.fbo }, firstIndex, count, 'sums');
        }
    }

    /** Adds `count` samples per pixel of the live picture, read from the irradiance grids as they stand. */
    public traceLive(frame: TraceFrame, firstIndex: number, count: number): void {
        if (frame.camera && count > 0) {
            this.liveSums = this.sizeCameraSums(this.liveSums, frame.camera);
            this.runCameraPasses(frame, { ...this.liveSums.targets[0], fbo: this.liveSums.fbo }, firstIndex, count, 'live');
        }
    }

    /** Draws the guide for this frame's world and camera, unless it stands. */
    private prepareGuide(frame: TraceFrame, camera: CameraSensorSpec): FloatTarget {
        const gl = this.gl;
        const [width, height] = camera.resolution;
        if (this.guide?.world === frame.world && this.guide.camera === camera) {
            return this.guide.target;
        }
        if (this.guide?.target.width !== width || this.guide.target.height !== height) {
            this.releaseGuide();
            const target = createFloatTarget(gl, width, height);
            this.guide = { target, fbo: createFramebuffer(gl, [target]), world: frame.world, camera };
        }
        const { target, fbo } = this.guide;
        this.guide = { target, fbo, world: frame.world, camera };
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4));
        this.runCameraPasses(frame, { width, height, fbo }, 0, GUIDE_SAMPLES, 'guide');
        return target;
    }

    private releaseGuide(): void {
        if (this.guide) {
            this.gl.deleteTexture(this.guide.target.texture);
            this.gl.deleteFramebuffer(this.guide.fbo);
            this.guide = null;
        }
    }

    /** Forgets the live picture: the camera moved, or the world changed. */
    public clearLive(): void {
        if (this.liveSums) {
            this.clearCameraSums(this.liveSums);
        }
    }

    /** The live picture's sums, (ΣX, ΣY, ΣZ, samples) per pixel, or null before any. */
    public readLive(): Float32Array | null {
        if (!this.liveSums) {
            return null;
        }
        const gl = this.gl;
        const { width, height } = this.liveSums.targets[0];
        const sums = new Float32Array(width * height * 4);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.liveSums.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, sums);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        return sums;
    }

    private sizeCameraSums(sums: CameraSums | null, camera: CameraSensorSpec): CameraSums {
        const [width, height] = camera.resolution;
        if (sums && sums.targets[0].width === width && sums.targets[0].height === height) {
            return sums;
        }
        this.releaseSums(sums);
        const targets: [FloatTarget, FloatTarget] = [createFloatTarget(this.gl, width, height), createFloatTarget(this.gl, width, height)];
        const made = { targets, fbo: createFramebuffer(this.gl, targets) };
        this.clearCameraSums(made);
        return made;
    }

    private clearCameraSums(sums: CameraSums): void {
        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, sums.fbo);
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4));
        gl.clearBufferfv(gl.COLOR, 1, new Float32Array(4));
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    private runCameraPasses(frame: TraceFrame, into: { width: number; height: number; fbo: WebGLFramebuffer }, firstIndex: number, count: number, kind: 'sums' | 'live' | 'guide'): void {
        const gl = this.gl;
        const uniforms = this.traceUniforms;
        if (!this.traceProgram || !uniforms) {
            return;
        }
        const { width, height, fbo } = into;
        this.prepareSurfaces(frame, uniforms);
        this.prepareLocalBounds(frame, uniforms);
        this.prepareIrradiance(frame);
        gl.bindVertexArray(this.emptyVao);
        gl.useProgram(this.traceProgram);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        gl.activeTexture(gl.TEXTURE0 + TRACE_SURFACE_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, this.surfaceCellsTexture);
        this.bindTraceUniforms(uniforms, frame);
        uniforms.set1i('uOptCameraPass', 1);
        uniforms.set1i('uOptLivePass', kind === 'live' ? 1 : 0);
        uniforms.set1i('uOptGuidePass', kind === 'guide' ? 1 : 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, width, height);
        gl.enable(gl.BLEND);
        gl.blendEquation(gl.FUNC_ADD);
        gl.blendFunc(gl.ONE, gl.ONE);
        for (let index = 0; index < count; index++) {
            uniforms.set1i('uOptCameraPassIndex', firstIndex + index);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        uniforms.set1i('uOptCameraPass', 0);
        uniforms.set1i('uOptLivePass', 0);
        uniforms.set1i('uOptGuidePass', 0);
        gl.disable(gl.BLEND);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindVertexArray(null);
        gl.flush();
    }

    /**
     * Sizes the irradiance grids for this frame's world. (Re)allocates and
     * clears their target when the layout changes; null, and released, when
     * the world needs none.
     */
    private prepareIrradiance(frame: TraceFrame): { layout: IrradianceLayout; target: FloatTarget; fbo: WebGLFramebuffer } | null {
        const gl = this.gl;
        if (!irradianceGridNeeded(frame.world)) {
            this.releaseIrradiance();
            return null;
        }
        // Every body's cells grow by the same factor until all fit the budget.
        let layout = irradianceLayout(frame.bodies, frame.world.liveView, 1);
        for (let growth = 1.02; layout.patches > IRRADIANCE_PATCHES; growth *= 1.02) {
            layout = irradianceLayout(frame.bodies, frame.world.liveView, growth);
        }
        if (this.irradiance && JSON.stringify(this.irradiance.layout) === JSON.stringify(layout)) {
            return this.irradiance;
        }
        const rows = this.irradiance?.target.height;
        if (this.irradiance && rows === layout.rows) {
            this.irradiance.layout = layout;
        } else {
            this.releaseIrradiance();
            const target = createFloatTarget(this.gl, IRRADIANCE_WIDTH, layout.rows);
            this.irradiance = { layout, target, fbo: createFramebuffer(this.gl, [target]) };
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.irradiance.fbo);
        gl.clearBufferfv(gl.COLOR, 0, new Float32Array(4));
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return this.irradiance;
    }

    private releaseIrradiance(): void {
        if (!this.irradiance) {
            return;
        }
        this.gl.deleteFramebuffer(this.irradiance.fbo);
        this.gl.deleteTexture(this.irradiance.target.texture);
        this.irradiance = null;
    }

    private releaseSums(sums: CameraSums | null): void {
        if (!sums) {
            return;
        }
        this.gl.deleteFramebuffer(sums.fbo);
        for (const target of sums.targets) {
            this.gl.deleteTexture(target.texture);
        }
    }

    private setSplatTarget(mode: number, width: number, height: number): void {
        this.splatUniforms.set1i('uMode', mode);
        const location = this.splatUniforms.location('uTargetSize');
        if (location !== null) {
            this.gl.uniform2i(location, width, height);
        }
    }

    private bindTraceUniforms(uniforms: UniformBinder, frame: TraceFrame): void {
        const { world, bodies } = frame;
        const { emitters, trace } = world;

        this.gl.activeTexture(this.gl.TEXTURE0 + TRACE_SPECTRA_UNIT);
        this.prepareSpectra(frame);
        this.gl.bindTexture(this.gl.TEXTURE_2D, this.spectraTexture);
        this.gl.activeTexture(this.gl.TEXTURE0);
        uniforms.set1i('uOptSpectra', TRACE_SPECTRA_UNIT);
        uniforms.set3f('uOptEmissionXyz', ...frame.emissionXyz);
        uniforms.set1i('uOptSeed', trace.seed);
        uniforms.set1i('uOptGridWidth', PHOTON_GRID);
        uniforms.set1i('uOptSpectrumCdf', 0);
        uniforms.set4f('uOptBand', ...bandShape(trace.band));
        uniforms.set1i('uOptBandBins', BAND_BINS);

        uniforms.set1i('uOptCellPass', 0);
        uniforms.set1i('uOptLocalPass', 0);
        uniforms.set1i('uOptCameraPass', 0);
        uniforms.set1i('uOptLivePass', 0);
        uniforms.set1i('uOptGuidePass', 0);
        uniforms.set1i('uOptLiveView', world.liveView ? 1 : 0);
        uniforms.set1i('uOptSurfaceCells', TRACE_SURFACE_UNIT);
        uniforms.set1i('uOptLocalBounds', TRACE_LOCAL_UNIT);
        this.gl.activeTexture(this.gl.TEXTURE0 + TRACE_LOCAL_UNIT);
        this.gl.bindTexture(this.gl.TEXTURE_2D, this.localBoundsTexture);
        this.gl.activeTexture(this.gl.TEXTURE0);

        // The irradiance grids, read by the camera pass on their own unit.
        const irradiance = this.irradiance;
        uniforms.set1i('uOptIrrOn', irradiance ? 1 : 0);
        uniforms.set1i('uOptIrrTally', TRACE_IRRADIANCE_UNIT);
        this.gl.activeTexture(this.gl.TEXTURE0 + TRACE_IRRADIANCE_UNIT);
        this.gl.bindTexture(this.gl.TEXTURE_2D, irradiance?.target.texture ?? null);
        this.gl.activeTexture(this.gl.TEXTURE0);
        uniforms.set1i('uOptIrrPatches', irradiance?.layout.patches ?? 0);
        uniforms.set1i('uOptEmitterCount', emitters.length);
        const { portal } = trace;
        uniforms.set4f('uOptPortal', portal?.center[0] ?? 0, portal?.center[1] ?? 0, portal?.center[2] ?? 0, portal?.radiusMm ?? 0);
        uniforms.set1f('uOptPortalShare', portal?.share ?? 0);
        const packed = packEmitters(emitters, frame.emitterInBandW, this.surfaceCells);
        uniforms.set4fv('uOptEmitterA[0]', packed.a);
        uniforms.set4fv('uOptEmitterB[0]', packed.b);
        uniforms.set4fv('uOptEmitterN[0]', packed.n);
        uniforms.set4fv('uOptEmitterInfo[0]', packed.info);

        let planes = 0;
        let farField = -1;
        let camera = -1;
        const heatSensors = new Map<string, number>();
        const glowSensors = new Map<string, { index: number; side: number }>();
        world.sensors.forEach((sensor, index) => {
            const bins = uniforms.location(`uOptSensorBins[${index}]`);
            if (bins !== null) {
                this.gl.uniform2i(bins, ...sensorBinGrid(sensor));
            }
            if (sensor.kind === 'farField') {
                farField = index;
                return;
            }
            if (sensor.kind === 'heat') {
                heatSensors.set(sensor.body, index);
                return;
            }
            if (sensor.kind === 'glow') {
                glowSensors.set(sensor.body, { index, side: GLOW_SIDES[sensor.side] });
                return;
            }
            if (sensor.kind === 'camera') {
                camera = index;
                const now = frame.camera ?? sensor;
                const [width, height] = now.resolution;
                const tanV = Math.tan((now.fovDeg * Math.PI) / 360);
                const tanU = (tanV * width) / height;
                uniforms.set3f('uOptCameraPos', ...now.position);
                uniforms.set3f('uOptCameraForward', ...now.forward);
                uniforms.set3f('uOptCameraRight', ...now.right);
                uniforms.set3f('uOptCameraUp', ...now.up);
                uniforms.set2f('uOptCameraTan', tanU, tanV);
                uniforms.set1f('uOptCameraTarget', now.distanceMm);
                uniforms.set1f('uOptCameraPixelArea', ((2 * tanU) / width) * ((2 * tanV) / height));
                const size = uniforms.location('uOptCameraSize');
                if (size !== null) {
                    this.gl.uniform2i(size, width, height);
                }
                return;
            }
            uniforms.set1i(`uOptPlaneSensor[${planes}]`, index);
            uniforms.set3f(`uOptPlaneCenter[${planes}]`, ...sensor.center);
            uniforms.set3f(`uOptPlaneNormal[${planes}]`, ...sensor.normal);
            uniforms.set3f(`uOptPlaneU[${planes}]`, ...sensor.uAxis);
            uniforms.set3f(`uOptPlaneV[${planes}]`, ...sensor.vAxis);
            uniforms.set2f(`uOptPlaneHalfSize[${planes}]`, sensor.sizeMm[0] / 2, sensor.sizeMm[1] / 2);
            uniforms.set1i(`uOptPlaneMode[${planes}]`, PLANE_MODE_CODES[sensor.mode]);
            planes += 1;
        });
        uniforms.set1i('uOptPlaneCount', planes);
        uniforms.set1i('uOptFarFieldSensor', farField);
        uniforms.set1i('uOptCameraSensor', camera);

        let materialBase = 0;
        let transmissive = 0;
        bodies.forEach((body, index) => {
            for (const [name, value] of Object.entries(body.uniforms)) {
                uniforms.set1f(bodyUniformName(index, name), value);
            }
            for (const [name, value] of Object.entries(body.regionUniforms)) {
                uniforms.set1f(regionUniformName(index, name), value);
            }
            for (const [name, values] of Object.entries(body.uniformArrays)) {
                uniforms.set4fv(bodyUniformName(index, name), new Float32Array(values));
            }
            const at = (name: string): string => `${name}[${index}]`;
            uniforms.set3f(at('uOptBodyTranslate'), ...body.translateMm);
            uniforms.set3f(at('uOptBodyRow0'), ...body.rows[0]);
            uniforms.set3f(at('uOptBodyRow1'), ...body.rows[1]);
            uniforms.set3f(at('uOptBodyRow2'), ...body.rows[2]);
            uniforms.set1f(at('uOptBodyScale'), body.unitsToMm);
            uniforms.set3f(at('uOptBodyMin'), ...body.localBounds.min);
            uniforms.set3f(at('uOptBodyMax'), ...body.localBounds.max);
            uniforms.set3f(at('uOptBodyWorldMin'), ...body.worldBounds.min);
            uniforms.set3f(at('uOptBodyWorldMax'), ...body.worldBounds.max);
            uniforms.set1i(at('uOptBodyForm'), body.form);
            uniforms.set1f(at('uOptShellHalfThickness'), body.halfThicknessMm);
            uniforms.set1f(at('uOptFloorThickness'), body.floorMm);
            uniforms.set1i(at('uOptBodyMaterialBase'), materialBase);
            uniforms.set1i(at('uOptBodyMaterialCount'), body.materials.length);
            for (const material of body.materials) {
                const slot = (name: string): string => `${name}[${materialBase}]`;
                uniforms.set1i(slot('uOptMaterial'), MATERIAL_CODES[material.kind]);
                uniforms.set1f(slot('uOptReflectance'), spectralScale(surfaceReflectance(material)));
                uniforms.set1i(slot('uOptSpectral'), isSpectralSurface(material) ? 1 : 0);
                uniforms.set1f(slot('uOptGlossExponent'), material.kind === 'glossy' ? glossExponent(material.spreadDeg) : 0);
                uniforms.set2f(slot('uOptTransmission'), spectralScale(surfaceTransmittance(material)), material.kind === 'thinSheet' ? material.diffusion : 0);
                materialBase += 1;
            }
            uniforms.set1i(at('uOptBodySensor'), heatSensors.get(body.id) ?? -1);
            uniforms.set1i(at('uOptBodyGlow'), glowSensors.get(body.id)?.index ?? -1);
            uniforms.set1i(at('uOptBodyGlowSide'), glowSensors.get(body.id)?.side ?? 1);
            uniforms.set1f(at('uOptStepScale'), 1 / Math.max(1, body.lipschitz));
            const grid = this.localGrids[index] ?? null;
            uniforms.set4f(at('uOptLocalGridA'), grid?.origin[0] ?? 0, grid?.origin[1] ?? 0, grid?.origin[2] ?? 0, grid?.cell ?? 1);
            uniforms.set4f(at('uOptLocalGridB'), grid?.dims[0] ?? 0, grid?.dims[1] ?? 0, grid?.dims[2] ?? 0, grid ? grid.offset : -1);
            const irradianceGrid = irradiance?.layout.grids[index] ?? null;
            uniforms.set4f(at('uOptIrrGridA'), ...(irradianceGrid?.origin ?? [0, 0, 0] as Vec3), irradianceGrid?.cell ?? 1);
            const irradianceCells = uniforms.location(at('uOptIrrGridB'));
            if (irradianceCells !== null) {
                this.gl.uniform4i(irradianceCells, ...(irradianceGrid?.dims ?? [0, 0, 0] as [number, number, number]), irradianceGrid?.offset ?? 0);
            }
            const interior = bodyInterior(body.material);
            const cauchy = interior ? cauchyCoefficients(interior.ior, interior.abbe) : { a: 0, b: 0 };
            uniforms.set2f(at('uOptBodyCauchy'), cauchy.a, cauchy.b);
            uniforms.set4f(at('uOptBodyMedium'), ...packMedium(interior?.interior));
            transmissive += interior ? 1 : 0;
            const bandRange = stepBandRange(body.lipschitzBands);
            uniforms.set2f(at('uOptStepBandRange'), bandRange.minY, bandRange.height);
            uniforms.set4fv(`uOptStepBands[${index * STEP_BAND_COUNT}]`, packStepBands(body.lipschitzBands, body.lipschitz, (lipschitz) => 1 / Math.max(1, lipschitz)));
        });
        uniforms.set1i('uOptTransmissive', transmissive);
        if (frame.bodiesBounds) {
            uniforms.set3f('uOptBodiesMin', ...frame.bodiesBounds.min);
            uniforms.set3f('uOptBodiesMax', ...frame.bodiesBounds.max);
        }
        uniforms.set4f('uOptAir', ...packMedium(world.air));
        uniforms.set1i('uOptMaxBounces', trace.maxBounces);
        uniforms.set3f('uOptWorldCenter', ...frame.worldCenter);
        uniforms.set1f('uOptWorldRadius', frame.worldRadius);
    }

    // --- Emissive bodies ----------------------------------------------------------

    /**
     * Finds, once per world and program, the cells of a grid over each
     * emissive body's box that the shell around its surface reaches into
     * (they go into the cell list the launches draw from), and the surface
     * area in each bin of every heat and glow sensor.
     */
    private prepareSurfaces(frame: TraceFrame, uniforms: UniformBinder): void {
        if (this.surfaceFor?.world === frame.world && this.surfaceFor.programKey === this.traceKey) {
            return;
        }
        this.surfaceFor = { world: frame.world, programKey: this.traceKey };
        this.surfaceCells = new Map();
        this.surfaceAreas = new Map();
        this.surfaceError = null;
        const { emitters, sensors } = frame.world;
        if (!this.traceProgram || !(emitters.some((emitter) => emitter.kind === 'surface') || sensors.some((sensor) => sensor.kind === 'heat' || sensor.kind === 'glow'))) {
            return;
        }
        const gl = this.gl;
        if (!this.cellPass) {
            const target = createFloatTarget(this.gl, CELL_PASS_WIDTH, MAX_SURFACE_CELLS / CELL_PASS_WIDTH);
            this.cellPass = { target, fbo: createFramebuffer(this.gl, [target]) };
        }
        gl.useProgram(this.traceProgram);
        gl.bindVertexArray(this.emptyVao);
        gl.disable(gl.BLEND);
        this.bindTraceUniforms(uniforms, frame);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.cellPass.fbo);

        const lists: number[][] = [];
        let start = 0;
        emitters.forEach((emitter, index) => {
            if (emitter.kind !== 'surface') {
                return;
            }
            const body = frame.bodies.findIndex((candidate) => candidate.id === emitter.body);
            if (body < 0) {
                this.surfaceError = `Emissive body '${emitter.body}' is not in the world.`;
                return;
            }
            const { grid, passes: [marks] } = this.measureCells(uniforms, frame.bodies[body], body, 1, false, 0);
            const active = [...marks.keys()].filter((cell) => marks[cell] >= 0);
            if (active.length === 0) {
                this.surfaceError = `Emissive body '${emitter.body}' has no surface inside its bounds.`;
                return;
            }
            // The wide shell finds points fast, but overfills a wall thinner than itself: the area is measured apart.
            const { passes: areas } = this.measureCells(uniforms, frame.bodies[body], body, AREA_PASSES, true, 0);
            const areaMm2 = areas.reduce((total, cells) => total + cells.reduce((sum, area) => sum + Math.max(0, area), 0), 0) / AREA_PASSES;
            this.surfaceCells.set(index, { body, ...grid, start, count: active.length, areaMm2 });
            lists.push(active);
            start += active.length;
        });
        for (const sensor of sensors) {
            if (sensor.kind !== 'heat' && sensor.kind !== 'glow') {
                continue;
            }
            const index = frame.bodies.findIndex((candidate) => candidate.id === sensor.body);
            const body = frame.bodies[index];
            if (body) {
                // Heat takes a wall's two faces as one; a glow sensor watches one of them.
                const { grid, passes } = this.measureCells(uniforms, body, index, AREA_PASSES, true, sensor.kind === 'glow' ? GLOW_SIDES[sensor.side] : 0);
                const faces = sensor.kind === 'heat' && body.form !== BODY_FORM_SOLID ? 2 : 1;
                this.surfaceAreas.set(sensor.id, binSurfaceArea(grid, passes, body, sensor.bins, faces));
            }
        }
        uniforms.set1i('uOptCellPass', 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        const rows = Math.max(1, Math.ceil(start / SURFACE_CELL_WIDTH));
        const data = new Float32Array(rows * SURFACE_CELL_WIDTH);
        let offset = 0;
        for (const list of lists) {
            data.set(list, offset);
            offset += list.length;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.surfaceCellsTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, SURFACE_CELL_WIDTH, rows, 0, gl.RED, gl.FLOAT, data);
        gl.bindTexture(gl.TEXTURE_2D, null);
    }

    /**
     * Runs the cell pass over body `index`, with its uniforms and target
     * bound: per pass, each cell's surface area in mm², or -1 where the shell
     * cannot reach. Passes differ in their random points only. With `exact`
     * the shell stops short of the middle of the body's wall or floor: there
     * one face's shell would run into the other's and hold too little. `side`
     * measures that face alone (uOptCellSide; 0: every face).
     */
    private measureCells(uniforms: UniformBinder, body: TraceBody, index: number, passes: number, exact: boolean, side: number): { grid: CellGrid; passes: Float32Array[] } {
        const gl = this.gl;
        const { min, max } = body.localBounds;
        const extent = [0, 1, 2].map((axis) => Math.max(1e-6, max[axis] - min[axis]));
        // Cubic cells, as many as the grid holds.
        let size = Math.cbrt((extent[0] * extent[1] * extent[2]) / MAX_SURFACE_CELLS);
        let dims = extent.map((length) => Math.max(1, Math.ceil(length / size))) as [number, number, number];
        while (dims[0] * dims[1] * dims[2] > MAX_SURFACE_CELLS) {
            size *= 1.02;
            dims = extent.map((length) => Math.max(1, Math.ceil(length / size))) as [number, number, number];
        }
        const thinnest = !exact || body.form === BODY_FORM_SOLID ? Infinity : 0.9 * Math.min(body.halfThicknessMm, body.floorMm > 0 ? body.floorMm / 2 : Infinity);
        const eps = Math.min(SHELL_EPS_CELLS * size, thinnest);
        const cells = dims[0] * dims[1] * dims[2];
        const rows = Math.ceil(cells / CELL_PASS_WIDTH);
        uniforms.set1i('uOptCellBody', index);
        uniforms.set1i('uOptCellSide', side);
        uniforms.set3f('uOptCellOrigin', min[0], min[1], min[2]);
        uniforms.set1f('uOptCellSize', size);
        uniforms.set3f('uOptCellDims', dims[0], dims[1], dims[2]);
        uniforms.set1f('uOptCellEps', eps);
        gl.viewport(0, 0, CELL_PASS_WIDTH, rows);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        const marks = new Float32Array(CELL_PASS_WIDTH * rows * 4);
        const areas = Array.from({ length: passes }, (_, pass) => {
            uniforms.set1i('uOptCellPass', pass + 1);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.readPixels(0, 0, CELL_PASS_WIDTH, rows, gl.RGBA, gl.FLOAT, marks);
            return Float32Array.from({ length: cells }, (_, cell) => (marks[cell * 4] > 0.5 ? (marks[cell * 4 + 1] * size ** 3) / (2 * eps) : -1));
        });
        return { grid: { origin: [...min], size, dims, eps }, passes: areas };
    }

    // --- Local bounds ----------------------------------------------------------------

    /**
     * Measures, once per set of bodies and program (when it has the
     * local-bound march), a grid of local bounds over each body whose bound
     * exceeds 1 (trace.frag.glsl, optLocalInvBound):
     * the bound pass gives each cell's largest sampled gradient, widened here
     * to its neighbours' and by LOCAL_MARGIN, and kept between 1 and the
     * body's own bound.
     */
    private prepareLocalBounds(frame: TraceFrame, uniforms: UniformBinder): void {
        if (this.localFor?.bodies === frame.bodies && this.localFor.programKey === this.traceKey) {
            return;
        }
        this.localFor = { bodies: frame.bodies, programKey: this.traceKey };
        this.localGrids = frame.bodies.map(() => null);
        const measured = frame.bodies
            .map((body, index) => ({ body, index }))
            .filter(({ body }) => body.lipschitz > 1);
        if (measured.length === 0 || !this.traceProgram || !this.traceLocalBounds) {
            return;
        }
        const gl = this.gl;
        if (!this.localPass) {
            const target = createFloatTarget(this.gl, LOCAL_PASS_WIDTH, LOCAL_CELLS / LOCAL_PASS_WIDTH);
            this.localPass = { target, fbo: createFramebuffer(this.gl, [target]) };
        }
        // The grids found so far are not in the texture yet: the pass measures with none.
        gl.useProgram(this.traceProgram);
        gl.bindVertexArray(this.emptyVao);
        gl.disable(gl.BLEND);
        this.bindTraceUniforms(uniforms, frame);
        uniforms.set1i('uOptLocalPass', 1);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.localPass.fbo);

        const bounds: Float32Array[] = [];
        let offset = 0;
        for (const { body, index } of measured) {
            const { min, max } = body.localBounds;
            const extent = [0, 1, 2].map((axis) => Math.max(1e-6, max[axis] - min[axis]));
            let cell = Math.cbrt((extent[0] * extent[1] * extent[2]) / LOCAL_CELLS);
            let dims = extent.map((length) => Math.max(1, Math.ceil(length / cell))) as [number, number, number];
            while (dims[0] * dims[1] * dims[2] > LOCAL_CELLS) {
                cell *= 1.02;
                dims = extent.map((length) => Math.max(1, Math.ceil(length / cell))) as [number, number, number];
            }
            const cells = dims[0] * dims[1] * dims[2];
            const rows = Math.ceil(cells / LOCAL_PASS_WIDTH);
            uniforms.set1i('uOptLocalBody', index);
            uniforms.set3f('uOptLocalOrigin', min[0], min[1], min[2]);
            uniforms.set1f('uOptLocalCell', cell);
            uniforms.set3f('uOptLocalDims', dims[0], dims[1], dims[2]);
            gl.viewport(0, 0, LOCAL_PASS_WIDTH, rows);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            const samples = new Float32Array(LOCAL_PASS_WIDTH * rows * 4);
            gl.readBuffer(gl.COLOR_ATTACHMENT0);
            gl.readPixels(0, 0, LOCAL_PASS_WIDTH, rows, gl.RGBA, gl.FLOAT, samples);
            bounds.push(widenLocalBounds(samples, dims, Math.max(1, body.lipschitz)));
            this.localGrids[index] = { origin: [...min], cell, dims, offset };
            offset += cells;
        }
        uniforms.set1i('uOptLocalPass', 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        const rows = Math.max(1, Math.ceil(offset / LOCAL_BOUNDS_WIDTH));
        const data = new Float32Array(rows * LOCAL_BOUNDS_WIDTH);
        let at = 0;
        for (const grid of bounds) {
            data.set(grid, at);
            at += grid.length;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.localBoundsTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, LOCAL_BOUNDS_WIDTH, rows, 0, gl.RED, gl.FLOAT, data);
        gl.bindTexture(gl.TEXTURE_2D, null);
    }

    // --- Fold ---------------------------------------------------------------------

    /**
     * Starts reading the GPU's tallies back and clears them; finishFold()
     * collects the copy without waiting for the GPU, as long as nothing long
     * is submitted behind it. One at a time.
     */
    public beginFold(): void {
        const gl = this.gl;
        if (!this.atlas || !this.atlasFbo || this.pendingFold) {
            return;
        }
        const { width, height } = this.atlas[0];
        const camera = this.cameraSums;
        // The set the last pass wrote (set 0, freshly reset, before any pass).
        const slots = this.passFbos[this.passCount > 0 ? (this.passCount - 1) % 2 : 0];
        const reads: Array<[WebGLFramebuffer, number, number, number]> = [
            [this.atlasFbo, 0, width, height],
            [this.atlasFbo, 1, width, height],
            [this.countersFbo, 0, EVENT_COUNTER_SLOTS, COUNTER_ROWS],
            [slots, 2, PHOTON_GRID, PHOTON_GRID],
        ];
        if (camera) {
            const { width: cameraWidth, height: cameraHeight } = camera.targets[0];
            reads.push([camera.fbo, 0, cameraWidth, cameraHeight], [camera.fbo, 1, cameraWidth, cameraHeight]);
        }
        const floats = reads.map(([fbo, attachment, columns, rows], index) => {
            const size = columns * rows * 4;
            const held = this.foldBuffers[index] ??= { buffer: requireObject(gl.createBuffer(), 'buffer'), floats: 0 };
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, held.buffer);
            if (held.floats !== size) {
                // Not a READ usage: Chrome then keeps a second copy, which it never got to use here.
                gl.bufferData(gl.PIXEL_PACK_BUFFER, size * 4, gl.STREAM_COPY);
                held.floats = size;
            }
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
            gl.readBuffer(gl.COLOR_ATTACHMENT0 + attachment);
            gl.readPixels(0, 0, columns, rows, gl.RGBA, gl.FLOAT, 0);
            return size;
        });
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        this.clearTallies();
        this.pendingFold = { fence: requireObject(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), 'fence'), floats };
        gl.flush();
    }

    public get isFolding(): boolean {
        return this.pendingFold !== null;
    }

    /** Adds the fold under way to `into` once it has arrived, or now if `wait`; whether it did. */
    public finishFold(into: TallyAccumulator, wait: boolean): boolean {
        const gl = this.gl;
        const pending = this.pendingFold;
        if (!pending || (!wait && gl.getSyncParameter(pending.fence, gl.SYNC_STATUS) !== gl.SIGNALED)) {
            return false;
        }
        const [tally, tallySquared, counters, slots, sums, squares] = pending.floats.map((size, index) => {
            const data = new Float32Array(size);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.foldBuffers[index].buffer);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
            return data;
        });
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        this.dropFold();

        let launched = 0;
        let inFlight = 0;
        for (let slot = 0; slot < PHOTONS_PER_BATCH; slot++) {
            launched += slots[slot * 4 + 1];
            inFlight += slots[slot * 4] >= 0 ? 1 : 0;
        }
        into.add(tally, tallySquared, counters, launched, inFlight);
        if (sums && sums.length === into.camera?.tally.length) {
            into.addCamera(sums, squares);
        }
        return true;
    }

    /** Forgets the fold under way: the run it belongs to is over. */
    public dropFold(): void {
        if (this.pendingFold) {
            this.gl.deleteSync(this.pendingFold.fence);
            this.pendingFold = null;
        }
    }

    // --- Back-pressure ------------------------------------------------------------

    /** Marks the end of this frame's GPU work. */
    public markSubmitted(): void {
        const fence = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        if (fence) {
            this.fences.push(fence);
        }
        this.gl.flush();
    }

    /**
     * Retires finished submissions and returns how many are still in flight.
     * Fence status can reach the page a frame or two after the GPU is done
     * (ANGLE on Metal especially), so callers should tolerate a short queue
     * rather than treat one unsignalled fence as a saturated GPU.
     */
    public pendingSubmissions(): number {
        const gl = this.gl;
        while (this.fences.length > 0 && gl.getSyncParameter(this.fences[0], gl.SYNC_STATUS) === gl.SIGNALED) {
            gl.deleteSync(this.fences.shift()!);
        }
        return this.fences.length;
    }

    // --- The picture --------------------------------------------------------------

    /** The traced picture to show, row 0 at the bottom. */
    public setTracedPicture(readout: CameraReadout): void {
        const gl = this.gl;
        const { xyz, luminance, relativeError, sharedError, width, height } = readout;
        if (!this.traced || this.traced.width !== width || this.traced.height !== height) {
            if (this.traced) {
                gl.deleteTexture(this.traced.texture);
            }
            this.traced = createFloatTarget(this.gl, width, height);
        }
        const texels = new Float32Array(width * height * 4);
        for (let pixel = 0; pixel < width * height; pixel++) {
            texels[pixel * 4] = xyz[pixel * 3];
            texels[pixel * 4 + 1] = xyz[pixel * 3 + 1];
            texels[pixel * 4 + 2] = xyz[pixel * 3 + 2];
            // The noise that is the pixel's own; averaging neighbours does not lower what they share.
            texels[pixel * 4 + 3] = luminance[pixel] > 0 ? Math.max(0, relativeError[pixel] ** 2 - sharedError[pixel] ** 2) * luminance[pixel] ** 2 : 0;
        }
        gl.bindTexture(gl.TEXTURE_2D, this.traced.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, texels);
        gl.bindTexture(gl.TEXTURE_2D, null);
        this.shown = this.traced;
    }

    /** Shows the traced picture denoised; returns the median relative error left in its lit pixels. */
    public denoisePicture(frame: TraceFrame): number {
        if (!this.traced || !frame.camera || this.traced.width !== frame.camera.resolution[0] || this.traced.height !== frame.camera.resolution[1]) {
            return Infinity;
        }
        const { picture, medianError } = this.denoiser.run(this.traced, this.prepareGuide(frame, frame.camera), GUIDE_SAMPLES);
        this.shown = picture;
        return medianError;
    }

    /** Draws the picture over the whole canvas, fitted into `rect` (canvas pixels, y up). */
    public drawPicture(camera: CameraSensorSpec, look: PictureLook, rect: [number, number, number, number]): void {
        this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
        this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
        this.shadePicture(camera, look, rect);
    }

    /** The picture as RGBA8, row 0 at the bottom. */
    public readPicture(camera: CameraSensorSpec, look: PictureLook, width: number, height: number): Uint8ClampedArray {
        const gl = this.gl;
        const buffer = requireObject(gl.createRenderbuffer(), 'renderbuffer');
        const framebuffer = requireObject(gl.createFramebuffer(), 'framebuffer');
        gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, buffer);
        gl.viewport(0, 0, width, height);
        this.shadePicture(camera, look, [0, 0, width, height]);
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(framebuffer);
        gl.deleteRenderbuffer(buffer);
        return new Uint8ClampedArray(pixels.buffer);
    }

    private shadePicture(camera: CameraSensorSpec, look: PictureLook, rect: [number, number, number, number]): void {
        const gl = this.gl;
        const [width, height] = camera.resolution;
        const traced = this.shown?.width === width && this.shown.height === height ? this.shown.texture : null;
        const liveSums = this.liveSums?.targets[0] ?? null;
        const live = liveSums?.texture ?? null;
        const u = this.pictureUniforms;
        gl.useProgram(this.pictureProgram);
        gl.bindVertexArray(this.emptyVao);
        gl.disable(gl.BLEND);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, live);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, traced);
        u.set1i('uTraced', 0);
        u.set1i('uLive', 1);
        u.set1f('uLiveNits', live ? look.liveNits : 0);
        u.set1f('uTracedShare', traced ? look.tracedShare : 0);
        u.set1f('uEvenError', look.evenError);
        const pixels = u.location('uPixels');
        if (pixels !== null) {
            gl.uniform2i(pixels, width, height);
        }
        const livePixels = u.location('uLivePixels');
        if (livePixels !== null) {
            gl.uniform2i(livePixels, liveSums?.width ?? 1, liveSums?.height ?? 1);
        }
        u.set4f('uRect', ...rect);
        look.toRgb.forEach((row, index) => u.set3f(`uToRgb[${index}]`, row[0], row[1], row[2]));
        u.set1f('uWhite', Math.max(1e-30, look.whiteNits));
        u.set1i('uShoulder', look.shoulder ? 1 : 0);
        u.set2f('uShoulderShape', SHOULDER_KNEE, SHOULDER_WHITE);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindVertexArray(null);
    }

    // --- Viewport overlay -------------------------------------------------------

    public setMapPixels(pixels: Uint8ClampedArray, width: number, height: number): void {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.mapTexture);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        this.hasMap = true;
    }

    public clearMap(): void {
        this.hasMap = false;
    }

    /**
     * Draws the sensor planes (the one in `mapPlane` with its map) and the
     * source over the viewport. `mmToScene` converts optics millimetres into
     * the viewport's scene units.
     */
    public drawOverlay(camera: OverlayCamera, world: LightWorld, worldCamera: CameraSensorSpec | null, bodies: TraceBody[], mapPlane: PlaneSensorSpec | null, mmToScene: number, worldCenter: Vec3): void {
        const gl = this.gl;
        const width = this.canvas.width;
        const height = this.canvas.height;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        const s = (point: Vec3): Vec3 => [point[0] * mmToScene, point[1] * mmToScene, point[2] * mmToScene];
        const corner = (sensor: PlaneSensorSpec, su: number, sv: number): Vec3 => s([
            sensor.center[0] + (sensor.uAxis[0] * su * sensor.sizeMm[0] + sensor.vAxis[0] * sv * sensor.sizeMm[1]) / 2,
            sensor.center[1] + (sensor.uAxis[1] * su * sensor.sizeMm[0] + sensor.vAxis[1] * sv * sensor.sizeMm[1]) / 2,
            sensor.center[2] + (sensor.uAxis[2] * su * sensor.sizeMm[0] + sensor.vAxis[2] * sv * sensor.sizeMm[1]) / 2,
        ]);
        const planes = world.sensors.filter((sensor): sensor is PlaneSensorSpec => sensor.kind === 'plane');
        const quad = mapPlane ?? planes[0] ?? null;

        const values: number[] = [];
        if (quad) {
            // Map quad (triangle strip). The atlas's row 0 is v = 0.
            values.push(...corner(quad, -1, -1), 0, 0, ...corner(quad, 1, -1), 1, 0, ...corner(quad, -1, 1), 0, 1, ...corner(quad, 1, 1), 1, 1);
        } else {
            values.push(...new Array(4 * OVERLAY_FLOATS_PER_VERTEX).fill(0));
        }
        // One outline (line loop) per plane.
        const planeStart = values.length / OVERLAY_FLOATS_PER_VERTEX;
        for (const plane of planes) {
            values.push(...corner(plane, -1, -1), 0, 0, ...corner(plane, 1, -1), 0, 0, ...corner(plane, 1, 1), 0, 0, ...corner(plane, -1, 1), 0, 0);
        }
        // Study bodies the viewport cannot draw: the edges of their boxes (lines).
        const outlineStart = values.length / OVERLAY_FLOATS_PER_VERTEX;
        for (const body of bodies) {
            if (body.followsScene) {
                continue;
            }
            const corners = bodyCorners(body).map(s);
            for (let index = 0; index < 8; index++) {
                for (const bit of [1, 2, 4]) {
                    if (!(index & bit)) {
                        values.push(...corners[index], 0, 0, ...corners[index | bit], 0, 0);
                    }
                }
            }
        }
        const outlineCount = values.length / OVERLAY_FLOATS_PER_VERTEX - outlineStart;
        // Cameras: a frustum reaching a third of the way to the world's centre (lines).
        const frustumStart = values.length / OVERLAY_FLOATS_PER_VERTEX;
        for (const sensor of worldCamera ? [worldCamera] : []) {
            const toCentre = Math.hypot(...[0, 1, 2].map((axis) => worldCenter[axis] - sensor.position[axis]));
            const depth = Math.max(5, toCentre / 3);
            const tanV = Math.tan((sensor.fovDeg * Math.PI) / 360);
            const tanU = (tanV * sensor.resolution[0]) / sensor.resolution[1];
            const apex = s(sensor.position);
            const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([su, sv]) => s([0, 1, 2].map((axis) => sensor.position[axis]
                + depth * (sensor.forward[axis] + sensor.right[axis] * su * tanU + sensor.up[axis] * sv * tanV)) as Vec3));
            corners.forEach((corner, index) => {
                values.push(...apex, 0, 0, ...corner, 0, 0, ...corner, 0, 0, ...corners[(index + 1) % 4], 0, 0);
            });
        }
        const frustumCount = values.length / OVERLAY_FLOATS_PER_VERTEX - frustumStart;
        // Each emitter: its polyline (as line pairs), then all the glows (points).
        const emitterLines = world.emitters.map((emitter) => emitterPolyline(emitter).map(s)).filter((line) => line.length > 0);
        const lineStart = values.length / OVERLAY_FLOATS_PER_VERTEX;
        for (const line of emitterLines) {
            for (let index = 1; index < line.length; index++) {
                values.push(...line[index - 1], 0, 0, ...line[index], 0, 0);
            }
        }
        const lineCount = values.length / OVERLAY_FLOATS_PER_VERTEX - lineStart;
        const glowStart = values.length / OVERLAY_FLOATS_PER_VERTEX;
        for (const line of emitterLines) {
            // The middle of the line: the midpoint of two points, else the middle sample.
            const [a, b] = line.length === 2 ? line : [line[line.length >> 1], line[line.length >> 1]];
            values.push((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, 0, 0);
        }
        const vertices = new Float32Array(values);

        gl.useProgram(this.overlayProgram);
        gl.bindVertexArray(this.overlayVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        const u = this.overlayUniforms;
        const aspect = Math.max(1e-6, width / Math.max(1, height));
        u.set3f('uCameraPos', camera.position.x, camera.position.y, camera.position.z);
        u.set3f('uCameraRight', camera.right.x, camera.right.y, camera.right.z);
        u.set3f('uCameraUp', camera.up.x, camera.up.y, camera.up.z);
        u.set3f('uCameraForward', camera.forward.x, camera.forward.y, camera.forward.z);
        // Same shorter-side framing as the raymarch shader.
        u.set1f('uFocalLength', camera.focalLength * Math.min(aspect, 1));
        u.set1f('uAspect', aspect);
        u.set1f('uPointSize', 1);
        u.set1i('uMap', 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.mapTexture);

        if (this.hasMap && mapPlane) {
            u.set1i('uMode', 0);
            u.set4f('uColor', 1, 1, 1, 0.9);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        u.set1i('uMode', 1);
        planes.forEach((plane, index) => {
            const selected = plane === quad;
            // Absorbing planes amber, slices (transparent) cyan.
            if (plane.mode === 'absorb') {
                u.set4f('uColor', 0.98, 0.78, 0.35, selected ? 0.9 : 0.45);
            } else {
                u.set4f('uColor', 0.45, 0.9, 0.95, selected ? 0.9 : 0.45);
            }
            gl.drawArrays(gl.LINE_LOOP, planeStart + index * 4, 4);
        });
        if (outlineCount > 0) {
            u.set4f('uColor', 0.55, 0.75, 1, 0.7);
            gl.drawArrays(gl.LINES, outlineStart, outlineCount);
        }
        if (frustumCount > 0) {
            u.set4f('uColor', 0.92, 0.92, 0.92, 0.8);
            gl.drawArrays(gl.LINES, frustumStart, frustumCount);
        }
        u.set4f('uColor', 1, 0.85, 0.45, 1);
        gl.drawArrays(gl.LINES, lineStart, lineCount);
        u.set1i('uMode', 2);
        // Many sources share the glow; the size shrinks so a grid stays readable.
        const glow = emitterLines.length > 1 ? 14 : 28;
        u.set1f('uPointSize', glow * Math.min(window.devicePixelRatio || 1, 2));
        u.set4f('uColor', 1, 0.8, 0.4, 0.9);
        gl.drawArrays(gl.POINTS, glowStart, emitterLines.length);

        gl.disable(gl.BLEND);
        gl.bindVertexArray(null);
    }

    // --- Lifetime -----------------------------------------------------------------

    public dispose(): void {
        const gl = this.gl;
        if (this.pending) {
            abandonProgram(gl, this.pending.program);
            this.pending = null;
        }
        for (const fence of this.fences.splice(0)) {
            gl.deleteSync(fence);
        }
        if (this.traceProgram) {
            gl.deleteProgram(this.traceProgram);
        }
        gl.deleteProgram(this.splatProgram);
        gl.deleteProgram(this.overlayProgram);
        this.dropFold();
        for (const { buffer } of this.foldBuffers) {
            gl.deleteBuffer(buffer);
        }
        this.releaseAtlas();
        this.releaseSums(this.cameraSums);
        this.releaseSums(this.liveSums);
        gl.deleteProgram(this.pictureProgram);
        if (this.traced) {
            gl.deleteTexture(this.traced.texture);
        }
        this.denoiser.dispose();
        this.releaseGuide();
        this.releaseIrradiance();
        if (this.cellPass) {
            gl.deleteTexture(this.cellPass.target.texture);
            gl.deleteFramebuffer(this.cellPass.fbo);
        }
        gl.deleteTexture(this.surfaceCellsTexture);
        gl.deleteTexture(this.localBoundsTexture);
        if (this.localPass) {
            gl.deleteTexture(this.localPass.target.texture);
            gl.deleteFramebuffer(this.localPass.fbo);
        }
        for (const target of [...this.states[0], ...this.states[1], this.counters]) {
            gl.deleteTexture(target.texture);
        }
        gl.deleteTexture(this.events);
        for (const framebuffer of this.passFbos) {
            gl.deleteFramebuffer(framebuffer);
        }
        gl.deleteFramebuffer(this.countersFbo);
        gl.deleteTexture(this.spectrumTexture);
        gl.deleteTexture(this.spectraTexture);
        gl.deleteTexture(this.mapTexture);
        gl.deleteBuffer(this.overlayBuffer);
        gl.deleteVertexArray(this.overlayVao);
        gl.deleteVertexArray(this.emptyVao);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
    }

    private releaseAtlas(): void {
        if (this.atlas) {
            for (const target of this.atlas) {
                this.gl.deleteTexture(target.texture);
            }
            this.atlas = null;
        }
        if (this.atlasFbo) {
            this.gl.deleteFramebuffer(this.atlasFbo);
            this.atlasFbo = null;
        }
    }
}

/**
 * 1 / L per cell from the bound pass's samples (RGBA, the largest gradient
 * in r): L is the largest over the cell and its 26 neighbours (a step from
 * the cell, at most one cell long, stays among them), times LOCAL_MARGIN,
 * kept between 1 and the body's own bound.
 */
function widenLocalBounds(samples: Float32Array, dims: [number, number, number], bodyBound: number): Float32Array {
    const [nx, ny, nz] = dims;
    const out = new Float32Array(nx * ny * nz);
    for (let z = 0; z < nz; z++) {
        for (let y = 0; y < ny; y++) {
            for (let x = 0; x < nx; x++) {
                let largest = 0;
                for (let dz = Math.max(0, z - 1); dz <= Math.min(nz - 1, z + 1); dz++) {
                    for (let dy = Math.max(0, y - 1); dy <= Math.min(ny - 1, y + 1); dy++) {
                        for (let dx = Math.max(0, x - 1); dx <= Math.min(nx - 1, x + 1); dx++) {
                            largest = Math.max(largest, samples[(dx + nx * (dy + ny * dz)) * 4]);
                        }
                    }
                }
                // A NaN gradient (a field undefined somewhere) keeps the body's bound.
                const bound = Number.isFinite(largest) ? Math.min(bodyBound, Math.max(1, largest * LOCAL_MARGIN)) : bodyBound;
                out[x + nx * (y + ny * z)] = 1 / bound;
            }
        }
    }
    return out;
}

/** uOptMaterial in trace.frag.glsl. */
const MATERIAL_CODES: Record<SurfaceMaterial['kind'], number> = { absorber: 0, lambert: 1, mirror: 2, glossy: 3, dielectric: 4, thinSheet: 5 };

function surfaceReflectance(material: SurfaceMaterial): SpectralValue {
    return material.kind === 'absorber' || material.kind === 'dielectric' ? 0 : material.reflectance;
}

function surfaceTransmittance(material: SurfaceMaterial): SpectralValue {
    return material.kind === 'thinSheet' ? material.transmittance : 0;
}

function isSpectralSurface(material: SurfaceMaterial): boolean {
    return typeof surfaceReflectance(material) !== 'number' || typeof surfaceTransmittance(material) !== 'number';
}

function isSpectralMedium(medium: MediumSpec): boolean {
    return typeof medium.scatteringPerMm !== 'number' || typeof medium.absorptionPerMm !== 'number';
}

/** uOptBodyMedium and uOptAir: scattering and absorption (their scales, when spectral), g, and whether they are spectral. */
function packMedium(medium: MediumSpec | null | undefined): [number, number, number, number] {
    return medium
        ? [spectralScale(medium.scatteringPerMm), spectralScale(medium.absorptionPerMm), medium.anisotropy, isSpectralMedium(medium) ? 1 : 0]
        : [0, 0, 0, 0];
}

/** uOptPlaneMode in trace.frag.glsl. */
const PLANE_MODE_CODES: Record<PlaneSensorSpec['mode'], number> = { absorb: 0, irradiance: 1, fluence: 2 };

/** Texture units: the trace pass reads the spectrum on 0 and the previous state on 1–3; the splat reads the events. */
const TRACE_STATE_UNIT = 1;
const TRACE_SURFACE_UNIT = 6;
const TRACE_IRRADIANCE_UNIT = 7;
const TRACE_LOCAL_UNIT = 8;
const TRACE_SPECTRA_UNIT = 9;

/** Rows of uOptSpectra: every surface material, then every body's medium, then the air's. */
const SPECTRA_ROWS = MAX_MATERIALS + MAX_BODIES + 1;
const SPLAT_EVENTS_UNIT = 4;

/**
 * The emitters as the trace shader's four vec4 arrays (see trace.frag.glsl),
 * with each one's cumulative share of the in-band flux, the photon's choice.
 */
/**
 * Shares the cells' areas out over a body sensor's bins: a cell's by how far
 * it reaches into each row, and by where a lattice of its points lies around
 * the axis. `faces`: how many measured faces count as one.
 */
function binSurfaceArea(grid: CellGrid, passes: Float32Array[], body: TraceBody, [around, up]: [number, number], faces: number): SurfaceAreas {
    const { min, max } = body.localBounds;
    const [centreX, centreZ] = [(min[0] + max[0]) / 2, (min[2] + max[2]) / 2];
    const rowHeight = (max[1] - min[1]) / up;
    const [nx, ny, nz] = grid.dims;
    const lattice = 4;
    const perPass = passes.map(() => new Float64Array(around * up));
    const wedges = new Float64Array(around);
    for (let z = 0; z < nz; z++) {
        for (let x = 0; x < nx; x++) {
            wedges.fill(0);
            for (let k = 0; k < lattice * lattice; k++) {
                const px = grid.origin[0] + (x + ((k % lattice) + 0.5) / lattice) * grid.size - centreX;
                const pz = grid.origin[2] + (z + (Math.floor(k / lattice) + 0.5) / lattice) * grid.size - centreZ;
                const turn = Math.atan2(pz, px) / (2 * Math.PI);
                wedges[Math.min(around - 1, Math.floor((turn - Math.floor(turn)) * around))] += 1 / (lattice * lattice);
            }
            const columns = [...wedges.keys()].filter((column) => wedges[column] > 0);
            for (let y = 0; y < ny; y++) {
                const cell = (z * ny + y) * nx + x;
                if (passes[0][cell] < 0) {
                    continue;
                }
                const from = (y * grid.size) / rowHeight;
                const to = Math.min(up, ((y + 1) * grid.size) / rowHeight);
                for (let row = Math.floor(from); row < to; row++) {
                    const share = (Math.min(to, row + 1) - Math.max(from, row)) / (to - from) / faces;
                    for (const column of columns) {
                        passes.forEach((areas, pass) => { perPass[pass][row * around + column] += areas[cell] * share * wedges[column]; });
                    }
                }
            }
        }
    }
    const areaMm2 = new Float64Array(around * up);
    const relativeError = new Float64Array(around * up);
    for (let bin = 0; bin < areaMm2.length; bin++) {
        const mean = perPass.reduce((total, areas) => total + areas[bin], 0) / passes.length;
        const variance = perPass.reduce((total, areas) => total + (areas[bin] - mean) ** 2, 0) / (passes.length - 1);
        areaMm2[bin] = mean;
        relativeError[bin] = mean > 0 ? Math.sqrt(variance / passes.length) / mean : 0;
    }
    return { areaMm2, relativeError };
}

function packEmitters(emitters: EmitterSpec[], inBandW: number[], surfaces: Map<number, SurfaceCells>): { a: Float32Array; b: Float32Array; n: Float32Array; info: Float32Array } {
    const a = new Float32Array(4 * MAX_EMITTERS);
    const b = new Float32Array(4 * MAX_EMITTERS);
    const n = new Float32Array(4 * MAX_EMITTERS);
    const info = new Float32Array(4 * MAX_EMITTERS);
    const total = inBandW.reduce((sum, watts) => sum + Math.max(0, watts), 0);
    let cumulative = 0;
    emitters.forEach((emitter, index) => {
        const o = 4 * index;
        cumulative += Math.max(0, inBandW[index] ?? 0);
        info[o + 1] = total > 0 ? cumulative / total : (index + 1) / emitters.length;
        info[o + 2] = total > 0 ? Math.max(0, inBandW[index] ?? 0) / total : 1 / emitters.length;
        info[o + 3] = emittingAreaMm2(emitter) ?? 0;
        if (emitter.kind === 'surface') {
            info[o] = 5;
            const cells = surfaces.get(index);
            if (cells) {
                a.set([...cells.origin, cells.size], o);
                b.set([...cells.dims, cells.eps], o);
                n.set([cells.start, cells.count, cells.body, 0], o);
                info[o + 3] = cells.areaMm2;
            }
            return;
        }
        if (emitter.kind === 'tube' || emitter.kind === 'helix') {
            a.set(emitter.a, o);
            b.set(emitter.b, o);
        } else if (emitter.kind === 'arc') {
            a.set(emitter.center, o);
            b.set(emitter.uAxis, o);
            n.set(emitter.vAxis, o);
        } else {
            a.set(emitter.center, o);
            b.set(emitter.center, o);
        }
        a[o + 3] = emitter.radiusMm;
        if (emitter.kind === 'tube') {
            info[o] = 0;
        } else if (emitter.kind === 'sphere') {
            info[o] = 1;
        } else if (emitter.kind === 'disc') {
            info[o] = 2;
            n.set(emitter.normal, o);
        } else if (emitter.kind === 'helix') {
            info[o] = 3;
            b[o + 3] = emitter.coilRadiusMm;
            n[o + 3] = emitter.pitchMm;
        } else {
            info[o] = 4;
            b[o + 3] = emitter.arcRadiusMm;
            n[o + 3] = (emitter.sweepDeg * Math.PI) / 180;
        }
    });
    return { a, b, n, info };
}

/** The overlay's line for one emitter: its axis, an arc's centreline, a disc's facing direction, or a point; none for a body surface. */
function emitterPolyline(emitter: EmitterSpec): Vec3[] {
    if (emitter.kind === 'surface') {
        return [];
    }
    if (emitter.kind === 'tube' || emitter.kind === 'helix') {
        return [emitter.a, emitter.b];
    }
    if (emitter.kind === 'arc') {
        return arcPoints(emitter, 25);
    }
    if (emitter.kind === 'disc') {
        // The disc's axis, a few radii long, shows which way it faces.
        const length = Math.max(4 * emitter.radiusMm, 5);
        return [emitter.center, [0, 1, 2].map((axis) => emitter.center[axis] + emitter.normal[axis] * length) as Vec3];
    }
    return [emitter.center, emitter.center];
}
