// Render bundles, indirect draws, queries, the copy commands, writeTexture and debug groups.
'use strict';

const format = 'rgba8unorm';
const target = (device, width = 4, height = 4) => device.createTexture({size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC});
// One triangle per instance that covers column `instance` of a target 4 pixels wide.
const columns = `
@vertex fn vertex(@builtin(vertex_index) index: u32, @builtin(instance_index) instance: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(0, -1), vec2f(1, -1), vec2f(0, 3), vec2f(1, -1), vec2f(1, 3), vec2f(0, 3));
    let corner = corners[index];
    return vec4f((f32(instance) + corner.x) / 2 - 1, corner.y, 0, 1);
}
@fragment fn fragment() -> @location(0) vec4f { return vec4f(1, 1, 1, 1); }`;
const columnPipeline = (device, extra = {}) => {
    const module = device.createShaderModule({code: columns});
    return device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}, ...extra});
};
const render = (device, texture, body, descriptor = {}) => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]}], ...descriptor});
    body(pass, encoder);
    pass.end();
    device.queue.submit([encoder.finish()]);
};
const row = (pixels) => [0, 1, 2, 3].map((x) => pixels[x * 4]);

test('a render bundle draws what it recorded', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const pipeline = columnPipeline(device);
        const encoder = device.createRenderBundleEncoder({label: 'e', colorFormats: [format]});
        assert(encoder instanceof GPURenderBundleEncoder, 'a GPURenderBundleEncoder');
        encoder.setPipeline(pipeline);
        encoder.pushDebugGroup('columns');
        encoder.draw(6, 1, 0, 1);
        encoder.insertDebugMarker('between');
        encoder.draw(6, 1, 0, 3);
        encoder.popDebugGroup();
        const bundle = encoder.finish({label: 'b'});
        assert(bundle instanceof GPURenderBundle, 'a GPURenderBundle');
        assertEqual(bundle.label, 'b');
        const texture = target(device);
        render(device, texture, (pass) => pass.executeBundles([bundle]));
        assertEqual(row(await readPixels(device, texture)), [0, 255, 0, 255]);
        // A bundle can be used again, and the pass draws on after it.
        render(device, texture, (pass) => {
            pass.executeBundles([bundle]);
            pass.setPipeline(pipeline);
            pass.draw(6, 1, 0, 0);
        });
        assertEqual(row(await readPixels(device, texture)), [255, 255, 0, 255]);
    });
});

test('a bundle for other attachments is a validation error', async () => {
    const device = await newDevice();
    const encoder = device.createRenderBundleEncoder({colorFormats: ['bgra8unorm']});
    const bundle = encoder.finish();
    const error = await scoped(device, () => render(device, target(device), (pass) => pass.executeBundles([bundle])));
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
});

test('drawIndirect() and drawIndexedIndirect()', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const pipeline = columnPipeline(device);
        const indirect = device.createBuffer({size: 64, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST});
        // At 4: vertexCount, instanceCount, firstVertex, firstInstance.  At 24: indexCount, instanceCount, firstIndex, baseVertex, firstInstance.
        device.queue.writeBuffer(indirect, 4, new Uint32Array([6, 2, 0, 0]));
        device.queue.writeBuffer(indirect, 24, new Uint32Array([6, 3, 0, 0, 0]));
        const indices = device.createBuffer({size: 24, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(indices, 0, new Uint32Array([0, 1, 2, 3, 4, 5]));
        const texture = target(device);
        render(device, texture, (pass) => {
            pass.setPipeline(pipeline);
            pass.drawIndirect(indirect, 4);
        });
        assertEqual(row(await readPixels(device, texture)), [255, 255, 0, 0]);
        render(device, texture, (pass) => {
            pass.setPipeline(pipeline);
            pass.setIndexBuffer(indices, 'uint32');
            pass.drawIndexedIndirect(indirect, 24);
        });
        assertEqual(row(await readPixels(device, texture)), [255, 255, 255, 0]);
    });
});

