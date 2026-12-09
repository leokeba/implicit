/**
 * The WebGL2 light tracer (OPTICS-PLAN.md section 4.9): trace, splat and
 * fold passes, plus the viewport overlay drawn from the same context.
 *
 * Per batch: the trace pass writes one terminal event per photon into a
 * float target; the splat pass draws one point per photon into the sensor
 * atlas and the event counters with additive float blending. Every few
 * hundred milliseconds the session folds the atlas into float64
 * accumulators on the CPU and clears it.
 */

import {
    abandonProgram,
    createProgram,
    finishProgram,
    isProgramReady,
    startProgram,
    type PendingProgram,
} from '../../core/gl/program';
import { UniformBinder } from '../../core/gl/uniforms';
import type { GeometryBounds, GeometryForm, Vec3 } from '../geometry/contract';
import type { SensorAccumulator } from '../sensors/accumulator';
import { BAND_BINS, BAND_MIN_NM } from '../spectra/spectra';
import type { LightWorld } from '../world/types';
import { EVENT_COUNTER_SLOTS } from './events';
import fullscreenVertexSource from '../shaders/fullscreen.vert.glsl?raw';
import overlayFragmentSource from '../shaders/overlay.frag.glsl?raw';
import overlayVertexSource from '../shaders/overlay.vert.glsl?raw';
import splatFragmentSource from '../shaders/splat.frag.glsl?raw';
import splatVertexSource from '../shaders/splat.vert.glsl?raw';

/** Photons per batch: a GRID × GRID trace target. */
export const PHOTON_GRID = 128;
export const PHOTONS_PER_BATCH = PHOTON_GRID * PHOTON_GRID;

/** The followed body as the trace pass needs it, already in mm. */
export interface TraceBody {
    uniforms: Record<string, number>;
    unitsToMm: number;
    boundsMm: GeometryBounds;
    form: GeometryForm;
}

export interface TraceFrame {
    world: LightWorld;
    body: TraceBody | null;
    worldCenter: Vec3;
    worldRadius: number;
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

interface FloatTarget {
    texture: WebGLTexture;
    width: number;
    height: number;
}

export class LightTracer {
    private readonly gl: WebGL2RenderingContext;
    private readonly parallelCompile: object | null;
    private readonly emptyVao: WebGLVertexArrayObject;

    private traceProgram: WebGLProgram | null = null;
    private traceUniforms: UniformBinder | null = null;
    private traceKey: string | null = null;
    private pending: { key: string; program: PendingProgram } | null = null;

    private readonly splatProgram: WebGLProgram;
    private readonly splatUniforms: UniformBinder;
    private readonly overlayProgram: WebGLProgram;
    private readonly overlayUniforms: UniformBinder;
    private readonly overlayVao: WebGLVertexArrayObject;
    private readonly overlayBuffer: WebGLBuffer;

    private readonly events: FloatTarget;
    private readonly eventsFbo: WebGLFramebuffer;
    private readonly counters: FloatTarget;
    private readonly countersFbo: WebGLFramebuffer;
    private atlas: [FloatTarget, FloatTarget] | null = null;
    private atlasFbo: WebGLFramebuffer | null = null;
    private readonly spectrumTexture: WebGLTexture;
    private readonly mapTexture: WebGLTexture;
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

        this.events = this.createFloatTarget(PHOTON_GRID, PHOTON_GRID);
        this.eventsFbo = this.createFramebuffer([this.events]);
        this.counters = this.createFloatTarget(EVENT_COUNTER_SLOTS, 1);
        this.countersFbo = this.createFramebuffer([this.counters]);

        this.spectrumTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        setNearest(gl);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, BAND_BINS + 1, 1, 0, gl.RED, gl.FLOAT, new Float32Array(BAND_BINS + 1));

