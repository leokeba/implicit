import { createProgram } from '../gl/program';
import { UniformBinder } from '../gl/uniforms';
import { bindSceneControls, buildSceneControlValueMap } from '../control-options';
import {
    composeSceneFieldSources,
    composeScenePointDistanceSources,
    composeSlicerFragmentSource,
    getSceneFieldDefinitions,
    getSlicerProgramSignature,
    getSlicerVertexSource,
    type SceneControlDefinition,
    type SceneControlValueMap,
    type SceneFieldDefinition,
    type SceneFieldValue,
    type ScenePointSamplerSources,
} from '../shader-pipeline';
import { clampInt, yieldToMainThread } from './math';
import type { VaseSlicerSettings } from './config';
import type { ToolpathPoint } from './types';
import type { FieldBatch, FieldBatchRequest, FieldSampler, PendingFieldBatch } from './field-sampler';

const SLICE_BATCH_SIZE = 16;
const MAX_SLICE_GRID_SIZE = 2048;
/** Grid columns packed into one RGBA32F texel by slicer.frag.glsl. */
const COLUMNS_PER_TEXEL = 4;
/** Points evaluated per transform-feedback draw. */
const POINT_BATCH_SIZE = 65536;

interface SlicerProgramSources {
    vertex: string;
    fragment: string;
    signature: string;
}

/**
 * A GPU batch whose draw + readback have been issued but not yet consumed.
 * The pixels land in a PIXEL_PACK_BUFFER guarded by a fence so the CPU can
 * extract the previous batch while this one renders.
 */
interface GpuPendingBatch {
    firstSampleY: number;
    sliceYStep: number;
    batchLayerCount: number;
    gridSize: number;
    /** Texels per row: ceil(gridSize / COLUMNS_PER_TEXEL). */
    texelWidth: number;
    distanceRange: number;
    byteLength: number;
    pbo: WebGLBuffer | null;
    fence: WebGLSync | null;
}

/**
 * Samples the scene's signed-distance field by rendering slice batches into
 * an offscreen RGBA32F framebuffer, four exact float distances per texel.
 * Also hosts the arbitrary-point sampler (surface marching, postprocess
 * fields), which evaluates the scene in a vertex shader and captures the
 * results with transform feedback on the same GL context.
 */
export class GpuFieldSampler implements FieldSampler {
    private gl: WebGL2RenderingContext | null = null;
    private framebuffer: WebGLFramebuffer | null = null;
    private renderTargetTexture: WebGLTexture | null = null;
    private program: WebGLProgram | null = null;
    private positionBuffer: WebGLBuffer | null = null;
    private offscreenCanvas: HTMLCanvasElement | OffscreenCanvas;
    private programSignature = '';
    private readonly pointSamplerPrograms = new Map<string, { program: WebGLProgram; source: string }>();
    private transformFeedback: WebGLTransformFeedback | null = null;
    private scenePointSourcesOverride: ScenePointSamplerSources | null = null;
    private programSourcesOverride: SlicerProgramSources | null = null;
    private uniforms: UniformBinder | null = null;
    private positionLocation = -1;
    private maxTextureSize = 0;
    private renderTargetWidth = 0;
    private renderTargetHeight = 0;
    private sceneControlDefinitions: SceneControlDefinition[] = [];
    private sceneControlValues: SceneControlValueMap = {};

    constructor() {
        // In a worker there is no DOM; OffscreenCanvas provides the GL host.
        this.offscreenCanvas = typeof document !== 'undefined'
            ? document.createElement('canvas')
            : new OffscreenCanvas(4, 4);
    }

    public setSceneControlState(definitions: SceneControlDefinition[], values: SceneControlValueMap): void {
        this.sceneControlDefinitions = definitions.map((definition) => ({ ...definition }));
        this.sceneControlValues = buildSceneControlValueMap(this.sceneControlDefinitions, values);
    }

    /**
     * Injects pre-composed point-sampler sources, for the same reason the
     * grid program takes them: inside the sampling worker there is no live
     * scene registry, so composing there would silently evaluate whatever
     * scene the bundle happens to list first.
     */
    public setScenePointSamplerSourcesOverride(sources: ScenePointSamplerSources): void {
        this.scenePointSourcesOverride = sources;
    }

