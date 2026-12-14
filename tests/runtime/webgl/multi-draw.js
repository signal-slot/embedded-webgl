// WEBGL_multi_draw: several draws in one call, and gl_DrawID, the number of
// the draw, in the vertex shader.  The runtime does both itself; OpenGL ES
// has no gl_DrawID.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 16;
canvas.height = 16;
const gl = canvas.getContext('webgl2');

const expectError = (code, message) => {
    assertEqual(gl.getError(), code, message);
    assertEqual(gl.getError(), gl.NO_ERROR, `${message}: the error is reported once`);
};
const noError = (message) => assertEqual(gl.getError(), gl.NO_ERROR, message || 'getError');
const throwsTypeError = (fn, message) => {
    let thrown = null;
    try { fn(); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `${message}: a TypeError is expected, got ${thrown}`);
};
const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
};
const build = (vertex, fragment) => {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = compile(type, source);
        assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
        gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    return p;
};
// The colours at the middles of the four quarters of the canvas: bottom left, bottom right, top left, top right.
const quarters = () => [[4, 4], [12, 4], [4, 12], [12, 12]].map(([x, y]) => {
    const p = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
    return Array.from(p).join();
});
const clear = () => { gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT); };
const NONE = '0,0,0,255', RED = '255,0,0,255', GREEN = '0,255,0,255', BLUE = '0,0,255,255', WHITE = '255,255,255,255';

// Draw number n is coloured COLORS[n].  With u_place, it is also moved to
// quarter n; without, the vertices say where it is.  a_shift moves an instance.
const VS = `#version 300 es
#extension GL_ANGLE_multi_draw : require
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_shift;
uniform bool u_place;
out vec3 v_color;
const vec3 COLORS[4] = vec3[4](vec3(1.0, 0.0, 0.0), vec3(0.0, 1.0, 0.0), vec3(0.0, 0.0, 1.0), vec3(1.0));
void main() {
    v_color = COLORS[gl_DrawID % 4];
    vec2 corner = vec2(float(gl_DrawID % 2), float(gl_DrawID / 2)) - 1.0;
    gl_Position = vec4(u_place ? a_pos * 0.5 + 0.5 + corner : a_pos + a_shift, 0.0, 1.0);
}`;
const FS = `#version 300 es
precision mediump float;
in vec3 v_color;
out vec4 color;
void main() { color = vec4(v_color, 1.0); }`;

// The quad of each quarter, four vertices each (a triangle strip), and
// before them the quad over the whole canvas.
const quad = (x, y, size) => [x, y, x + size, y, x, y + size, x + size, y + size];
const vertices = new Float32Array([...quad(-1, -1, 2), ...quad(-1, -1, 1), ...quad(0, -1, 1), ...quad(-1, 0, 1), ...quad(0, 0, 1)]);
// Two triangles for each of the five quads.
const indices = new Uint16Array([0, 4, 8, 12, 16].flatMap((v) => [v, v + 1, v + 2, v + 2, v + 1, v + 3]));
let ext, program, vertexBuffer, indexBuffer;

test('a shader cannot use the extension before it is enabled', () => {
    assert(gl.getSupportedExtensions().includes('WEBGL_multi_draw'), 'the extension is offered');
    const shader = compile(gl.VERTEX_SHADER, VS);
    assertEqual(gl.getShaderParameter(shader, gl.COMPILE_STATUS), false, 'the directive is refused');
    gl.deleteShader(shader);
    noError();
});

test('getExtension gives the four functions, and shaders gl_DrawID', () => {
    ext = gl.getExtension('WEBGL_multi_draw');
    for (const name of ['multiDrawArraysWEBGL', 'multiDrawElementsWEBGL', 'multiDrawArraysInstancedWEBGL', 'multiDrawElementsInstancedWEBGL']) {
        assertEqual(typeof ext[name], 'function', name);
    }
    program = build(VS, FS);
    // The page sees its own source and its own uniforms only.
    const shader = compile(gl.VERTEX_SHADER, VS);
    assertEqual(gl.getShaderSource(shader), VS, 'getShaderSource');
    const names = [];
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) names.push(gl.getActiveUniform(program, i).name);
    assertEqual(names, ['u_place'], 'the active uniforms');
    assertEqual(gl.getActiveUniform(program, 1), null, 'no second active uniform');
    expectError(gl.INVALID_VALUE, 'getActiveUniform beyond the count');
    assertEqual(gl.getUniformLocation(program, 'webgl_DrawID'), null, 'a name of WebGL itself has no location');
    noError();

    vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.useProgram(program);
});

