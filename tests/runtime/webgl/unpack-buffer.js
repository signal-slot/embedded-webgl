// Texture uploads from the buffer bound to PIXEL_UNPACK_BUFFER.  The last
// argument of the upload is then an offset into the buffer, and the upload
// must stay inside the buffer.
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
const framebuffer = gl.createFramebuffer();
// The pixels of a 2x2 level 0 of a 2D texture, or of a layer of a 2x2 array texture.
const pixelsOf = (texture, layer) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    if (layer === undefined) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    else gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, layer);
    const p = new Uint8Array(16);
    gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return Array.from(p);
};
const range = (from, count) => Array.from({length: count}, (unused, i) => from + i);
// 64 bytes: 0, 1, 2, ...
const data = new Uint8Array(range(0, 64));

test('PIXEL_UNPACK_BUFFER is a binding like the others', () => {
    assertEqual(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING), null);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    assert(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING) === buffer, 'the bound buffer');
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data, gl.STATIC_DRAW);
    assertEqual(gl.getBufferParameter(gl.PIXEL_UNPACK_BUFFER, gl.BUFFER_SIZE), 64);
    const read = new Uint8Array(4);
    gl.getBufferSubData(gl.PIXEL_UNPACK_BUFFER, 8, read);
    assertEqual(Array.from(read), [8, 9, 10, 11]);
    noError();
    // WebGL keeps index buffers apart.
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, indices);
    expectError(gl.INVALID_OPERATION, 'an index buffer');
    assert(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING) === buffer, 'the binding did not change');
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.deleteBuffer(buffer);
    assertEqual(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING), null, 'deleting the buffer unbinds it');
    noError();
});

test('texImage2D and texSubImage2D read from the buffer at an offset', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data, gl.STATIC_DRAW);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 4);
    noError('texImage2D');
    assertEqual(pixelsOf(texture), range(4, 16), 'texImage2D from offset 4');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 1, 0, 1, 2, gl.RGBA, gl.UNSIGNED_BYTE, 56);
    noError('texSubImage2D');
    assertEqual(pixelsOf(texture), [...range(4, 4), ...range(56, 4), ...range(12, 4), ...range(60, 4)], 'texSubImage2D from offset 56, the end of the buffer');

    // Outside the buffer.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 49);
    expectError(gl.INVALID_OPERATION, 'texImage2D: 16 bytes from offset 49 of 64');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 64);
    expectError(gl.INVALID_OPERATION, 'texSubImage2D: an offset at the end');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 2 ** 40);
    expectError(gl.INVALID_OPERATION, 'texSubImage2D: a huge offset');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, -4);
    expectError(gl.INVALID_VALUE, 'a negative offset');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2 ** 15, 2 ** 15, 0, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'an image far larger than the buffer');
    // The row padding counts: two rows of 3 bytes are 4 + 3 bytes with an alignment of 4.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 3, 2, 0, gl.RED, gl.UNSIGNED_BYTE, 58);
    expectError(gl.INVALID_OPERATION, 'padded rows beyond the end');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 3, 2, 0, gl.RED, gl.UNSIGNED_BYTE, 57);
    noError('padded rows that just fit');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 4);

    // With a buffer bound, the forms that take the pixels themselves are refused.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16));
    expectError(gl.INVALID_OPERATION, 'texImage2D with an array');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    expectError(gl.INVALID_OPERATION, 'texImage2D with null');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16));
    expectError(gl.INVALID_OPERATION, 'texSubImage2D with an array');
    const image = document.createElement('canvas');
    image.width = image.height = 2;
    image.getContext('2d').fillRect(0, 0, 2, 2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    expectError(gl.INVALID_OPERATION, 'texImage2D with an image');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    expectError(gl.INVALID_OPERATION, 'texSubImage2D with an image');
    // The WebGL-only unpack parameters cannot be applied to a buffer.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'UNPACK_FLIP_Y_WEBGL');
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'UNPACK_PREMULTIPLY_ALPHA_WEBGL');
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    assertEqual(pixelsOf(texture), range(4, 16), 'the refused calls changed nothing');

    // The size is the buffer's size now, not the one it had.
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, 8, gl.STATIC_DRAW);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'the buffer became smaller');
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
});

test('texImage3D and texSubImage3D read from the buffer at an offset', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data, gl.STATIC_DRAW);
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 8);
    noError('texImage3D');
    assertEqual(pixelsOf(texture, 0), range(8, 16), 'layer 0');
    assertEqual(pixelsOf(texture, 1), range(24, 16), 'layer 1');
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 1, 2, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, 48);
    noError('texSubImage3D');
    assertEqual(pixelsOf(texture, 1), range(48, 16), 'layer 1 from offset 48, the end of the buffer');
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 2, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 36);
    expectError(gl.INVALID_OPERATION, 'texImage3D: 32 bytes from offset 36 of 64');
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 2, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 33);
    expectError(gl.INVALID_OPERATION, 'texSubImage3D: 32 bytes from offset 33 of 64');
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 2, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(32));
    expectError(gl.INVALID_OPERATION, 'texSubImage3D with an array');
    assertEqual(pixelsOf(texture, 0), range(8, 16), 'the refused calls changed nothing');
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
});

