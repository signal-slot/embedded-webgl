// Transform feedback (WebGL 2): recording, the rules of OpenGL ES 3.0 that a
// driver for OpenGL ES 3.2 may not keep, and the WebGL rule that a buffer
// bound for output cannot be used through another binding point.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 16;
canvas.height = 16;
const gl = canvas.getContext('webgl2');

const expectError = (code, message) => {
    assertEqual(gl.getError(), code, message);
    assertEqual(gl.getError(), gl.NO_ERROR, `${message}: the error is reported once`);
};
const throwsTypeError = (fn, message) => {
    let thrown = null;
    try { fn(); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `${message}: a TypeError is expected, got ${thrown}`);
};
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

// A program that records v = 2 * gl_VertexID (and w = v + 1 with `two`).
const makeProgram = (names, mode = gl.INTERLEAVED_ATTRIBS) => {
    const program = gl.createProgram();
    const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); gl.attachShader(program, s); };
    shader(gl.VERTEX_SHADER, '#version 300 es\nout float v;\nout float w;\n'
        + 'void main() { v = 2.0 * float(gl_VertexID); w = v + 1.0; gl_Position = vec4(0.0, 0.0, 0.0, 1.0); gl_PointSize = 1.0; }');
    shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float;\nin float v;\nin float w;\nout vec4 o;\nvoid main() { o = vec4(v, w, 0.0, 1.0); }');
    gl.transformFeedbackVaryings(program, names, mode);
    gl.linkProgram(program);
    assert(gl.getProgramParameter(program, gl.LINK_STATUS), `the program links: ${gl.getProgramInfoLog(program)}`);
    return program;
};
const floats = (buffer, count) => {
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, buffer);
    const out = new Float32Array(count);
    gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, out);
    return Array.from(out);
};
const outputBuffer = (bytes, usage = gl.STATIC_READ) => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, buffer);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, bytes, usage);
    return buffer;
};

test('varyings are recorded into the buffer', async () => {
    const program = makeProgram(['v']);
    assertEqual(gl.getProgramParameter(program, gl.TRANSFORM_FEEDBACK_VARYINGS), 1);
    assertEqual(gl.getProgramParameter(program, gl.TRANSFORM_FEEDBACK_BUFFER_MODE), gl.INTERLEAVED_ATTRIBS);
    const info = gl.getTransformFeedbackVarying(program, 0);
    assertEqual([info.name, info.size, info.type], ['v', 1, gl.FLOAT]);
    assertEqual(gl.getTransformFeedbackVarying(program, 1), null);
    expectError(gl.INVALID_VALUE, 'a varying past the last');

    // Dynamic: the runtime may keep a copy of such a buffer, which the
    // recording must drop.
    const buffer = outputBuffer(16, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
    assertEqual(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), buffer);
    gl.useProgram(program);
    gl.enable(gl.RASTERIZER_DISCARD);
    const query = gl.createQuery();
    gl.beginQuery(gl.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN, query);
    gl.beginTransformFeedback(gl.POINTS);
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_ACTIVE), true);
    gl.drawArrays(gl.POINTS, 0, 4);
    gl.endTransformFeedback();
    gl.endQuery(gl.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN);
    gl.disable(gl.RASTERIZER_DISCARD);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_ACTIVE), false);
    assertEqual(floats(buffer, 4), [0, 2, 4, 6], 'what the vertex shader wrote');
    // A part changed later: the rest is what the GPU wrote, not an old copy.
    gl.bufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, new Float32Array([9]));
    assertEqual(floats(buffer, 4), [9, 2, 4, 6], 'a later partial update keeps the recording');

    let written = null;
    for (let task = 0; task < 500 && written === null; ++task) {
        await nextTask();
        if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))
            written = gl.getQueryParameter(query, gl.QUERY_RESULT);
    }
    assertEqual(written, 4, 'TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN');
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.useProgram(null);
});

test('separate buffers, and the WebGL rule on one buffer at two indices', () => {
    const program = makeProgram(['v', 'w'], gl.SEPARATE_ATTRIBS);
    const first = outputBuffer(12), second = outputBuffer(12);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, first);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, first);
    gl.useProgram(program);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    expectError(gl.INVALID_OPERATION, 'one buffer at two indices');
    gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 1, second, 4, 8);
    assertEqual(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_START, 1), 4);
    assertEqual(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_SIZE, 1), 8);
    gl.beginTransformFeedback(gl.POINTS);
    // The range of the second buffer holds two vertices.
    gl.drawArrays(gl.POINTS, 0, 3);
    expectError(gl.INVALID_OPERATION, 'three vertices do not fit in a range of two');
    gl.drawArrays(gl.POINTS, 0, 2);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    assertEqual(floats(first, 2), [0, 2]);
    assertEqual(floats(second, 3), [0, 1, 3], 'w, from the start of the range');
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, null);
    gl.useProgram(null);
});

