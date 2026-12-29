import {
    applyShaderSourceUpdates,
    composeRendererFragmentSource,
    getRendererVertexSource,
    PICK_MARKS_UNIFORM,
    type SceneControlDefinition,
    type SceneControlValueMap,
    type ShaderSourceUpdates,
} from './shader-pipeline';
import { bindSceneControls, buildSceneControlValueMap } from './control-options';
import { abandonProgram, createProgram, finishProgram, isProgramReady, startProgram } from './gl/program';
import { packStepBands, stepBandRange, type StepBands } from './gl/step-bands';
import { UniformBinder } from './gl/uniforms';
import { CameraController, normalize3, type CameraHome } from './renderer/camera-controller';
import { ThemeClearColorSync } from './renderer/theme-clear-color';
import type {
    AnimationParams,
    CameraState,
    LightDirection,
    RaymarchParams,
    SceneSlicerUniformState,
    ViewportParams,
} from './renderer/types';
export type {
    AnimationParams,
    CameraState,
    LightDirection,
    RaymarchParams,
    SceneSlicerUniformState,
    ViewportParams,
} from './renderer/types';

export interface ShaderReloadResult {
    ok: boolean;
    message: string;
    /**
     * A later reload started before this one finished compiling; its result
     * was discarded and the caller should leave status to the later one.
     */
    superseded?: boolean;
    /** There is no GL context yet: the sources are in place and compile when there is. */
    notReady?: boolean;
}

/** How often a pending compile is polled; the old program keeps drawing meanwhile. */
const COMPILE_POLL_INTERVAL_MS = 8;

/** A press that moves less than this (CSS pixels) and lifts within CLICK_MAX_MS is a click, not an orbit. */
const CLICK_SLOP_PX = 4;
const CLICK_MAX_MS = 500;

/** What lies under one viewport pixel, read from the pick variant. */
export interface PickResult {
    /** Whether the ray hit the surface. */
    hit: boolean;
    /** The pick index of the named shape step that owns the surface there, or -1. */
    step: number;
}

class Renderer {
    private gl: WebGL2RenderingContext | null;
    private canvas: HTMLCanvasElement | null;
    private program: WebGLProgram | null;
    /** Vertex and fragment source of `program`, so an unchanged reload skips the compile. */
    private programSource: string | null = null;
    private positionBuffer: WebGLBuffer | null;
    private uniforms: UniformBinder | null;
    private startTimeMs: number;
    private lastRenderTimeMs: number;
    private renderedFrameCount: number;
    private pausedDurationMs: number;
    private pauseStartedAtMs: number;
    private isPaused: boolean;
    private needsRender: boolean;
    private reducedMotionQuery: MediaQueryList | null;
    private handleReducedMotionChange: (() => void) | null;
    private viewMode: number;
    private fixedLight: LightDirection | null = null;
    private slicerUniformState: SceneSlicerUniformState;
    private raymarchParams: RaymarchParams;
    /** A shape program's distance bound, which sets the step scale when known. */
    private sceneLipschitz: number | null = null;
    /** The bound per height band, packed for `uStepBands` (gl/step-bands.ts). */
    private stepBands: StepBands | null = null;
    private stepBandData = packStepBands(null, 1, viewportStepScale);
    private viewportParams: ViewportParams;
    private animationParams: AnimationParams;
    private sceneControlDefinitions: SceneControlDefinition[];
    private sceneControlValues: SceneControlValueMap;
    private camera: CameraController;
    private theme: ThemeClearColorSync;
    /** KHR_parallel_shader_compile, when the browser offers it. */
    private parallelCompile: object | null = null;
    /** Bumped by every reload (and dispose) so stale compiles discard themselves. */
    private reloadGeneration = 0;
    /** Whether the next compile should be the pick variant (shape programs only). */
    private pickRequested = false;
    /** hotReloadShaders calls still compiling; a pick toggle meanwhile rides on them. */
    private reloadsInFlight = 0;
    /** Whether `program` is the pick variant. */
    private programPicks = false;
    /** Packed per-step marks for the pick variant's tint (1 hover, 2 selection). */
    private pickMarks = new Float32Array(4);
    private pickFramebuffer: WebGLFramebuffer | null = null;
    private pickRenderbuffer: WebGLRenderbuffer | null = null;
    private clickHandler: ((x: number, y: number) => void) | null = null;
    private detachClick: (() => void) | null = null;

