// Compressed textures: the upload functions of WebGL 2 and the extensions
// with the formats.  Every format is uploaded from blocks made here, drawn,
// and read back; a format whose extension the driver lacks is skipped.
// The checks that keep an upload inside its data are tested with ETC2,
// which every OpenGL ES 3 driver has.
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
const build = (vertex, fragment) => {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS), gl.getShaderInfoLog(shader));
        gl.attachShader(p, shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p));
    return p;
};
const VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
const flat = build(VS, `#version 300 es
precision mediump float;
uniform sampler2D u_texture;
in vec2 v_uv;
out vec4 color;
void main() { color = texture(u_texture, v_uv); }`);
const layered = build(VS, `#version 300 es
precision mediump float;
uniform mediump sampler2DArray u_texture;
uniform float u_layer;
in vec2 v_uv;
out vec4 color;
void main() { color = texture(u_texture, vec3(v_uv, u_layer)); }`);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

// Draws the bound texture over the canvas and returns the colours at the
// middles of its four quarters: bottom left, bottom right, top left, top right.
const quarters = (target = gl.TEXTURE_2D, layer = 0) => {
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.useProgram(target === gl.TEXTURE_2D ? flat : layered);
    if (target !== gl.TEXTURE_2D) gl.uniform1f(gl.getUniformLocation(layered, 'u_layer'), layer);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return [[4, 4], [12, 4], [4, 12], [12, 12]].map(([x, y]) => {
        const p = new Uint8Array(4);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
        return Array.from(p);
    });
};
const assertNear = (actual, expected, tolerance, message) => {
    const near = actual.length === expected.length && actual.every((pixel, i) => pixel.every((value, k) => Math.abs(value - expected[i][k]) <= tolerance));
    assert(near, `${message}: expected ${JSON.stringify(expected)} within ${tolerance}, got ${JSON.stringify(actual)}`);
};

// --- blocks of one colour.  A colour here has channels of 0 or 255.
const COLORS = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]];
// BC1 (DXT1): two RGB565 colours and sixteen 2-bit indices; index 0 is the first colour.
const dxt1 = ([r, g, b]) => {
    const c = (r >> 3) << 11 | (g >> 2) << 5 | b >> 3;
    return [c & 255, c >> 8, c & 255, c >> 8, 0, 0, 0, 0];
};
// BC4 (RGTC1), and the alpha of BC3 (DXT5): two values and sixteen 3-bit indices; index 0 is the first value.
const rgtc = (value) => [value & 255, value & 255, 0, 0, 0, 0, 0, 0];
// BC7 mode 6: two RGBA endpoints of 7 bits and one more bit each, sixteen indices; index 0 is the first endpoint.
const bc7 = ([r, g, b]) => {
    const out = new Uint8Array(16);
    let at = 0;
    const put = (value, bits) => { for (let i = 0; i < bits; i++, at++) if (value >> i & 1) out[at >> 3] |= 1 << (at & 7); };
    put(0x40, 7);
    for (const value of [r, g, b, 255]) { put(value >> 1, 7); put(value >> 1, 7); }
    put(1, 1);
    put(1, 1);
    return Array.from(out);
};
// ETC2 RGB, "individual" mode: two RGB444 colours and a table of offsets; index 0 adds 2 to every channel.
const etc2 = ([r, g, b]) => [r, g, b, 0, 0, 0, 0, 0];
// ETC2 RGB with one bit of alpha, "differential" mode with the opaque bit: RGB555 and zero differences.
const etc2a1 = ([r, g, b]) => [r & 0xF8, g & 0xF8, b & 0xF8, 0x02, 0, 0, 0, 0];
// EAC: a base value, a multiplier of 0 and sixteen 3-bit indices: every pixel is close to the base.
const eac = (base) => [base & 255, 0, 0, 0, 0, 0, 0, 0];
// ASTC: a "void extent" block, one RGBA colour of 16 bits per channel for the whole block.
const astc = ([r, g, b], a) => [0xFC, 0xFD, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, r, r, g, g, b, b, a, a];
const signed = (value) => value ? 127 : -127;

