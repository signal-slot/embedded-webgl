// Images on their way into WebGL textures and out of a canvas:
//
//  - PNG, JPEG and WebP files, decoded by createImageBitmap and by an <img>
//    (data URL and object URL), uploaded and read back from the texture;
//  - a canvas written as a file (toDataURL, toBlob, convertToBlob) and that
//    file decoded again;
//  - text drawn on a 2D canvas that is then used as a texture.
//
// Every check reads pixels back.  Where a tolerance is used, the comment
// beside it says why.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 32;
canvas.height = 16;
const gl = canvas.getContext('webgl2', {antialias: false, alpha: true, preserveDrawingBuffer: true});

const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const blobOf = (name) => new Blob([bytesOf(testImages[name])], {type: `image/${name}`});
// The pixels of the 4 x 2 test image (PNG and lossless WebP), not premultiplied.
const PIXELS = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 255, 0, 0, 128, 0, 0, 0, 0, 0, 0, 0, 255, 10, 20, 30, 255];
const noError = (message) => assertEqual(gl.getError(), gl.NO_ERROR, message || 'getError');
const near = (actual, expected, tolerance, message) => {
    const ok = actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
    if (!ok) throw new Error(`${message ?? ''}: expected ${JSON.stringify(expected)} ±${tolerance}, got ${JSON.stringify(actual)}`);
};
// The largest difference between two arrays of the same length.
const distance = (a, b) => a.reduce((most, v, i) => Math.max(most, Math.abs(v - b[i])), a.length === b.length ? 0 : Infinity);

const framebuffer = gl.createFramebuffer();
// Uploads an image as a texture and reads the texture back: the first row
// read is the first row uploaded, which is the top row of the image.
const textureOf = (image, width, height) => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    noError('texImage2D');
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE, 'the texture has the size of the image');
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteTexture(texture);
    noError('reading the texture');
    return Array.from(pixels);
};
const loaded = (src) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`the image did not load: ${src.slice(0, 40)}`));
    image.src = src;
});
// The 8 x 8 JPEG test image has one colour.  JPEG stores it as YCbCr, and
// decoders round the way back to RGB differently: a few steps are allowed.
const JPEG_COLOR = [200, 100, 50, 255], JPEG_TOLERANCE = 3;
const solid = (color, count) => Array.from({length: count * 4}, (unused, i) => color[i % 4]);

test('createImageBitmap: PNG, WebP and JPEG files become textures with the pixels of the file', async () => {
    for (const name of ['png', 'webp']) {
        // Both files are lossless, and "none" keeps the pixels as they are: exact.
        const bitmap = await createImageBitmap(blobOf(name), {premultiplyAlpha: 'none'});
        assertEqual([bitmap.width, bitmap.height], [4, 2], name);
        assertEqual(textureOf(bitmap, 4, 2), PIXELS, name);
    }
    const jpeg = await createImageBitmap(blobOf('jpeg'));
    assertEqual([jpeg.width, jpeg.height], [8, 8], 'jpeg');
    near(textureOf(jpeg, 8, 8), solid(JPEG_COLOR, 64), JPEG_TOLERANCE, 'jpeg');
});