    constructor() {
        this.gl = null;
        this.canvas = null;
        this.program = null;
        this.positionBuffer = null;
        this.uniforms = null;
        this.startTimeMs = 0;
        this.lastRenderTimeMs = 0;
        this.renderedFrameCount = 0;
        this.pausedDurationMs = 0;
        this.pauseStartedAtMs = 0;
        this.isPaused = false;
        this.needsRender = true;
        this.reducedMotionQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(prefers-reduced-motion: reduce)')
            : null;
        this.handleReducedMotionChange = () => {
            this.needsRender = true;
        };
        this.reducedMotionQuery?.addEventListener?.('change', this.handleReducedMotionChange);
        this.viewMode = 0;
        this.slicerUniformState = {
            minY: -1.0,
            maxY: 1.0,
            modelScale: 50.0,
            maxRadius: 1.1,
            nozzleDiameter: 0.4,
            flowRate: 1.0,
            layerHeight: 0.2,
            lineWidth: 0.42,
            firstLayerLineWidth: 0.5,
        };
        this.raymarchParams = {
            maxSteps: 128,
            hitEpsilon: 0.001,
            maxDistance: 30.0,
            focalLength: 1.7,
            stepScale: 0.7,
            minStep: 0.001,
            normalEpsilon: 0.0012,
            refineSteps: 6,
        };
        this.viewportParams = {
            orbitSensitivity: 0.01,
            panSensitivity: 1.0,
            zoomSensitivity: 0.0015,
            dollySensitivity: 0.004,
        };
        this.animationParams = {
            targetFrameRate: 0,
            framePeriod: 120,
        };
        this.sceneControlDefinitions = [];
        this.sceneControlValues = {};
        this.camera = new CameraController(
            () => this.viewportParams,
            () => {
                this.needsRender = true;
            },
        );
        this.theme = new ThemeClearColorSync(() => {
            this.needsRender = true;
        });
    }

    public init(canvas: HTMLCanvasElement): void {
        this.canvas = canvas;
        this.gl = canvas.getContext('webgl2');

        if (!this.gl) {
            throw new Error('WebGL2 is not available in this browser.');
        }

        this.parallelCompile = this.gl.getExtension('KHR_parallel_shader_compile');
        const vertexSource = getRendererVertexSource();
        const fragmentSource = composeRendererFragmentSource({ pick: this.pickRequested });
        this.program = createProgram(this.gl, vertexSource, fragmentSource);
        this.programSource = `${vertexSource}\0${fragmentSource}`;
        this.programPicks = fragmentSource.includes('#define IMPLICIT_PICK');
        this.positionBuffer = this.gl.createBuffer();
        this.uniforms = new UniformBinder(this.gl, this.program);

        if (!this.positionBuffer) {
            throw new Error('Failed to create fullscreen quad buffer.');
        }

        this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.positionBuffer);
        this.gl.bufferData(
            this.gl.ARRAY_BUFFER,
            new Float32Array([
                -1.0, -1.0,
                1.0, -1.0,
                -1.0, 1.0,
                1.0, 1.0,
            ]),
            this.gl.STATIC_DRAW
        );

