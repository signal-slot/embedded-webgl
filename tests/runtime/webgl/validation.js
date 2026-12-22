// The checks that keep WebGL calls inside their data.  OpenGL ES leaves
// these cases undefined; here each must give an error and draw nothing.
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
const build = (vertex, fragment) => {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    return p;
};
const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`;
const FS = `#version 300 es
precision mediump float;
out vec4 color;
void main() { color = vec4(1.0); }`;
const p = build(VS, FS);
const black = () => { gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); };
const quad = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);

test('drawArrays beyond the vertex buffer is refused', () => {
    gl.useProgram(p);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    black();
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 5);
    expectError(gl.INVALID_OPERATION, 'five vertices from a buffer of four');
    gl.drawArrays(gl.TRIANGLE_STRIP, 2, 4);
    expectError(gl.INVALID_OPERATION, 'first + count');
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 2 ** 31 - 1);
    expectError(gl.INVALID_OPERATION, 'a huge count');
    assertEqual(pixel(), [0, 0, 0, 255], 'nothing was drawn');
    // A larger stride than the data allows.
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 12, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'stride');
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 8);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'offset');
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(pixel(), [255, 255, 255, 255], 'the valid draw draws');
    // Shrinking the buffer afterwards is noticed too.
    gl.bufferData(gl.ARRAY_BUFFER, 8, gl.STATIC_DRAW);
    black();
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'the buffer became smaller');
    gl.deleteBuffer(buffer);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'the buffer was deleted');
    assertEqual(pixel(), [0, 0, 0, 255]);
    gl.disableVertexAttribArray(0);
});

test('drawElements checks the index buffer and the indices in it', () => {
    gl.useProgram(p);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vertices = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    black();
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_OPERATION, 'no index buffer');
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 2, 1, 4]), gl.STATIC_DRAW);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_OPERATION, 'index 4 of four vertices');
    gl.drawElements(gl.TRIANGLES, 7, gl.UNSIGNED_SHORT, 0);
    expectError(gl.INVALID_OPERATION, 'more indices than the buffer has');
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 8);
    expectError(gl.INVALID_OPERATION, 'offset + count');
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 1);
    expectError(gl.INVALID_OPERATION, 'an odd offset');
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_INT, 0);
    expectError(gl.INVALID_OPERATION, 'read as 32-bit, the indices are huge');
    assertEqual(pixel(), [0, 0, 0, 255], 'nothing was drawn');
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the first triangle is fine');
    // Fixing the bad index with bufferSubData is seen.
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 10, new Uint16Array([3]));
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(pixel(), [255, 255, 255, 255]);
    // The restart marker is not an index.
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0xFFFF, 2, 1, 3]), gl.STATIC_DRAW);
    gl.drawElements(gl.TRIANGLE_STRIP, 7, gl.UNSIGNED_SHORT, 0);
    assertEqual(gl.getError(), gl.NO_ERROR, 'primitive restart');
    // It works in each draw that has a marker, whatever was drawn before: the
    // marker keeps the two halves of this strip of lines apart.
    for (const [type, List, marker] of [[gl.UNSIGNED_SHORT, Uint16Array, 0xFFFF], [gl.UNSIGNED_INT, Uint32Array, 0xFFFFFFFF],
                                        [gl.UNSIGNED_BYTE, Uint8Array, 0xFF]]) {
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new List([0, 1, 2, 1, 3]), gl.STATIC_DRAW);
        gl.drawElements(gl.TRIANGLES, 3, type, 0);
        black();
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new List([0, 1, marker, 2, 1, 3]), gl.STATIC_DRAW);
        gl.drawElements(gl.TRIANGLE_STRIP, 3, type, 0);
        assertEqual(pixel(), [0, 0, 0, 255], 'two vertices and a marker are no triangle');
        gl.drawElements(gl.TRIANGLE_STRIP, 6, type, 0);
        assertEqual(gl.getError(), gl.NO_ERROR, 'a marker after a draw without one');
    }
    // An index buffer cannot be reused for vertices.
    gl.bindBuffer(gl.ARRAY_BUFFER, indices);
    expectError(gl.INVALID_OPERATION, 'index buffer as a vertex buffer');
    gl.bindVertexArray(null);
    gl.deleteVertexArray(vao);
});

test('instanced attributes are checked against the instance count', () => {
    const instanced = build(`#version 300 es
