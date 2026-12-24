/** RGBA32F textures the light tracer renders into, and framebuffers over them. */

export interface FloatTarget {
    texture: WebGLTexture;
    width: number;
    height: number;
}

export function createFloatTarget(gl: WebGL2RenderingContext, width: number, height: number): FloatTarget {
    const texture = requireObject(gl.createTexture(), 'texture');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    setNearest(gl);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, width, height);
    // Left bound, it could be sampled by a pass that renders into it.
    gl.bindTexture(gl.TEXTURE_2D, null);
    return { texture, width, height };
}

/** A framebuffer drawing into `targets`, then into each of `array`'s layers. */
export function createFramebuffer(gl: WebGL2RenderingContext, targets: FloatTarget[], array?: { texture: WebGLTexture; layers: number }): WebGLFramebuffer {
    const framebuffer = requireObject(gl.createFramebuffer(), 'framebuffer');
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const attachments = targets.map((target, index) => {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, target.texture, 0);
        return gl.COLOR_ATTACHMENT0 + index;
    });
    for (let layer = 0; layer < (array?.layers ?? 0); layer++) {
        const attachment = gl.COLOR_ATTACHMENT0 + targets.length + layer;
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, attachment, array!.texture, 0, layer);
        attachments.push(attachment);
    }
    gl.drawBuffers(attachments);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`Float render target is incomplete (status 0x${status.toString(16)}).`);
    }
    return framebuffer;
}

export function setNearest(gl: WebGL2RenderingContext): void {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

export function requireObject<T>(value: T | null, what: string): T {
    if (value === null) {
        throw new Error(`WebGL could not create a ${what}.`);
    }
    return value;
}