test('createImageBitmap options reach the texture: flipY and premultiplyAlpha', async () => {
    const rows = (pixels) => [pixels.slice(0, 16), pixels.slice(16)];
    const flipped = await createImageBitmap(blobOf('png'), {imageOrientation: 'flipY', premultiplyAlpha: 'none'});
    assertEqual(textureOf(flipped, 4, 2), [...rows(PIXELS)[1], ...rows(PIXELS)[0]], 'flipY');
    // Without premultiplyAlpha a bitmap is premultiplied, as in a browser.
    // Only one pixel of the image is translucent: (255, 0, 0, 128) becomes 255 * 128 / 255.
    const PREMULTIPLIED = [...PIXELS.slice(0, 16), 128, 0, 0, 128, ...PIXELS.slice(20)];
    const bitmap = await createImageBitmap(blobOf('png'));
    assertEqual(textureOf(bitmap, 4, 2), PREMULTIPLIED, 'the default premultiplies');
    assertEqual(textureOf(await createImageBitmap(blobOf('png'), {premultiplyAlpha: 'premultiply'}), 4, 2), PREMULTIPLIED, 'premultiply');
    const straight = await createImageBitmap(blobOf('png'), {premultiplyAlpha: 'none'});
    assertEqual(textureOf(straight, 4, 2), PIXELS, 'none');
    // A bitmap made from a bitmap keeps what the first one has, unless told otherwise.
    assertEqual(textureOf(await createImageBitmap(straight), 4, 2), PIXELS, 'a copy of a "none" bitmap');
    assertEqual(textureOf(await createImageBitmap(straight, {premultiplyAlpha: 'premultiply'}), 4, 2), PREMULTIPLIED, 'a premultiplied copy');
    assertEqual(textureOf(await createImageBitmap(bitmap, 0, 0, 4, 2), 4, 2), PREMULTIPLIED, 'a copy of a default bitmap');

    // WebGL ignores UNPACK_FLIP_Y_WEBGL and UNPACK_PREMULTIPLY_ALPHA_WEBGL for an ImageBitmap ...
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const ignored = [textureOf(straight, 4, 2), textureOf(bitmap, 4, 2)];
    // ... but not for an <img>, though the runtime keeps its pixels in a bitmap too.
    const image = await loaded(URL.createObjectURL(blobOf('png')));
    const honoured = textureOf(image, 4, 2);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    assertEqual(ignored, [PIXELS, PREMULTIPLIED], 'the unpack parameters do not apply to an ImageBitmap');
    assertEqual(honoured, [...rows(PREMULTIPLIED)[1], ...rows(PREMULTIPLIED)[0]], 'they apply to an <img>');
    assertEqual(textureOf(image, 4, 2), PIXELS, 'an <img> without them');

    let error;
    try { await createImageBitmap(blobOf('png'), {premultiplyAlpha: 'yes'}); } catch (e) { error = e; }
    assert(error instanceof TypeError, `an unknown premultiplyAlpha: ${error}`);
});

test('an <img> loads PNG, WebP and JPEG from a data URL and from an object URL, and becomes a texture', async () => {
    for (const name of ['png', 'webp', 'jpeg']) {
        const url = URL.createObjectURL(blobOf(name));
        for (const [how, src] of [['data URL', `data:image/${name};base64,${testImages[name]}`], ['object URL', url]]) {
            const image = await loaded(src);
            const lossless = name !== 'jpeg';
            assertEqual([image.naturalWidth, image.naturalHeight], lossless ? [4, 2] : [8, 8], `${name}, ${how}: size`);
            const pixels = textureOf(image, image.naturalWidth, image.naturalHeight);
            if (lossless) assertEqual(pixels, PIXELS, `${name}, ${how}`);
            else near(pixels, solid(JPEG_COLOR, 64), JPEG_TOLERANCE, `${name}, ${how}`);
        }
        URL.revokeObjectURL(url);
    }
});