test('without a buffer bound, an offset is refused and arrays are uploaded', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'texImage2D with an offset');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, data.subarray(16, 32));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    expectError(gl.INVALID_OPERATION, 'texSubImage2D with an offset');
    assertEqual(pixelsOf(texture), range(16, 16));

    // A buffer that is deleted while it is bound is no longer bound: the
    // next upload takes its pixels from the array again.
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data, gl.STATIC_DRAW);
    gl.deleteBuffer(buffer);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, data.subarray(40, 56));
    noError('an upload from an array after the bound buffer was deleted');
    assertEqual(pixelsOf(texture), range(40, 16));
    gl.deleteTexture(texture);
});

test('resizing the canvas with a buffer bound keeps the binding', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data, gl.STATIC_DRAW);
    canvas.width = 24;
    noError('the new drawing buffer');
    assert(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING) === buffer, 'the binding');
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, 20);
    assertEqual(pixelsOf(texture), range(20, 16), 'an upload from the buffer afterwards');
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const p = new Uint8Array(4);
    gl.readPixels(20, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
    assertEqual(Array.from(p), [255, 0, 0, 255], 'the new drawing buffer is drawn into');
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.deleteBuffer(buffer);
    gl.deleteTexture(texture);
    noError();
});

// The last row of an image needs no padding, so an image may end exactly
// where the buffer ends.  Some drivers refuse that; the runtime then uploads
// the image in parts.  Rows of 3 bytes with the alignment of 4 are 4 bytes apart.
test('an image whose last row ends at the end of the buffer', () => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, data, gl.STATIC_DRAW);
    // The red channel of `rows` rows of 3 pixels of a 2D texture, or of a layer of an array texture.
    const redOf = (texture, rows, layer) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        if (layer === undefined) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        else gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, layer);
        const p = new Uint8Array(3 * rows * 4);
        gl.readPixels(0, 0, 3, rows, gl.RGBA, gl.UNSIGNED_BYTE, p);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return Array.from(p).filter((unused, i) => i % 4 === 0);
    };
    const zeros = (count) => new Uint8Array(count);

    const flat = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, flat);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 3, 2, 0, gl.RED, gl.UNSIGNED_BYTE, 57);
    noError('texImage2D');
    assertEqual(redOf(flat, 2), [57, 58, 59, 61, 62, 63], 'texImage2D: two rows from offset 57');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 3, 1, 0, gl.RED, gl.UNSIGNED_BYTE, 61);
    noError('texImage2D, one row');
    assertEqual(redOf(flat, 1), [61, 62, 63], 'texImage2D: one row from offset 61');
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 3, 3, 0, gl.RED, gl.UNSIGNED_BYTE, 0);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 1, 3, 2, gl.RED, gl.UNSIGNED_BYTE, 57);
    noError('texSubImage2D');
    assertEqual(redOf(flat, 3), [0, 1, 2, 57, 58, 59, 61, 62, 63], 'texSubImage2D: rows 1 and 2 from offset 57');
    assertEqual(gl.getParameter(gl.UNPACK_ALIGNMENT), 4, 'the alignment is as the page set it');
    // The next upload still uses the alignment of 4.
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 3, 2, gl.RED, gl.UNSIGNED_BYTE, 8);
    assertEqual(redOf(flat, 2), [8, 9, 10, 12, 13, 14], 'an upload after it');

    // Two layers of two rows: 3 padded rows and one that is not, 15 bytes.
    const layers = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, layers);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, 3, 2, 2, 0, gl.RED, gl.UNSIGNED_BYTE, 49);
    noError('texImage3D');
    assertEqual([redOf(layers, 2, 0), redOf(layers, 2, 1)], [[49, 50, 51, 53, 54, 55], [57, 58, 59, 61, 62, 63]], 'texImage3D from offset 49');
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, 3, 2, 3, 0, gl.RED, gl.UNSIGNED_BYTE, zeros(18));
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, buffer);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 1, 3, 2, 2, gl.RED, gl.UNSIGNED_BYTE, 49);
    noError('texSubImage3D');
    assertEqual([redOf(layers, 2, 0), redOf(layers, 2, 1), redOf(layers, 2, 2)],
        [[0, 0, 0, 0, 0, 0], [49, 50, 51, 53, 54, 55], [57, 58, 59, 61, 62, 63]], 'texSubImage3D: layers 1 and 2 from offset 49');
    assert(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING) === buffer, 'the buffer is still bound');

    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.deleteBuffer(buffer);
    gl.deleteTexture(flat);
    gl.deleteTexture(layers);
});
