// WebGL 2 methods that three.js calls and Mapbox GL JS does not: each one
// works (the result is drawn or read back) and refuses bad arguments with the
// error WebGL names.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 16;
canvas.height = 16;
const gl = canvas.getContext('webgl2');

const pixel = () => { const p = new Uint8Array(4); gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return Array.from(p); };
const expectError = (code, message) => {
    assertEqual(gl.getError(), code, message);
    assertEqual(gl.getError(), gl.NO_ERROR, `${message}: the error is reported once`);
};
const throwsTypeError = (fn, message) => {
    let thrown = null;
    try { fn(); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `${message}: a TypeError is expected, got ${thrown}`);
};
const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
    return shader;
};
const build = (vertex, fragment) => {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vertex));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fragment));
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    return p;
};
const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_color;
out vec4 v_color;
void main() { v_color = a_color; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
// A quad over the whole drawing buffer, at depth 0.5.
const quad = gl.createVertexArray();
gl.bindVertexArray(quad);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
gl.bindVertexArray(null);
const draw = () => { gl.bindVertexArray(quad); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.bindVertexArray(null); };
const black = () => { gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); };
// A framebuffer with one 4x4 texture of `format` per entry.
const target = (...formats) => {
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    formats.forEach((format, i) => {
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, format, 4, 4);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texture, 0);
    });
    gl.drawBuffers(formats.map((format, i) => gl.COLOR_ATTACHMENT0 + i));
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE, 'the framebuffer is complete');
    return framebuffer;
};
const read = (format, type, Array_) => { const p = new Array_(4); gl.readPixels(1, 1, 1, 1, format, type, p); return Array.from(p); };

test('getShaderSource returns the source as it was given', () => {
    const shader = gl.createShader(gl.VERTEX_SHADER);
    assertEqual(gl.getShaderSource(shader), '', 'before shaderSource');
    const source = '#version 300 es\n// a comment with a non-ASCII letter: é\nvoid main() { gl_Position = vec4(0.0); }\n';
    gl.shaderSource(shader, source);
    assertEqual(gl.getShaderSource(shader), source);
    gl.compileShader(shader);
    assertEqual(gl.getShaderSource(shader), source, 'after compileShader');
    throwsTypeError(() => gl.getShaderSource(null), 'null');
    throwsTypeError(() => gl.getShaderSource(gl.createProgram()), 'a program');
    gl.deleteShader(shader);
    assertEqual(gl.getShaderSource(shader), null, 'a deleted shader');
    expectError(gl.INVALID_OPERATION, 'a deleted shader');
});

test('uniform{1234}uiv set unsigned integer uniforms', () => {
    const p = build(VS, `#version 300 es
precision mediump float;
uniform uint u1;
uniform uvec2 u2;
uniform uvec3 u3;
uniform uvec4 u4;
uniform uint list[3];
out vec4 color;
void main() { color = vec4(float(u1 + list[2]), float(u2.y), float(u3.z), float(u4.w)) / 255.0; }`);
    gl.useProgram(p);
    const at = (name) => gl.getUniformLocation(p, name);
    gl.uniform1uiv(at('u1'), new Uint32Array([10]));
    gl.uniform2uiv(at('u2'), [0, 20]);
    gl.uniform3uiv(at('u3'), new Uint32Array([9, 9, 0, 0, 30, 9]), 2, 3);
    gl.uniform4uiv(at('u4'), [9, 0, 0, 0, 255], 1);
    gl.uniform1uiv(at('list'), new Uint32Array([0, 0, 5]));
    assertEqual(gl.getError(), gl.NO_ERROR);
    black();
    draw();
    assertEqual(pixel(), [15, 20, 30, 255]);

    gl.uniform2uiv(at('u2'), new Uint32Array([1, 2, 3]));
    expectError(gl.INVALID_VALUE, 'three values for a uvec2');
    gl.uniform4uiv(at('u4'), [1, 2, 3]);
    expectError(gl.INVALID_VALUE, 'three values for a uvec4');
    gl.uniform3uiv(at('u3'), new Uint32Array(6), 4, 3);
    expectError(gl.INVALID_VALUE, 'srcOffset + srcLength beyond the array');
    gl.uniform1uiv(at('u1'), new Uint32Array(1), 2);
    expectError(gl.INVALID_VALUE, 'srcOffset beyond the array');
    throwsTypeError(() => gl.uniform1uiv(at('u1'), 7), 'a number instead of a list');
    gl.uniform1uiv(null, [1]);
    assertEqual(gl.getError(), gl.NO_ERROR, 'a null location is ignored');
    const other = build(VS, `#version 300 es
precision mediump float;
uniform uint u1;
out vec4 color;
void main() { color = vec4(float(u1)); }`);
    gl.uniform1uiv(gl.getUniformLocation(other, 'u1'), [1]);
    expectError(gl.INVALID_OPERATION, 'a location of another program');
    black();
    draw();
    assertEqual(pixel(), [15, 20, 30, 255], 'the refused calls changed nothing');
});