test('an indirect draw with a first instance, with the feature indirect-first-instance', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter.features.has('indirect-first-instance')) { console.log('skipped: the adapter has no indirect-first-instance'); return; }
    const device = await adapter.requestDevice({requiredFeatures: ['indirect-first-instance']});
    await valid(device, async () => {
        const pipeline = columnPipeline(device);
        const indirect = device.createBuffer({size: 16, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(indirect, 0, new Uint32Array([6, 2, 0, 2]));
        const texture = target(device);
        render(device, texture, (pass) => {
            pass.setPipeline(pipeline);
            pass.drawIndirect(indirect, 0);
        });
        assertEqual(row(await readPixels(device, texture)), [0, 0, 255, 255]);
    });
});

test('occlusion queries say whether a draw passed the depth test', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const pipeline = columnPipeline(device, {depthStencil: {format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less'}});
        const querySet = device.createQuerySet({label: 'q', type: 'occlusion', count: 3});
        assert(querySet instanceof GPUQuerySet, 'a GPUQuerySet');
        assertEqual([querySet.type, querySet.count, querySet.label], ['occlusion', 3, 'q']);
        const depth = device.createTexture({size: [4, 4], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT});
        const resolved = device.createBuffer({size: 24, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
        render(device, target(device), (pass) => {
            pass.setPipeline(pipeline);
            // Column 0 is drawn; the same column again fails the depth test; query 2 draws nothing.
            pass.beginOcclusionQuery(0);
            pass.draw(6, 1, 0, 0);
            pass.endOcclusionQuery();
            pass.beginOcclusionQuery(1);
            pass.draw(6, 1, 0, 0);
            pass.endOcclusionQuery();
            pass.beginOcclusionQuery(2);
            pass.endOcclusionQuery();
        }, {depthStencilAttachment: {view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard'}, occlusionQuerySet: querySet});
        const encoder = device.createCommandEncoder();
        encoder.resolveQuerySet(querySet, 0, 3, resolved, 0);
        device.queue.submit([encoder.finish()]);
        const results = new BigUint64Array(await readBuffer(device, resolved));
        assert(results[0] !== 0n, 'the first draw was seen');
        assertEqual([Number(results[1]), Number(results[2])], [0, 0], 'the hidden draw and the empty query');
        querySet.destroy();
    });
});

test('timestamp queries of a pass give times in nanoseconds', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter.features.has('timestamp-query')) { console.log('skipped: the adapter has no timestamp-query'); return; }
    const device = await adapter.requestDevice({requiredFeatures: ['timestamp-query']});
    await valid(device, async () => {
        const querySet = device.createQuerySet({type: 'timestamp', count: 4});
        const resolved = device.createBuffer({size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC});
        const pipeline = columnPipeline(device);
        render(device, target(device), (pass) => {
            pass.setPipeline(pipeline);
            pass.draw(6, 4);
        }, {timestampWrites: {querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1}});
        const module = device.createShaderModule({code: '@compute @workgroup_size(1) fn main() {}'});
        const compute = device.createComputePipeline({layout: 'auto', compute: {module}});
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass({timestampWrites: {querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3}});
        pass.setPipeline(compute);
        pass.dispatchWorkgroups(1);
        pass.end();
        encoder.resolveQuerySet(querySet, 0, 4, resolved, 0);
        device.queue.submit([encoder.finish()]);
        const times = new BigUint64Array(await readBuffer(device, resolved));
        // The times are nanoseconds on one clock: all there, and less than ten
        // seconds apart.  Their order is not checked: on Mesa llvmpipe the end
        // of a compute pass was seen up to 3 ms before its beginning while
        // the machine was busy (wgpu asks OpenGL ES for the two times in order).
        const sorted = Array.from(times).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        assert(sorted[0] > 0n, `every time was written: ${Array.from(times)}`);
        assert(sorted[3] - sorted[0] < 10_000_000_000n, `plausible times: ${sorted[3] - sorted[0]} ns apart`);
    });
});

test('a timestamp query set needs the feature', async () => {
    const device = await newDevice();
    const error = await scoped(device, () => device.createQuerySet({type: 'timestamp', count: 1}));
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
});

test('writeTexture() with an offset, padded rows, a mip level and an origin', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const texture = device.createTexture({size: [4, 4], format, mipLevelCount: 2, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC});
        // 2 x 2 pixels at (1, 1) of level 0: rows of 12 bytes, of which 8 are pixels, after 4 bytes to skip.
        const data = new Uint8Array(4 + 12 + 8);
        data.set([1, 1, 1, 1, 2, 2, 2, 2], 4);
        data.set([3, 3, 3, 3, 4, 4, 4, 4], 16);
        device.queue.writeTexture({texture, origin: [1, 1]}, data, {offset: 4, bytesPerRow: 12, rowsPerImage: 2}, [2, 2]);
        // Level 1 is 2 x 2; a Uint32Array as the data.
        device.queue.writeTexture({texture, mipLevel: 1}, new Uint32Array([0x0a0a0a0a, 0x0b0b0b0b, 0x0c0c0c0c, 0x0d0d0d0d]), {bytesPerRow: 8}, {width: 2, height: 2});
        const level0 = await readPixels(device, texture);
        assertEqual([pixelAt(level0, 4, 1, 1)[0], pixelAt(level0, 4, 2, 1)[0], pixelAt(level0, 4, 1, 2)[0], pixelAt(level0, 4, 2, 2)[0], pixelAt(level0, 4, 0, 0)[0]], [1, 2, 3, 4, 0]);
        const level1 = await readPixels(device, texture, {mipLevel: 1});
        assertEqual(Array.from(level1).filter((v, i) => i % 4 === 0), [10, 11, 12, 13]);
    });
    const tooSmall = await scoped(device, () => {
        const texture = device.createTexture({size: [4, 4], format, usage: GPUTextureUsage.COPY_DST});
        device.queue.writeTexture({texture}, new Uint8Array(8), {bytesPerRow: 16}, [4, 4]);
    });
    assert(tooSmall instanceof GPUValidationError, `data that is too small is a validation error, got ${tooSmall}`);
});

