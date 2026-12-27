/**
 * Draws a structure and the ground it stands on in sunlight, on its own
 * WebGL2 canvas. Pictures are running averages of random samples
 * (shaders/sample.frag.glsl): one ray per sample to the sun's disc, so a
 * shadow's edge is as soft as the real sun makes it. While the sun moves, the
 * average forgets samples older than the sun's own blur can hide.
 *
 * `measureGround()` runs the same shader over a patch of ground and returns
 * the numbers.
 */

import { createProgram } from '../core/gl/program';
import { packStepBands, STEP_BAND_COUNT, stepBandRange } from '../core/gl/step-bands';
import { UniformBinder } from '../core/gl/uniforms';
import type { GeometryModule, GeometryValues, Vec3 } from '../optics/geometry/contract';
import type { Daylight } from './daylight';
import sampleTemplate from './shaders/sample.frag.glsl?raw';
import showTemplate from './shaders/show.frag.glsl?raw';

const VERTEX_SOURCE = `#version 300 es
void main() {
    gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0);
}`;

/** Illuminance map colours, dark to bright, in sRGB. */
export const DAYLIGHT_RAMP: ReadonlyArray<readonly [number, number, number]> = [
    [0.05, 0.03, 0.2], [0.42, 0.08, 0.43], [0.83, 0.25, 0.31], [0.98, 0.62, 0.2], [0.99, 0.98, 0.75],
];

export type SunView =
    | { kind: 'orbit'; eye: Vec3; forward: Vec3; right: Vec3; up: Vec3; focalLength: number }
    /** Straight down on the ground, north (scene +Z before the bearing) wherever `up` says. */
    | { kind: 'plan'; centre: [number, number]; heightUnits: number; right: Vec3; up: Vec3 };

export interface SunLight {
    /** Towards the sun, scene axes. */
    direction: Vec3;
    angularRadius: number;
    daylight: Daylight;
}

export interface SunLook {
    view: SunView;
    light: SunLight;
    unitsPerMetre: number;
    groundReflectance: number;
    showStructure: boolean;
    showGrid: boolean;
    /** Where somebody stands, scene x and z; null for nobody. */
    figure: [number, number] | null;
    illuminance: boolean;
}

export interface GroundPatch {
    /** Scene x and z of the middle. */
    centre: [number, number];
    /** Scene units along x and z. */
    size: [number, number];
    cells: [number, number];
    samples: number;
}

interface Target {
    sun: WebGLTexture;
    sky: WebGLTexture;
    framebuffer: WebGLFramebuffer;
}

interface Accumulator {
    width: number;
    height: number;
    targets: [Target, Target];
    /** Which target holds the latest averages. */
    front: 0 | 1;
    sunCount: number;
    skyCount: number;
}

export class SunRenderer {
    private readonly gl: WebGL2RenderingContext;
    private readonly timer: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
    private readonly show: { program: WebGLProgram; uniforms: UniformBinder };
    private sample: { program: WebGLProgram; uniforms: UniformBinder } | null = null;
    private module: GeometryModule | null = null;
    private view: Accumulator | null = null;
    private sampleIndex = 0;
    private query: { object: WebGLQuery; work: number } | null = null;
    /** GPU nanoseconds per pixel sample, measured. */
    private cost: number | null = null;

    public constructor(canvas: HTMLCanvasElement) {
        const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
        if (!gl) {
            throw new Error('WebGL2 is unavailable, so sunlight cannot be shown.');
        }
        if (!gl.getExtension('EXT_color_buffer_float') || !gl.getExtension('OES_texture_float_linear')) {
            throw new Error('This GPU cannot render into float textures, which the sunlight view needs.');
        }
        this.gl = gl;
        this.timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as typeof this.timer;
        const ramp = DAYLIGHT_RAMP.map((stop) => `vec3(${stop.map((value) => value.toFixed(3)).join(', ')})`).join(', ');
        const program = createProgram(gl, VERTEX_SOURCE, showTemplate.replace('__RAMP__', ramp));
        this.show = { program, uniforms: new UniformBinder(gl, program) };
        gl.bindVertexArray(gl.createVertexArray());
    }