test('vertexAttrib{1234}fv set the value of an attribute without an array', () => {
    const p = build(VS, `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 color;
void main() { color = v_color; }`);
    gl.useProgram(p);
    const cases = [
        ['vertexAttrib1fv', new Float32Array([1]), [255, 0, 0, 255]],
        ['vertexAttrib2fv', [0, 1], [0, 255, 0, 255]],
        ['vertexAttrib3fv', new Float32Array([0, 0, 1]), [0, 0, 255, 255]],
        ['vertexAttrib4fv', [1, 1, 0, 1, 0.5], [255, 255, 0, 255]] // more values than needed are allowed
    ];
    for (const [name, values, expected] of cases) {
        gl[name](1, values);
        assertEqual(gl.getError(), gl.NO_ERROR, name);
        black();
        draw();
        assertEqual(pixel(), expected, name);
    }
    gl.vertexAttrib4fv(1, [0, 0, 1, 1]);
    gl.vertexAttrib4fv(1, new Float32Array([1, 1, 1]));
    expectError(gl.INVALID_VALUE, 'three values for vertexAttrib4fv');
    gl.vertexAttrib2fv(1, []);
    expectError(gl.INVALID_VALUE, 'an empty list');
    gl.vertexAttrib1fv(gl.getParameter(gl.MAX_VERTEX_ATTRIBS), [1]);
    expectError(gl.INVALID_VALUE, 'an index beyond MAX_VERTEX_ATTRIBS');
    throwsTypeError(() => gl.vertexAttrib3fv(1, 1), 'a number instead of a list');
    black();
    draw();
    assertEqual(pixel(), [0, 0, 255, 255], 'the refused calls changed nothing');
});

test('clearBufferfv, clearBufferiv and clearBufferfi clear the drawing buffer', () => {
    const p = build(VS, `#version 300 es
precision mediump float;
out vec4 color;
void main() { color = vec4(1.0); }`);
    gl.useProgram(p);
    black();
    gl.clearBufferfv(gl.COLOR, 0, new Float32Array([9, 9, 0, 1, 0, 1]), 2);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(pixel(), [0, 255, 0, 255], 'clearBufferfv with srcOffset');
    gl.clearBufferfv(gl.COLOR, 0, [1, 0, 0, 1]);
    assertEqual(pixel(), [255, 0, 0, 255], 'clearBufferfv with a plain array');

    // The quad is at depth 0.5: it is drawn only in front of what the buffer holds.
    gl.enable(gl.DEPTH_TEST);
    gl.clearBufferfv(gl.DEPTH, 0, [0.25]);
    draw();
    assertEqual(pixel(), [255, 0, 0, 255], 'behind a depth of 0.25');
    gl.clearBufferfv(gl.DEPTH, 0, [0.75]);
    draw();
    assertEqual(pixel(), [255, 255, 255, 255], 'in front of a depth of 0.75');
    gl.disable(gl.DEPTH_TEST);

    // Drawn only where the stencil holds the reference value.
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.EQUAL, 5, 0xFF);
    black();
    gl.clearBufferiv(gl.STENCIL, 0, new Int32Array([4]));
    draw();
    assertEqual(pixel(), [0, 0, 0, 255], 'a stencil of 4');
    gl.clearBufferiv(gl.STENCIL, 0, [5]);
    draw();
    assertEqual(pixel(), [255, 255, 255, 255], 'a stencil of 5');

    gl.enable(gl.DEPTH_TEST);
    black();
    gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 0.25, 5);
    draw();
    assertEqual(pixel(), [0, 0, 0, 255], 'clearBufferfi: the stencil passes, the depth does not');
    gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 1, 6);
    draw();
    assertEqual(pixel(), [0, 0, 0, 255], 'clearBufferfi: the depth passes, the stencil does not');
    gl.clearBufferfi(gl.DEPTH_STENCIL, 0, 1, 5);
    draw();
    assertEqual(pixel(), [255, 255, 255, 255], 'clearBufferfi: both pass');
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    assertEqual(gl.getError(), gl.NO_ERROR);

    gl.clearBufferfi(gl.DEPTH, 0, 1, 0);
    expectError(gl.INVALID_ENUM, 'clearBufferfi of DEPTH');
    gl.clearBufferfi(gl.DEPTH_STENCIL, 1, 1, 0);
    expectError(gl.INVALID_VALUE, 'clearBufferfi of draw buffer 1');
});

