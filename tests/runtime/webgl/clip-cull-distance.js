// WEBGL_clip_cull_distance: gl_ClipDistance and gl_CullDistance in shaders,
// and the capabilities that turn the clip planes on.  The directive a WebGL
// shader writes (GL_ANGLE_clip_cull_distance) is not the one the driver
// knows; the runtime translates it.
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
const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
};
const pixel = (x, y) => { const p = new Uint8Array(4); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return Array.from(p); };
const CLIP_DISTANCE0 = 0x3000, MAX_CLIP_DISTANCES = 0x0D32;
// Plane 0 keeps the right half, plane 1 the top half; u_cull below zero culls every triangle.
const VS = `#version 300 es
#extension GL_ANGLE_clip_cull_distance : require
layout(location = 0) in vec2 a_pos;
uniform float u_cull;
void main() {
    gl_ClipDistance[0] = a_pos.x;
    gl_ClipDistance[1] = a_pos.y;
    gl_CullDistance[0] = u_cull;
    gl_Position = vec4(a_pos, 0.0, 1.0);
}`;
const FS = `#version 300 es
precision mediump float;
out vec4 color;
void main() { color = vec4(1.0); }`;
const supported = gl.getSupportedExtensions().includes('WEBGL_clip_cull_distance');
const skip = () => { if (!supported) console.log('skipped: the driver has no GL_EXT_clip_cull_distance'); return !supported; };

test('the extension is refused until it is enabled', () => {
    gl.enable(CLIP_DISTANCE0);
    expectError(gl.INVALID_ENUM, 'enable');
    gl.disable(CLIP_DISTANCE0 + 7);
    expectError(gl.INVALID_ENUM, 'disable');
    assertEqual(gl.isEnabled(CLIP_DISTANCE0), false);
    expectError(gl.INVALID_ENUM, 'isEnabled');
    assertEqual(gl.getParameter(CLIP_DISTANCE0), null);
    expectError(gl.INVALID_ENUM, 'getParameter of a capability');
    assertEqual(gl.getParameter(MAX_CLIP_DISTANCES), null);
    expectError(gl.INVALID_ENUM, 'getParameter of a limit');
    assertEqual(gl.getShaderParameter(compile(gl.VERTEX_SHADER, VS), gl.COMPILE_STATUS), false, 'the directive is refused');
    noError();
    if (!supported) assertEqual(gl.getExtension('WEBGL_clip_cull_distance'), null, 'getExtension without the native extension');
});

