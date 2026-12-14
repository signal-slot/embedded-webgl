// EXT_clip_control: where the origin of clip space is and which depth range
// it has.  Skipped when the driver lacks the extension.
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
const CLIP_ORIGIN = 0x935C, CLIP_DEPTH_MODE = 0x935D;
const supported = gl.getSupportedExtensions().includes('EXT_clip_control');

test('the state is unknown until the extension is enabled', () => {
    assertEqual(gl.getParameter(CLIP_ORIGIN), null);
    expectError(gl.INVALID_ENUM, 'CLIP_ORIGIN_EXT');
    assertEqual(gl.getParameter(CLIP_DEPTH_MODE), null);
    expectError(gl.INVALID_ENUM, 'CLIP_DEPTH_MODE_EXT');
    if (!supported) assertEqual(gl.getExtension('EXT_clip_control'), null, 'getExtension without the native extension');
});

test('clipControlEXT sets the origin and the depth range of clip space', () => {
    if (!supported) return console.log('skipped: the driver has no GL_EXT_clip_control');
    const ext = gl.getExtension('EXT_clip_control');
    assertEqual([ext.LOWER_LEFT_EXT, ext.UPPER_LEFT_EXT, ext.NEGATIVE_ONE_TO_ONE_EXT, ext.ZERO_TO_ONE_EXT, ext.CLIP_ORIGIN_EXT, ext.CLIP_DEPTH_MODE_EXT],
        [0x8CA1, 0x8CA2, 0x935E, 0x935F, CLIP_ORIGIN, CLIP_DEPTH_MODE], 'the constants');
    assertEqual(gl.getParameter(ext.CLIP_ORIGIN_EXT), ext.LOWER_LEFT_EXT, 'the origin at the start');
    assertEqual(gl.getParameter(ext.CLIP_DEPTH_MODE_EXT), ext.NEGATIVE_ONE_TO_ONE_EXT, 'the depth range at the start');

    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, `#version 300 es
layout(location = 0) in vec2 a_pos;
uniform float u_z;
void main() { gl_Position = vec4(a_pos, u_z, 1.0); }`], [gl.FRAGMENT_SHADER, `#version 300 es
precision mediump float;
out vec4 color;
void main() { color = vec4(1.0); }`]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    gl.useProgram(p);
    // A quad over the lower half of clip space.
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 0, 1, 0]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    // Whether the bottom and the top of the canvas were drawn, with the quad at depth z of clip space.
    const drawn = (z) => {
        gl.uniform1f(gl.getUniformLocation(p, 'u_z'), z);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        return [4, 12].map((y) => { const out = new Uint8Array(4); gl.readPixels(8, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out); return out[0] / 255; });
    };
    assertEqual(drawn(-0.5), [1, 0], 'the default: the lower half, and a depth of -0.5 is inside');

    ext.clipControlEXT(ext.UPPER_LEFT_EXT, ext.NEGATIVE_ONE_TO_ONE_EXT);
    noError('clipControlEXT');
    assertEqual(gl.getParameter(ext.CLIP_ORIGIN_EXT), ext.UPPER_LEFT_EXT, 'the origin');
    assertEqual(drawn(-0.5), [0, 1], 'UPPER_LEFT: the upper half');

    ext.clipControlEXT(ext.LOWER_LEFT_EXT, ext.ZERO_TO_ONE_EXT);
    assertEqual(gl.getParameter(ext.CLIP_ORIGIN_EXT), ext.LOWER_LEFT_EXT, 'the origin set back');
    assertEqual(gl.getParameter(ext.CLIP_DEPTH_MODE_EXT), ext.ZERO_TO_ONE_EXT, 'the depth range');
    assertEqual(drawn(-0.5), [0, 0], 'ZERO_TO_ONE: a depth of -0.5 is outside');
    assertEqual(drawn(0.5), [1, 0], 'ZERO_TO_ONE: a depth of 0.5 is inside');

    ext.clipControlEXT(gl.BACK, ext.ZERO_TO_ONE_EXT);
    expectError(gl.INVALID_ENUM, 'an origin that is none');
    ext.clipControlEXT(ext.UPPER_LEFT_EXT, gl.LESS);
    expectError(gl.INVALID_ENUM, 'a depth range that is none');
    assertEqual(gl.getParameter(ext.CLIP_ORIGIN_EXT), ext.LOWER_LEFT_EXT, 'the refused calls changed nothing');
    assertEqual(gl.getParameter(ext.CLIP_DEPTH_MODE_EXT), ext.ZERO_TO_ONE_EXT, 'the refused calls changed nothing');

    ext.clipControlEXT(ext.LOWER_LEFT_EXT, ext.NEGATIVE_ONE_TO_ONE_EXT);
    assertEqual(drawn(-0.5), [1, 0], 'the default again');
    noError();
});