    /**
     * Inject pre-composed shader sources (worker mode). Outside a worker the
     * sources come from the live scene registry on every ensure call.
     */
    public setProgramSourcesOverride(vertex: string, fragment: string, signature: string): void {
        this.programSourcesOverride = { vertex, fragment, signature };
    }

    /** Releases the GL context; the sampler is not usable afterwards. */
    public dispose(): void {
        this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
        this.gl = null;
        this.program = null;
        this.uniforms = null;
    }

    public maxGridSize(): number {
        return clampInt(Math.min(this.getMaxTextureSize(), MAX_SLICE_GRID_SIZE), 32, MAX_SLICE_GRID_SIZE);
    }

    public batchCapacity(gridSize: number): number {
        const maxTextureSize = Math.max(1, this.getMaxTextureSize());
        const maxBatchByTexture = Math.max(1, Math.floor(maxTextureSize / Math.max(1, gridSize)));
        return Math.max(1, Math.min(SLICE_BATCH_SIZE, maxBatchByTexture));
    }

    public sampleBatch(settings: VaseSlicerSettings, request: FieldBatchRequest): FieldBatch[] {
        return this.issueBatch(settings, request).read();
    }

    public issueBatch(settings: VaseSlicerSettings, request: FieldBatchRequest): PendingFieldBatch {
        const pending = this.issueDraw(settings, request);
        return {
            wait: () => this.waitForPending(pending),
            read: () => this.readPending(pending),
        };
    }

    private issueDraw(settings: VaseSlicerSettings, request: FieldBatchRequest): GpuPendingBatch {
        const { bounds, gridSize, firstSampleY, sliceYStep, batchLayerCount } = request;
        const width = Math.ceil(gridSize / COLUMNS_PER_TEXEL);
        const height = gridSize * batchLayerCount;
        const distanceRange = Math.max(
            settings.hitEpsilon * 8.0,
            Math.hypot(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ)
        );

        this.ensureRenderTarget(width, height);
        this.ensureSlicerProgram();
        this.ensureQuadBuffer();

        if (!this.gl || !this.program || !this.uniforms || !this.positionBuffer || !this.framebuffer || !this.renderTargetTexture) {
            throw new Error('Failed to initialize GPU contour slicing resources.');
        }
        const uniforms = this.uniforms;

        const gl = this.gl;
        gl.viewport(0, 0, width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.renderTargetTexture, 0);

        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error('Slicer framebuffer is incomplete.');
        }