test('writeTexture() to array layers, with rows that the data skips between the images', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const texture = device.createTexture({size: [2, 2, 3], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC});
        // Two images of 2 x 2 pixels for the layers 1 and 2.  A row has 12 bytes, of which 8 are pixels,
        // and an image has 3 rows in the data, of which 2 are written.
        const data = new Uint8Array(12 * 3 + 12 + 8);
        for (let image = 0; image < 2; image++) {
            for (let row = 0; row < 2; row++) data.set(new Uint8Array(8).fill(10 * (image + 1) + row), (image * 3 + row) * 12);
        }
        device.queue.writeTexture({texture, origin: [0, 0, 1]}, data, {bytesPerRow: 12, rowsPerImage: 3}, [2, 2, 2]);
        const layers = [];
        for (let layer = 0; layer < 3; layer++) {
            const pixels = await readPixels(device, texture, {layer});
            layers.push([pixelAt(pixels, 2, 0, 0)[0], pixelAt(pixels, 2, 1, 1)[0]]);
        }
        assertEqual(layers, [[0, 0], [10, 11], [20, 21]]);
    });
    // A write that reaches outside the texture is wgpu's to report, and writes nothing.
    const outside = await scoped(device, () => {
        const texture = device.createTexture({size: [2, 2], format, usage: GPUTextureUsage.COPY_DST});
        device.queue.writeTexture({texture, origin: [1, 1]}, new Uint8Array(16), {bytesPerRow: 8}, [2, 2]);
    });
    assert(outside instanceof GPUValidationError, `a write outside the texture is a validation error, got ${outside}`);
});