test('the forms of the directive and of the shader', () => {
    const ok = (source, message, type = gl.VERTEX_SHADER) => {
        const shader = compile(type, source);
        assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), `${message}: ${gl.getShaderInfoLog(shader)}`);
        return shader;
    };
    const fails = (source, message) => assertEqual(gl.getShaderParameter(compile(gl.VERTEX_SHADER, source), gl.COMPILE_STATUS), false, message);
    const main = 'void main() { gl_Position = vec4(float(gl_DrawID)); }';
    ok(`#version 300 es\n#extension GL_ANGLE_multi_draw : enable\n${main}`, 'enable');
    ok(`#version 300 es\n  #  extension   GL_ANGLE_multi_draw:require // why\n${main}`, 'spaces and a comment');
    ok(`/* a licence\n * of several lines */\n// and a line\n#version 300 es\n#extension GL_ANGLE_multi_draw : require\n${main}`, 'comments before #version');
    ok(`#version 300 es\n/* #extension GL_ANGLE_multi_draw : disable\n */ #extension GL_ANGLE_multi_draw : require /* and\n more */\n${main}`, 'comments around the directive');
    ok(`#version 300 es\n#if 1\n#extension GL_ANGLE_multi_draw : require\n#endif\n${main}`, 'inside #if');
    ok(`#extension GL_ANGLE_multi_draw : require\nattribute vec2 a;\n${main}`, 'GLSL ES 1.00');
    // The name is a macro with the value 1, with or without the directive.
    ok(`#version 300 es\n#if GL_ANGLE_multi_draw != 1\n#error not defined\n#endif\nvoid main() { gl_Position = vec4(0.0); }`, 'the macro');
    ok(`#version 300 es\n#ifndef GL_ANGLE_multi_draw\n#error not defined\n#endif\nprecision mediump float;\nout vec4 c;\nvoid main() { c = vec4(0.0); }`,
        'the macro in a fragment shader', gl.FRAGMENT_SHADER);
    ok(`#version 300 es\n#extension GL_ANGLE_multi_draw : require\nprecision mediump float;\nout vec4 c;\nvoid main() { c = vec4(0.0); }`,
        'the directive in a fragment shader', gl.FRAGMENT_SHADER);
    // Without the directive, or with it turned off, there is no gl_DrawID.
    fails(`#version 300 es\n${main}`, 'no directive');
    fails(`#version 300 es\n#extension GL_ANGLE_multi_draw : disable\n${main}`, 'disable');
    // A message of the compiler names the line of the page's source.
    const lineOf = (source) => /\b0:(\d+)/.exec(gl.getShaderInfoLog(compile(gl.VERTEX_SHADER, source)))?.[1];
    const broken = (directive) => `#version 300 es\n${directive}\nuniform float u;\n\nvoid main() {\n  gl_Position = vec4(u, missing, 0.0, 1.0);\n}`;
    const plain = lineOf(broken(''));
    if (plain === undefined) console.log('skipped: the log of this compiler names no line');
    else assertEqual(lineOf(broken('#extension GL_ANGLE_multi_draw : require')), plain, 'the line of an error');
    noError();
});

