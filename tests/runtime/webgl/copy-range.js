// copyBufferSubData with the COPY_READ_BUFFER and COPY_WRITE_BUFFER targets,
// drawRangeElements, invalidateSubFramebuffer and waitSync: each works and
// refuses bad arguments with the error WebGL names.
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
const read = (target, bytes) => { const out = new Uint8Array(bytes); gl.getBufferSubData(target, 0, out); return Array.from(out).join(); };

test('copyBufferSubData copies between the COPY targets', () => {
    const source = gl.createBuffer(), target = gl.createBuffer();
    gl.bindBuffer(gl.COPY_READ_BUFFER, source);
    gl.bufferData(gl.COPY_READ_BUFFER, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, target);
    gl.bufferData(gl.COPY_WRITE_BUFFER, new Uint8Array(8), gl.DYNAMIC_DRAW);
    assertEqual(gl.getParameter(gl.COPY_READ_BUFFER_BINDING), source);
    assertEqual(gl.getParameter(gl.COPY_WRITE_BUFFER_BINDING), target);
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 2, 4, 3);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(read(gl.COPY_WRITE_BUFFER, 8), '0,0,0,0,3,4,5,0');
    // Within one buffer, ranges that do not overlap.
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_READ_BUFFER, 0, 6, 2);
    assertEqual(read(gl.COPY_READ_BUFFER, 8), '1,2,3,4,5,6,1,2');
    assertEqual(gl.getError(), gl.NO_ERROR);
    // A later partial update keeps what the copies wrote.  (When the
    // runtime keeps a copy of a dynamic buffer, it uploads that copy then.)
    gl.bufferSubData(gl.COPY_READ_BUFFER, 0, new Uint8Array([9]));
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, new Uint8Array([9]));
    assertEqual(read(gl.COPY_READ_BUFFER, 8), '9,2,3,4,5,6,1,2');
    assertEqual(read(gl.COPY_WRITE_BUFFER, 8), '9,0,0,0,3,4,5,0');
    // From a buffer of which no copy is kept.
    const fixed = gl.createBuffer();
    gl.bindBuffer(gl.COPY_READ_BUFFER, fixed);
    gl.bufferData(gl.COPY_READ_BUFFER, new Uint8Array([7, 7]), gl.STATIC_DRAW);
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 1, 2);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 7, new Uint8Array([8]));
    assertEqual(read(gl.COPY_WRITE_BUFFER, 8), '9,7,7,0,3,4,5,8');
    gl.bindBuffer(gl.COPY_READ_BUFFER, source);
    gl.deleteBuffer(fixed);
    assertEqual(gl.getError(), gl.NO_ERROR);

    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 6, 0, 3);
    expectError(gl.INVALID_VALUE, 'beyond the end of the source');
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 7, 2);
    expectError(gl.INVALID_VALUE, 'beyond the end of the target');
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_READ_BUFFER, 0, 2, 4);
    expectError(gl.INVALID_VALUE, 'overlapping ranges in one buffer');
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, -1, 0, 1);
    expectError(gl.INVALID_VALUE, 'a negative offset');
    gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.PIXEL_PACK_BUFFER, 0, 0, 1);
    expectError(gl.INVALID_OPERATION, 'nothing bound to the target');
    gl.copyBufferSubData(gl.TEXTURE_2D, gl.COPY_WRITE_BUFFER, 0, 0, 1);
    expectError(gl.INVALID_ENUM, 'not a buffer target');

    gl.deleteBuffer(source);
    assertEqual(gl.getParameter(gl.COPY_READ_BUFFER_BINDING), null, 'deleting a buffer unbinds it');
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
});

test('index buffers stay apart from the COPY targets, and their copy is kept', () => {
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bindBuffer(gl.COPY_READ_BUFFER, indices);
    expectError(gl.INVALID_OPERATION, 'an index buffer bound to COPY_READ_BUFFER');
    const data = gl.createBuffer();
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, data);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, data);
    expectError(gl.INVALID_OPERATION, 'a buffer of COPY_WRITE_BUFFER bound for indices');
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);

    // A copy inside an index buffer: the indices the runtime checks follow.
    const program = gl.createProgram();
    const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); gl.attachShader(program, s); };
    shader(gl.VERTEX_SHADER, '#version 300 es\nlayout(location = 0) in vec2 p;\nvoid main() { gl_Position = vec4(p, 0.0, 1.0); }');
    shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(0.0, 1.0, 0.0, 1.0); }');
    gl.linkProgram(program);
    gl.useProgram(program);
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    // A strip of the four vertices, an index past them, then 0, 1, 2.
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 3, 9, 0, 1, 2]), gl.STATIC_DRAW);
    gl.drawElements(gl.TRIANGLE_STRIP, 4, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the first four indices');
    gl.copyBufferSubData(gl.ELEMENT_ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER, 8, 0, 2);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.drawElements(gl.TRIANGLE_STRIP, 4, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_OPERATION, 'the copied index 9 is past the vertices');
    gl.copyBufferSubData(gl.ELEMENT_ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER, 10, 0, 2);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(read(gl.ELEMENT_ARRAY_BUFFER, 16), '0,0,1,0,2,0,3,0,9,0,0,0,1,0,2,0', 'the indices after two copies');
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLE_STRIP, 4, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the copied 0 is in range again');
    assertEqual(pixel().join(), '0,255,0,255', 'and the quad is drawn');

    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawRangeElements(gl.TRIANGLE_STRIP, 0, 3, 4, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(pixel().join(), '0,255,0,255', 'drawRangeElements draws');
    gl.drawRangeElements(gl.TRIANGLE_STRIP, 3, 0, 4, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_VALUE, 'the end below the start');
    gl.drawRangeElements(gl.TRIANGLE_STRIP, 0, 3, 4, gl.UNSIGNED_SHORT, 2);
    expectError(gl.INVALID_OPERATION, 'an index past the vertices, as in drawElements');
    gl.drawRangeElements(gl.TRIANGLE_STRIP, 0, 3, 20, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_OPERATION, 'past the end of the index buffer');
    gl.bindVertexArray(null);
    gl.useProgram(null);
});

test('invalidateSubFramebuffer', () => {
    gl.invalidateSubFramebuffer(gl.FRAMEBUFFER, [gl.COLOR, gl.DEPTH], 0, 0, 8, 8);
    assertEqual(gl.getError(), gl.NO_ERROR, 'of the drawing buffer');
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.invalidateSubFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0], 1, 1, 2, 2);
    assertEqual(gl.getError(), gl.NO_ERROR, 'of a framebuffer object');
    gl.invalidateSubFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0], 0, 0, -1, 2);
    expectError(gl.INVALID_VALUE, 'a negative width');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    throwsTypeError(() => gl.invalidateSubFramebuffer(gl.FRAMEBUFFER, gl.COLOR, 0, 0, 1, 1), 'not a list');
});

test('waitSync', () => {
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.waitSync(sync, 0, gl.TIMEOUT_IGNORED);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.waitSync(sync, 0, 0);
    expectError(gl.INVALID_VALUE, 'a timeout that is not TIMEOUT_IGNORED');
    gl.waitSync(sync, 1, gl.TIMEOUT_IGNORED);
    expectError(gl.INVALID_VALUE, 'flags that are not 0');
    throwsTypeError(() => gl.waitSync(null, 0, gl.TIMEOUT_IGNORED), 'null');
    gl.deleteSync(sync);
    gl.waitSync(sync, 0, gl.TIMEOUT_IGNORED);
    expectError(gl.INVALID_OPERATION, 'a deleted sync');
});