        gl.useProgram(this.program);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);

        if (this.positionLocation < 0) {
            throw new Error('Failed to resolve slicer vertex attribute location.');
        }
        gl.enableVertexAttribArray(this.positionLocation);
        gl.vertexAttribPointer(this.positionLocation, 2, gl.FLOAT, false, 0, 0);

        uniforms.set1f('uFrameModulo', 0.0);
        uniforms.set1f('uFramePeriod', 120.0);
        uniforms.set1f('uMinY', settings.minY);
        uniforms.set1f('uMaxY', settings.maxY);
        uniforms.set1f('uScale', settings.modelScale);
        uniforms.set1f('uMaxRadius', settings.maxRadius);
        uniforms.set1f('uNozzleDiameter', settings.nozzleDiameter);
        uniforms.set1f('uFlowRate', settings.flowRate);
        uniforms.set1f('uLayerHeight', settings.layerHeight);
        uniforms.set1f('uLineWidth', settings.lineWidth);
        uniforms.set1f('uFirstLayerLineWidth', settings.firstLayerLineWidth);
        uniforms.set2f('uSliceMin', bounds.minX, bounds.minZ);
        uniforms.set2f('uSliceMax', bounds.maxX, bounds.maxZ);
        uniforms.set1f('uSliceY', firstSampleY);
        uniforms.set1f('uSliceYStep', sliceYStep);
        uniforms.set1f('uSliceGridSize', gridSize);
        uniforms.set1f('uIsoSnapEpsilon', settings.hitEpsilon * settings.sliceIsoSnapFactor);

        bindSceneControls(this.sceneControlDefinitions, this.sceneControlValues, {
            float: (name, value) => uniforms.set1f(name, value),
            vec4Array: (name, data) => uniforms.set4fv(name, data),
        });

        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        const byteLength = width * height * 4 * Float32Array.BYTES_PER_ELEMENT;
        const pendingBase = {
            firstSampleY,
            sliceYStep,
            batchLayerCount,
            gridSize,
            texelWidth: width,
            distanceRange,
            byteLength,
        };

        // Enqueue the readback into a pixel-pack buffer and fence it; the
        // caller can extract the previous batch while the GPU works.
        const pbo = gl.createBuffer();
        if (!pbo) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            throw new Error('Failed to allocate a slicer readback buffer.');
        }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, byteLength, gl.STREAM_READ);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return { ...pendingBase, pbo, fence };
    }

    /** Non-blocking fence poll; resolves when the batch's readback is ready. */
    private async waitForPending(pending: GpuPendingBatch): Promise<void> {
        const gl = this.gl;
        if (!gl || !pending.fence) {
            return;
        }

        for (;;) {
            const status = gl.clientWaitSync(pending.fence, 0, 0);
            if (status === gl.WAIT_FAILED) {
                this.disposePending(gl, pending);
                throw new Error('GPU sync failed while sampling the slice field.');
            }
            if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) {
                return;
            }
            await yieldToMainThread();
        }
    }

    private disposePending(gl: WebGL2RenderingContext, pending: GpuPendingBatch): void {
        if (pending.pbo) {
            gl.deleteBuffer(pending.pbo);
            pending.pbo = null;
        }
        if (pending.fence) {
            gl.deleteSync(pending.fence);
            pending.fence = null;
        }
    }

    private readPending(pending: GpuPendingBatch): FieldBatch[] {
        const gl = this.gl;
        if (!gl || !pending.pbo) {
            throw new Error('Slicer batch readback state is inconsistent.');
        }
        const texels = new Float32Array(pending.byteLength / Float32Array.BYTES_PER_ELEMENT);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pending.pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, texels);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        this.disposePending(gl, pending);

        return decodeSliceBatchFields(
            texels,
            pending.texelWidth,
            pending.gridSize,
            pending.batchLayerCount,
            pending.distanceRange,
            pending.firstSampleY,
            pending.sliceYStep,
        );
    }

    // ------------------------------------------------------------------
    // Scene-field sampling along a toolpath (postprocess script inputs).
    // ------------------------------------------------------------------

    /** Samples the manifest's scene fields at every toolpath point and attaches the values. */
    public attachSceneFieldsToPoints(points: ToolpathPoint[], settings: VaseSlicerSettings): void {
        if (points.length === 0) {
            return;
        }

        const fieldDefinitions = getSceneFieldDefinitions();
        if (fieldDefinitions.length === 0) {
            return;
        }

        const sampledFields = this.sampleSceneFields(points, settings, fieldDefinitions);
        for (let index = 0; index < points.length; index++) {
            const pointFields = sampledFields[index];
            if (pointFields && Object.keys(pointFields).length > 0) {
                points[index].sceneFields = pointFields;
            }
        }
    }

    private sampleSceneFields(
        points: ToolpathPoint[],
        settings: VaseSlicerSettings,
        fieldDefinitions: SceneFieldDefinition[],
    ): Array<Record<string, SceneFieldValue>> {
        const scenePoints = new Float32Array(points.length * 3);
        for (let index = 0; index < points.length; index++) {
            const point = worldPointToScenePoint(points[index], settings);
            scenePoints[index * 3] = point.x;
            scenePoints[index * 3 + 1] = point.y;
            scenePoints[index * 3 + 2] = point.z;
        }

        const sources = composeSceneFieldSources(fieldDefinitions);
        const stride = sources.components.reduce((sum, count) => sum + count, 0);
        const values = this.evaluateScenePoints(scenePoints, points.length, settings, sources);

        // Values are clamped to each field's declared range, which is what
        // postprocess scripts have always been given (the range used to be
        // the encoding window); non-finite results fall back to the minimum.
        return Array.from({ length: points.length }, (_, pointIndex) => {
            const fields: Record<string, SceneFieldValue> = {};
            let offset = pointIndex * stride;
            fieldDefinitions.forEach((field, fieldIndex) => {
                const count = sources.components[fieldIndex];
                const components: number[] = [];
                for (let component = 0; component < count; component++) {
                    components.push(clampFieldValue(values[offset + component], field.minValue, field.maxValue));
                }
                offset += count;
                fields[field.key] = buildSceneFieldValue(field, components);
            });
            return fields;
        });
    }

    /**
     * Evaluates the scene's signed distance at arbitrary SDF-space points.
     *
     * Results are exact floats clamped to [-range, +range]: surface marching
     * passes a range near the step it is taking, so far-away samples cannot
     * produce oversized Newton steps.
     */
    public sampleSceneDistances(
        scenePoints: Float32Array,
        pointCount: number,
        settings: VaseSlicerSettings,
        distanceRange: number,
    ): Float32Array {
        if (pointCount === 0) {
            return new Float32Array(0);
        }

        const range = Math.max(1e-9, distanceRange);
        const sources = this.scenePointSourcesOverride ?? composeScenePointDistanceSources();
        const distances = this.evaluateScenePoints(scenePoints, pointCount, settings, sources);
        for (let index = 0; index < pointCount; index++) {
            const value = distances[index];
            distances[index] = Number.isFinite(value) ? Math.max(-range, Math.min(range, value)) : range;
        }
        return distances;
    }

    /**
     * Runs a point-sampler program over `pointCount` xyz points with
     * transform feedback and returns its outputs interleaved per point.
     */
    private evaluateScenePoints(
        scenePoints: Float32Array,
        pointCount: number,
        settings: VaseSlicerSettings,
        sources: ScenePointSamplerSources,
    ): Float32Array {
        const stride = sources.components.reduce((sum, count) => sum + count, 0);
        const result = new Float32Array(pointCount * stride);
        if (pointCount === 0 || stride === 0) {
            return result;
        }

        const gl = this.getOrCreateGl();
        // Surface marching issues hundreds of small sequential batches, so
        // the program is cached rather than compiled and thrown away per call.
        const program = this.getOrCreatePointSamplerProgram(sources);
        const positionLocation = gl.getAttribLocation(program, 'aPointPosition');
        if (positionLocation < 0) {
            throw new Error(`Scene point sampler '${sources.signature}' is missing aPointPosition.`);
        }
        if (!this.transformFeedback) {
            this.transformFeedback = gl.createTransformFeedback();
        }
        const inputBuffer = gl.createBuffer();
        const outputBuffer = gl.createBuffer();
        if (!this.transformFeedback || !inputBuffer || !outputBuffer) {
            gl.deleteBuffer(inputBuffer);
            gl.deleteBuffer(outputBuffer);
            throw new Error('Failed to allocate scene point sampling buffers.');
        }

        try {
            gl.useProgram(program);
            setProgramUniform1f(gl, program, 'uFrameModulo', 0.0);
            setProgramUniform1f(gl, program, 'uFramePeriod', 120.0);
            setProgramUniform1f(gl, program, 'uMinY', settings.minY);
            setProgramUniform1f(gl, program, 'uMaxY', settings.maxY);
            setProgramUniform1f(gl, program, 'uScale', settings.modelScale);
            setProgramUniform1f(gl, program, 'uMaxRadius', settings.maxRadius);
            setProgramUniform1f(gl, program, 'uNozzleDiameter', settings.nozzleDiameter);
            setProgramUniform1f(gl, program, 'uFlowRate', settings.flowRate);
            setProgramUniform1f(gl, program, 'uLayerHeight', settings.layerHeight);
            setProgramUniform1f(gl, program, 'uLineWidth', settings.lineWidth);
            setProgramUniform1f(gl, program, 'uFirstLayerLineWidth', settings.firstLayerLineWidth);
            applySceneControlUniforms(gl, program, this.sceneControlDefinitions, this.sceneControlValues);

            gl.enable(gl.RASTERIZER_DISCARD);
            for (let start = 0; start < pointCount; start += POINT_BATCH_SIZE) {
                const count = Math.min(POINT_BATCH_SIZE, pointCount - start);

                gl.bindBuffer(gl.ARRAY_BUFFER, inputBuffer);
                gl.bufferData(gl.ARRAY_BUFFER, scenePoints.subarray(start * 3, (start + count) * 3), gl.STREAM_DRAW);
                gl.enableVertexAttribArray(positionLocation);
                gl.vertexAttribPointer(positionLocation, 3, gl.FLOAT, false, 0, 0);

                gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, outputBuffer);
                gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, count * stride * Float32Array.BYTES_PER_ELEMENT, gl.STREAM_READ);
                gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, null);

                gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.transformFeedback);
                gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, outputBuffer);
                gl.beginTransformFeedback(gl.POINTS);
                gl.drawArrays(gl.POINTS, 0, count);
                gl.endTransformFeedback();
                gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
                gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);

                gl.bindBuffer(gl.COPY_READ_BUFFER, outputBuffer);
                gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, result, start * stride, count * stride);
                gl.bindBuffer(gl.COPY_READ_BUFFER, null);
            }
        } finally {
            gl.disable(gl.RASTERIZER_DISCARD);
            gl.disableVertexAttribArray(positionLocation);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            gl.useProgram(null);
            gl.deleteBuffer(inputBuffer);
            gl.deleteBuffer(outputBuffer);
        }

        return result;
    }

    private getOrCreatePointSamplerProgram(sources: ScenePointSamplerSources): WebGLProgram {
        const gl = this.getOrCreateGl();
        const cached = this.pointSamplerPrograms.get(sources.signature);
        if (cached && cached.source === sources.vertex) {
            return cached.program;
        }

        if (cached) {
            gl.deleteProgram(cached.program);
        }
        const program = createProgram(gl, sources.vertex, sources.fragment, {
            transformFeedbackVaryings: sources.varyings,
        });
        this.pointSamplerPrograms.set(sources.signature, { program, source: sources.vertex });
        return program;
    }

    // ------------------------------------------------------------------
    // GL resource management.
    // ------------------------------------------------------------------

    private ensureRenderTarget(width: number, height: number): void {
        const gl = this.getOrCreateGl();

        if (!this.framebuffer) {
            this.framebuffer = gl.createFramebuffer();
        }
        if (!this.renderTargetTexture) {
            this.renderTargetTexture = gl.createTexture();
        }

        if (!this.framebuffer || !this.renderTargetTexture) {
            throw new Error('Failed to allocate slicer framebuffer resources.');
        }

        if (this.renderTargetWidth === width && this.renderTargetHeight === height) {
            return;
        }

        gl.bindTexture(gl.TEXTURE_2D, this.renderTargetTexture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, null);
        this.renderTargetWidth = width;
        this.renderTargetHeight = height;
    }

    private ensureSlicerProgram(): void {
        const gl = this.getOrCreateGl();

        const sources: SlicerProgramSources = this.programSourcesOverride ?? {
            vertex: getSlicerVertexSource(),
            fragment: composeSlicerFragmentSource(),
            signature: getSlicerProgramSignature(),
        };
        if (!this.program || this.programSignature !== sources.signature) {
            const nextProgram = createProgram(gl, sources.vertex, sources.fragment);
            if (this.program) {
                gl.deleteProgram(this.program);
            }
            this.program = nextProgram;
            this.programSignature = sources.signature;
            this.uniforms = new UniformBinder(gl, nextProgram);
            this.positionLocation = gl.getAttribLocation(this.program, 'aPosition');
        }
    }

    private ensureQuadBuffer(): void {
        const gl = this.getOrCreateGl();
        if (!this.positionBuffer) {
            this.positionBuffer = gl.createBuffer();
            if (!this.positionBuffer) {
                throw new Error('Failed to create slicer quad buffer.');
            }

            gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
            gl.bufferData(
                gl.ARRAY_BUFFER,
                new Float32Array([
                    -1, -1,
                    1, -1,
                    -1, 1,
                    1, 1,
                ]),
                gl.STATIC_DRAW
            );
        }
    }

    private getOrCreateGl(): WebGL2RenderingContext {
        if (!this.gl) {
            const attributes: WebGLContextAttributes = {
                alpha: false,
                antialias: false,
                depth: false,
                stencil: false,
                // Everything renders to an FBO; the default framebuffer is never read.
                preserveDrawingBuffer: false,
            };
            this.gl = this.offscreenCanvas.getContext('webgl2', attributes) as WebGL2RenderingContext | null;
        }

        if (!this.gl) {
            throw new Error('WebGL2 is not available for slicer generation.');
        }
        if (!this.gl.getExtension('EXT_color_buffer_float')) {
            throw new Error('Slicing needs float render targets (EXT_color_buffer_float), which this browser does not offer.');
        }

        if (this.maxTextureSize <= 0) {
            this.maxTextureSize = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
        }

        return this.gl;
    }

    private getMaxTextureSize(): number {
        const gl = this.getOrCreateGl();
        if (this.maxTextureSize <= 0) {
            this.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
        }
        return this.maxTextureSize;
    }

}