test('while recording: the rules of OpenGL ES 3.0', () => {
    const program = makeProgram(['v']), other = makeProgram(['w']);
    const buffer = outputBuffer(16);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
    gl.endTransformFeedback();
    expectError(gl.INVALID_OPERATION, 'ending when not active');
    gl.beginTransformFeedback(gl.POINTS);
    expectError(gl.INVALID_OPERATION, 'no program');
    gl.useProgram(program);
    gl.beginTransformFeedback(gl.TRIANGLE_STRIP);
    expectError(gl.INVALID_ENUM, 'not POINTS, LINES or TRIANGLES');
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.beginTransformFeedback(gl.POINTS);
    expectError(gl.INVALID_OPERATION, 'beginning twice');

    gl.drawArrays(gl.LINES, 0, 2);
    expectError(gl.INVALID_OPERATION, 'another primitive');
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1]), gl.STATIC_DRAW);
    gl.drawElements(gl.POINTS, 2, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_OPERATION, 'indices');
    gl.drawArrays(gl.POINTS, 0, 5);
    expectError(gl.INVALID_OPERATION, 'five vertices in a buffer of four');
    gl.drawArrays(gl.POINTS, 0, 3);
    gl.drawArrays(gl.POINTS, 0, 2);
    expectError(gl.INVALID_OPERATION, 'the buffer is full after three, and the next two would not fit');

    gl.useProgram(other);
    expectError(gl.INVALID_OPERATION, 'useProgram while recording');
    gl.linkProgram(program);
    expectError(gl.INVALID_OPERATION, 'linking the program that records');
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    expectError(gl.INVALID_OPERATION, 'changing the buffers');
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, gl.createTransformFeedback());
    expectError(gl.INVALID_OPERATION, 'binding another object');
    gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, new Float32Array(1));
    expectError(gl.INVALID_OPERATION, 'reading TRANSFORM_FEEDBACK_BUFFER while active');

    gl.resumeTransformFeedback();
    expectError(gl.INVALID_OPERATION, 'resuming when not paused');
    gl.pauseTransformFeedback();
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_PAUSED), true);
    gl.drawElements(gl.POINTS, 2, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR, 'indices while paused');
    gl.useProgram(other);
    assertEqual(gl.getError(), gl.NO_ERROR, 'another program while paused');
    gl.resumeTransformFeedback();
    expectError(gl.INVALID_OPERATION, 'resuming with another program');
    gl.useProgram(program);
    gl.resumeTransformFeedback();
    gl.drawArrays(gl.POINTS, 0, 1);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the fourth vertex still fits after the pause');
    gl.drawArrays(gl.POINTS, 0, 1);
    expectError(gl.INVALID_OPERATION, 'a fifth does not');
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(floats(buffer, 4), [0, 2, 4, 0], 'three vertices, then one');
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.useProgram(null);
});

test('a buffer bound for output is not used through another binding point', () => {
    const buffer = outputBuffer(16);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
    // Not recording: the rule still holds.
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array([1]));
    expectError(gl.INVALID_OPERATION, 'writing it as ARRAY_BUFFER');
    gl.bufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, new Float32Array([1]));
    assertEqual(gl.getError(), gl.NO_ERROR, 'through the generic TRANSFORM_FEEDBACK_BUFFER');
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 1, gl.FLOAT, false, 0, 0);
    const reader = gl.createProgram();
    const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); gl.attachShader(reader, s); };
    shader(gl.VERTEX_SHADER, '#version 300 es\nlayout(location = 0) in float a;\nvoid main() { gl_Position = vec4(a); }');
    shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(1.0); }');
    gl.linkProgram(reader);
    gl.useProgram(reader);
    gl.drawArrays(gl.POINTS, 0, 1);
    expectError(gl.INVALID_OPERATION, 'a draw that reads it as a vertex attribute');
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'readPixels into it');
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.drawArrays(gl.POINTS, 0, 1);
    assertEqual(gl.getError(), gl.NO_ERROR, 'once it is no longer bound for output');
    gl.bindVertexArray(null);
    gl.useProgram(null);
});

test('transform feedback objects', () => {
    const feedback = gl.createTransformFeedback();
    assert(feedback instanceof WebGLTransformFeedback, 'a WebGLTransformFeedback');
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_BINDING), null, 'the default object at first');
    const buffer = outputBuffer(16);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_BINDING), feedback);
    assertEqual(gl.isTransformFeedback(feedback), true);
    assertEqual(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), null, 'the bindings belong to the object');
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING), buffer, 'the generic binding to the context');
    gl.bindBufferRange(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer, 2, 8);
    expectError(gl.INVALID_VALUE, 'an offset that is not a multiple of 4');
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, gl.getParameter(gl.MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS), buffer);
    expectError(gl.INVALID_VALUE, 'an index past the last');
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, indices);
    expectError(gl.INVALID_OPERATION, 'an index buffer');
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.bindTransformFeedback(gl.ARRAY_BUFFER, feedback);
    expectError(gl.INVALID_ENUM, 'not TRANSFORM_FEEDBACK');

    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    assertEqual(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), buffer, 'the default object kept its buffer');
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
    gl.deleteTransformFeedback(feedback);
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_BINDING), null, 'deleting the bound object binds the default');
    assertEqual(gl.isTransformFeedback(feedback), false);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, feedback);
    expectError(gl.INVALID_OPERATION, 'binding a deleted object');
    throwsTypeError(() => gl.transformFeedbackVaryings(null, ['v'], gl.INTERLEAVED_ATTRIBS), 'null');
    gl.transformFeedbackVaryings(gl.createProgram(), ['v'], gl.RGBA);
    expectError(gl.INVALID_ENUM, 'not a buffer mode');
    gl.deleteBuffer(buffer);
    assertEqual(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), null, 'deleting a buffer unbinds it');
    assertEqual(gl.getParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING), null);
});