test('copyBufferToTexture(), copyTextureToTexture() and copyTextureToBuffer() with array layers', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        // Two layers of 2 x 2 pixels.  The rows of a copy from a buffer are 256 bytes apart: 8 bytes of pixels each.
        const source = device.createBuffer({size: 256 * 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
        for (let row = 0; row < 4; row++) device.queue.writeBuffer(source, row * 256, new Uint8Array(8).map((_, i) => row * 8 + i));
        const first = device.createTexture({size: [2, 2, 2], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC});
        const second = device.createTexture({size: [4, 4, 3], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC});
        assertEqual([first.depthOrArrayLayers, second.depthOrArrayLayers], [2, 3]);
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToTexture({buffer: source, bytesPerRow: 256, rowsPerImage: 2}, {texture: first}, [2, 2, 2]);
        // Layer 1 of the first to (2, 1) of layer 2 of the second.
        encoder.copyTextureToTexture({texture: first, origin: [0, 0, 1]}, {texture: second, origin: {x: 2, y: 1, z: 2}}, [2, 2, 1]);
        device.queue.submit([encoder.finish()]);
        const pixels = await readPixels(device, second, {layer: 2});
        assertEqual([pixelAt(pixels, 4, 2, 1), pixelAt(pixels, 4, 3, 2), pixelAt(pixels, 4, 0, 0)], [[16, 17, 18, 19], [28, 29, 30, 31], [0, 0, 0, 0]]);
        assertEqual(pixelAt(await readPixels(device, second, {layer: 0}), 4, 2, 1), [0, 0, 0, 0]);
    });
});

test('copyBufferToBuffer() in both forms, and clearBuffer()', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const source = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(source, 0, new Uint8Array(16).map((_, i) => i + 1));
        const whole = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
        const part = device.createBuffer({size: 16, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(source, whole);
        encoder.copyBufferToBuffer(source, 4, part, 8, 8);
        encoder.clearBuffer(whole, 4, 4);
        device.queue.submit([encoder.finish()]);
        assertEqual(Array.from(new Uint8Array(await readBuffer(device, whole))), [1, 2, 3, 4, 0, 0, 0, 0, 9, 10, 11, 12, 13, 14, 15, 16]);
        assertEqual(Array.from(new Uint8Array(await readBuffer(device, part))), [0, 0, 0, 0, 0, 0, 0, 0, 5, 6, 7, 8, 9, 10, 11, 12]);
        const clear = device.createCommandEncoder();
        clear.clearBuffer(whole);
        device.queue.submit([clear.finish()]);
        assertEqual(Array.from(new Uint8Array(await readBuffer(device, whole))), new Array(16).fill(0));
    });
});

test('debug groups and markers of an encoder and of a pass', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const texture = target(device);
        const encoder = device.createCommandEncoder({label: 'frame'});
        assertEqual(encoder.label, 'frame');
        encoder.pushDebugGroup('outer');
        encoder.insertDebugMarker('marker');
        const pass = encoder.beginRenderPass({label: 'pass', colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store'}]});
        pass.pushDebugGroup('inner あ');
        pass.insertDebugMarker('here');
        pass.popDebugGroup();
        pass.end();
        encoder.popDebugGroup();
        const commands = encoder.finish({label: 'commands'});
        assert(commands instanceof GPUCommandBuffer, 'a GPUCommandBuffer');
        assertEqual(commands.label, 'commands');
        device.queue.submit([commands]);
    });
    const unbalanced = await scoped(device, () => {
        const encoder = device.createCommandEncoder();
        encoder.pushDebugGroup('open');
        encoder.finish();
    });
    assert(unbalanced instanceof GPUValidationError, `a group that is not closed is a validation error, got ${unbalanced}`);
});

test('onSubmittedWorkDone() resolves after the work', async () => {
    const device = await newDevice();
    const texture = target(device);
    render(device, texture, () => {});
    assertEqual(await device.queue.onSubmittedWorkDone(), undefined);
    // Also with nothing submitted.
    assertEqual(await (await newDevice()).queue.onSubmittedWorkDone(), undefined);
});

test('a command buffer is submitted once', async () => {
    const device = await newDevice();
    const commands = device.createCommandEncoder().finish();
    device.queue.submit([commands]);
    const error = await scoped(device, () => device.queue.submit([commands]));
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
});