test('multiDrawArraysWEBGL draws every draw with its number', () => {
    gl.uniform1i(gl.getUniformLocation(program, 'u_place'), 1);
    clear();
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, [0, 0, 0, 0], 0, [4, 4, 4, 4], 0, 4);
    noError();
    assertEqual(quarters(), [RED, GREEN, BLUE, WHITE], 'four draws of the same vertices, placed by gl_DrawID');
    // The quads of the quarters, by their first vertex; offsets into typed arrays.
    gl.uniform1i(gl.getUniformLocation(program, 'u_place'), 0);
    clear();
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, new Int32Array([99, 99, 16, 12, 8, 4]), 2, new Int32Array([9, 4, 4, 4, 4]), 1, 4);
    noError();
    assertEqual(quarters(), [WHITE, BLUE, GREEN, RED], 'the quads in reverse order');
    // A draw without vertices draws nothing and still counts.
    clear();
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, [4, 8, 12, 16], 0, [4, 0, 4, 4], 0, 3);
    noError();
    assertEqual(quarters(), [RED, NONE, BLUE, NONE], 'three draws, the second one empty');
    // In a single draw gl_DrawID is 0 again.
    clear();
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(quarters(), [RED, RED, RED, RED], 'drawArrays after a multi-draw');
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, [], 0, [], 0, 0);
    noError('no draws');
});

test('multiDrawElementsWEBGL draws every draw with its number', () => {
    clear();
    // Six indices per quad; the offsets are in bytes.
    ext.multiDrawElementsWEBGL(gl.TRIANGLES, [6, 6, 6, 6], 0, gl.UNSIGNED_SHORT, [12, 24, 36, 48], 0, 4);
    noError();
    assertEqual(quarters(), [RED, GREEN, BLUE, WHITE], 'four quads');
    clear();
    ext.multiDrawElementsWEBGL(gl.TRIANGLES, new Int32Array([9, 6, 6]), 1, gl.UNSIGNED_SHORT, new Int32Array([0, 0, 0, 48, 24]), 3, 2);
    noError();
    assertEqual(quarters(), [NONE, GREEN, NONE, RED], 'two draws from offsets into the lists');
    clear();
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    assertEqual(quarters(), [RED, RED, RED, RED], 'drawElements after a multi-draw');
});

test('the instanced functions draw the instances of every draw', () => {
    // Two instances: the quad of the bottom left quarter as it is, and moved up.
    const shifts = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, shifts);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 0, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    clear();
    // Draw 0: the left quad, two instances.  Draw 1: the right quad, one instance.
    ext.multiDrawArraysInstancedWEBGL(gl.TRIANGLE_STRIP, [4, 8], 0, [4, 4], 0, [2, 1], 0, 2);
    noError('multiDrawArraysInstancedWEBGL');
    assertEqual(quarters(), [RED, GREEN, RED, NONE], 'multiDrawArraysInstancedWEBGL');
    clear();
    ext.multiDrawElementsInstancedWEBGL(gl.TRIANGLES, [6, 6], 0, gl.UNSIGNED_SHORT, [24, 12], 0, [0, 2], 0, 2);
    noError('multiDrawElementsInstancedWEBGL');
    assertEqual(quarters(), [GREEN, NONE, GREEN, NONE], 'multiDrawElementsInstancedWEBGL: no instance of draw 0, two of draw 1');

    // Three instances need three shifts.
    ext.multiDrawArraysInstancedWEBGL(gl.TRIANGLE_STRIP, [4, 8], 0, [4, 4], 0, [1, 3], 0, 2);
    expectError(gl.INVALID_OPERATION, 'more instances than the buffer has');
    ext.multiDrawElementsInstancedWEBGL(gl.TRIANGLES, [6, 6], 0, gl.UNSIGNED_SHORT, [24, 12], 0, [3, 1], 0, 2);
    expectError(gl.INVALID_OPERATION, 'more instances than the buffer has, with indices');
    ext.multiDrawArraysInstancedWEBGL(gl.TRIANGLE_STRIP, [4, 8], 0, [4, 4], 0, [1, -1], 0, 2);
    expectError(gl.INVALID_VALUE, 'a negative instance count');
    ext.multiDrawArraysInstancedWEBGL(gl.TRIANGLE_STRIP, [4, 8], 0, [4, 4], 0, [1], 0, 2);
    expectError(gl.INVALID_OPERATION, 'a list of instance counts that is too short');
    assertEqual(quarters(), [GREEN, NONE, GREEN, NONE], 'the refused calls drew nothing');
    gl.disableVertexAttribArray(1);
    gl.vertexAttribDivisor(1, 0);
    gl.deleteBuffer(shifts);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
});