function decodeSliceBatchFields(
    texels: Float32Array,
    texelWidth: number,
    gridSize: number,
    batchLayerCount: number,
    distanceRange: number,
    firstSampleY: number,
    sliceYStep: number,
): FieldBatch[] {
    const results: FieldBatch[] = [];
    const rowStride = texelWidth * COLUMNS_PER_TEXEL;
    for (let batchIndex = 0; batchIndex < batchLayerCount; batchIndex++) {
        const field = new Float32Array(gridSize * gridSize);
        for (let row = 0; row < gridSize; row++) {
            const rowStart = (batchIndex * gridSize + row) * rowStride;
            for (let column = 0; column < gridSize; column++) {
                const value = texels[rowStart + column];
                field[row * gridSize + column] = Number.isFinite(value)
                    ? Math.max(-distanceRange, Math.min(distanceRange, value))
                    : distanceRange;
            }
        }
        results.push({
            sampleY: firstSampleY + (sliceYStep * batchIndex),
            field,
        });
    }

    return results;
}

function clampFieldValue(value: number, minValue: number, maxValue: number): number {
    if (!Number.isFinite(value)) {
        return minValue;
    }
    return Math.max(minValue, Math.min(Math.max(minValue, maxValue), value));
}

function buildSceneFieldValue(field: SceneFieldDefinition, components: number[]): SceneFieldValue {
    switch (field.type) {
        case 'vec2':
            return [components[0] ?? 0, components[1] ?? 0];
        case 'vec3':
            return [components[0] ?? 0, components[1] ?? 0, components[2] ?? 0];
        case 'vec4':
            return [components[0] ?? 0, components[1] ?? 0, components[2] ?? 0, components[3] ?? 0];
        case 'float':
        default:
            return components[0] ?? 0;
    }
}

function setProgramUniform1f(
    gl: WebGL2RenderingContext,
    program: WebGLProgram,
    name: string,
    value: number,
): void {
    const location = gl.getUniformLocation(program, name);
    if (location !== null) {
        gl.uniform1f(location, value);
    }
}

function applySceneControlUniforms(
    gl: WebGL2RenderingContext,
    program: WebGLProgram,
    definitions: SceneControlDefinition[],
    values: SceneControlValueMap,
): void {
    bindSceneControls(definitions, values, {
        float: (name, value) => setProgramUniform1f(gl, program, name, value),
        vec4Array: (name, data) => {
            const location = gl.getUniformLocation(program, name);
            if (location !== null) {
                gl.uniform4fv(location, data);
            }
        },
    });
}

function worldPointToScenePoint(point: ToolpathPoint, settings: VaseSlicerSettings): { x: number; y: number; z: number } {
    return {
        x: (point.x - settings.centerX) / settings.modelScale,
        y: settings.minY + (point.y / settings.modelScale),
        z: (point.z - settings.centerZ) / settings.modelScale,
    };
}