// A 16 x 8 picture with opaque and translucent parts, drawn with rectangles
// only: its pixels are the same on every backend.
const paint = (target) => {
    const ctx = target.getContext('2d');
    ctx.fillStyle = '#c86432';
    ctx.fillRect(0, 0, 16, 8);
    ctx.fillStyle = '#0000ff';
    ctx.fillRect(8, 0, 8, 4);
    ctx.clearRect(0, 4, 4, 4);
    ctx.fillStyle = 'rgba(0, 255, 0, 0.5)';
    ctx.fillRect(0, 4, 4, 4);
    return Array.from(ctx.getImageData(0, 0, 16, 8).data);
};
const decoded = async (blob) => {
    // "none": the test compares with pixels that are not premultiplied.
    const bitmap = await createImageBitmap(blob, {premultiplyAlpha: 'none'});
    assertEqual([bitmap.width, bitmap.height], [16, 8], `size of the decoded ${blob.type}`);
    return textureOf(bitmap, 16, 8);
};
const blobOfDataUrl = (url) => {
    const [, type, data] = /^data:([^;]+);base64,(.*)$/.exec(url);
    return new Blob([bytesOf(data)], {type});
};
// What a round trip through each format may change.
//  - PNG keeps every pixel.
//  - JPEG has no alpha (the picture is put on black) and loses detail: the
//    opaque parts are compared, away from the edges between the colours.
//  - WebP: the Qt adapter writes it with loss, the adapter without Qt writes
//    it without loss (its WebP library has no lossy encoder).  The check
//    accepts what a lossy file gives, so it holds for both.
// Measured at the quality 0.95 used here: JPEG is off by up to 3 on both
// adapters, WebP by up to 3 with Qt and by 0 without.  6 leaves room for
// another version of an encoder, and still tells the colours apart.
const LOSSY_TOLERANCE = 6;
const checkRoundTrip = (type, back, original, how) => {
    if (type === 'image/png') {
        assertEqual(back, original, `${how}: PNG keeps every pixel`);
        return;
    }
    // The middle of the two opaque areas: (4, 2) in the first colour, (12, 2) in the blue one.
    for (const [x, y] of [[4, 2], [12, 2], [12, 6]]) {
        const i = (y * 16 + x) * 4;
        near(back.slice(i, i + 4), original.slice(i, i + 4), LOSSY_TOLERANCE, `${how}: ${type} at ${x},${y}`);
    }
    // The translucent area: JPEG has no alpha, so it is opaque there.
    const alpha = back[(6 * 16 + 2) * 4 + 3];
    if (type === 'image/jpeg') assertEqual(alpha, 255, `${how}: JPEG is opaque`);
    else assert(Math.abs(alpha - 128) <= LOSSY_TOLERANCE, `${how}: WebP keeps alpha, got ${alpha}`);
};

test('a 2D canvas element round trip: toDataURL and toBlob, decoded again', async () => {
    const element = document.createElement('canvas');
    element.width = 16;
    element.height = 8;
    const original = paint(element);
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
        const url = element.toDataURL(type, 0.95);
        assert(url.startsWith(`data:${type};base64,`), `toDataURL(${type}) starts with ${url.slice(0, 30)}`);
        checkRoundTrip(type, await decoded(blobOfDataUrl(url)), original, 'toDataURL');
        // The same file as an <img>.
        const image = await loaded(url);
        checkRoundTrip(type, textureOf(image, 16, 8), original, 'toDataURL, <img>');
        const blob = await new Promise((resolve) => element.toBlob(resolve, type, 0.95));
        assertEqual(blob.type, type, 'toBlob: type');
        checkRoundTrip(type, await decoded(blob), original, 'toBlob');
    }
    // Without a type: PNG.
    assert(element.toDataURL().startsWith('data:image/png;base64,'), 'toDataURL()');
    assertEqual((await new Promise((resolve) => element.toBlob(resolve))).type, 'image/png', 'toBlob(callback)');
});

test('an OffscreenCanvas round trip: convertToBlob, decoded again', async () => {
    const offscreen = new OffscreenCanvas(16, 8);
    const original = paint(offscreen);
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
        const blob = await offscreen.convertToBlob({type, quality: 0.95});
        assertEqual(blob.type, type, 'convertToBlob: type');
        checkRoundTrip(type, await decoded(blob), original, 'convertToBlob');
    }
});

