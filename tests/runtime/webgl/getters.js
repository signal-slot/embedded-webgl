// WebGL 2 getters: each returns the value of the type WebGL names for it
// (a number, a boolean, a typed array or the page's own object) and refuses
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
const same = (actual, expected, message) => {
    assert(actual && actual.constructor === expected.constructor, `${message}: a ${expected.constructor.name} is expected, got ${actual}`);
    assertEqual(Array.from(actual).join(), Array.from(expected).join(), message);
};
const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
    return shader;
};

test('getTexParameter', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 3, gl.RGBA8, 8, 8);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, 2.5);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER), gl.NEAREST);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER), gl.LINEAR, 'the default');
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S), gl.CLAMP_TO_EDGE);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD), 2.5);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_IMMUTABLE_FORMAT), true);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_IMMUTABLE_LEVELS), 3);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_WIDTH), null, 'not a parameter of WebGL 2');
    expectError(gl.INVALID_ENUM, 'not a parameter of WebGL 2');
    gl.bindTexture(gl.TEXTURE_2D, null);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER), null, 'no texture bound');
    expectError(gl.INVALID_OPERATION, 'no texture bound');
});

test('getRenderbufferParameter and getInternalformatParameter', () => {
    const renderbuffer = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 4, 2);
    assertEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH), 4);
    assertEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_HEIGHT), 2);
    assertEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_INTERNAL_FORMAT), gl.RGBA8);
    assertEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_RED_SIZE), 8);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    assertEqual(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH), null, 'none bound');
    expectError(gl.INVALID_OPERATION, 'none bound');

    const samples = gl.getInternalformatParameter(gl.RENDERBUFFER, gl.RGBA8, gl.SAMPLES);
    assert(samples instanceof Int32Array, `an Int32Array, got ${samples}`);
    for (let i = 1; i < samples.length; i++)
        assert(samples[i] < samples[i - 1], 'from the most samples down');
    assertEqual(gl.getInternalformatParameter(gl.TEXTURE_2D, gl.RGBA8, gl.SAMPLES), null, 'a texture target');
    expectError(gl.INVALID_ENUM, 'a texture target');
});

test('getFramebufferAttachmentParameter', () => {
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 2, gl.RGBA8, 4, 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 1);
    const depth = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 2, 2);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
    const get = (attachment, name) => gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, attachment, name);
    assertEqual(get(gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), gl.TEXTURE);
    assertEqual(get(gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), texture, 'the page\'s texture object');
    assertEqual(get(gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL), 1);
    assertEqual(get(gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_RED_SIZE), 8);
    assertEqual(get(gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE), gl.UNSIGNED_NORMALIZED);
    assertEqual(get(gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), gl.RENDERBUFFER);
    assertEqual(get(gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), depth);
    assertEqual(get(gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE), 16);
    assertEqual(get(gl.COLOR_ATTACHMENT1, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), gl.NONE, 'nothing attached');
    assertEqual(get(gl.COLOR_ATTACHMENT1, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), null, 'nothing attached');
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(get(gl.COLOR_ATTACHMENT1, gl.FRAMEBUFFER_ATTACHMENT_RED_SIZE), null, 'a size of nothing');
    expectError(gl.INVALID_OPERATION, 'a size of nothing');
    get(gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL);
    expectError(gl.INVALID_ENUM, 'a texture parameter of a renderbuffer');
    get(gl.BACK, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE);
    expectError(gl.INVALID_ENUM, 'BACK of a framebuffer object');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    assertEqual(get(gl.BACK, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), gl.FRAMEBUFFER_DEFAULT, 'the drawing buffer');
    assertEqual(get(gl.BACK, gl.FRAMEBUFFER_ATTACHMENT_RED_SIZE), 8);
    assertEqual(gl.getError(), gl.NO_ERROR);
    get(gl.BACK, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME);
    expectError(gl.INVALID_ENUM, 'the object of the drawing buffer');
    get(gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE);
    expectError(gl.INVALID_ENUM, 'COLOR_ATTACHMENT0 of the drawing buffer');
});