// [extension, format, block(colour), expected(colour), tolerance, block width, block height]
const FORMATS = [
    ['WEBGL_compressed_texture_s3tc', 'COMPRESSED_RGB_S3TC_DXT1_EXT', dxt1, (c) => [...c, 255], 0],
    ['WEBGL_compressed_texture_s3tc', 'COMPRESSED_RGBA_S3TC_DXT1_EXT', dxt1, (c) => [...c, 255], 0],
    ['WEBGL_compressed_texture_s3tc', 'COMPRESSED_RGBA_S3TC_DXT3_EXT', (c) => [...new Array(8).fill(0x88), ...dxt1(c)], (c) => [...c, 136], 0],
    ['WEBGL_compressed_texture_s3tc', 'COMPRESSED_RGBA_S3TC_DXT5_EXT', (c) => [...rgtc(64), ...dxt1(c)], (c) => [...c, 64], 0],
    ['WEBGL_compressed_texture_s3tc_srgb', 'COMPRESSED_SRGB_S3TC_DXT1_EXT', dxt1, (c) => [...c, 255], 0],
    ['WEBGL_compressed_texture_s3tc_srgb', 'COMPRESSED_SRGB_ALPHA_S3TC_DXT1_EXT', dxt1, (c) => [...c, 255], 0],
    ['WEBGL_compressed_texture_s3tc_srgb', 'COMPRESSED_SRGB_ALPHA_S3TC_DXT3_EXT', (c) => [...new Array(8).fill(0x88), ...dxt1(c)], (c) => [...c, 136], 0],
    ['WEBGL_compressed_texture_s3tc_srgb', 'COMPRESSED_SRGB_ALPHA_S3TC_DXT5_EXT', (c) => [...rgtc(64), ...dxt1(c)], (c) => [...c, 64], 0],
    ['EXT_texture_compression_rgtc', 'COMPRESSED_RED_RGTC1_EXT', (c) => rgtc(c[0]), (c) => [c[0], 0, 0, 255], 0],
    ['EXT_texture_compression_rgtc', 'COMPRESSED_SIGNED_RED_RGTC1_EXT', (c) => rgtc(signed(c[0])), (c) => [c[0], 0, 0, 255], 1],
    ['EXT_texture_compression_rgtc', 'COMPRESSED_RED_GREEN_RGTC2_EXT', (c) => [...rgtc(c[0]), ...rgtc(c[1])], (c) => [c[0], c[1], 0, 255], 0],
    ['EXT_texture_compression_rgtc', 'COMPRESSED_SIGNED_RED_GREEN_RGTC2_EXT', (c) => [...rgtc(signed(c[0])), ...rgtc(signed(c[1]))], (c) => [c[0], c[1], 0, 255], 1],
    ['EXT_texture_compression_bptc', 'COMPRESSED_RGBA_BPTC_UNORM_EXT', bc7, (c) => [...c, 255], 1],
    ['EXT_texture_compression_bptc', 'COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT', bc7, (c) => [...c, 255], 1],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_R11_EAC', (c) => eac(c[0]), (c) => [c[0], 0, 0, 255], 2],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_SIGNED_R11_EAC', (c) => eac(signed(c[0])), (c) => [c[0], 0, 0, 255], 4],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_RG11_EAC', (c) => [...eac(c[0]), ...eac(c[1])], (c) => [c[0], c[1], 0, 255], 2],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_SIGNED_RG11_EAC', (c) => [...eac(signed(c[0])), ...eac(signed(c[1]))], (c) => [c[0], c[1], 0, 255], 4],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_RGB8_ETC2', etc2, (c) => [...c, 255], 8],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_SRGB8_ETC2', etc2, (c) => [...c, 255], 8],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_RGB8_PUNCHTHROUGH_ALPHA1_ETC2', etc2a1, (c) => [...c, 255], 8],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_SRGB8_PUNCHTHROUGH_ALPHA1_ETC2', etc2a1, (c) => [...c, 255], 8],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_RGBA8_ETC2_EAC', (c) => [...eac(128), ...etc2(c)], (c) => [...c, 128], 8],
    ['WEBGL_compressed_texture_etc', 'COMPRESSED_SRGB8_ALPHA8_ETC2_EAC', (c) => [...eac(128), ...etc2(c)], (c) => [...c, 128], 8],
    ['WEBGL_compressed_texture_astc', 'COMPRESSED_RGBA_ASTC_4x4_KHR', (c) => astc(c, 128), (c) => [...c, 128], 1],
    ['WEBGL_compressed_texture_astc', 'COMPRESSED_SRGB8_ALPHA8_ASTC_4x4_KHR', (c) => astc(c, 128), (c) => [...c, 128], 1],
    ['WEBGL_compressed_texture_astc', 'COMPRESSED_RGBA_ASTC_5x4_KHR', (c) => astc(c, 255), (c) => [...c, 255], 1, 5, 4],
    ['WEBGL_compressed_texture_astc', 'COMPRESSED_RGBA_ASTC_8x6_KHR', (c) => astc(c, 255), (c) => [...c, 255], 1, 8, 6],
    ['WEBGL_compressed_texture_astc', 'COMPRESSED_SRGB8_ALPHA8_ASTC_12x12_KHR', (c) => astc(c, 255), (c) => [...c, 255], 1, 12, 12]
];
const EXTENSIONS = [...new Set(FORMATS.map(([extension]) => extension))];
const ETC2 = 0x9274; // COMPRESSED_RGB8_ETC2, before its extension object exists
// 2x2 blocks of ETC2, one colour each, and what quarters() gives for them.
const etcBlocks = (order = [0, 1, 2, 3]) => new Uint8Array(order.flatMap((k) => etc2(COLORS[k])));
const etcColors = (order = [0, 1, 2, 3]) => order.map((k) => [...COLORS[k], 255]);