    /** New geometry source: compiles, blocking. Throws a readable error. */
    public setModule(module: GeometryModule): void {
        const { gl } = this;
        const program = createProgram(gl, VERTEX_SOURCE, composeSampleSource(module));
        if (this.sample) {
            gl.deleteProgram(this.sample.program);
        }
        this.sample = { program, uniforms: new UniformBinder(gl, program) };
        this.module = module;
        this.cost = null;
        this.restart();
    }

    public setValues(values: GeometryValues): void {
        if (this.module) {
            this.module = { ...this.module, ...values };
            this.restart();
        }
    }

    /** False until there is geometry whose distance bound is known. */
    public get ready(): boolean {
        return this.sample !== null && this.module !== null && this.module.lipschitz !== null;
    }

    /** Samples in the sun's running average. */
    public get sunSamples(): number {
        return this.view?.sunCount ?? 0;
    }

    /** Forgets everything: the geometry or the eye has changed. */
    public restart(): void {
        if (this.view) {
            this.view.sunCount = 0;
            this.view.skyCount = 0;
        }
    }

    /** Forgets the sun only: it has jumped. */
    public restartSun(): void {
        if (this.view) {
            this.view.sunCount = 0;
        }
    }

    /** The pixels, at most `pixels`, that `samples` samples each take `budgetMs` for. */
    public affordablePixels(budgetMs: number, samples: number): number {
        return (budgetMs * 1e6) / ((this.cost ?? 25) * samples);
    }

    /**
     * Adds samples to the view and shows it. `sunMemory` is how many samples
     * the sun's average may reach back; `budgetMs` is GPU time to fill.
     */
    public render(look: SunLook, width: number, height: number, sunMemory: number, budgetMs: number): void {
        const { gl } = this;
        if (!this.ready) {
            return;
        }
        this.readTimer();
        if (!this.view || this.view.width !== width || this.view.height !== height) {
            this.freeAccumulator(this.view);
            this.view = this.createAccumulator(width, height);
        }
        const accumulator = this.view;
        const samples = Math.max(1, Math.min(32, Math.floor(this.affordablePixels(budgetMs, 1) / (width * height))));
        const timed = this.timer !== null && this.query === null;
        if (timed) {
            const object = gl.createQuery();
            this.query = object && { object, work: width * height * samples };
            if (object) {
                gl.beginQuery(this.timer!.TIME_ELAPSED_EXT, object);
            }
        }
        this.accumulate(accumulator, look, samples, sunMemory);
        if (timed && this.query) {
            gl.endQuery(this.timer!.TIME_ELAPSED_EXT);
        }
        this.present(accumulator, look);
    }