test('getVertexAttrib and getVertexAttribOffset', () => {
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, 64, gl.STATIC_DRAW);
    gl.vertexAttribPointer(1, 3, gl.SHORT, true, 12, 4);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribDivisor(1, 2);
    gl.vertexAttribIPointer(2, 2, gl.UNSIGNED_BYTE, 0, 8);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), buffer);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_ENABLED), true);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_SIZE), 3);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_TYPE), gl.SHORT);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), true);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_STRIDE), 12);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_DIVISOR), 2);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_INTEGER), false);
    assertEqual(gl.getVertexAttrib(2, gl.VERTEX_ATTRIB_ARRAY_INTEGER), true);
    assertEqual(gl.getVertexAttrib(2, gl.VERTEX_ATTRIB_ARRAY_ENABLED), false);
    assertEqual(gl.getVertexAttribOffset(1, gl.VERTEX_ATTRIB_ARRAY_POINTER), 4);
    assertEqual(gl.getVertexAttribOffset(2, gl.VERTEX_ATTRIB_ARRAY_POINTER), 8);
    gl.bindVertexArray(null);
    assertEqual(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), null, 'the default vertex array');

    same(gl.getVertexAttrib(3, gl.CURRENT_VERTEX_ATTRIB), new Float32Array([0, 0, 0, 1]), 'the initial value');
    gl.vertexAttrib2f(3, 0.5, -2);
    same(gl.getVertexAttrib(3, gl.CURRENT_VERTEX_ATTRIB), new Float32Array([0.5, -2, 0, 1]), 'vertexAttrib2f');
    gl.vertexAttribI4i(3, -1, 2, -3, 4);
    same(gl.getVertexAttrib(3, gl.CURRENT_VERTEX_ATTRIB), new Int32Array([-1, 2, -3, 4]), 'vertexAttribI4i');
    gl.vertexAttribI4uiv(3, [1, 2, 3, 4000000000]);
    same(gl.getVertexAttrib(3, gl.CURRENT_VERTEX_ATTRIB), new Uint32Array([1, 2, 3, 4000000000]), 'vertexAttribI4uiv');
    gl.vertexAttrib3fv(3, [1, 2, 3]);
    same(gl.getVertexAttrib(3, gl.CURRENT_VERTEX_ATTRIB), new Float32Array([1, 2, 3, 1]), 'vertexAttrib3fv');
    assertEqual(gl.getError(), gl.NO_ERROR);

    gl.getVertexAttrib(gl.getParameter(gl.MAX_VERTEX_ATTRIBS), gl.VERTEX_ATTRIB_ARRAY_SIZE);
    expectError(gl.INVALID_VALUE, 'an index past the attributes');
    gl.getVertexAttrib(1, gl.TEXTURE_2D);
    expectError(gl.INVALID_ENUM, 'an unknown parameter');
    gl.getVertexAttribOffset(1, gl.VERTEX_ATTRIB_ARRAY_SIZE);
    expectError(gl.INVALID_ENUM, 'getVertexAttribOffset of another parameter');
});

test('getIndexedParameter', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer);
    gl.bufferData(gl.UNIFORM_BUFFER, 1024, gl.DYNAMIC_DRAW);
    const align = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT);
    gl.bindBufferRange(gl.UNIFORM_BUFFER, 2, buffer, align, 64);
    assertEqual(gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, 2), buffer);
    assertEqual(gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, 2), align);
    assertEqual(gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, 2), 64);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 3, buffer);
    assertEqual(gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, 3), 0, 'the whole buffer');
    assertEqual(gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, 3), 0, 'the whole buffer');
    assertEqual(gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, 4), null, 'nothing bound');
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, gl.getParameter(gl.MAX_UNIFORM_BUFFER_BINDINGS));
    expectError(gl.INVALID_VALUE, 'an index past the bindings');
    gl.getIndexedParameter(gl.ARRAY_BUFFER, 0);
    expectError(gl.INVALID_ENUM, 'not an indexed target');
});

test('getUniform', () => {
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, `#version 300 es
uniform mat3 u_matrix;
uniform vec2 u_offsets[3];
uniform ivec3 u_cells;
uniform uint u_count;
uniform bvec2 u_flags;
uniform bool u_on;
uniform float u_scale;
out vec4 v_value;
void main() {
    v_value = vec4(u_matrix[1], u_offsets[2].x + float(u_cells.y + int(u_count)) + (u_flags.y && u_on ? u_scale : 0.0));
    gl_Position = vec4(0.0);
}`));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, `#version 300 es
precision highp float;
uniform highp sampler2D u_image;
in vec4 v_value;
out vec4 o_color;
void main() { o_color = v_value + texture(u_image, vec2(0.5)); }`));
    gl.linkProgram(program);
    assert(gl.getProgramParameter(program, gl.LINK_STATUS), gl.getProgramInfoLog(program));
    gl.useProgram(program);
    const at = (name) => gl.getUniformLocation(program, name);
    gl.uniformMatrix3fv(at('u_matrix'), false, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    gl.uniform2fv(at('u_offsets'), [1, 2, 3, 4, 5, 6]);
    gl.uniform3i(at('u_cells'), -1, 2, -3);
    gl.uniform1ui(at('u_count'), 7);
    gl.uniform2i(at('u_flags'), 0, 1);
    gl.uniform1i(at('u_on'), 1);
    gl.uniform1f(at('u_scale'), 0.25);
    gl.uniform1i(at('u_image'), 3);
    same(gl.getUniform(program, at('u_matrix')), new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), 'mat3');
    same(gl.getUniform(program, at('u_offsets[2]')), new Float32Array([5, 6]), 'an element of an array');
    same(gl.getUniform(program, at('u_offsets')), new Float32Array([1, 2]), 'the array: its first element');
    same(gl.getUniform(program, at('u_cells')), new Int32Array([-1, 2, -3]), 'ivec3');
    assertEqual(gl.getUniform(program, at('u_count')), 7, 'uint');
    assertEqual(gl.getUniform(program, at('u_flags')).join(), 'false,true', 'bvec2: an array of booleans');
    assertEqual(gl.getUniform(program, at('u_on')), true, 'bool');
    assertEqual(gl.getUniform(program, at('u_scale')), 0.25, 'float');
    assertEqual(gl.getUniform(program, at('u_image')), 3, 'a sampler: its unit');
    assertEqual(gl.getError(), gl.NO_ERROR);

    const other = gl.createProgram();
    gl.getUniform(other, at('u_scale'));
    expectError(gl.INVALID_OPERATION, 'a location of another program');
    throwsTypeError(() => gl.getUniform(program, null), 'a null location');
    gl.useProgram(null);
});