test('a compressed format is refused until its extension is enabled', () => {
    assertEqual(Array.from(gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS)), [], 'COMPRESSED_TEXTURE_FORMATS');
    assert(gl.getSupportedExtensions().includes('WEBGL_compressed_texture_etc'), 'ETC2 is a part of OpenGL ES 3');
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, etcBlocks());
    expectError(gl.INVALID_ENUM, 'compressedTexImage2D');
    gl.texStorage2D(gl.TEXTURE_2D, 1, ETC2, 8, 8);
    expectError(gl.INVALID_ENUM, 'texStorage2D');
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 8);
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, etcBlocks());
    expectError(gl.INVALID_ENUM, 'compressedTexSubImage2D');
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, gl.createTexture());
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, ETC2, 8, 8, 1);
    expectError(gl.INVALID_ENUM, 'texStorage3D');
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 1, 0, etcBlocks());
    expectError(gl.INVALID_ENUM, 'compressedTexImage3D');
    gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 8, 8, 1, ETC2, etcBlocks());
    expectError(gl.INVALID_ENUM, 'compressedTexSubImage3D');
    gl.deleteTexture(texture);
});

test('getExtension enables the formats of the extension', () => {
    const supported = gl.getSupportedExtensions();
    const expected = [];
    for (const name of EXTENSIONS) {
        const extension = gl.getExtension(name);
        assertEqual(extension !== null, supported.includes(name), `${name}: getExtension and getSupportedExtensions agree`);
        if (!extension) {
            console.log(`skipped: the driver has no ${name}`);
            continue;
        }
        const formats = Object.entries(extension).filter(([key]) => key.startsWith('COMPRESSED_')).map(([, value]) => value);
        assert(formats.length >= 4 && formats.every((format) => Number.isInteger(format)), `${name}: the constants`);
        expected.push(...formats);
        const now = Array.from(gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS));
        assertEqual(now.slice().sort(), expected.slice().sort(), `COMPRESSED_TEXTURE_FORMATS after ${name}`);
        assert(gl.getExtension(name) === extension, `${name}: the same object every time`);
    }
    assertEqual(gl.getExtension('WEBGL_compressed_texture_etc').COMPRESSED_RGB8_ETC2, ETC2);
    const astc = gl.getExtension('WEBGL_compressed_texture_astc');
    if (astc) assert(astc.getSupportedProfiles().includes('ldr'), 'ASTC: the LDR profile');
    noError();
});

for (const [name, constant, block, expected, tolerance, blockWidth = 4, blockHeight = 4] of FORMATS) {
    test(`${constant} is uploaded, drawn and replaced in part`, () => {
        const extension = gl.getExtension(name);
        if (!extension) return console.log(`skipped: the driver has no ${name}`);
        const format = extension[constant];
        assert(Number.isInteger(format), 'the constant');
        const width = 2 * blockWidth, height = 2 * blockHeight;
        const data = new Uint8Array(COLORS.flatMap(block));
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, data);
        noError('compressedTexImage2D');
        assertNear(quarters(), COLORS.map(expected), tolerance, 'four blocks');
        // The block at the bottom right becomes the fourth colour.
        gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, blockWidth, 0, blockWidth, blockHeight, format, new Uint8Array(block(COLORS[3])));
        noError('compressedTexSubImage2D');
        assertNear(quarters(), [0, 3, 2, 3].map((k) => expected(COLORS[k])), tolerance, 'one block replaced');
        // A size that is not whole blocks takes the blocks that cover it.
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, width - 1, height - 1, 0, data);
        noError('a size that is not whole blocks');
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, width + 1, height, 0, data);
        expectError(gl.INVALID_VALUE, 'data for four blocks, a size of six');
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, data.subarray(1));
        expectError(gl.INVALID_VALUE, 'data that is one byte short');
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, new Uint8Array(data.length + 1));
        expectError(gl.INVALID_VALUE, 'data that is one byte long');
        gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, blockWidth, blockHeight, format, data);
        expectError(gl.INVALID_VALUE, 'compressedTexSubImage2D: four blocks for one');
        gl.deleteTexture(texture);
    });
}

