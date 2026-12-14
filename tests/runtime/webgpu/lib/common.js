// Helpers of the WebGPU tests.
'use strict';

// A new device.  `descriptor` as for GPUAdapter.requestDevice().
globalThis.newDevice = async (descriptor) => {
    const adapter = await navigator.gpu.requestAdapter();
    assert(adapter, 'an adapter');
    return adapter.requestDevice(descriptor);
};

// Runs `body` and gives the error that the error scope of `filter` caught, or null.
globalThis.scoped = async (device, body, filter = 'validation') => {
    device.pushErrorScope(filter);
    await body();
    return device.popErrorScope();
};

// Fails the test when `body` leaves a validation error.  When `body` fails
// itself, the validation error is said too: it is often the reason.
globalThis.valid = async (device, body) => {
    device.pushErrorScope('validation');
    let failure = null;
    try { await body(); } catch (error) { failure = error; }
    const error = await device.popErrorScope();
    if (failure) {
        if (error) failure.message += `\n(validation error: ${error.message})`;
        throw failure;
    }
    if (error) throw new Error(`unexpected validation error: ${error.message}`);
};

// What `buffer` holds, as an ArrayBuffer.  The buffer needs COPY_SRC.
globalThis.readBuffer = async (device, buffer, offset = 0, size = buffer.size - offset) => {
    const copy = device.createBuffer({size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, offset, copy, 0, size);
    device.queue.submit([encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    const data = copy.getMappedRange().slice(0);
    copy.unmap();
    copy.destroy();
    return data;
};

// The pixels of one layer of a mip level of a texture with 4 bytes a pixel,
// rows from the top, without padding.  The texture needs COPY_SRC.
globalThis.readPixels = async (device, texture, {mipLevel = 0, layer = 0} = {}) => {
    const width = Math.max(1, texture.width >> mipLevel), height = Math.max(1, texture.height >> mipLevel);
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const copy = device.createBuffer({size: bytesPerRow * height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture, mipLevel, origin: [0, 0, layer]}, {buffer: copy, bytesPerRow}, [width, height]);
    device.queue.submit([encoder.finish()]);
    await copy.mapAsync(GPUMapMode.READ);
    const rows = new Uint8Array(copy.getMappedRange());
    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) pixels.set(rows.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    copy.unmap();
    copy.destroy();
    return pixels;
};

// The pixel at (x, y) of `pixels` (an array or a typed array), `width` wide.
globalThis.pixelAt = (pixels, width, x, y) => Array.from(pixels.slice((y * width + x) * 4, (y * width + x) * 4 + 4));