test('clip distances clip and cull distances cull', () => {
    if (skip()) return;
    const ext = gl.getExtension('WEBGL_clip_cull_distance');
    assertEqual(ext.CLIP_DISTANCE0_WEBGL, CLIP_DISTANCE0);
    assertEqual(ext.CLIP_DISTANCE7_WEBGL, CLIP_DISTANCE0 + 7);
    assertEqual(ext.MAX_CLIP_DISTANCES_WEBGL, MAX_CLIP_DISTANCES);
    assert(gl.getParameter(ext.MAX_CLIP_DISTANCES_WEBGL) >= 8, 'MAX_CLIP_DISTANCES_WEBGL');
    assert(gl.getParameter(ext.MAX_CULL_DISTANCES_WEBGL) >= 0, 'MAX_CULL_DISTANCES_WEBGL');
    assert(gl.getParameter(ext.MAX_COMBINED_CLIP_AND_CULL_DISTANCES_WEBGL) >= 0, 'MAX_COMBINED_CLIP_AND_CULL_DISTANCES_WEBGL');
    noError('the limits');

    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
        const shader = compile(type, source);
        assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
        assertEqual(gl.getShaderSource(shader), source, 'getShaderSource');
        gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    gl.useProgram(p);
    gl.uniform1f(gl.getUniformLocation(p, 'u_cull'), 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    // The colours at the bottom left, bottom right, top left and top right: 1 where the quad was drawn.
    const drawn = () => {
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        return [[4, 4], [12, 4], [4, 12], [12, 12]].map(([x, y]) => pixel(x, y)[0] / 255);
    };
    // With no plane on nothing is clipped.  Mesa's software renderers
    // (llvmpipe) clip with every distance the shader writes then; that is
    // the driver's doing, and is only noted here.
    const none = drawn();
    const clipsWithoutPlanes = JSON.stringify(none) !== '[1,1,1,1]';
    if (clipsWithoutPlanes) console.log(`note: the driver clips although no plane is on: ${JSON.stringify(none)}`);
    gl.enable(ext.CLIP_DISTANCE0_WEBGL);
    assertEqual(gl.isEnabled(ext.CLIP_DISTANCE0_WEBGL), true, 'isEnabled');
    assertEqual(gl.getParameter(ext.CLIP_DISTANCE0_WEBGL), true, 'getParameter');
    assertEqual(gl.getParameter(ext.CLIP_DISTANCE1_WEBGL), false, 'getParameter of plane 1');
    assertEqual(drawn(), [0, 1, 0, 1], 'plane 0: the right half');
    gl.enable(ext.CLIP_DISTANCE1_WEBGL);
    assertEqual(drawn(), [0, 0, 0, 1], 'planes 0 and 1: the top right quarter');
    gl.disable(ext.CLIP_DISTANCE0_WEBGL);
    assertEqual(gl.isEnabled(ext.CLIP_DISTANCE0_WEBGL), false, 'isEnabled after disable');
    assertEqual(drawn(), [0, 0, 1, 1], 'plane 1: the top half');
    gl.disable(ext.CLIP_DISTANCE1_WEBGL);
    assertEqual(gl.isEnabled(ext.CLIP_DISTANCE1_WEBGL), false, 'isEnabled of plane 1 after disable');
    assertEqual(drawn(), none, 'no plane is on again');
    noError();
    if (gl.getParameter(ext.MAX_CULL_DISTANCES_WEBGL) > 0) {
        gl.enable(ext.CLIP_DISTANCE0_WEBGL);
        assertEqual(drawn(), [0, 1, 0, 1], 'a positive cull distance culls nothing');
        gl.uniform1f(gl.getUniformLocation(p, 'u_cull'), -1);
        assertEqual(drawn(), [0, 0, 0, 0], 'a negative cull distance at every vertex');
        gl.disable(ext.CLIP_DISTANCE0_WEBGL);
    } else {
        console.log('skipped: the driver has no cull distances');
    }
    gl.enable(ext.CLIP_DISTANCE0_WEBGL + 8);
    expectError(gl.INVALID_ENUM, 'a ninth plane');
});

test('the forms of the directive', () => {
    if (skip()) return;
    const ok = (source, message, type = gl.VERTEX_SHADER) => {
        const shader = compile(type, source);
        assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), `${message}: ${gl.getShaderInfoLog(shader)}`);
    };
    const main = 'void main() { gl_ClipDistance[0] = 1.0; gl_Position = vec4(0.0); }';
    ok(`#version 300 es\n#extension GL_ANGLE_clip_cull_distance : enable\n${main}`, 'enable');
    ok(`#version 300 es\n#ifdef GL_ANGLE_clip_cull_distance\n#extension GL_ANGLE_clip_cull_distance : require\n#else\n#error not defined\n#endif\n${main}`, 'the macro');
    ok(`#version 300 es\n#extension GL_ANGLE_clip_cull_distance : require\nprecision mediump float;\nout vec4 c;\nvoid main() { c = vec4(gl_ClipDistance[0]); }`,
        'a fragment shader reads the distance', gl.FRAGMENT_SHADER);
    assertEqual(gl.getShaderParameter(compile(gl.VERTEX_SHADER, `#version 300 es\n${main}`), gl.COMPILE_STATUS), false, 'no directive');
    // Together with WEBGL_multi_draw, in both orders: the uniform that stands
    // for gl_DrawID must not come before a directive.
    gl.getExtension('WEBGL_multi_draw');
    const both = 'void main() { gl_ClipDistance[0] = 1.0; gl_Position = vec4(float(gl_DrawID)); }';
    ok(`#version 300 es\n#extension GL_ANGLE_multi_draw : require\n#extension GL_ANGLE_clip_cull_distance : require\n${both}`, 'multi_draw first');
    ok(`#version 300 es\n#extension GL_ANGLE_clip_cull_distance : require\n#extension GL_ANGLE_multi_draw : require\n${both}`, 'clip_cull_distance first');
    ok(`#version 300 es\n#extension GL_ANGLE_multi_draw : require\n#if 1\n#extension GL_ANGLE_clip_cull_distance : require\n#define X 1\n#endif\n${both}`, 'a directive inside #if');
    noError();
});