layout(location = 0) in vec2 a_pos;
layout(location = 1) in float a_shift;
void main() { gl_Position = vec4(a_pos.x + a_shift, a_pos.y, 0.0, 1.0); }`, FS);
    gl.useProgram(instanced);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vertices = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const shifts = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, shifts);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 2);
    assertEqual(gl.getError(), gl.NO_ERROR, 'two instances, two values');
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 3);
    expectError(gl.INVALID_OPERATION, 'three instances, two values');
    gl.vertexAttribDivisor(1, 2);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 4);
    assertEqual(gl.getError(), gl.NO_ERROR, 'one value for every two instances');
    // An attribute the program does not read is not checked for its range...
    gl.useProgram(p);
    gl.vertexAttribDivisor(1, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(gl.getError(), gl.NO_ERROR, 'unused attribute');
    gl.bindVertexArray(null);
    gl.deleteVertexArray(vao);
});

test('a uniform block needs a buffer that is large enough', () => {
    const blocks = build(VS, `#version 300 es
precision mediump float;
layout(std140) uniform Colors { vec4 u_a; vec4 u_b; };
out vec4 color;
void main() { color = u_a + u_b; }`);
    gl.useProgram(blocks);
    gl.uniformBlockBinding(blocks, gl.getUniformBlockIndex(blocks, 'Colors'), 1);
    const vertices = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'no buffer at the binding');
    const ubo = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
    gl.bufferData(gl.UNIFORM_BUFFER, 16, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, ubo);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, '16 bytes for a block of 32');
    const alignment = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT);
    gl.bufferData(gl.UNIFORM_BUFFER, alignment + 32, gl.DYNAMIC_DRAW);
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, ubo, alignment, 16);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'a range of 16 bytes');
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, ubo, alignment, 64);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(gl.getError(), gl.NO_ERROR, 'a range that ends after the buffer counts up to the buffer\'s end');
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 1, ubo, alignment + 1, 32);
    expectError(gl.INVALID_VALUE, 'an offset that is not aligned');
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, ubo);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the whole buffer is enough');
    gl.bufferData(gl.UNIFORM_BUFFER, 64, 0x1234);
    expectError(gl.INVALID_ENUM, 'a usage the driver refuses');
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    expectError(gl.INVALID_OPERATION, 'after a refused bufferData the buffer counts as empty');
    gl.uniformBlockBinding(blocks, 7, 0);
    expectError(gl.INVALID_VALUE, 'a block the program does not have');
    gl.disableVertexAttribArray(0);
    gl.deleteBuffer(vertices); gl.deleteBuffer(ubo);
});

test('arrays that are too small for an upload or a read-back are refused', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(63));
    expectError(gl.INVALID_OPERATION, '63 bytes for 4 x 4 RGBA');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(70), 8);
    expectError(gl.INVALID_OPERATION, 'srcOffset leaves too little');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2 ** 30, 2 ** 30, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
    expectError(gl.INVALID_OPERATION, 'a size whose product overflows 32 bits');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, -1, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
    expectError(gl.INVALID_VALUE, 'negative width');
    // Rows are padded to UNPACK_ALIGNMENT: 3 x 2 RGB needs 12 + 9 bytes.
    const rgb = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, rgb);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 3, 2, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(20));
    expectError(gl.INVALID_OPERATION, 'row padding');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 3, 2, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(21));
    assertEqual(gl.getError(), gl.NO_ERROR, '21 bytes');
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, 3, 2, 0, gl.RGB, gl.UNSIGNED_BYTE, new Uint8Array(18));
    assertEqual(gl.getError(), gl.NO_ERROR, '18 bytes without padding');
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 8);
    expectError(gl.INVALID_OPERATION, 'UNPACK_ROW_LENGTH is not supported');
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 3);
    expectError(gl.INVALID_VALUE, 'alignment 3');

    gl.readPixels(0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(60));
    expectError(gl.INVALID_OPERATION, 'readPixels into 60 bytes');
    const guard = new Uint8Array(68).fill(7);
    gl.readPixels(0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, guard, 4);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(Array.from(guard.subarray(0, 4)), [7, 7, 7, 7], 'dstOffset is respected');
    gl.deleteTexture(texture); gl.deleteTexture(rgb);
});

test('buffer updates stay inside the buffer and the array', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, 16, gl.DYNAMIC_DRAW);
    assertEqual(gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE), 16);
    gl.bufferSubData(gl.ARRAY_BUFFER, 8, new Uint8Array(9));
    expectError(gl.INVALID_VALUE, 'nine bytes at offset 8 of 16');
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(4), 2, 3);
    expectError(gl.INVALID_VALUE, 'three elements from index 2 of four');
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array([1, 2, 3, 4]), 2, 2);
    assertEqual(gl.getError(), gl.NO_ERROR);
    const out = new Float32Array(4);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, out);
    assertEqual(Array.from(out), [3, 4, 0, 0], 'srcOffset counts elements; a new buffer holds zeros');
    gl.getBufferSubData(gl.ARRAY_BUFFER, 8, out);
    expectError(gl.INVALID_VALUE, 'sixteen bytes from offset 8 of 16');
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bufferData(gl.ARRAY_BUFFER, 16, gl.STATIC_DRAW);
    expectError(gl.INVALID_OPERATION, 'no buffer bound');
    gl.deleteBuffer(buffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    expectError(gl.INVALID_OPERATION, 'a deleted buffer');
});

test('uniforms are set only on the program they belong to', () => {
    const other = build(VS, `#version 300 es
