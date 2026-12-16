// Samplers (WebGL 2): their bindings, their parameters, and that a bound
// sampler is used in place of the texture's own parameters.  Also the
// parameter names that texParameter* takes.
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
const TEXTURE_SWIZZLE_R = 0x8E42, TEXTURE_MAX_ANISOTROPY_EXT = 0x84FE;

test('a sampler is bound to a texture unit', () => {
    const sampler = gl.createSampler();
    assert(sampler instanceof WebGLSampler, 'a WebGLSampler');
    assertEqual(gl.isSampler(sampler), true);
    assertEqual(gl.getParameter(gl.SAMPLER_BINDING), null, 'no sampler at first');
    gl.bindSampler(0, sampler);
    assertEqual(gl.getParameter(gl.SAMPLER_BINDING), sampler);
    gl.activeTexture(gl.TEXTURE1);
    assertEqual(gl.getParameter(gl.SAMPLER_BINDING), null, 'SAMPLER_BINDING is of the active unit');
    gl.activeTexture(gl.TEXTURE0);
    gl.bindSampler(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS), sampler);
    expectError(gl.INVALID_VALUE, 'a unit past the last');
    gl.bindSampler(0, null);
    assertEqual(gl.getParameter(gl.SAMPLER_BINDING), null, 'unbound');

    gl.bindSampler(0, sampler);
    gl.bindSampler(1, sampler);
    gl.deleteSampler(sampler);
    assertEqual(gl.getParameter(gl.SAMPLER_BINDING), null, 'deleting unbinds it');
    gl.activeTexture(gl.TEXTURE1);
    assertEqual(gl.getParameter(gl.SAMPLER_BINDING), null, 'from every unit');
    gl.activeTexture(gl.TEXTURE0);
    assertEqual(gl.isSampler(sampler), false);
    gl.bindSampler(0, sampler);
    expectError(gl.INVALID_OPERATION, 'binding a deleted sampler');
    assertEqual(gl.getError(), gl.NO_ERROR);
});

test('samplerParameter and getSamplerParameter', () => {
    const sampler = gl.createSampler();
    assertEqual(gl.getSamplerParameter(sampler, gl.TEXTURE_MIN_FILTER), gl.NEAREST_MIPMAP_LINEAR, 'the default');
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.samplerParameteri(sampler, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    gl.samplerParameterf(sampler, gl.TEXTURE_MIN_LOD, 1.5);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(gl.getSamplerParameter(sampler, gl.TEXTURE_MIN_FILTER), gl.NEAREST);
    assertEqual(gl.getSamplerParameter(sampler, gl.TEXTURE_WRAP_S), gl.MIRRORED_REPEAT);
    assertEqual(gl.getSamplerParameter(sampler, gl.TEXTURE_COMPARE_MODE), gl.COMPARE_REF_TO_TEXTURE);
    assertEqual(gl.getSamplerParameter(sampler, gl.TEXTURE_MIN_LOD), 1.5);

    gl.samplerParameteri(sampler, gl.TEXTURE_BASE_LEVEL, 0);
    expectError(gl.INVALID_ENUM, 'BASE_LEVEL is of textures only');
    gl.samplerParameteri(sampler, TEXTURE_SWIZZLE_R, gl.RED);
    expectError(gl.INVALID_ENUM, 'no swizzles in WebGL');
    assertEqual(gl.getSamplerParameter(sampler, TEXTURE_SWIZZLE_R), null);
    expectError(gl.INVALID_ENUM, 'nor to read');
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.RGBA);
    expectError(gl.INVALID_ENUM, 'a value that is not a filter');
    throwsTypeError(() => gl.samplerParameteri(null, gl.TEXTURE_MIN_FILTER, gl.NEAREST), 'null');

    gl.samplerParameterf(sampler, TEXTURE_MAX_ANISOTROPY_EXT, 2);
    expectError(gl.INVALID_ENUM, 'anisotropy before the extension is enabled');
    if (gl.getExtension('EXT_texture_filter_anisotropic')) {
        gl.samplerParameterf(sampler, TEXTURE_MAX_ANISOTROPY_EXT, 2);
        assertEqual(gl.getError(), gl.NO_ERROR, 'anisotropy once it is');
        assertEqual(gl.getSamplerParameter(sampler, TEXTURE_MAX_ANISOTROPY_EXT), 2);
    }
    gl.deleteSampler(sampler);
    gl.getSamplerParameter(sampler, gl.TEXTURE_MIN_FILTER);
    expectError(gl.INVALID_OPERATION, 'a deleted sampler');
});

test('texParameter takes the names of WebGL 2 only', () => {
    gl.bindTexture(gl.TEXTURE_3D, null);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    expectError(gl.INVALID_OPERATION, 'no texture is bound');
    gl.texParameteri(gl.RGBA, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    expectError(gl.INVALID_ENUM, 'not a target');
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
    gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, 4.5);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL), 1);
    assertEqual(gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD), 4.5);
    gl.texParameteri(gl.TEXTURE_2D, TEXTURE_SWIZZLE_R, gl.GREEN);
    expectError(gl.INVALID_ENUM, 'no swizzles in WebGL');
    gl.deleteTexture(texture);
});

test('a bound sampler is used in place of the texture parameters', () => {
    const program = gl.createProgram();
    const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); gl.attachShader(program, s); };
    shader(gl.VERTEX_SHADER, '#version 300 es\nlayout(location = 0) in vec2 p;\nvoid main() { gl_Position = vec4(p, 0.0, 1.0); }');
    // u = 0.45 lies between the centres of the two texels (0.25 and 0.75):
    // NEAREST gives the first texel, LINEAR 60 % of it and 40 % of the other.
    shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float;\nuniform sampler2D t;\nout vec4 o;\nvoid main() { o = texture(t, vec2(0.45, 0.5)); }');
    gl.linkProgram(program);
    gl.useProgram(program);
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]));
    const draw = () => {
        gl.clearColor(0, 0, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const p = new Uint8Array(4);
        gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
        return Array.from(p);
    };
    // The texture keeps its default NEAREST_MIPMAP_LINEAR and has one level:
    // it is incomplete, and is sampled as black.
    assertEqual(draw(), [0, 0, 0, 255], 'the texture alone is incomplete');
    const sampler = gl.createSampler();
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindSampler(0, sampler);
    assertEqual(draw(), [255, 0, 0, 255], 'with a NEAREST sampler it is complete');
    gl.bindSampler(0, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const blended = draw();
    assert(Math.abs(blended[0] - 153) <= 3 && Math.abs(blended[1] - 102) <= 3, `LINEAR of the texture blends: ${blended}`);
    gl.bindSampler(0, sampler);
    assertEqual(draw(), [255, 0, 0, 255], 'the sampler is used in place of LINEAR');
    gl.deleteSampler(sampler);
    const again = draw();
    assert(Math.abs(again[0] - 153) <= 3, `the deleted sampler no longer applies: ${again}`);
    assertEqual(gl.getError(), gl.NO_ERROR);
    gl.bindVertexArray(null);
    gl.useProgram(null);
});