test('a multi-draw with one bad draw draws nothing', () => {
    clear();
    const A = (firsts, counts, draws = firsts.length) => ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, firsts, 0, counts, 0, draws);
    const E = (counts, offsets, type = gl.UNSIGNED_SHORT, draws = counts.length) => ext.multiDrawElementsWEBGL(gl.TRIANGLES, counts, 0, type, offsets, 0, draws);
    A([4, 8, 17], [4, 4, 4]);
    expectError(gl.INVALID_OPERATION, 'the last draw reads beyond the vertex buffer');
    A([4, -1], [4, 4]);
    expectError(gl.INVALID_VALUE, 'a negative first');
    A([4, 8], [4, -4]);
    expectError(gl.INVALID_VALUE, 'a negative count');
    A([4, 8], [4, 4], -1);
    expectError(gl.INVALID_VALUE, 'a negative number of draws');
    A([4, 8], [4, 4], 3);
    expectError(gl.INVALID_OPERATION, 'more draws than the lists have');
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, [4, 8], 1, [4, 4], 0, 2);
    expectError(gl.INVALID_OPERATION, 'an offset into a list that leaves too few');
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, [4, 8], 3, [4, 4], 0, 0);
    expectError(gl.INVALID_OPERATION, 'an offset beyond a list');
    A([4, 8], [4, 2 ** 31 - 1]);
    expectError(gl.INVALID_OPERATION, 'a huge count');
    throwsTypeError(() => ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, 4, 0, [4], 0, 1), 'a number instead of a list');

    E([6, 6], [48, 56]);
    expectError(gl.INVALID_OPERATION, 'indices beyond the index buffer');
    E([6, 6], [12, 13]);
    expectError(gl.INVALID_OPERATION, 'an offset that is not a multiple of the index size');
    E([6, 6], [12, -2]);
    expectError(gl.INVALID_VALUE, 'a negative offset');
    E([6, -6], [12, 24]);
    expectError(gl.INVALID_VALUE, 'a negative count');
    E([6, 6], [12, 24], gl.FLOAT);
    expectError(gl.INVALID_ENUM, 'an index type that is none');
    E([6, 6], [12, 24], gl.UNSIGNED_SHORT, 3);
    expectError(gl.INVALID_OPERATION, 'more draws than the lists have');
    // An index beyond the vertices, in the second draw only.
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 58, new Uint16Array([20]));
    E([6, 6], [12, 48]);
    expectError(gl.INVALID_OPERATION, 'an index beyond the vertex buffer');
    gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, 58, new Uint16Array([19]));
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    E([6], [12]);
    expectError(gl.INVALID_OPERATION, 'no index buffer');
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.useProgram(null);
    A([4], [4]);
    expectError(gl.INVALID_OPERATION, 'no program');
    gl.useProgram(program);
    assertEqual(quarters(), [NONE, NONE, NONE, NONE], 'nothing was drawn');
    E([6, 6], [12, 48]);
    noError('the valid call');
    assertEqual(quarters(), [RED, NONE, NONE, GREEN], 'the valid call draws');
});

test('a program without gl_DrawID is drawn too', () => {
    const p = build(`#version 300 es
layout(location = 0) in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`, `#version 300 es
precision mediump float;
out vec4 color;
void main() { color = vec4(1.0); }`);
    gl.useProgram(p);
    clear();
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, [4, 16], 0, [4, 4], 0, 2);
    noError();
    assertEqual(quarters(), [WHITE, NONE, NONE, WHITE]);
    gl.useProgram(program);
});

test('many draws', () => {
    // 4096 draws of the four quads in turn: quad k is drawn last by a draw whose number is k modulo 4.
    const count = 4096, firsts = new Int32Array(count), counts = new Int32Array(count).fill(4);
    for (let i = 0; i < count; i++) firsts[i] = 4 + 4 * (i % 4);
    clear();
    ext.multiDrawArraysWEBGL(gl.TRIANGLE_STRIP, firsts, 0, counts, 0, count);
    noError();
    assertEqual(quarters(), [RED, GREEN, BLUE, WHITE]);
});