test('clearBufferiv and clearBufferuiv clear integer colour buffers', () => {
    const framebuffer = target(gl.RGBA8UI, gl.RGBA32I, gl.RGBA8);
    gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array([1, 2, 3, 4]));
    gl.clearBufferiv(gl.COLOR, 1, [0, 0, -1, 2, -3, 4], 2);
    gl.clearBufferfv(gl.COLOR, 2, [0, 1, 0, 1]);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    assertEqual(read(gl.RGBA_INTEGER, gl.UNSIGNED_INT, Uint32Array), [1, 2, 3, 4], 'RGBA8UI');
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    assertEqual(read(gl.RGBA_INTEGER, gl.INT, Int32Array), [-1, 2, -3, 4], 'RGBA32I');
    gl.readBuffer(gl.COLOR_ATTACHMENT2);
    assertEqual(read(gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array), [0, 255, 0, 255], 'RGBA8');
    assertEqual(gl.getError(), gl.NO_ERROR);

    // Values of another type than the buffer's.
    gl.clearBufferfv(gl.COLOR, 0, [1, 1, 1, 1]);
    expectError(gl.INVALID_OPERATION, 'floats for an unsigned integer buffer');
    gl.clearBufferiv(gl.COLOR, 0, [9, 9, 9, 9]);
    expectError(gl.INVALID_OPERATION, 'signed integers for an unsigned integer buffer');
    gl.clearBufferuiv(gl.COLOR, 1, [9, 9, 9, 9]);
    expectError(gl.INVALID_OPERATION, 'unsigned integers for a signed integer buffer');
    gl.clearBufferuiv(gl.COLOR, 2, [9, 9, 9, 9]);
    expectError(gl.INVALID_OPERATION, 'integers for a fixed-point buffer');
    // Lists the driver would read beyond.
    gl.clearBufferuiv(gl.COLOR, 0, new Uint32Array(3));
    expectError(gl.INVALID_VALUE, 'three values for a colour');
    gl.clearBufferiv(gl.COLOR, 1, new Int32Array(6), 3);
    expectError(gl.INVALID_VALUE, 'three values after srcOffset');
    gl.clearBufferiv(gl.COLOR, 1, new Int32Array(4), 5);
    expectError(gl.INVALID_VALUE, 'srcOffset beyond the array');
    gl.clearBufferfv(gl.DEPTH, 0, []);
    expectError(gl.INVALID_VALUE, 'no value for the depth');
    gl.clearBufferuiv(gl.DEPTH, 0, [1]);
    expectError(gl.INVALID_ENUM, 'clearBufferuiv of DEPTH');
    gl.clearBufferiv(gl.DEPTH, 0, [1]);
    expectError(gl.INVALID_ENUM, 'clearBufferiv of DEPTH');
    gl.clearBufferfv(gl.STENCIL, 0, [1]);
    expectError(gl.INVALID_ENUM, 'clearBufferfv of STENCIL');
    gl.clearBufferuiv(gl.COLOR, gl.getParameter(gl.MAX_DRAW_BUFFERS), [1, 1, 1, 1]);
    expectError(gl.INVALID_VALUE, 'a draw buffer beyond MAX_DRAW_BUFFERS');
    gl.clearBufferuiv(gl.COLOR, -1, [1, 1, 1, 1]);
    expectError(gl.INVALID_VALUE, 'a negative draw buffer');
    gl.clearBufferiv(gl.STENCIL, 1, [1]);
    expectError(gl.INVALID_VALUE, 'stencil of draw buffer 1');
    throwsTypeError(() => gl.clearBufferuiv(gl.COLOR, 0, 1), 'a number instead of a list');
    // A draw buffer without an image, or one that is turned off: nothing
    // is cleared, and values of any type are no error.
    gl.clearBufferuiv(gl.COLOR, 3, [1, 1, 1, 1]);
    assertEqual(gl.getError(), gl.NO_ERROR, 'a draw buffer without an image');
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.NONE, gl.COLOR_ATTACHMENT2]);
    gl.clearBufferfv(gl.COLOR, 1, [1, 1, 1, 1]);
    gl.clearBufferuiv(gl.COLOR, 1, [9, 9, 9, 9]);
    gl.clearBufferiv(gl.COLOR, 1, [9, 9, 9, 9]);
    assertEqual(gl.getError(), gl.NO_ERROR, 'a draw buffer that is NONE');
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    assertEqual(read(gl.RGBA_INTEGER, gl.INT, Int32Array), [-1, 2, -3, 4], 'a draw buffer that is NONE is not cleared');
    // drawBuffers refuses what would leave the list in doubt.
    gl.drawBuffers([gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT0]);
    expectError(gl.INVALID_OPERATION, 'drawBuffers: attachments at other places than their own');
    gl.drawBuffers([gl.BACK]);
    expectError(gl.INVALID_OPERATION, 'drawBuffers: BACK for a framebuffer object');
    gl.drawBuffers([gl.FRONT]);
    expectError(gl.INVALID_ENUM, 'drawBuffers: FRONT');
    gl.drawBuffers(new Array(gl.getParameter(gl.MAX_DRAW_BUFFERS) + 1).fill(gl.NONE));
    expectError(gl.INVALID_VALUE, 'drawBuffers: more than MAX_DRAW_BUFFERS');
    gl.clearBufferiv(gl.COLOR, 1, [9, 9, 9, 9]);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the refused calls left draw buffer 1 off');
    gl.clearBufferuiv(gl.COLOR, 0, [5, 6, 7, 8]);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
    gl.clearBufferuiv(gl.COLOR, 0, [1, 2, 3, 4]);
    gl.clearBufferuiv(gl.COLOR, 1, [9, 9, 9, 9]);
    expectError(gl.INVALID_OPERATION, 'a draw buffer that is on again');
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    assertEqual(read(gl.RGBA_INTEGER, gl.UNSIGNED_INT, Uint32Array), [1, 2, 3, 4], 'the refused calls changed nothing');

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(framebuffer);
    gl.clearBufferuiv(gl.COLOR, 0, [1, 1, 1, 1]);
    expectError(gl.INVALID_OPERATION, 'integers for the drawing buffer');
    // The drawing buffer with its draw buffer turned off.
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 1, 1]);
    gl.drawBuffers([gl.NONE]);
    gl.clearBufferfv(gl.COLOR, 0, [1, 1, 1, 1]);
    gl.clearBufferuiv(gl.COLOR, 0, [1, 1, 1, 1]);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the drawing buffer with [NONE]');
    gl.drawBuffers([gl.BACK]);
    assertEqual(pixel(), [0, 0, 255, 255], 'the drawing buffer with [NONE] is not cleared');
});

