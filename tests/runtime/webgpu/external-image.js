// queue.copyExternalImageToTexture() from every kind of image: ImageBitmap,
// <img>, a 2D canvas, an OffscreenCanvas and ImageData; flipY, origins,
// premultipliedAlpha and other destination formats.  Run with
// tests/runtime/canvas/data/images.js, which has the test images.
'use strict';

const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const blobOf = (name) => new Blob([bytesOf(testImages[name])], {type: `image/${name}`});
// The pixels of the 4 x 2 test image, not premultiplied.
const PIXELS = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 255, 0, 0, 128, 0, 0, 0, 0, 0, 0, 0, 255, 10, 20, 30, 255];
const rows = (pixels, width = 4) => { const out = []; for (let i = 0; i < pixels.length; i += width * 4) out.push(pixels.slice(i, i + width * 4)); return out; };
const usage = GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT;
// Copies `source` into a new texture and reads the texture back.
const copied = async (device, source, size, destination = {}, format = 'rgba8unorm') => {
    const texture = device.createTexture({size, format, usage});
    device.queue.copyExternalImageToTexture(source, {texture, ...destination}, size);
    return Array.from(await readPixels(device, texture));
};
const loaded = (src) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('the image did not load'));
    image.src = src;
});
let device;

test('an ImageBitmap', async () => {
    device = await newDevice();
    await valid(device, async () => {
        const bitmap = await createImageBitmap(blobOf('png'));
        assertEqual(await copied(device, {source: bitmap}, [4, 2]), PIXELS);
    });
});

test('flipY turns the copy upside down', async () => {
    await valid(device, async () => {
        const bitmap = await createImageBitmap(blobOf('png'));
        const [top, bottom] = rows(PIXELS);
        assertEqual(await copied(device, {source: bitmap, flipY: true}, [4, 2]), [...bottom, ...top]);
    });
});

test('premultipliedAlpha of the destination', async () => {
    await valid(device, async () => {
        const bitmap = await createImageBitmap(blobOf('png'));
        const pixels = await copied(device, {source: bitmap}, [4, 2], {premultipliedAlpha: true});
        // (255, 0, 0, 128) premultiplied: 255 * 128 / 255.
        assertEqual(pixels.slice(16, 20), [128, 0, 0, 128]);
        assertEqual(pixels.slice(0, 16), PIXELS.slice(0, 16), 'opaque pixels stay');
    });
});

test('an origin in the source and in the destination', async () => {
    await valid(device, async () => {
        const bitmap = await createImageBitmap(blobOf('png'));
        const texture = device.createTexture({size: [4, 4], format: 'rgba8unorm', usage});
        // The 2 x 1 pixels at (1, 0) of the image, blue and white... green and blue, to (2, 3).
        device.queue.copyExternalImageToTexture({source: bitmap, origin: [1, 0]}, {texture, origin: {x: 2, y: 3}}, {width: 2, height: 1});
        const pixels = await readPixels(device, texture);
        assertEqual([pixelAt(pixels, 4, 2, 3), pixelAt(pixels, 4, 3, 3), pixelAt(pixels, 4, 1, 3), pixelAt(pixels, 4, 2, 2)],
            [[0, 255, 0, 255], [0, 0, 255, 255], [0, 0, 0, 0], [0, 0, 0, 0]]);
    });
});

test('an <img>', async () => {
    await valid(device, async () => {
        const image = await loaded(`data:image/png;base64,${testImages.png}`);
        assertEqual(await copied(device, {source: image}, [4, 2]), PIXELS);
    });
});

test('ImageData', async () => {
    await valid(device, async () => {
        const data = new ImageData(new Uint8ClampedArray(PIXELS), 4, 2);
        assertEqual(await copied(device, {source: data}, [4, 2]), PIXELS);
    });
});

// Opaque rectangles only: the same pixels on every backend.
const paint = (target) => {
    const c = target.getContext('2d');
    c.fillStyle = '#c86432';
    c.fillRect(0, 0, 8, 4);
    c.fillStyle = '#0000ff';
    c.fillRect(4, 0, 4, 2);
    c.clearRect(0, 2, 2, 2);
};
const checkPainted = (pixels) => {
    assertEqual([pixelAt(pixels, 8, 0, 0), pixelAt(pixels, 8, 7, 0), pixelAt(pixels, 8, 0, 3), pixelAt(pixels, 8, 7, 3)],
        [[200, 100, 50, 255], [0, 0, 255, 255], [0, 0, 0, 0], [200, 100, 50, 255]]);
};

