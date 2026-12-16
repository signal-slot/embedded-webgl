// WebGL 2 calls that ask a program what it holds (uniform blocks, uniforms,
// shaders), the is* calls, the matrices that are not square and the integer
// attribute values from a list: each gives what OpenGL ES gives and refuses
// bad arguments with the error WebGL names.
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
const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
    return shader;
};
const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
layout(std140) uniform Frame { mat4 u_matrix; vec4 u_tint; };
uniform mat2x3 u_skew;
void main() { gl_Position = u_matrix * vec4(a_pos + u_skew[0].xy, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float;
layout(std140) uniform Paint { vec4 u_colors[4]; };
uniform vec4 u_tint2;
layout(location = 0) out vec4 o_color;
void main() { o_color = u_colors[1] + u_tint2; }`;
const vs = compile(gl.VERTEX_SHADER, VS), fs = compile(gl.FRAGMENT_SHADER, FS);
const program = gl.createProgram();
gl.attachShader(program, vs);
gl.attachShader(program, fs);
gl.linkProgram(program);
assert(gl.getProgramParameter(program, gl.LINK_STATUS), gl.getProgramInfoLog(program));

test('uniform blocks: names and parameters', () => {
    assertEqual(gl.getProgramParameter(program, gl.ACTIVE_UNIFORM_BLOCKS), 2);
    const names = [0, 1].map((i) => gl.getActiveUniformBlockName(program, i)).sort();
    assertEqual(names.join(' '), 'Frame Paint');
    const frame = gl.getUniformBlockIndex(program, 'Frame'), paint = gl.getUniformBlockIndex(program, 'Paint');
    assertEqual(gl.getActiveUniformBlockName(program, frame), 'Frame');
    assertEqual(gl.getActiveUniformBlockParameter(program, frame, gl.UNIFORM_BLOCK_DATA_SIZE), 80, 'a mat4 and a vec4, std140');
    assertEqual(gl.getActiveUniformBlockParameter(program, paint, gl.UNIFORM_BLOCK_DATA_SIZE), 64, 'vec4[4], std140');
    assertEqual(gl.getActiveUniformBlockParameter(program, frame, gl.UNIFORM_BLOCK_ACTIVE_UNIFORMS), 2);
    assertEqual(gl.getActiveUniformBlockParameter(program, frame, gl.UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER), true);
    assertEqual(gl.getActiveUniformBlockParameter(program, frame, gl.UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER), false);
    gl.uniformBlockBinding(program, paint, 3);
    assertEqual(gl.getActiveUniformBlockParameter(program, paint, gl.UNIFORM_BLOCK_BINDING), 3);
    const indices = gl.getActiveUniformBlockParameter(program, frame, gl.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES);
    assert(indices instanceof Uint32Array, `a Uint32Array, got ${indices}`);
    const members = Array.from(indices, (i) => gl.getActiveUniform(program, i).name).sort();
    assertEqual(members.join(' '), 'u_matrix u_tint');
    assertEqual(gl.getError(), gl.NO_ERROR);

    assertEqual(gl.getActiveUniformBlockName(program, 2), null, 'an index past the blocks');
    expectError(gl.INVALID_VALUE, 'an index past the blocks');
    assertEqual(gl.getActiveUniformBlockParameter(program, frame, gl.LINK_STATUS), null, 'an unknown parameter');
    expectError(gl.INVALID_ENUM, 'an unknown parameter');
    throwsTypeError(() => gl.getActiveUniformBlockName(null, 0), 'null program');
});

test('getUniformIndices and getActiveUniforms', () => {
    const [matrix, missing, colors, skew] = gl.getUniformIndices(program, ['u_matrix', 'u_none', 'u_colors[0]', 'u_skew']);
    assertEqual(missing, gl.INVALID_INDEX, 'a name the program does not have');
    assertEqual(gl.getActiveUniform(program, matrix).name, 'u_matrix');
    assertEqual(gl.getActiveUniform(program, colors).name, 'u_colors[0]');
    const all = [matrix, colors, skew];
    assertEqual(gl.getActiveUniforms(program, all, gl.UNIFORM_TYPE).join(), [gl.FLOAT_MAT4, gl.FLOAT_VEC4, gl.FLOAT_MAT2x3].join());
    assertEqual(gl.getActiveUniforms(program, all, gl.UNIFORM_SIZE).join(), '1,4,1');
    const frame = gl.getUniformBlockIndex(program, 'Frame'), paint = gl.getUniformBlockIndex(program, 'Paint');
    assertEqual(gl.getActiveUniforms(program, all, gl.UNIFORM_BLOCK_INDEX).join(), [frame, paint, -1].join());
    assertEqual(gl.getActiveUniforms(program, [matrix, colors], gl.UNIFORM_OFFSET).join(), '0,0');
    assertEqual(gl.getActiveUniforms(program, [colors], gl.UNIFORM_ARRAY_STRIDE).join(), '16');
    assertEqual(gl.getActiveUniforms(program, [matrix], gl.UNIFORM_MATRIX_STRIDE).join(), '16');
    assertEqual(gl.getActiveUniforms(program, [matrix], gl.UNIFORM_IS_ROW_MAJOR)[0], false);
    assertEqual(gl.getActiveUniforms(program, [], gl.UNIFORM_TYPE).length, 0);
    assertEqual(gl.getError(), gl.NO_ERROR);

    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    assertEqual(gl.getActiveUniforms(program, [count], gl.UNIFORM_TYPE), null, 'an index past the uniforms');
    expectError(gl.INVALID_VALUE, 'an index past the uniforms');
    assertEqual(gl.getActiveUniforms(program, [matrix], gl.LINK_STATUS), null, 'an unknown parameter');
    expectError(gl.INVALID_ENUM, 'an unknown parameter');
    throwsTypeError(() => gl.getUniformIndices(program, 'u_matrix'), 'a string, not an array');
});

test('getAttachedShaders, getFragDataLocation and validateProgram', () => {
    const shaders = gl.getAttachedShaders(program);
    assertEqual(shaders.length, 2);
    assert(shaders.includes(vs) && shaders.includes(fs), 'the page\'s own shader objects');
    assertEqual(gl.getFragDataLocation(program, 'o_color'), 0);
    assertEqual(gl.getFragDataLocation(program, 'o_none'), -1);
    gl.validateProgram(program);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(typeof gl.getProgramParameter(program, gl.VALIDATE_STATUS), 'boolean');
    throwsTypeError(() => gl.getAttachedShaders(null), 'null program');
});

test('is* calls', () => {
    const buffer = gl.createBuffer();
    assertEqual(gl.isBuffer(buffer), false, 'a buffer is one only once it was bound');
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    assertEqual(gl.isBuffer(buffer), true);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.deleteBuffer(buffer);
    assertEqual(gl.isBuffer(buffer), false, 'a deleted buffer');
    assertEqual(gl.isBuffer(null), false, 'null');

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    assertEqual(gl.isTexture(texture), true);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    assertEqual(gl.isFramebuffer(framebuffer), true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const renderbuffer = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
    assertEqual(gl.isRenderbuffer(renderbuffer), true);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    assertEqual(gl.isVertexArray(vertexArray), true);
    gl.bindVertexArray(null);
    assertEqual(gl.isProgram(program), true);
    assertEqual(gl.isShader(vs), true);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    assertEqual(gl.isSync(sync), true);
    gl.deleteSync(sync);
    assertEqual(gl.isSync(sync), false, 'a deleted sync');
    const shader = gl.createShader(gl.VERTEX_SHADER);
    gl.deleteShader(shader);
    assertEqual(gl.isShader(shader), false, 'a deleted shader');
    assertEqual(gl.getError(), gl.NO_ERROR, 'is* raises no error');
    throwsTypeError(() => gl.isBuffer(texture), 'a texture given to isBuffer');
});

test('matrices that are not square, and integer attribute values from a list', () => {
    gl.useProgram(program);
    const skew = gl.getUniformLocation(program, 'u_skew');
    gl.uniformMatrix2x3fv(skew, false, [1, 2, 3, 4, 5, 6]);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.uniformMatrix2x3fv(skew, false, [1, 2, 3, 4]);
    expectError(gl.INVALID_VALUE, 'four values for a 2x3 matrix');
    gl.uniformMatrix2x3fv(skew, false, new Float32Array(12), 6, 6);
    assertEqual(gl.getError(), gl.NO_ERROR, 'srcOffset and srcLength');
    for (const name of ['uniformMatrix2x4fv', 'uniformMatrix3x2fv', 'uniformMatrix3x4fv', 'uniformMatrix4x2fv', 'uniformMatrix4x3fv'])
        assertEqual(typeof gl[name], 'function', name);
    gl.useProgram(null);

    gl.vertexAttribI4iv(1, [1, -2, 3, -4]);
    gl.vertexAttribI4uiv(1, new Uint32Array([1, 2, 3, 4]));
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.vertexAttribI4iv(1, [1, 2, 3]);
    expectError(gl.INVALID_VALUE, 'three values');
    gl.vertexAttribI4uiv(gl.getParameter(gl.MAX_VERTEX_ATTRIBS), [1, 2, 3, 4]);
    expectError(gl.INVALID_VALUE, 'an index past the attributes');
});