test('readBuffer selects the colour buffer that is read', () => {
    black();
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.BACK, 'the drawing buffer starts with BACK');
    gl.readBuffer(gl.NONE);
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.NONE);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    expectError(gl.INVALID_OPERATION, 'readPixels without a read buffer');
    // What the runtime reads for itself does not depend on it.
    assert(canvas.toDataURL().startsWith('data:image/png'), 'toDataURL with readBuffer(NONE)');
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.NONE, 'toDataURL leaves the read buffer as it was');
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    expectError(gl.INVALID_OPERATION, 'a colour attachment for the drawing buffer');
    gl.readBuffer(gl.FRONT);
    expectError(gl.INVALID_ENUM, 'FRONT');
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.NONE, 'the refused calls changed nothing');
    gl.readBuffer(gl.BACK);
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.BACK);
    assertEqual(pixel(), [0, 0, 0, 255]);

    const framebuffer = target(gl.RGBA8, gl.RGBA8);
    gl.clearBufferfv(gl.COLOR, 0, [1, 0, 0, 1]);
    gl.clearBufferfv(gl.COLOR, 1, [0, 0, 1, 1]);
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.COLOR_ATTACHMENT0, 'a framebuffer object starts with attachment 0');
    assertEqual(read(gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array), [255, 0, 0, 255], 'attachment 0');
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.COLOR_ATTACHMENT1);
    assertEqual(read(gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array), [0, 0, 255, 255], 'attachment 1');
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.readBuffer(gl.BACK);
    expectError(gl.INVALID_OPERATION, 'BACK for a framebuffer object');
    gl.readBuffer(gl.COLOR_ATTACHMENT0 + gl.getParameter(gl.MAX_COLOR_ATTACHMENTS));
    assert([gl.INVALID_OPERATION, gl.INVALID_ENUM].includes(gl.getError()), 'an attachment beyond MAX_COLOR_ATTACHMENTS');
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.COLOR_ATTACHMENT1, 'the refused calls changed nothing');
    // The setting belongs to the framebuffer.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    assertEqual(gl.getParameter(gl.READ_BUFFER), gl.BACK, 'the drawing buffer kept BACK');
    assertEqual(pixel(), [0, 0, 0, 255]);
    gl.deleteFramebuffer(framebuffer);
});