test('the floating point formats of BPTC are uploaded', () => {
    const extension = gl.getExtension('EXT_texture_compression_bptc');
    if (!extension) return console.log('skipped: the driver has no EXT_texture_compression_bptc');
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    for (const constant of ['COMPRESSED_RGB_BPTC_SIGNED_FLOAT_EXT', 'COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT_EXT']) {
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, extension[constant], 8, 4, 0, new Uint8Array(32));
        noError(constant);
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, extension[constant], 8, 4, 0, new Uint8Array(16));
        expectError(gl.INVALID_VALUE, `${constant}: one block for two`);
    }
    gl.deleteTexture(texture);
});

test('texStorage2D and compressedTexSubImage2D fill a texture with levels', () => {
    gl.getExtension('WEBGL_compressed_texture_etc');
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 2, ETC2, 8, 8);
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, etcBlocks());
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 1, 0, 0, 4, 4, ETC2, etcBlocks([3]));
    noError();
    assertNear(quarters(), etcColors(), 8, 'level 0');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 1);
    assertNear(quarters(), etcColors([3, 3, 3, 3]), 8, 'level 1');
    gl.deleteTexture(texture);
});

test('srcOffset and srcLengthOverride select a part of the array', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Eight blocks: the upload takes four of them.
    const data = new Uint8Array([...etcBlocks([3, 3, 3, 3]), ...etcBlocks([2, 3, 0, 1])]);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data, 32);
    noError('srcOffset');
    assertNear(quarters(), etcColors([2, 3, 0, 1]), 8, 'srcOffset');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data, 8, 32);
    noError('srcOffset and srcLengthOverride');
    assertNear(quarters(), etcColors([3, 3, 3, 2]), 8, 'srcOffset and srcLengthOverride');
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, ETC2, data, 48, 8);
    noError('compressedTexSubImage2D');
    assertNear(quarters(), etcColors([0, 3, 3, 2]), 8, 'compressedTexSubImage2D');
    // The offset and the length count elements of the array, not bytes.
    const words = new Uint32Array(data.buffer);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, words, 8);
    noError('a Uint32Array');
    assertNear(quarters(), etcColors([2, 3, 0, 1]), 8, 'a Uint32Array from element 8');
    // A view of a part of a buffer.
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 4, 4, 0, new DataView(data.buffer, 56, 8));
    noError('a DataView');
    assertNear(quarters(), etcColors([1, 1, 1, 1]), 8, 'a DataView');

    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data);
    expectError(gl.INVALID_VALUE, 'eight blocks for four');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data, 40);
    expectError(gl.INVALID_VALUE, 'three blocks after srcOffset');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data, 65);
    expectError(gl.INVALID_VALUE, 'srcOffset beyond the array');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data, 40, 32);
    expectError(gl.INVALID_VALUE, 'srcOffset + srcLengthOverride beyond the array');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, data, 0, 24);
    expectError(gl.INVALID_VALUE, 'srcLengthOverride of three blocks');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, words, 0, 32);
    expectError(gl.INVALID_VALUE, 'srcLengthOverride counted in bytes for a Uint32Array');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, -4, 4, 0, data, 0, 8);
    expectError(gl.INVALID_VALUE, 'a negative width');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 2 ** 30, 2 ** 30, 0, data);
    expectError(gl.INVALID_VALUE, 'a size beyond what a call can say');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 8, 8, 0, data, 0, 32);
    expectError(gl.INVALID_ENUM, 'a format that is not compressed');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, 32, 0);
    expectError(gl.INVALID_OPERATION, 'a size and an offset without a pixel unpack buffer');
    throwsTypeError(() => gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, null), 'null');
    throwsTypeError(() => gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, Array.from(etcBlocks())), 'a plain array');
    throwsTypeError(() => gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, data.buffer), 'an ArrayBuffer');
    noError('a TypeError leaves no error');
    assertNear(quarters(), etcColors([1, 1, 1, 1]), 8, 'the refused calls changed nothing');
    // What the driver checks: the target, and a rectangle outside the texture.
    gl.compressedTexImage2D(gl.TEXTURE_3D, 0, ETC2, 8, 8, 0, data, 0, 32);
    expectError(gl.INVALID_ENUM, 'a target that is not 2D');
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 4, 4, 4, 4, ETC2, data, 0, 8);
    expectError(gl.INVALID_VALUE, 'a block outside the 4x4 texture');
    gl.deleteTexture(texture);
});