precision mediump float;
uniform vec4 u_color;
uniform mat4 u_matrix;
out vec4 color;
void main() { color = u_matrix * u_color; }`);
    const location = gl.getUniformLocation(other, 'u_color'), matrix = gl.getUniformLocation(other, 'u_matrix');
    gl.useProgram(p);
    gl.uniform4f(location, 1, 1, 1, 1);
    expectError(gl.INVALID_OPERATION, 'a location of another program');
    gl.useProgram(other);
    gl.uniform4fv(location, [1, 2, 3]);
    expectError(gl.INVALID_VALUE, 'three values for a vec4');
    gl.uniformMatrix4fv(matrix, false, new Float32Array(15));
    expectError(gl.INVALID_VALUE, 'fifteen values for a mat4');
    gl.uniformMatrix4fv(matrix, false, new Float32Array(20), 4);
    assertEqual(gl.getError(), gl.NO_ERROR, 'srcOffset');
    gl.uniformMatrix4fv(matrix, false, new Float32Array(20), 8);
    expectError(gl.INVALID_VALUE, 'srcOffset leaves twelve values');
    gl.linkProgram(other);
    gl.uniform4f(location, 1, 1, 1, 1);
    expectError(gl.INVALID_OPERATION, 'a location from before the program was linked again');
});


test('deleting an object a second time does nothing', () => {
    // WebGL: "If the object has already been marked for deletion, the call
    // has no effect."  Mapbox GL JS deletes its buffers twice when a program
    // did not link.
    const objects = [
        ['Buffer', gl.createBuffer()], ['Texture', gl.createTexture()], ['Framebuffer', gl.createFramebuffer()],
        ['Renderbuffer', gl.createRenderbuffer()], ['VertexArray', gl.createVertexArray()], ['Sampler', gl.createSampler()],
        ['Query', gl.createQuery()], ['TransformFeedback', gl.createTransformFeedback()],
        ['Shader', gl.createShader(gl.VERTEX_SHADER)], ['Program', gl.createProgram()],
        ['Sync', gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)],
    ];
    assertEqual(gl.getError(), gl.NO_ERROR);
    for (const [kind, object] of objects) {
        gl['delete' + kind](object);
        assertEqual(gl.getError(), gl.NO_ERROR, 'delete' + kind);
        gl['delete' + kind](object);
        assertEqual(gl.getError(), gl.NO_ERROR, 'delete' + kind + ' a second time');
    }
    // Using a deleted object is still an error.
    gl.bindBuffer(gl.ARRAY_BUFFER, objects[0][1]);
    expectError(gl.INVALID_OPERATION, 'binding a deleted buffer');
});