test('the WebGL canvas round trip: toDataURL gives the drawing buffer, the top row first', async () => {
    // The lower half red, the upper half blue (WebGL counts rows from the bottom).
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 32, 8);
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.scissor(0, 8, 32, 8);
    gl.clearColor(0, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
    const bitmap = await createImageBitmap(blobOfDataUrl(canvas.toDataURL()));
    assertEqual([bitmap.width, bitmap.height], [32, 16]);
    const pixels = textureOf(bitmap, 32, 16);
    // An image has its top row first: blue.
    assertEqual([pixels.slice(0, 4), pixels.slice(15 * 32 * 4, 15 * 32 * 4 + 4)], [[0, 0, 255, 255], [255, 0, 0, 255]]);
});

// The canvas a page would use for a label: white text on an opaque
// background.  Returns its pixels.
const label = (target, text) => {
    const ctx = target.getContext('2d');
    ctx.fillStyle = '#102040';
    ctx.fillRect(0, 0, target.width, target.height);
    ctx.fillStyle = '#ffffff';
    ctx.font = '40px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(text, target.width / 2, target.height / 2);
    return Array.from(ctx.getImageData(0, 0, target.width, target.height).data);
};
// How many pixels are nearly white.
const ink = (pixels) => {
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 200 && pixels[i + 1] > 200 && pixels[i + 2] > 200) count++;
    return count;
};

test('text on a 2D canvas becomes a texture: Latin and Japanese', () => {
    for (const text of ['Ag', '東京']) {
        for (const target of [new OffscreenCanvas(128, 64), Object.assign(document.createElement('canvas'), {width: 128, height: 64})]) {
            const kind = target instanceof OffscreenCanvas ? 'OffscreenCanvas' : 'canvas element';
            const drawn = label(target, text);
            // Two 40 pixel characters have far more than 150 white pixels;
            // a font without the glyphs would leave none, or small boxes.
            assert(ink(drawn) > 150, `${kind}, "${text}": the text was drawn (${ink(drawn)} white pixels)`);
            // The canvas is opaque, so the upload changes nothing: exact.
            assertEqual(distance(textureOf(target, 128, 64), drawn), 0, `${kind}, "${text}": the texture has the pixels of the canvas`);
        }
    }
    // The two texts are different pictures: the glyphs are not all one fallback box.
    const a = label(new OffscreenCanvas(128, 64), '東京'), b = label(new OffscreenCanvas(128, 64), '京東');
    assert(distance(a, b) > 100, 'different glyphs for different characters');
});

test('text on a transparent canvas: premultiplied in the canvas, straight alpha on request', () => {
    const target = new OffscreenCanvas(64, 64), ctx = target.getContext('2d');
    ctx.fillStyle = '#ff8000';
    ctx.font = 'bold 48px sans-serif';
    ctx.fillText('E', 12, 52);
    const drawn = Array.from(ctx.getImageData(0, 0, 64, 64).data);
    const straight = textureOf(target, 64, 64);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const premultiplied = textureOf(target, 64, 64);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    let opaque = 0, edge = 0;
    for (let i = 0; i < drawn.length; i += 4) {
        const alpha = drawn[i + 3];
        assertEqual([straight[i + 3], premultiplied[i + 3]], [alpha, alpha], 'alpha');
        if (alpha === 255) {
            opaque++;
            assertEqual([straight.slice(i, i + 3), premultiplied.slice(i, i + 3)], [[255, 128, 0], [255, 128, 0]], 'an opaque pixel of the letter');
        } else if (alpha > 0) {
            edge++;
            // An edge pixel holds colour * alpha in the canvas.  Dividing by
            // alpha and multiplying again each round once: one step.
            near(premultiplied.slice(i, i + 3), [alpha, Math.round(128 * alpha / 255), 0], 1, `an edge pixel, premultiplied, alpha ${alpha}`);
        } else {
            assertEqual(premultiplied.slice(i, i + 3), [0, 0, 0], 'outside the letter');
        }
    }
    assert(opaque > 200 && edge > 20, `the letter has a body and anti-aliased edges: ${opaque} and ${edge} pixels`);
});
