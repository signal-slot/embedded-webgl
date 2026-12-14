// EXT_texture_norm16: textures and renderbuffers of 16 bits per channel,
// normalized.  Skipped when the driver lacks the extension.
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
const R16 = 0x822A, RGBA16 = 0x805B;
const supported = gl.getSupportedExtensions().includes('EXT_texture_norm16');
const skip = () => { if (!supported) console.log('skipped: the driver has no GL_EXT_texture_norm16'); return !supported; };
const near = (actual, expected, tolerance, message) => assert(actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance),
    `${message}: expected ${JSON.stringify(expected)} within ${tolerance}, got ${JSON.stringify(Array.from(actual))}`);

test('the formats are refused until the extension is enabled', () => {
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texStorage2D(gl.TEXTURE_2D, 1, R16, 2, 2);
    expectError(gl.INVALID_ENUM, 'texStorage2D');
    gl.texImage2D(gl.TEXTURE_2D, 0, RGBA16, 2, 2, 0, gl.RGBA, gl.UNSIGNED_SHORT, null);
    expectError(gl.INVALID_ENUM, 'texImage2D');
    gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
    gl.texStorage3D(gl.TEXTURE_3D, 1, R16, 2, 2, 2);
    expectError(gl.INVALID_ENUM, 'texStorage3D');
    gl.texImage3D(gl.TEXTURE_3D, 0, R16, 2, 2, 2, 0, gl.RED, gl.UNSIGNED_SHORT, null);
    expectError(gl.INVALID_ENUM, 'texImage3D');
    gl.bindRenderbuffer(gl.RENDERBUFFER, gl.createRenderbuffer());
    gl.renderbufferStorage(gl.RENDERBUFFER, RGBA16, 2, 2);
    expectError(gl.INVALID_ENUM, 'renderbufferStorage');
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 0, RGBA16, 2, 2);
    expectError(gl.INVALID_ENUM, 'renderbufferStorageMultisample');
    if (!supported) assertEqual(gl.getExtension('EXT_texture_norm16'), null, 'getExtension without the native extension');
});

test('16-bit textures are uploaded and sampled', () => {
    if (skip()) return;
    const ext = gl.getExtension('EXT_texture_norm16');
    assertEqual([ext.R16_EXT, ext.RG16_EXT, ext.RGB16_EXT, ext.RGBA16_EXT], [0x822A, 0x822C, 0x8054, 0x805B], 'the unsigned formats');
    assertEqual([ext.R16_SNORM_EXT, ext.RG16_SNORM_EXT, ext.RGB16_SNORM_EXT, ext.RGBA16_SNORM_EXT], [0x8F98, 0x8F99, 0x8F9A, 0x8F9B], 'the signed formats');
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, `#version 300 es
layout(location = 0) in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }`], [gl.FRAGMENT_SHADER, `#version 300 es
precision mediump float;
uniform sampler2D u_texture;
out vec4 color;
void main() { color = texelFetch(u_texture, ivec2(0), 0); }`]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    // The first texel of a 1x1 texture, drawn over the canvas.
    const sampled = (internalformat, format, type, texel) => {
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, internalformat, 1, 1, 0, format, type, texel);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        noError(`texImage2D of 0x${internalformat.toString(16)}`);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const out = new Uint8Array(4);
        gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
        gl.deleteTexture(texture);
        return out;
    };
    near(sampled(ext.R16_EXT, gl.RED, gl.UNSIGNED_SHORT, new Uint16Array([0x8000])), [128, 0, 0, 255], 1, 'R16');
    near(sampled(ext.RG16_EXT, gl.RG, gl.UNSIGNED_SHORT, new Uint16Array([0xFFFF, 0x4000])), [255, 64, 0, 255], 1, 'RG16');
    near(sampled(ext.RGB16_EXT, gl.RGB, gl.UNSIGNED_SHORT, new Uint16Array([0, 0xFFFF, 0x8000])), [0, 255, 128, 255], 1, 'RGB16');
    near(sampled(ext.RGBA16_EXT, gl.RGBA, gl.UNSIGNED_SHORT, new Uint16Array([0xFFFF, 0, 0x8000, 0x4000])), [255, 0, 128, 64], 1, 'RGBA16');
    near(sampled(ext.R16_SNORM_EXT, gl.RED, gl.SHORT, new Int16Array([0x4000])), [128, 0, 0, 255], 1, 'R16_SNORM');
    near(sampled(ext.RGBA16_SNORM_EXT, gl.RGBA, gl.SHORT, new Int16Array([0x7FFF, -0x7FFF, 0, 0x7FFF])), [255, 0, 0, 255], 1, 'RGBA16_SNORM');
    // The array must hold the 16-bit texels.
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texImage2D(gl.TEXTURE_2D, 0, ext.RGBA16_EXT, 2, 2, 0, gl.RGBA, gl.UNSIGNED_SHORT, new Uint16Array(15));
    expectError(gl.INVALID_OPERATION, 'an array that is one value short');
    gl.texImage2D(gl.TEXTURE_2D, 0, ext.RGBA16_EXT, 2, 2, 0, gl.RGBA, gl.UNSIGNED_SHORT, new Uint16Array(16));
    noError('an array that fits');
});

test('16-bit colour buffers are drawn into and read back', () => {
    if (skip()) return;
    const ext = gl.getExtension('EXT_texture_norm16');
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, ext.RGBA16_EXT, 4, 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE, 'a texture of RGBA16');
    // More steps than 8 bits have: 1/1024 is 64 of 65535.
    gl.clearBufferfv(gl.COLOR, 0, [1 / 1024, 0.5, 1, 0.25]);
    const texels = new Uint16Array(4);
    gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_SHORT, texels);
    noError('readPixels as UNSIGNED_SHORT');
    near(texels, [64, 32768, 65535, 16384], 1, 'the cleared colour');
    gl.readPixels(1, 1, 2, 1, gl.RGBA, gl.UNSIGNED_SHORT, new Uint16Array(7));
    expectError(gl.INVALID_OPERATION, 'an array that is one value short');

    const renderbuffer = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, ext.R16_EXT, 4, 4);
    noError('renderbufferStorage');
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, renderbuffer);
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE, 'a renderbuffer of R16');
    gl.clearBufferfv(gl.COLOR, 0, [0.5, 1, 1, 1]);
    gl.readPixels(1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_SHORT, texels);
    near(texels, [32768, 0, 0, 65535], 1, 'the cleared renderbuffer');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteRenderbuffer(renderbuffer);
    gl.deleteTexture(texture);
    noError();
});