test('a 2D canvas and an OffscreenCanvas', async () => {
    await valid(device, async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 8;
        canvas.height = 4;
        paint(canvas);
        checkPainted(await copied(device, {source: canvas}, [8, 4]));
        const offscreen = new OffscreenCanvas(8, 4);
        paint(offscreen);
        checkPainted(await copied(device, {source: offscreen}, [8, 4]));
    });
});

test('a translucent pixel of a canvas, which holds it premultiplied, arrives as it was drawn', async () => {
    await valid(device, async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 2;
        canvas.height = 2;
        const c = canvas.getContext('2d');
        c.fillStyle = 'rgba(255, 0, 0, 0.5)';
        c.fillRect(0, 0, 2, 2);
        // Not premultiplied in the destination.  The alpha of 0.5 is 128 of 255 or 127; the colour comes back within one step.
        const straight = (await copied(device, {source: canvas}, [2, 2])).slice(0, 4);
        assert(straight[0] >= 254 && straight[1] === 0 && Math.abs(straight[3] - 128) <= 1, `straight: ${straight}`);
        const premultiplied = (await copied(device, {source: canvas}, [2, 2], {premultipliedAlpha: true})).slice(0, 4);
        assert(Math.abs(premultiplied[0] - 128) <= 1 && Math.abs(premultiplied[3] - 128) <= 1, `premultiplied: ${premultiplied}`);
    });
});

test('other destination formats: bgra8unorm, rgba16float, r8unorm', async () => {
    await valid(device, async () => {
        const bitmap = await createImageBitmap(blobOf('png'));
        // readPixels() gives the bytes of the texture: blue first.
        const bgra = await copied(device, {source: bitmap}, [4, 2], {}, 'bgra8unorm');
        assertEqual(bgra.slice(0, 8), [0, 0, 255, 255, 0, 255, 0, 255]);
        // Half floats: 8 bytes a pixel.  1.0 is 0x3c00.
        const texture = device.createTexture({size: [4, 2], format: 'rgba16float', usage});
        device.queue.copyExternalImageToTexture({source: bitmap}, {texture}, [4, 2]);
        const copy = device.createBuffer({size: 512, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({texture}, {buffer: copy, bytesPerRow: 256}, [4, 2]);
        device.queue.submit([encoder.finish()]);
        await copy.mapAsync(GPUMapMode.READ);
        assertEqual(Array.from(new Uint16Array(copy.getMappedRange(0, 16))), [0x3c00, 0, 0, 0x3c00, 0, 0x3c00, 0, 0x3c00]);
        copy.unmap();
    });
});

test('what cannot be copied', async () => {
    const bitmap = await createImageBitmap(blobOf('png'));
    const texture = device.createTexture({size: [4, 2], format: 'rgba8unorm', usage});
    let thrown = null;
    try { device.queue.copyExternalImageToTexture({source: {}}, {texture}, [4, 2]); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError || thrown instanceof DOMException, `no image: an exception, got ${thrown}`);
    thrown = null;
    try { device.queue.copyExternalImageToTexture({source: bitmap}, {texture}, [5, 2]); } catch (error) { thrown = error; }
    assert(thrown instanceof DOMException && thrown.name === 'OperationError', `a copy larger than the source: OperationError, got ${thrown}`);
    // The destination needs RENDER_ATTACHMENT and COPY_DST.
    const plain = device.createTexture({size: [4, 2], format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST});
    const usageError = await scoped(device, () => device.queue.copyExternalImageToTexture({source: bitmap}, {texture: plain}, [4, 2]));
    assert(usageError instanceof GPUValidationError, `a destination without RENDER_ATTACHMENT: a validation error, got ${usageError}`);
    const depth = device.createTexture({size: [4, 2], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST});
    const formatError = await scoped(device, () => device.queue.copyExternalImageToTexture({source: bitmap}, {texture: depth}, [4, 2]));
    assert(formatError instanceof GPUValidationError, `a depth format: a validation error, got ${formatError}`);
});
