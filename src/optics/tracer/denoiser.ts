/**
 * The picture's denoiser (denoise.frag.glsl): takes the traced picture with
 * its variance and a guide of what each pixel sees, and leaves a smoother
 * picture in a texture of its own. Display only.
 */

import { createProgram } from '../../core/gl/program';
import { UniformBinder } from '../../core/gl/uniforms';
import denoiseFragmentSource from '../shaders/denoise.frag.glsl?raw';
import fullscreenVertexSource from '../shaders/fullscreen.vert.glsl?raw';
import { createFloatTarget, createFramebuffer, requireObject, type FloatTarget } from './float-target';

/** Pixels between taps, pass by pass; the first (0) smooths the variance. */
const STEPS = [0, 1, 2, 4, 8, 16];
/** Rows of the result read back to tell how much noise is left. */
const ERROR_ROWS = 16;

export class PictureDenoiser {
    private readonly program: WebGLProgram;
    private readonly uniforms: UniformBinder;
    private readonly vao: WebGLVertexArrayObject;
    private pair: Array<{ target: FloatTarget; fbo: WebGLFramebuffer }> = [];

    constructor(private readonly gl: WebGL2RenderingContext) {
        this.program = createProgram(gl, fullscreenVertexSource, denoiseFragmentSource);
        this.uniforms = new UniformBinder(gl, this.program);
        this.vao = requireObject(gl.createVertexArray(), 'vertex array');
    }

    /** `picture` holds XYZ and the variance of Y; the result does too, and is overwritten by the next run. */
    public run(picture: FloatTarget, guide: FloatTarget, guideSamples: number): { picture: FloatTarget; medianError: number } {
        const { gl, uniforms } = this;
        const { width, height } = picture;
        if (this.pair[0]?.target.width !== width || this.pair[0].target.height !== height) {
            this.release();
            this.pair = [0, 1].map(() => {
                const target = createFloatTarget(gl, width, height);
                return { target, fbo: createFramebuffer(gl, [target]) };
            });
        }
        gl.useProgram(this.program);
        gl.bindVertexArray(this.vao);
        gl.disable(gl.BLEND);
        gl.viewport(0, 0, width, height);
        uniforms.set1i('uPicture', 0);
        uniforms.set1i('uGuide', 1);
        uniforms.set1f('uGuideSamples', guideSamples);
        const size = uniforms.location('uSize');
        if (size !== null) {
            gl.uniform2i(size, width, height);
        }
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, guide.texture);
        gl.activeTexture(gl.TEXTURE0);
        let from = picture;
        STEPS.forEach((step, index) => {
            const into = this.pair[index % 2];
            uniforms.set1i('uStep', step);
            gl.bindTexture(gl.TEXTURE_2D, from.texture);
            gl.bindFramebuffer(gl.FRAMEBUFFER, into.fbo);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            from = into.target;
        });
        const medianError = this.medianError(width, height);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindVertexArray(null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return { picture: from, medianError };
    }

    /** The median relative error of the lit pixels in a few rows of the bound framebuffer; infinite when none is lit. */
    private medianError(width: number, height: number): number {
        const { gl } = this;
        const row = new Float32Array(width * 4);
        const errors: number[] = [];
        for (let index = 0; index < ERROR_ROWS; index++) {
            gl.readPixels(0, Math.floor(((index + 0.5) / ERROR_ROWS) * height), width, 1, gl.RGBA, gl.FLOAT, row);
            for (let pixel = 0; pixel < width; pixel++) {
                if (row[pixel * 4 + 1] > 0) {
                    errors.push(Math.sqrt(row[pixel * 4 + 3]) / row[pixel * 4 + 1]);
                }
            }
        }
        errors.sort((a, b) => a - b);
        return errors.length > 0 ? errors[errors.length >> 1] : Infinity;
    }

    private release(): void {
        for (const { target, fbo } of this.pair) {
            this.gl.deleteTexture(target.texture);
            this.gl.deleteFramebuffer(fbo);
        }
        this.pair = [];
    }

    public dispose(): void {
        this.release();
        this.gl.deleteProgram(this.program);
        this.gl.deleteVertexArray(this.vao);
    }
}
