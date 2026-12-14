// A canvas with a WebGPU context: what is drawn to its texture is shown on
// the surface when the frame ends.  The saved frame is read back and compared.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 64;
canvas.height = 32;
const context = canvas.getContext('webgpu');
const format = navigator.gpu.getPreferredCanvasFormat();
let device;
const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST;

// A draw that throws fails the test; it must not leave the test waiting for ever.
const frame = (draw) => new Promise((resolve, reject) => requestAnimationFrame(() => { try { draw(); resolve(); } catch (error) { reject(error); } }));
// The newest frame of the surface: {width, height, data}, premultiplied, top row first.
// The frame is shown when the animation frame ends.
const shown = async () => {
    await sleep(50);
    const image = __runner.frame();
    assert(image, 'a frame');
    return {width: image.width, height: image.height, data: new Uint8Array(image.data)};
};
const at = (image, x, y) => Array.from(image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
const near = (actual, expected, message) => {
    assert(actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= 1), `${message || ''}: expected ${expected}, got ${actual}`);
};
// Clears the texture of the canvas, and then a rectangle of it to another colour.
const clear = (color, rect, rectColor) => {
    const texture = context.getCurrentTexture();
    const encoder = device.createCommandEncoder();
    encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: color}]}).end();
    if (rect) {
        const part = device.createTexture({size: [rect[2], rect[3]], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
        encoder.beginRenderPass({colorAttachments: [{view: part.createView(), loadOp: 'clear', storeOp: 'store', clearValue: rectColor}]}).end();
        encoder.copyTextureToTexture({texture: part}, {texture, origin: [rect[0], rect[1]]}, [rect[2], rect[3]]);
    }
    device.queue.submit([encoder.finish()]);
    return texture;
};

test('getContext("webgpu") gives a GPUCanvasContext', async () => {
    assert(context instanceof GPUCanvasContext, 'a GPUCanvasContext');
    assert(canvas.getContext('webgpu') === context, 'the same context again');
    assert(canvas.getContext('webgl2') === null && canvas.getContext('2d') === null, 'no other context for the canvas');
    assert(context.canvas === canvas, 'canvas');
    assertEqual(context.getConfiguration(), null);
    let thrown = null;
    try { context.getCurrentTexture(); } catch (error) { thrown = error; }
    assert(thrown instanceof DOMException && thrown.name === 'InvalidStateError', `not configured: InvalidStateError, got ${thrown}`);
    device = await newDevice();
});

test('configure() and getCurrentTexture()', async () => {
    let thrown = null;
    try { context.configure({device, format: 'rgba8unorm-srgb'}); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `a format that no canvas has is a TypeError, got ${thrown}`);
    context.configure({device, format, alphaMode: 'premultiplied'});
    const configuration = context.getConfiguration();
    assertEqual([configuration.format, configuration.alphaMode, configuration.usage, configuration.colorSpace, configuration.viewFormats, configuration.toneMapping],
        [format, 'premultiplied', GPUTextureUsage.RENDER_ATTACHMENT, 'srgb', [], {mode: 'standard'}]);
    assert(configuration.device === device, 'device');
    const texture = context.getCurrentTexture();
    assert(texture instanceof GPUTexture, 'a GPUTexture');
    assertEqual([texture.width, texture.height, texture.format, texture.usage, texture.dimension, texture.sampleCount, texture.mipLevelCount],
        [64, 32, format, GPUTextureUsage.RENDER_ATTACHMENT, '2d', 1, 1]);
    assert(context.getCurrentTexture() === texture, 'the same texture during a frame');
    // For the tests below, which copy into the texture.
    context.configure({device, format, alphaMode: 'premultiplied', usage});
    assertEqual(context.getCurrentTexture().usage, usage);
});

test('what a frame draws is shown, top row first', async () => {
    await valid(device, async () => {
        // Red, with a green rectangle in the top left corner.
        await frame(() => clear([1, 0, 0, 1], [0, 0, 16, 8], [0, 1, 0, 1]));
        const image = await shown();
        assertEqual([image.width, image.height], [64, 32]);
        assertEqual(at(image, 0, 0), [0, 255, 0, 255], 'top left');
        assertEqual(at(image, 15, 7), [0, 255, 0, 255], 'inside the rectangle');
        assertEqual(at(image, 16, 8), [255, 0, 0, 255], 'beside the rectangle');
        assertEqual(at(image, 63, 31), [255, 0, 0, 255], 'bottom right');
    });
});

test('the texture of a frame is gone when the frame is over', async () => {
    let first;
    await frame(() => { first = clear([0, 0, 1, 1]); });
    await sleep(50);
    const second = context.getCurrentTexture();
    assert(second !== first, 'a new texture');
    const error = await scoped(device, () => {
        const encoder = device.createCommandEncoder();
        encoder.beginRenderPass({colorAttachments: [{view: first.createView(), loadOp: 'clear', storeOp: 'store'}]}).end();
        device.queue.submit([encoder.finish()]);
    });
    assert(error instanceof GPUValidationError, `the old texture is destroyed: a validation error, got ${error}`);
});

test('a draw outside an animation frame is shown too', async () => {
    clear([0, 1, 1, 1]);
    assertEqual(at(await shown(), 5, 5), [0, 255, 255, 255]);
});

test('alphaMode "premultiplied" keeps the alpha, "opaque" drops it', async () => {
    // Premultiplied: half red at half alpha.
    await frame(() => clear([0.5, 0, 0, 0.5]));
    near(at(await shown(), 5, 5), [128, 0, 0, 128], 'premultiplied');
    context.configure({device, format, usage});
    assertEqual(context.getConfiguration().alphaMode, 'opaque');
    await frame(() => clear([0.5, 0, 0, 0.5]));
    near(at(await shown(), 5, 5), [128, 0, 0, 255], 'opaque');
});

test('a canvas format with another byte order, and one of 16 bits', async () => {
    for (const other of ['bgra8unorm', 'rgba16float']) {
        await valid(device, async () => {
            context.configure({device, format: other});
            await frame(() => {
                const encoder = device.createCommandEncoder();
                encoder.beginRenderPass({colorAttachments: [{view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [1, 0.5, 0, 1]}]}).end();
                device.queue.submit([encoder.finish()]);
            });
            near(at(await shown(), 5, 5), [255, 128, 0, 255], other);
        });
    }
    context.configure({device, format, usage});
});

test('a new size of the canvas gives a texture of that size', async () => {
    const before = context.getCurrentTexture();
    canvas.width = 40;
    canvas.height = 20;
    const texture = context.getCurrentTexture();
    assert(texture !== before, 'a new texture');
    assertEqual([texture.width, texture.height], [40, 20]);
    await frame(() => clear([1, 1, 0, 1], [39, 19, 1, 1], [0, 0, 1, 1]));
    const image = await shown();
    assertEqual([image.width, image.height], [40, 20]);
    assertEqual([at(image, 0, 0), at(image, 39, 19)], [[255, 255, 0, 255], [0, 0, 255, 255]]);
});

test('the canvas is an image: copyExternalImageToTexture() and toDataURL() see the frame being drawn', async () => {
    await valid(device, async () => {
        clear([0, 1, 0, 1], [0, 0, 4, 4], [1, 0, 0, 1]);
        const copy = device.createTexture({size: [40, 20], format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT});
        device.queue.copyExternalImageToTexture({source: canvas}, {texture: copy}, [40, 20]);
        const pixels = await readPixels(device, copy);
        assertEqual([pixelAt(pixels, 40, 0, 0), pixelAt(pixels, 40, 4, 4), pixelAt(pixels, 40, 39, 19)], [[255, 0, 0, 255], [0, 255, 0, 255], [0, 255, 0, 255]]);
        assert(canvas.toDataURL().startsWith('data:image/png;base64,'), 'toDataURL');
    });
});

test('unconfigure() ends the texture', async () => {
    const texture = context.getCurrentTexture();
    context.unconfigure();
    assertEqual(context.getConfiguration(), null);
    let thrown = null;
    try { context.getCurrentTexture(); } catch (error) { thrown = error; }
    assert(thrown?.name === 'InvalidStateError', 'not configured any more');
    const error = await scoped(device, () => texture.createView());
    assert(error instanceof GPUValidationError, `the texture is destroyed, got ${error}`);
});

test('the last frame can be saved', async () => {
    context.configure({device, format, usage});
    await frame(() => clear([0.2, 0.4, 0.6, 1], [0, 0, 20, 10], [1, 1, 1, 1]));
    await sleep(50);
    const path = __runner.args.split('\n')[0];
    if (path) assert(__runner.screenshot(path), 'screenshot');
});