    /**
     * What a patch of open or shaded ground gets: per cell, x fastest from low
     * x and z, the share of the open sun's light on level ground and of the
     * open sky's.
     */
    public measureGround(light: SunLight, patch: GroundPatch): { sun: Float32Array; sky: Float32Array } {
        const { gl } = this;
        const module = this.module;
        if (!this.ready || !module) {
            throw new Error('There is no geometry to measure under yet.');
        }
        const [columns, rows] = patch.cells;
        const accumulator = this.createAccumulator(columns, rows);
        const look: SunLook = {
            view: { kind: 'plan', centre: patch.centre, heightUnits: patch.size[1], right: [1, 0, 0], up: [0, 0, 1] },
            light, unitsPerMetre: 1, groundReflectance: 1, showStructure: false, showGrid: false, figure: null, illuminance: true,
        };
        for (let done = 0; done < patch.samples; done += 32) {
            this.accumulate(accumulator, look, 32, Infinity, patch.size[0] / 2);
        }
        const front = accumulator.targets[accumulator.front];
        const read = (attachment: number): Float32Array => {
            const data = new Float32Array(columns * rows * 4);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, front.framebuffer);
            gl.readBuffer(attachment);
            gl.readPixels(0, 0, columns, rows, gl.RGBA, gl.FLOAT, data);
            gl.readBuffer(gl.COLOR_ATTACHMENT0);
            return data.filter((_, index) => index % 4 === 0);
        };
        const sine = Math.max(1e-6, light.direction[1]);
        const sun = read(gl.COLOR_ATTACHMENT0).map((value) => value / sine);
        const sky = read(gl.COLOR_ATTACHMENT1);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this.freeAccumulator(accumulator);
        return { sun, sky };
    }

    public dispose(): void {
        this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }

    private accumulate(accumulator: Accumulator, look: SunLook, samples: number, sunMemory: number, planHalfWidth?: number): void {
        const { gl } = this;
        const module = this.module!;
        const { program, uniforms } = this.sample!;
        const { width, height } = accumulator;
        const from = accumulator.targets[accumulator.front];
        const to = accumulator.targets[accumulator.front === 0 ? 1 : 0];
        accumulator.sunCount = Math.min(accumulator.sunCount, Math.max(0, sunMemory - samples)) + samples;
        accumulator.skyCount += samples;

        gl.useProgram(program);
        gl.bindFramebuffer(gl.FRAMEBUFFER, to.framebuffer);
        gl.viewport(0, 0, width, height);
        this.bindTexture(0, from.sun);
        this.bindTexture(1, from.sky);
        uniforms.set1i('uPreviousSun', 0);
        uniforms.set1i('uPreviousSky', 1);
        uniforms.set1f('uSunWeight', samples / accumulator.sunCount);
        uniforms.set1f('uSkyWeight', samples / accumulator.skyCount);
        uniforms.set1i('uSamples', samples);
        const indexLocation = uniforms.location('uSampleIndex');
        gl.uniform1ui(indexLocation, this.sampleIndex >>> 0);
        this.sampleIndex = (this.sampleIndex + samples) >>> 0;

        this.setView(uniforms, look.view, width, height, planHalfWidth);
        uniforms.set3f('uSunDirection', ...look.light.direction);
        uniforms.set1f('uSunRadius', look.light.angularRadius);
        uniforms.set1f('uGroundReflectance', look.groundReflectance);
        const { sunGroundLux, skyGroundLux } = look.light.daylight;
        uniforms.set1f('uGroundOverSky', look.groundReflectance * (1 + sunGroundLux / Math.max(skyGroundLux, 1e-6)));
        uniforms.set1f('uUnitsPerMetre', look.unitsPerMetre);
        uniforms.set1i('uShowStructure', look.showStructure ? 1 : 0);
        uniforms.set1i('uShowGrid', look.showGrid ? 1 : 0);
        uniforms.set1i('uShowFigure', look.figure ? 1 : 0);
        uniforms.set2f('uFigure', ...(look.figure ?? [0, 0]));
        uniforms.set1i('uIlluminance', look.illuminance ? 1 : 0);

        const lipschitz = module.lipschitz ?? 1;
        const bands = stepBandRange(module.lipschitzBands);
        uniforms.set3f('uBoxMin', ...module.bounds.min);
        uniforms.set3f('uBoxMax', ...module.bounds.max);
        uniforms.set1f('uGroundY', module.bounds.min[1]);
        uniforms.set1f('uStepScale', 1 / lipschitz);
        uniforms.set2f('uBandRange', bands.minY, bands.height);
        uniforms.set4fv('uBands', packStepBands(module.lipschitzBands, lipschitz, (value) => 1 / value));
        for (const [name, value] of Object.entries(module.uniforms)) {
            uniforms.set1f(name, value);
        }
        for (const [name, values] of Object.entries(module.uniformArrays)) {
            uniforms.set4fv(name, new Float32Array(values));
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        accumulator.front = accumulator.front === 0 ? 1 : 0;
    }

    private present(accumulator: Accumulator, look: SunLook): void {
        const { gl } = this;
        const { program, uniforms } = this.show;
        const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
        const front = accumulator.targets[accumulator.front];
        const { daylight } = look.light;
        const open = daylight.sunGroundLux + daylight.skyGroundLux;
        gl.useProgram(program);
        gl.viewport(0, 0, width, height);
        this.bindTexture(0, front.sun);
        this.bindTexture(1, front.sky);
        uniforms.set1i('uSun', 0);
        uniforms.set1i('uSky', 1);
        uniforms.set2f('uResolution', width, height);
        this.setView(uniforms, look.view, width, height);
        uniforms.set3f('uSunDirection', ...look.light.direction);
        uniforms.set1f('uSunRadius', look.light.angularRadius);
        uniforms.set1f('uSunLux', daylight.sunNormalLux);
        uniforms.set1f('uSkyLux', daylight.skyGroundLux);
        uniforms.set3f('uSunColor', ...daylight.sunColor);
        uniforms.set3f('uSkyColor', ...daylight.skyColor);
        // The exposure puts open ground at 80 % of white; nights stay dark.
        uniforms.set1f('uWhiteLux', look.illuminance ? open : (Math.max(open, 40) * Math.max(0.1, look.groundReflectance)) / 0.8);
        uniforms.set1i('uIlluminance', look.illuminance ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    private setView(uniforms: UniformBinder, view: SunView, width: number, height: number, planHalfWidth?: number): void {
        const aspect = width / height;
        uniforms.set2f('uResolution', width, height);
        uniforms.set3f('uRight', ...view.right);
        uniforms.set3f('uUp', ...view.up);
        if (view.kind === 'orbit') {
            // As the model's viewport frames it: the focal length spans the shorter side.
            const focal = view.focalLength * Math.min(aspect, 1);
            uniforms.set1i('uProjection', 0);
            uniforms.set3f('uEye', ...view.eye);
            uniforms.set3f('uForward', ...view.forward);
            uniforms.set2f('uHalfExtent', aspect / focal, 1 / focal);
            return;
        }
        const top = (this.module?.bounds.max[1] ?? 0) + 1;
        uniforms.set1i('uProjection', 1);
        uniforms.set3f('uEye', view.centre[0], top, view.centre[1]);
        uniforms.set3f('uForward', 0, -1, 0);
        uniforms.set2f('uHalfExtent', planHalfWidth ?? (view.heightUnits / 2) * aspect, view.heightUnits / 2);
    }

    private readTimer(): void {
        const { gl, query, timer } = this;
        if (!query || !timer || !gl.getQueryParameter(query.object, gl.QUERY_RESULT_AVAILABLE)) {
            return;
        }
        if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) {
            const cost = (gl.getQueryParameter(query.object, gl.QUERY_RESULT) as number) / query.work;
            this.cost = this.cost === null ? cost : this.cost * 0.7 + cost * 0.3;
        }
        gl.deleteQuery(query.object);
        this.query = null;
    }

    private bindTexture(unit: number, texture: WebGLTexture): void {
        this.gl.activeTexture(this.gl.TEXTURE0 + unit);
        this.gl.bindTexture(this.gl.TEXTURE_2D, texture);
    }

    private createAccumulator(width: number, height: number): Accumulator {
        return { width, height, targets: [this.createTarget(width, height), this.createTarget(width, height)], front: 0, sunCount: 0, skyCount: 0 };
    }

    private createTarget(width: number, height: number): Target {
        const { gl } = this;
        const texture = (format: number): WebGLTexture => {
            const object = gl.createTexture()!;
            this.bindTexture(0, object);
            gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            return object;
        };
        const sun = texture(gl.R32F);
        const sky = texture(gl.RG32F);
        const framebuffer = gl.createFramebuffer()!;
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sun, 0);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, sky, 0);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error(`The sunlight view's render target is incomplete (status 0x${status.toString(16)}).`);
        }
        return { sun, sky, framebuffer };
    }

    private freeAccumulator(accumulator: Accumulator | null): void {
        for (const target of accumulator?.targets ?? []) {
            this.gl.deleteTexture(target.sun);
            this.gl.deleteTexture(target.sky);
            this.gl.deleteFramebuffer(target.framebuffer);
        }
    }
}

/** Steps of an evenly filling six-dimensional sequence, as fractions of 2³². */
const STRIDES = Array.from({ length: 6 }, (_, index) => Math.floor((1 / 1.1127756842787055 ** (index + 1)) * 2 ** 32));

function composeSampleSource(module: GeometryModule): string {
    const geometry = [
        ...Object.keys(module.uniforms).map((name) => `uniform float ${name};`),
        ...Object.entries(module.uniformArrays).map(([name, values]) => `uniform vec4 ${name}[${Math.max(1, Math.ceil(values.length / 4))}];`),
        module.glsl,
    ].join('\n');
    return sampleTemplate
        .replace('precision highp int;', () => `precision highp int;\n#define STEP_BAND_COUNT ${STEP_BAND_COUNT}`)
        .replace('__STRIDES__', () => STRIDES.map((stride) => `${stride}u`).join(', '))
        .replace('__GEOMETRY_GLSL__', () => geometry)
        .replaceAll('__ENTRY__', () => module.entry);
}