test('compressed uploads from a pixel unpack buffer', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    // 4 bytes, then eight blocks.
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, new Uint8Array([9, 9, 9, 9, ...etcBlocks([3, 2, 1, 0]), ...etcBlocks([1, 1, 2, 2])]), gl.STATIC_DRAW);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, 32, 4);
    noError('compressedTexImage2D');
    assertNear(quarters(), etcColors([3, 2, 1, 0]), 8, 'from offset 4');
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, 32, 36);
    noError('compressedTexSubImage2D');
    assertNear(quarters(), etcColors([1, 1, 2, 2]), 8, 'from offset 36, the end of the buffer');

    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, 32, 37);
    expectError(gl.INVALID_OPERATION, '32 bytes from offset 37 of 68');
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, 32, 2 ** 40);
    expectError(gl.INVALID_OPERATION, 'a huge offset');
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, 32, -8);
    expectError(gl.INVALID_VALUE, 'a negative offset');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, 24, 4);
    expectError(gl.INVALID_VALUE, 'a size of three blocks for four');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, 64, 4);
    expectError(gl.INVALID_VALUE, 'a size of eight blocks for four');
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, ETC2, 8, 8, 0, etcBlocks());
    expectError(gl.INVALID_OPERATION, 'an array with a buffer bound');
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, etcBlocks(), 0, 32);
    expectError(gl.INVALID_OPERATION, 'compressedTexSubImage2D: an array with a buffer bound');
    assertNear(quarters(), etcColors([1, 1, 2, 2]), 8, 'the refused calls changed nothing');

    // The buffer is deleted while it is bound: arrays are uploaded again.
    gl.deleteBuffer(buffer);
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 8, 8, ETC2, etcBlocks());
    noError('an array after the bound buffer was deleted');
    assertNear(quarters(), etcColors(), 8, 'an array after the bound buffer was deleted');
    gl.deleteTexture(texture);
});

test('compressedTexImage3D and compressedTexSubImage3D fill the layers of an array texture', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    const layers = new Uint8Array([...etcBlocks([0, 1, 2, 3]), ...etcBlocks([3, 2, 1, 0])]);
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 2, 0, layers);
    noError('compressedTexImage3D');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 0), etcColors([0, 1, 2, 3]), 8, 'layer 0');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 1), etcColors([3, 2, 1, 0]), 8, 'layer 1');
    gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 4, 4, 1, 4, 4, 1, ETC2, layers, 16, 8);
    noError('compressedTexSubImage3D');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 1), etcColors([3, 2, 1, 2]), 8, 'one block of layer 1 replaced');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 0), etcColors([0, 1, 2, 3]), 8, 'layer 0 is as it was');

    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 2, 0, layers, 0, 32);
    expectError(gl.INVALID_VALUE, 'one layer of data for two');
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 3, 0, layers);
    expectError(gl.INVALID_VALUE, 'two layers of data for three');
    gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 8, 8, 2, ETC2, layers, 8);
    expectError(gl.INVALID_VALUE, 'compressedTexSubImage3D: data that is one block short');
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, -1, 0, layers);
    expectError(gl.INVALID_VALUE, 'a negative depth');
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 2, 0, 64, 0);
    expectError(gl.INVALID_OPERATION, 'a size and an offset without a pixel unpack buffer');
    throwsTypeError(() => gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 8, 8, 2, ETC2, null), 'null');

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, new Uint8Array([...etcBlocks([1, 1, 1, 1]), ...etcBlocks([2, 2, 2, 2]), ...etcBlocks([3, 3, 3, 3])]), gl.STATIC_DRAW);
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 2, 0, 64, 32);
    noError('compressedTexImage3D from a buffer');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 0), etcColors([2, 2, 2, 2]), 8, 'layer 0 from the buffer');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 1), etcColors([3, 3, 3, 3]), 8, 'layer 1 from the buffer');
    gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 1, 8, 8, 1, ETC2, 32, 0);
    noError('compressedTexSubImage3D from a buffer');
    assertNear(quarters(gl.TEXTURE_2D_ARRAY, 1), etcColors([1, 1, 1, 1]), 8, 'layer 1 from the start of the buffer');
    gl.compressedTexImage3D(gl.TEXTURE_2D_ARRAY, 0, ETC2, 8, 8, 2, 0, 64, 40);
    expectError(gl.INVALID_OPERATION, '64 bytes from offset 40 of 96');
    gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 8, 8, 2, ETC2, 32, 0);
    expectError(gl.INVALID_VALUE, 'a size of one layer for two');
    gl.compressedTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 8, 8, 2, ETC2, layers);
    expectError(gl.INVALID_OPERATION, 'an array with a buffer bound');
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
});