        this.mapTexture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, this.mapTexture);
        setNearest(gl);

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
    public requestTraceProgram(key: string, fragmentSource: string): void {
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
        this.pending = { key, program: startProgram(this.gl, fullscreenVertexSource, fragmentSource) };
    }

    /** Finishes a background compile once the driver is done; the old program runs until then. */
    public pollCompile(): CompileState {
        if (!this.pending) {
            return { kind: 'idle' };
        }
        if (!isProgramReady(this.gl, this.pending.program, this.parallelCompile)) {
            return { kind: 'compiling' };
        }
        const { key, program } = this.pending;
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
        return { kind: 'swapped' };
    }

    public get hasTraceProgram(): boolean {
        return this.traceProgram !== null;
    }

    public get isCompiling(): boolean {
        return this.pending !== null;
    }

    // --- State ------------------------------------------------------------------

    public setSpectrum(cdf: Float32Array): void {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cdf.length, 1, gl.RED, gl.FLOAT, cdf);
    }

    /** (Re)allocates the sensor atlas when the bin counts change. Clears it either way. */
    public setSensorBins(binsU: number, binsV: number): void {
        if (!this.atlas || this.atlas[0].width !== binsU || this.atlas[0].height !== binsV) {
            this.releaseAtlas();
            this.atlas = [this.createFloatTarget(binsU, binsV), this.createFloatTarget(binsU, binsV)];
            this.atlasFbo = this.createFramebuffer(this.atlas);
        }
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
    }

    // --- Trace and splat -------------------------------------------------------

    /** Runs `batches` batches starting at batch index `firstBatch` (the RNG key). */
    public trace(frame: TraceFrame, firstBatch: number, batches: number): void {
        const gl = this.gl;
        const uniforms = this.traceUniforms;
        if (!this.traceProgram || !uniforms || !this.atlas || !this.atlasFbo) {
            return;
        }

        gl.bindVertexArray(this.emptyVao);
        gl.disable(gl.BLEND);
        gl.useProgram(this.traceProgram);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
        this.bindTraceUniforms(uniforms, frame);

        for (let batch = 0; batch < batches; batch++) {
            // Trace: one fragment per photon.
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.eventsFbo);
            gl.viewport(0, 0, PHOTON_GRID, PHOTON_GRID);
            gl.disable(gl.BLEND);
            gl.useProgram(this.traceProgram);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, this.spectrumTexture);
            uniforms.set1i('uOptBatch', firstBatch + batch);
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            // Splat: one point per photon into the atlas, then the counters.
            gl.useProgram(this.splatProgram);
            gl.bindTexture(gl.TEXTURE_2D, this.events.texture);
            this.splatUniforms.set1i('uEvents', 0);
            this.splatUniforms.set1i('uGridWidth', PHOTON_GRID);
            gl.enable(gl.BLEND);
            gl.blendEquation(gl.FUNC_ADD);
            gl.blendFunc(gl.ONE, gl.ONE);

            gl.bindFramebuffer(gl.FRAMEBUFFER, this.atlasFbo);
            gl.viewport(0, 0, this.atlas[0].width, this.atlas[0].height);
            this.setSplatTarget(0, this.atlas[0].width, this.atlas[0].height);
            gl.drawArrays(gl.POINTS, 0, PHOTONS_PER_BATCH);

            gl.bindFramebuffer(gl.FRAMEBUFFER, this.countersFbo);
            gl.viewport(0, 0, EVENT_COUNTER_SLOTS, 1);
            this.setSplatTarget(1, EVENT_COUNTER_SLOTS, 1);
            gl.drawArrays(gl.POINTS, 0, PHOTONS_PER_BATCH);
        }

        gl.disable(gl.BLEND);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.bindVertexArray(null);
        gl.flush();
    }

    private setSplatTarget(mode: number, width: number, height: number): void {
        this.splatUniforms.set1i('uMode', mode);
        const location = this.splatUniforms.location('uTargetSize');
        if (location !== null) {
            this.gl.uniform2i(location, width, height);
        }
    }

    private bindTraceUniforms(uniforms: UniformBinder, frame: TraceFrame): void {
        const { world, body } = frame;
        const { emitter, sensor, trace } = world;

        uniforms.set1i('uOptSeed', trace.seed);
        uniforms.set1i('uOptGridWidth', PHOTON_GRID);
        uniforms.set1i('uOptSpectrumCdf', 0);
        uniforms.set1f('uOptBandMinNm', BAND_MIN_NM);
        uniforms.set1i('uOptBandBins', BAND_BINS);

        if (emitter.kind === 'sphere') {
            uniforms.set1i('uOptEmitterKind', 1);
            uniforms.set3f('uOptEmitterA', ...emitter.center);
            uniforms.set3f('uOptEmitterB', ...emitter.center);
        } else {
            uniforms.set1i('uOptEmitterKind', 0);
            uniforms.set3f('uOptEmitterA', ...emitter.a);
            uniforms.set3f('uOptEmitterB', ...emitter.b);
        }
        uniforms.set1f('uOptEmitterRadius', emitter.radiusMm);

        uniforms.set3f('uOptSensorCenter', ...sensor.center);
        uniforms.set3f('uOptSensorNormal', ...sensor.normal);
        uniforms.set3f('uOptSensorU', ...sensor.uAxis);
        uniforms.set3f('uOptSensorV', ...sensor.vAxis);
        uniforms.set2f('uOptSensorHalfSize', sensor.sizeMm[0] / 2, sensor.sizeMm[1] / 2);

        if (body && world.body) {
            for (const [name, value] of Object.entries(body.uniforms)) {
                uniforms.set1f(name, value);
            }
            uniforms.set1f('uOptBodyScale', body.unitsToMm);
            uniforms.set3f('uOptBodyMin', ...body.boundsMm.min);
            uniforms.set3f('uOptBodyMax', ...body.boundsMm.max);
            if (body.form.kind === 'shell') {
                uniforms.set1i('uOptBodyForm', 1);
                uniforms.set1f('uOptShellHalfThickness', body.form.thicknessMm / 2);
                uniforms.set1f('uOptFloorThickness', body.form.floorMm);
            } else {
                uniforms.set1i('uOptBodyForm', 0);
                uniforms.set1f('uOptShellHalfThickness', 0);
                uniforms.set1f('uOptFloorThickness', 0);
            }
            const material = world.body.material;
            uniforms.set1i('uOptMaterial', material.kind === 'absorber' ? 0 : material.kind === 'lambert' ? 1 : 2);
            uniforms.set1f('uOptReflectance', material.kind === 'absorber' ? 0 : material.reflectance);
        }
        uniforms.set1f('uOptStepScale', 1 / Math.max(1, trace.lipschitz));
        uniforms.set1i('uOptMaxBounces', trace.maxBounces);
        uniforms.set3f('uOptWorldCenter', ...frame.worldCenter);
        uniforms.set1f('uOptWorldRadius', frame.worldRadius);
    }

    // --- Fold ---------------------------------------------------------------------

    /** Reads the GPU tallies into `into`, then clears them. `photons` is what they cover. */
    public fold(into: SensorAccumulator, photons: number): void {
        const gl = this.gl;
        if (!this.atlas || !this.atlasFbo) {
            return;
        }
        const { width, height } = this.atlas[0];
        const tally = new Float32Array(width * height * 4);
        const tallySquared = new Float32Array(width * height * 4);
        const events = new Float32Array(EVENT_COUNTER_SLOTS * 4);

        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.atlasFbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, tally);
        gl.readBuffer(gl.COLOR_ATTACHMENT1);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, tallySquared);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.countersFbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gl.readPixels(0, 0, EVENT_COUNTER_SLOTS, 1, gl.RGBA, gl.FLOAT, events);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);

        into.add(tally, tallySquared, events, photons);
        this.clearTallies();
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
     * Draws the receiver (with its map) and the source over the viewport.
     * `mmToScene` converts optics millimetres into the viewport's scene units.
     */
    public drawOverlay(camera: OverlayCamera, world: LightWorld, mmToScene: number): void {
        const gl = this.gl;
        const width = this.canvas.width;
        const height = this.canvas.height;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);

        const { sensor, emitter } = world;
        const s = (point: Vec3): Vec3 => [point[0] * mmToScene, point[1] * mmToScene, point[2] * mmToScene];
        const corner = (su: number, sv: number): Vec3 => s([
            sensor.center[0] + (sensor.uAxis[0] * su * sensor.sizeMm[0] + sensor.vAxis[0] * sv * sensor.sizeMm[1]) / 2,
            sensor.center[1] + (sensor.uAxis[1] * su * sensor.sizeMm[0] + sensor.vAxis[1] * sv * sensor.sizeMm[1]) / 2,
            sensor.center[2] + (sensor.uAxis[2] * su * sensor.sizeMm[0] + sensor.vAxis[2] * sv * sensor.sizeMm[1]) / 2,
        ]);
        const emitterA = s(emitter.kind === 'tube' ? emitter.a : emitter.center);
        const emitterB = s(emitter.kind === 'tube' ? emitter.b : emitter.center);
        const emitterMid: Vec3 = [(emitterA[0] + emitterB[0]) / 2, (emitterA[1] + emitterB[1]) / 2, (emitterA[2] + emitterB[2]) / 2];

        const vertices = new Float32Array([
            // Map quad (triangle strip). The atlas's row 0 is v = 0.
            ...corner(-1, -1), 0, 0,
            ...corner(1, -1), 1, 0,
            ...corner(-1, 1), 0, 1,
            ...corner(1, 1), 1, 1,
            // Outline (line loop).
            ...corner(-1, -1), 0, 0,
            ...corner(1, -1), 0, 0,
            ...corner(1, 1), 0, 0,
            ...corner(-1, 1), 0, 0,
            // Emitter (line) and its glow (point).
            ...emitterA, 0, 0,
            ...emitterB, 0, 0,
            ...emitterMid, 0, 0,
        ]);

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

        if (this.hasMap) {
            u.set1i('uMode', 0);
            u.set4f('uColor', 1, 1, 1, 0.9);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
        u.set1i('uMode', 1);
        u.set4f('uColor', 0.98, 0.78, 0.35, 0.9);
        gl.drawArrays(gl.LINE_LOOP, 4, 4);
        u.set4f('uColor', 1, 0.85, 0.45, 1);
        gl.drawArrays(gl.LINES, 8, 2);
        u.set1i('uMode', 2);
        u.set1f('uPointSize', 28 * Math.min(window.devicePixelRatio || 1, 2));
        u.set4f('uColor', 1, 0.8, 0.4, 0.9);
        gl.drawArrays(gl.POINTS, 10, 1);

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
        this.releaseAtlas();
        for (const target of [this.events, this.counters]) {
            gl.deleteTexture(target.texture);
        }
        gl.deleteFramebuffer(this.eventsFbo);
        gl.deleteFramebuffer(this.countersFbo);
        gl.deleteTexture(this.spectrumTexture);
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

    private createFloatTarget(width: number, height: number): FloatTarget {
        const gl = this.gl;
        const texture = requireObject(gl.createTexture(), 'texture');
        gl.bindTexture(gl.TEXTURE_2D, texture);
        setNearest(gl);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, width, height);
        return { texture, width, height };
    }

    private createFramebuffer(targets: FloatTarget[]): WebGLFramebuffer {
        const gl = this.gl;
        const framebuffer = requireObject(gl.createFramebuffer(), 'framebuffer');
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        const attachments = targets.map((target, index) => {
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, target.texture, 0);
            return gl.COLOR_ATTACHMENT0 + index;
        });
        gl.drawBuffers(attachments);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error(`Float render target is incomplete (status 0x${status.toString(16)}).`);
        }
        return framebuffer;
    }
}

function setNearest(gl: WebGL2RenderingContext): void {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

function requireObject<T>(value: T | null, what: string): T {
    if (value === null) {
        throw new Error(`WebGL could not create a ${what}.`);
    }
    return value;
}