test('copyTexSubImage3D copies the framebuffer into a layer', () => {
    gl.clearColor(0, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 4, 4, 2);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 4, 4, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4 * 4 * 2 * 4).fill(64));
    gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 1, 1, 1, 0, 0, 2, 2);
    assertEqual(gl.getError(), gl.NO_ERROR);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const layer = (z, x) => {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, z);
        const p = new Uint8Array(4);
        gl.readPixels(x, x, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
        return Array.from(p);
    };
    assertEqual(layer(1, 1), [0, 255, 255, 255], 'the copied part of layer 1');
    assertEqual(layer(1, 0), [64, 64, 64, 64], 'the rest of layer 1');
    assertEqual(layer(0, 1), [64, 64, 64, 64], 'layer 0');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 2, 0, 0, 2, 2);
    expectError(gl.INVALID_VALUE, 'a layer the texture does not have');
    gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 3, 3, 0, 0, 0, 2, 2);
    expectError(gl.INVALID_VALUE, 'a rectangle beyond the texture');
    gl.copyTexSubImage3D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 0, 2, 2);
    expectError(gl.INVALID_ENUM, 'a target without layers');
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(texture);
});

test('clientWaitSync reports a fence without waiting', async () => {
    assertEqual(gl.getParameter(gl.MAX_CLIENT_WAIT_TIMEOUT_WEBGL), 0);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.finish();
    // WebGL signals a fence only after the task that made it has ended,
    // even after finish().
    assertEqual(gl.clientWaitSync(sync, gl.SYNC_FLUSH_COMMANDS_BIT, 0), gl.TIMEOUT_EXPIRED, 'in the same task');
    await new Promise(resolve => setTimeout(resolve, 0));
    assertEqual(gl.clientWaitSync(sync, gl.SYNC_FLUSH_COMMANDS_BIT, 0), gl.ALREADY_SIGNALED, 'in a later task');
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.clientWaitSync(sync, 4, 0);
    expectError(gl.INVALID_VALUE, 'unknown flags');
    assertEqual(gl.clientWaitSync(sync, 0, 1), gl.WAIT_FAILED, 'a timeout above the maximum');
    expectError(gl.INVALID_OPERATION, 'a timeout above the maximum');
    throwsTypeError(() => gl.clientWaitSync(null, 0, 0), 'null');
    gl.deleteSync(sync);
    assertEqual(gl.clientWaitSync(sync, 0, 0), gl.WAIT_FAILED, 'a deleted sync');
    expectError(gl.INVALID_OPERATION, 'a deleted sync');
});
