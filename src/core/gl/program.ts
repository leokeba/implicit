/**
 * Shared WebGL2 program compilation for the renderer and the slicer's GPU
 * field sampler: compile errors carry a source excerpt around the failing
 * line, and no shader or program object leaks on any failure path. Programs
 * can be compiled synchronously (createProgram) or started and finished
 * separately, so a caller with KHR_parallel_shader_compile can keep drawing
 * while the driver works.
 */

function submitShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
    const shader = gl.createShader(type);
    if (!shader) {
        throw new Error('Failed to create shader object.');
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
}

function assertShaderCompiled(gl: WebGL2RenderingContext, shader: WebGLShader, type: number, source: string): void {
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        return;
    }

    const infoLog = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    const stage = type === gl.VERTEX_SHADER ? 'Vertex' : 'Fragment';
    const lineNumber = parseShaderErrorLine(infoLog);
    const sceneLocation = describeSceneSourceLine(source, lineNumber);
    const excerpt = buildShaderSourceExcerpt(source, lineNumber);

    throw new Error(
        [
            `${stage} shader compile error`,
            sceneLocation,
            infoLog,
            excerpt,
        ].filter((part) => part.length > 0).join('\n\n')
    );
}

/**
 * Maps a composed-source line back to the author's scene.glsl using the
 * `__SCENE_GLSL_BEGIN__`/`__SCENE_GLSL_END__` markers the shader pipeline
 * injects around the scene chunk. Empty string when the line falls outside
 * the scene chunk (or no markers are present).
 */
function describeSceneSourceLine(source: string, lineNumber: number | null): string {
    if (lineNumber === null) {
        return '';
    }

    const lines = source.split(/\r?\n/);
    const beginIndex = lines.findIndex((line) => line.includes('__SCENE_GLSL_BEGIN__'));
    if (beginIndex === -1) {
        return '';
    }
    let endIndex = lines.findIndex((line) => line.includes('__SCENE_GLSL_END__'));
    if (endIndex === -1) {
        endIndex = lines.length;
    }

    // Marker lines are 1-based beginIndex+1 and endIndex+1; scene.glsl line 1
    // is the composed line right after the begin marker.
    const sceneLine = lineNumber - (beginIndex + 1);
    if (sceneLine < 1 || lineNumber > endIndex) {
        return '';
    }

    return `In scene.glsl at line ${sceneLine}`;
}

export interface ProgramOptions {
    /**
     * Vertex outputs captured by transform feedback, interleaved in this
     * order. They must be declared before linking, hence an option here
     * rather than a step after createProgram.
     */
    transformFeedbackVaryings?: string[];
}

/**
 * A program whose shaders have been submitted for compilation and linking
 * but whose status has not been queried yet. Querying COMPILE_STATUS or
 * LINK_STATUS blocks until the driver is done, so with
 * KHR_parallel_shader_compile the caller can poll `isProgramReady` and only
 * call `finishProgram` once nothing is left to wait for.
 */
export interface PendingProgram {
    program: WebGLProgram;
    vertexShader: WebGLShader;
    fragmentShader: WebGLShader;
    vertexSource: string;
    fragmentSource: string;
}

export function startProgram(
    gl: WebGL2RenderingContext,
    vertexSource: string,
    fragmentSource: string,
    options: ProgramOptions = {},
): PendingProgram {
    const vertexShader = submitShader(gl, gl.VERTEX_SHADER, vertexSource);
    const fragmentShader = submitShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    if (!program) {
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        throw new Error('Failed to create shader program.');
    }

    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    if (options.transformFeedbackVaryings && options.transformFeedbackVaryings.length > 0) {
        gl.transformFeedbackVaryings(program, options.transformFeedbackVaryings, gl.INTERLEAVED_ATTRIBS);
    }
    gl.linkProgram(program);
    return { program, vertexShader, fragmentShader, vertexSource, fragmentSource };
}

/** KHR_parallel_shader_compile's COMPLETION_STATUS_KHR. */
const COMPLETION_STATUS_KHR = 0x91B1;

/**
 * True when `finishProgram` will not block. Without the parallel-compile
 * extension there is no way to ask, so the program counts as ready.
 */
export function isProgramReady(
    gl: WebGL2RenderingContext,
    pending: PendingProgram,
    parallelCompile: object | null,
): boolean {
    if (!parallelCompile) {
        return true;
    }
    return gl.getProgramParameter(pending.program, COMPLETION_STATUS_KHR) === true;
}

/** Checks compile and link status; throws a readable error and frees everything on failure. */
export function finishProgram(gl: WebGL2RenderingContext, pending: PendingProgram): WebGLProgram {
    const { program, vertexShader, fragmentShader } = pending;
    try {
        assertShaderCompiled(gl, vertexShader, gl.VERTEX_SHADER, pending.vertexSource);
        assertShaderCompiled(gl, fragmentShader, gl.FRAGMENT_SHADER, pending.fragmentSource);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const error = gl.getProgramInfoLog(program) || 'Unknown program link error';
            throw new Error(`Program link error\n\n${error}`);
        }
    } catch (error) {
        gl.deleteProgram(program);
        throw error;
    } finally {
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
    }
    return program;
}

/** Discards a pending program whose result is no longer wanted. */
export function abandonProgram(gl: WebGL2RenderingContext, pending: PendingProgram): void {
    gl.deleteShader(pending.vertexShader);
    gl.deleteShader(pending.fragmentShader);
    gl.deleteProgram(pending.program);
}

/** Compiles and links synchronously (blocks until the driver is done). */
export function createProgram(
    gl: WebGL2RenderingContext,
    vertexSource: string,
    fragmentSource: string,
    options: ProgramOptions = {},
): WebGLProgram {
    return finishProgram(gl, startProgram(gl, vertexSource, fragmentSource, options));
}

function parseShaderErrorLine(infoLog: string): number | null {
    const match = infoLog.match(/\b\d+:(\d+)\b/);
    if (!match?.[1]) {
        return null;
    }

    const parsed = Number.parseInt(match[1], 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
        return null;
    }

    return parsed;
}

function buildShaderSourceExcerpt(source: string, lineNumber: number | null): string {
    if (lineNumber === null) {
        return '';
    }

    const lines = source.split(/\r?\n/);
    if (lineNumber > lines.length) {
        return '';
    }

    const contextRadius = 2;
    const start = Math.max(1, lineNumber - contextRadius);
    const end = Math.min(lines.length, lineNumber + contextRadius);
    const width = String(end).length;

    const excerptLines: string[] = [];
    excerptLines.push(`Source excerpt around line ${lineNumber}:`);

    for (let line = start; line <= end; line += 1) {
        const marker = line === lineNumber ? '>' : ' ';
        const label = String(line).padStart(width, ' ');
        excerptLines.push(`${marker} ${label} | ${lines[line - 1]}`);
    }

    return excerptLines.join('\n');
}