        this.resize();
        this.camera.attach(canvas);
        this.detachClick = this.attachClickDetection(canvas);
        this.theme.attach(this.gl);
        this.startTimeMs = performance.now();
        this.lastRenderTimeMs = 0;
        this.renderedFrameCount = 0;
        this.pausedDurationMs = 0;
        this.pauseStartedAtMs = 0;
        this.isPaused = false;
    }

    /** Releases GL resources and every listener registered by init(). */
    public dispose(): void {
        this.reloadGeneration += 1;
        this.camera.detach();
        this.detachClick?.();
        this.detachClick = null;
        this.theme.detach();
        if (this.reducedMotionQuery && this.handleReducedMotionChange) {
            this.reducedMotionQuery.removeEventListener?.('change', this.handleReducedMotionChange);
        }
        if (this.gl) {
            if (this.program) {
                this.gl.deleteProgram(this.program);
            }
            if (this.positionBuffer) {
                this.gl.deleteBuffer(this.positionBuffer);
            }
            this.gl.deleteFramebuffer(this.pickFramebuffer);
            this.gl.deleteRenderbuffer(this.pickRenderbuffer);
        }
        this.pickFramebuffer = null;
        this.pickRenderbuffer = null;
        this.programPicks = false;
        this.program = null;
        this.programSource = null;
        this.positionBuffer = null;
        this.uniforms = null;
        this.gl = null;
        this.canvas = null;
    }

    public setPaused(paused: boolean, nowMs: number = performance.now()): void {
        if (this.isPaused === paused) {
            return;
        }

        this.isPaused = paused;
        this.needsRender = true;
        if (paused) {
            this.pauseStartedAtMs = nowMs;
            return;
        }

        if (this.pauseStartedAtMs > 0) {
            this.pausedDurationMs += Math.max(0, nowMs - this.pauseStartedAtMs);
        }
        this.pauseStartedAtMs = 0;
        this.lastRenderTimeMs = 0;
    }

    /**
     * Recompiles the scene program without blocking: the driver compiles in
     * parallel (KHR_parallel_shader_compile) while the previous program keeps
     * drawing, and the swap happens once linking is done. A reload started
     * while another is still compiling supersedes it, so typing in the scene
     * editor never queues a backlog of compiles.
     */
    public async hotReloadShaders(updates: ShaderSourceUpdates): Promise<ShaderReloadResult> {
        applyShaderSourceUpdates(updates);
        this.needsRender = true;

        const gl = this.gl;
        if (!gl) {
            return {
                ok: false,
                message: 'Renderer not initialized',
                notReady: true,
            };
        }

        const generation = ++this.reloadGeneration;
        this.reloadsInFlight += 1;
        try {
            for (;;) {
                const pick = this.pickRequested;
                const result = await this.compileProgram(gl, generation, pick);
                if (!result.ok || this.pickRequested === pick) {
                    return result;
                }
                // The pick variant was toggled mid-compile: compile the one now asked for.
            }
        } finally {
            this.reloadsInFlight -= 1;
        }
    }

    private async compileProgram(gl: WebGL2RenderingContext, generation: number, pick: boolean): Promise<ShaderReloadResult> {
        const vertexSource = getRendererVertexSource();
        const fragmentSource = composeRendererFragmentSource({ pick });
        const source = `${vertexSource}\0${fragmentSource}`;
        if (this.program && source === this.programSource) {
            // A manifest-only edit: same GLSL, so the program stands. The
            // generation bump above still discards any compile in flight.
            return { ok: true, message: 'Updated' };
        }

        try {
            const pending = startProgram(gl, vertexSource, fragmentSource);
            while (!isProgramReady(gl, pending, this.parallelCompile)) {
                await new Promise((resolve) => setTimeout(resolve, COMPILE_POLL_INTERVAL_MS));
                if (generation !== this.reloadGeneration || this.gl !== gl) {
                    abandonProgram(gl, pending);
                    return { ok: false, message: 'Superseded by a newer shader reload.', superseded: true };
                }
            }

            const nextProgram = finishProgram(gl, pending);
            if (generation !== this.reloadGeneration || this.gl !== gl) {
                gl.deleteProgram(nextProgram);
                return { ok: false, message: 'Superseded by a newer shader reload.', superseded: true };
            }

            const previousProgram = this.program;
            this.program = nextProgram;
            this.programSource = source;
            this.programPicks = fragmentSource.includes('#define IMPLICIT_PICK');
            this.uniforms = new UniformBinder(gl, nextProgram);
            if (previousProgram) {
                gl.deleteProgram(previousProgram);
            }
            this.needsRender = true;
            return {
                ok: true,
                message: 'Updated',
            };
        } catch (error) {
            if (generation !== this.reloadGeneration) {
                return { ok: false, message: 'Superseded by a newer shader reload.', superseded: true };
            }
            console.error('[HMR] Shader reload failed, keeping previous program.', error);
            return {
                ok: false,
                message: error instanceof Error ? error.message : 'Compile failed',
            };
        }
    }

    public render(nowMs: number = performance.now()): boolean {
        if (!this.gl || !this.canvas || !this.program || !this.positionBuffer || !this.uniforms) {
            return false;
        }

        if (this.isPaused) {
            return false;
        }

        if (!this.shouldRenderAt(nowMs)) {
            return false;
        }

        this.resize();

        // Static scenes only re-render when state changed (camera, uniforms,
        // size, theme). A scene counts as animated when the compiled program
        // actually reads uTime/uFrameModulo (unused uniforms are stripped, so
        // a null location means the scene ignores them). Reduced-motion users
        // get the static path: animation freezes unless they interact.
        const sceneIsAnimated = this.uniforms.has('uTime') || this.uniforms.has('uFrameModulo');
        const reduceMotion = this.reducedMotionQuery?.matches ?? false;
        if ((!sceneIsAnimated || reduceMotion) && !this.needsRender) {
            return false;
        }
        this.needsRender = false;

        const gl = this.gl;
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

        gl.useProgram(this.program);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);

        const positionLocation = gl.getAttribLocation(this.program, 'aPosition');
        gl.enableVertexAttribArray(positionLocation);
        gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);

        this.bindFrameUniforms(nowMs, 0);

        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.renderedFrameCount += 1;
        return true;
    }

    /** Every uniform of one frame; `pickMode` 1 makes the pick variant write the step under uPickPixel. */
    private bindFrameUniforms(nowMs: number, pickMode: number): void {
        const canvas = this.canvas!;
        const framePeriod = this.animationParams.framePeriod;
        const frameModulo = this.renderedFrameCount % framePeriod;
        const cameraPos = this.camera.getPosition();
        const cameraTarget = this.camera.getTarget();
        const uniforms = this.uniforms!;

        uniforms.set1f('uTime', (nowMs - this.startTimeMs - this.pausedDurationMs) * 0.001);
        uniforms.set1f('uFrameModulo', frameModulo);
        uniforms.set1f('uFramePeriod', framePeriod);
        uniforms.set2f('uResolution', canvas.width, canvas.height);
        uniforms.set3f('uCameraPos', cameraPos.x, cameraPos.y, cameraPos.z);
        uniforms.set3f('uCameraTarget', cameraTarget.x, cameraTarget.y, cameraTarget.z);
        uniforms.set1i('uViewMode', this.viewMode);
        uniforms.set1i('uMaxSteps', this.raymarchParams.maxSteps);
        uniforms.set1f('uHitEpsilon', this.raymarchParams.hitEpsilon);
        uniforms.set1f('uMaxDistance', this.raymarchParams.maxDistance);
        uniforms.set1f('uFocalLength', this.raymarchParams.focalLength);
        uniforms.set1f('uStepScale', this.getStepScale());
        const bandRange = stepBandRange(this.stepBands);
        uniforms.set2f('uStepBandRange', bandRange.minY, bandRange.height);
        uniforms.set4fv('uStepBands', this.stepBandData);
        uniforms.set1f('uMinStep', this.raymarchParams.minStep);
        uniforms.set1f('uNormalEpsilon', this.raymarchParams.normalEpsilon);
        uniforms.set1i('uRefineSteps', this.raymarchParams.refineSteps);
        uniforms.set1f('uLayerHeight', this.slicerUniformState.layerHeight);
        uniforms.set1f('uMinY', this.slicerUniformState.minY);
        uniforms.set1f('uMaxY', this.slicerUniformState.maxY);
        uniforms.set1f('uScale', this.slicerUniformState.modelScale);
        uniforms.set1f('uMaxRadius', this.slicerUniformState.maxRadius);
        uniforms.set1f('uNozzleDiameter', this.slicerUniformState.nozzleDiameter);
        uniforms.set1f('uFlowRate', this.slicerUniformState.flowRate);
        uniforms.set1f('uLineWidth', this.slicerUniformState.lineWidth);
        uniforms.set1f('uFirstLayerLineWidth', this.slicerUniformState.firstLayerLineWidth);
        uniforms.set1f('uUiLightTheme', this.theme.uiLightTheme());
        const light = this.fixedLight ?? this.cameraLight();
        uniforms.set3f('uLightDir', light.x, light.y, light.z);

        bindSceneControls(this.sceneControlDefinitions, this.sceneControlValues, {
            float: (name, value) => uniforms.set1f(name, value),
            vec4Array: (name, data) => uniforms.set4fv(name, data),
        });

        uniforms.set1i('uPickMode', pickMode);
        uniforms.set4fv(PICK_MARKS_UNIFORM, this.pickMarks);
    }

    public setViewMode(mode: number): void {
        if (mode === 1 || mode === 2 || mode === 3) {
            this.viewMode = mode;
            this.needsRender = true;
            return;
        }

        this.viewMode = 0;
        this.needsRender = true;
    }

    /** The light that turns with the camera: over the viewer's right shoulder. */
    private cameraLight(): LightDirection {
        const { right, up, forward } = this.camera.getBasis();
        return normalize3({
            x: 0.55 * right.x + 0.75 * up.x - 0.65 * forward.x,
            y: 0.55 * right.y + 0.75 * up.y - 0.65 * forward.y,
            z: 0.55 * right.z + 0.75 * up.z - 0.65 * forward.z,
        });
    }

    /** Where the light is held in the scene; null while it turns with the camera. */
    public getFixedLight(): LightDirection | null {
        return this.fixedLight ? { ...this.fixedLight } : null;
    }

    public setFixedLight(direction: LightDirection | null): void {
        this.fixedLight = direction ? normalize3(direction) : null;
        this.needsRender = true;
    }

    /** Holds the light where it is now. */
    public fixLight(): void {
        this.setFixedLight(this.cameraLight());
    }

    public getViewMode(): number {
        return this.viewMode;
    }

    public setSceneSlicerUniformState(next: Partial<SceneSlicerUniformState>): void {
        this.slicerUniformState = {
            minY: this.clampFloat(next.minY ?? this.slicerUniformState.minY, -5.0, 5.0),
            maxY: this.clampFloat(next.maxY ?? this.slicerUniformState.maxY, -5.0, 5.0),
            modelScale: this.clampFloat(next.modelScale ?? this.slicerUniformState.modelScale, 1.0, 400.0),
            maxRadius: this.clampFloat(next.maxRadius ?? this.slicerUniformState.maxRadius, 0.1, 3.0),
            nozzleDiameter: this.clampFloat(next.nozzleDiameter ?? this.slicerUniformState.nozzleDiameter, 0.2, 1.2),
            flowRate: this.clampFloat(next.flowRate ?? this.slicerUniformState.flowRate, 0.01, 5.0),
            layerHeight: this.clampFloat(next.layerHeight ?? this.slicerUniformState.layerHeight, 0.05, 1.0),
            lineWidth: this.clampFloat(next.lineWidth ?? this.slicerUniformState.lineWidth, 0.2, 1.2),
            firstLayerLineWidth: this.clampFloat(next.firstLayerLineWidth ?? this.slicerUniformState.firstLayerLineWidth, 0.2, 1.2),
        };

        if (this.slicerUniformState.maxY <= this.slicerUniformState.minY) {
            this.slicerUniformState.maxY = this.slicerUniformState.minY + this.slicerUniformState.layerHeight;
        }

        this.needsRender = true;
    }

    public setSceneControlState(definitions: SceneControlDefinition[], values: SceneControlValueMap): void {
        // Uniform locations only change with the program; a scene change that
        // alters the control set also recompiles, which rebuilds the binder.
        this.sceneControlDefinitions = definitions.map((definition) => ({ ...definition }));
        this.sceneControlValues = buildSceneControlValueMap(this.sceneControlDefinitions, values);
        this.needsRender = true;
    }

    /**
     * A shape program's distance bound L sets the step scale (0.9 / L) in
     * place of the View tab's; null hands it back to the setting. With
     * `bands`, steps inside the slicing box use their height band's bound.
     */
    public setSceneLipschitz(lipschitz: number | null, bands: StepBands | null): void {
        const next = lipschitz !== null && Number.isFinite(lipschitz) && lipschitz > 0 ? lipschitz : null;
        const nextBands = next === null ? null : bands;
        if (next !== this.sceneLipschitz || JSON.stringify(nextBands) !== JSON.stringify(this.stepBands)) {
            this.sceneLipschitz = next;
            this.stepBands = nextBands;
            this.stepBandData = packStepBands(nextBands, next ?? 1, viewportStepScale);
            this.needsRender = true;
        }
    }

    public getStepScale(): number {
        return this.sceneLipschitz === null ? this.raymarchParams.stepScale : viewportStepScale(this.sceneLipschitz);
    }

    public getRaymarchParams(): RaymarchParams {
        return { ...this.raymarchParams };
    }

    public updateRaymarchParams(next: Partial<RaymarchParams>): void {
        this.raymarchParams = {
            maxSteps: this.clampInt(next.maxSteps ?? this.raymarchParams.maxSteps, 8, 512),
            hitEpsilon: this.clampFloat(next.hitEpsilon ?? this.raymarchParams.hitEpsilon, 0.0001, 0.02),
            maxDistance: this.clampFloat(next.maxDistance ?? this.raymarchParams.maxDistance, 1.0, 200.0),
            focalLength: this.clampFloat(next.focalLength ?? this.raymarchParams.focalLength, 0.2, 5.0),
            stepScale: this.clampFloat(next.stepScale ?? this.raymarchParams.stepScale, 0.1, 1.0),
            minStep: this.clampFloat(next.minStep ?? this.raymarchParams.minStep, 0.00001, 0.05),
            normalEpsilon: this.clampFloat(next.normalEpsilon ?? this.raymarchParams.normalEpsilon, 0.00005, 0.05),
            refineSteps: this.clampInt(next.refineSteps ?? this.raymarchParams.refineSteps, 0, 12),
        };
        this.needsRender = true;
    }

    public getViewportParams(): ViewportParams {
        return { ...this.viewportParams };
    }

    public updateViewportParams(next: Partial<ViewportParams>): void {
        this.viewportParams = {
            orbitSensitivity: this.clampFloat(next.orbitSensitivity ?? this.viewportParams.orbitSensitivity, 0.001, 0.06),
            panSensitivity: this.clampFloat(next.panSensitivity ?? this.viewportParams.panSensitivity, 0.2, 5.0),
            zoomSensitivity: this.clampFloat(next.zoomSensitivity ?? this.viewportParams.zoomSensitivity, 0.0002, 0.02),
            dollySensitivity: this.clampFloat(next.dollySensitivity ?? this.viewportParams.dollySensitivity, 0.0005, 0.04),
        };
    }

    public getAnimationParams(): AnimationParams {
        return { ...this.animationParams };
    }

    public updateAnimationParams(next: Partial<AnimationParams>): void {
        this.animationParams = {
            targetFrameRate: this.clampInt(next.targetFrameRate ?? this.animationParams.targetFrameRate, 0, 120),
            framePeriod: this.clampInt(next.framePeriod ?? this.animationParams.framePeriod, 1, 4096),
        };
        this.needsRender = true;
    }

    public getCameraState(): CameraState | null {
        if (!this.canvas) {
            return null;
        }

        const basis = this.camera.getBasis();

        return {
            position: this.camera.getPosition(),
            forward: basis.forward,
            right: basis.right,
            up: basis.up,
            fixedLight: this.fixedLight,
            focalLength: this.raymarchParams.focalLength,
            viewportWidth: this.canvas.width,
            viewportHeight: this.canvas.height,
        };
    }

    /** Another workbench's view of the scene; null gives the model's back. */
    public setCameraHome(home: CameraHome | null): void {
        this.camera.setHome(home);
    }

    public resetCameraView(): void {
        this.camera.reset();
    }

    private clampInt(value: number, min: number, max: number): number {
        const safe = Number.isFinite(value) ? Math.round(value) : min;
        return Math.max(min, Math.min(max, safe));
    }

    private clampFloat(value: number, min: number, max: number): number {
        const safe = Number.isFinite(value) ? value : min;
        return Math.max(min, Math.min(max, safe));
    }

    private shouldRenderAt(nowMs: number): boolean {
        const targetFrameRate = this.animationParams.targetFrameRate;
        if (targetFrameRate <= 0) {
            this.lastRenderTimeMs = nowMs;
            return true;
        }

        if (this.lastRenderTimeMs <= 0) {
            this.lastRenderTimeMs = nowMs;
            return true;
        }

        const minFrameIntervalMs = 1000 / targetFrameRate;
        if ((nowMs - this.lastRenderTimeMs) < minFrameIntervalMs) {
            return false;
        }

        this.lastRenderTimeMs = nowMs;
        return true;
    }

    public resize(): void {
        if (!this.gl || !this.canvas) {
            return;
        }

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const displayWidth = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
        const displayHeight = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));

        if (this.canvas.width !== displayWidth || this.canvas.height !== displayHeight) {
            this.canvas.width = displayWidth;
            this.canvas.height = displayHeight;
            this.needsRender = true;
        }

        this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    }

    /**
     * Asks for the pick variant of the scene program (or the plain one) and
     * recompiles. Only shape programs have a pick variant; for other scenes
     * the program stays the plain one and pickStepAt returns null.
     */
    public async setPickEnabled(enabled: boolean): Promise<ShaderReloadResult> {
        if (this.pickRequested === enabled) {
            return { ok: true, message: 'Updated' };
        }
        this.pickRequested = enabled;
        // Before init() the flag is enough: init compiles whichever variant is asked for.
        // During a reload, that reload compiles the variant asked for and reports it.
        if (!this.gl || this.reloadsInFlight > 0) {
            return { ok: true, message: 'Updated' };
        }
        return this.hotReloadShaders({});
    }

    /** Sets the per-step tint marks (by pick index: 1 hover, 2 selection, 3 both). */
    public setPickMarks(marks: number[]): void {
        const packed = new Float32Array(Math.max(4, Math.ceil(marks.length / 4) * 4));
        packed.set(marks);
        this.pickMarks = packed;
        this.needsRender = true;
    }

    /** Called with canvas-relative CSS coordinates when the viewport is clicked (not dragged). */
    public setClickHandler(handler: ((x: number, y: number) => void) | null): void {
        this.clickHandler = handler;
    }

    /**
     * What lies under a viewport point (canvas-relative CSS pixels): one
     * pixel of the pick variant, drawn offscreen and read back. Null while
     * the program is not the pick variant.
     */
    public pickAt(x: number, y: number): PickResult | null {
        const gl = this.gl;
        const canvas = this.canvas;
        if (!gl || !canvas || !this.program || !this.positionBuffer || !this.uniforms || !this.programPicks) {
            return null;
        }
        if (!this.pickFramebuffer) {
            this.pickRenderbuffer = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, this.pickRenderbuffer);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1);
            this.pickFramebuffer = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFramebuffer);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, this.pickRenderbuffer);
        }

        const scaleX = canvas.width / Math.max(1, canvas.clientWidth);
        const scaleY = canvas.height / Math.max(1, canvas.clientHeight);
        const pixel = new Uint8Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFramebuffer);
        gl.viewport(0, 0, 1, 1);
        try {
            gl.useProgram(this.program);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
            const positionLocation = gl.getAttribLocation(this.program, 'aPosition');
            gl.enableVertexAttribArray(positionLocation);
            gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
            this.bindFrameUniforms(performance.now(), 1);
            this.uniforms.set2f('uPickPixel', (Math.floor(x * scaleX) + 0.5), canvas.height - (Math.floor(y * scaleY) + 0.5));
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
            gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        } finally {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, canvas.width, canvas.height);
        }
        return { hit: pixel[1] > 127, step: pixel[0] - 1 };
    }

    private attachClickDetection(canvas: HTMLCanvasElement): () => void {
        let press: { id: number; x: number; y: number; time: number } | null = null;
        const onDown = (event: PointerEvent): void => {
            press = event.button === 0 && !event.shiftKey
                ? { id: event.pointerId, x: event.clientX, y: event.clientY, time: performance.now() }
                : null;
        };
        const onUp = (event: PointerEvent): void => {
            const start = press;
            press = null;
            if (!start || start.id !== event.pointerId || !this.clickHandler) {
                return;
            }
            const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
            if (moved > CLICK_SLOP_PX || performance.now() - start.time > CLICK_MAX_MS) {
                return;
            }
            const rect = canvas.getBoundingClientRect();
            this.clickHandler(event.clientX - rect.left, event.clientY - rect.top);
        };
        canvas.addEventListener('pointerdown', onDown);
        canvas.addEventListener('pointerup', onUp);
        return () => {
            canvas.removeEventListener('pointerdown', onDown);
            canvas.removeEventListener('pointerup', onUp);
        };
    }

    /** Mark the next frame dirty; static scenes skip rendering otherwise. */
    public requestRender(): void {
        this.needsRender = true;
    }
}

export default Renderer;

/** The viewport's step factor for a bound L: 0.9 / L, within 0.01 to 1. */
function viewportStepScale(lipschitz: number): number {
    return Math.min(1, Math.max(0.01, 0.9 / lipschitz));
}
