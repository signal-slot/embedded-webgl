// Compute pipelines and passes, storage buffers and storage textures.
'use strict';

const u32s = (data) => Array.from(new Uint32Array(data));

test('a compute pass writes a storage buffer', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const module = device.createShaderModule({code: `
            @group(0) @binding(0) var<storage, read> input: array<u32>;
            @group(0) @binding(1) var<storage, read_write> output: array<u32>;
            @compute @workgroup_size(4) fn main(@builtin(global_invocation_id) id: vec3u) {
                if (id.x < arrayLength(&output)) { output[id.x] = input[id.x] * input[id.x] + 1; }
            }`});
        const pipeline = device.createComputePipeline({layout: 'auto', compute: {module, entryPoint: 'main'}});
        assert(pipeline instanceof GPUComputePipeline, 'a GPUComputePipeline');
        const input = device.createBuffer({size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(input, 0, new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7]));
        const output = device.createBuffer({size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
        const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: input}}, {binding: 1, resource: {buffer: output}}]});
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass({label: 'squares'});
        assert(pass instanceof GPUComputePassEncoder, 'a GPUComputePassEncoder');
        assertEqual(pass.label, 'squares');
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(2);
        pass.end();
        device.queue.submit([encoder.finish()]);
        assertEqual(u32s(await readBuffer(device, output)), [1, 2, 5, 10, 17, 26, 37, 50]);
    });
});

test('constants of a pipeline, and dispatchWorkgroupsIndirect()', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const module = device.createShaderModule({code: `
            override factor: u32 = 1;
            @id(7) override offset: u32;
            @group(0) @binding(0) var<storage, read_write> counts: array<atomic<u32>, 2>;
            @compute @workgroup_size(1) fn main() {
                atomicAdd(&counts[0], factor);
                atomicStore(&counts[1], offset);
            }`});
        const pipeline = device.createComputePipeline({layout: 'auto', compute: {module, constants: {factor: 3, 7: 40}}});
        const counts = device.createBuffer({size: 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
        const indirect = device.createBuffer({size: 16, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST});
        // 2 x 3 x 1 workgroups, from the offset 4.
        device.queue.writeBuffer(indirect, 0, new Uint32Array([99, 2, 3, 1]));
        const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: counts}}]});
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroupsIndirect(indirect, 4);
        pass.end();
        device.queue.submit([encoder.finish()]);
        assertEqual(u32s(await readBuffer(device, counts)), [18, 40]);
    });
});

test('a compute pass writes a storage texture', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const module = device.createShaderModule({code: `
            @group(0) @binding(0) var image: texture_storage_2d<rgba8unorm, write>;
            @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
                textureStore(image, id.xy, vec4f(f32(id.x) / 3, f32(id.y) / 3, 0, 1));
            }`});
        const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module}});
        const texture = device.createTexture({size: [4, 4], format: 'rgba8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC});
        const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: texture.createView()}]});
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(4, 4);
        pass.end();
        device.queue.submit([encoder.finish()]);
        const pixels = await readPixels(device, texture);
        assertEqual([pixelAt(pixels, 4, 0, 0), pixelAt(pixels, 4, 3, 0), pixelAt(pixels, 4, 1, 3)], [[0, 0, 0, 255], [255, 0, 0, 255], [85, 255, 0, 255]]);
    });
});

test('createComputePipelineAsync() rejects with a GPUPipelineError', async () => {
    const device = await newDevice();
    const module = device.createShaderModule({code: '@compute @workgroup_size(1) fn main() {}'});
    let rejection = null;
    try { await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'other'}}); } catch (error) { rejection = error; }
    assert(rejection instanceof GPUPipelineError, `a GPUPipelineError, got ${rejection}`);
    assertEqual(rejection.reason, 'validation');
});

test('errors of a compute pass are validation errors', async () => {
    const device = await newDevice();
    const error = await scoped(device, () => {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.dispatchWorkgroups(1); // no pipeline
        pass.end();
        device.queue.submit([encoder.finish()]);
    });
    assert(error instanceof GPUValidationError, `a validation error, got ${error}`);
});

// How a page makes the mip levels of a texture: each dispatch reads one level
// and writes the next.  The standard allows this with the core features only.
// In compatibility mode (wgpu on OpenGL) two views of one texture that show
// different mip levels in one dispatch are a validation error.
const downsample = `
    @group(0) @binding(0) var source: texture_2d<f32>;
    @group(0) @binding(1) var output: texture_storage_2d<rgba8unorm, write>;
    @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
        let size = textureDimensions(output);
        if (id.x >= size.x || id.y >= size.y) { return; }
        let at = id.xy * 2;
        let sum = textureLoad(source, at, 0) + textureLoad(source, at + vec2u(1, 0), 0)
            + textureLoad(source, at + vec2u(0, 1), 0) + textureLoad(source, at + vec2u(1, 1), 0);
        textureStore(output, id.xy, sum * 0.25);
    }`;
// A texture of 8 x 8 pixels with `levels` mip levels.  Level 0 has 40, 80, 120
// and 160 in the four pixels of each 2 x 2 block; the other levels have 0.
const mipTexture = (device, levels) => {
    const texture = device.createTexture({size: [8, 8], format: 'rgba8unorm', mipLevelCount: levels,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING});
    const data = new Uint8Array(8 * 8 * 4);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) data.fill(40 * (1 + (x & 1) + 2 * (y & 1)), (y * 8 + x) * 4, (y * 8 + x) * 4 + 4);
    device.queue.writeTexture({texture}, data, {bytesPerRow: 32}, [8, 8]);
    return texture;
};
// Runs the shader once for each of `steps`: [source texture, source level, target texture, target level].
const runDownsample = (device, steps) => {
    const pipeline = device.createComputePipeline({layout: 'auto', compute: {module: device.createShaderModule({code: downsample})}});
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    for (const [source, sourceLevel, target, targetLevel] of steps) {
        pass.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
            {binding: 0, resource: source.createView({baseMipLevel: sourceLevel, mipLevelCount: 1})},
            {binding: 1, resource: target.createView({baseMipLevel: targetLevel, mipLevelCount: 1})}]}));
        pass.dispatchWorkgroups(1);
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
};

test('a dispatch reads a mip level of one texture and writes a mip level of another', async () => {
    const device = await newDevice();
    await valid(device, async () => {
        const source = mipTexture(device, 1), target = mipTexture(device, 3), last = mipTexture(device, 1);
        // Level 0 of `source` to level 1 of `target`, and that to level 0 of `last`.
        // Level 1 has 4 x 4 pixels, so only the first 2 x 2 pixels of `last`
        // come from pixels that exist.
        runDownsample(device, [[source, 0, target, 1], [target, 1, last, 0]]);
        assertEqual(Array.from(await readPixels(device, target, {mipLevel: 1})), new Array(64).fill(100));
        const pixels = await readPixels(device, last);
        assertEqual([pixelAt(pixels, 8, 0, 0), pixelAt(pixels, 8, 1, 1)], [[100, 100, 100, 100], [100, 100, 100, 100]]);
    });
});

test('dispatches that read one mip level of a texture and write the next', async () => {
    const device = await newDevice();
    const texture = mipTexture(device, 3);
    const error = await scoped(device, () => runDownsample(device, [[texture, 0, texture, 1], [texture, 1, texture, 2]]));
    if (device.features.has('core-features-and-limits')) {
        assertEqual(error, null);
        assertEqual(Array.from(await readPixels(device, texture, {mipLevel: 1})), new Array(64).fill(100));
        assertEqual(Array.from(await readPixels(device, texture, {mipLevel: 2})), new Array(16).fill(100));
    } else {
        assert(error instanceof GPUValidationError, `a validation error in compatibility mode, got ${error}`);
        assert(/compatibility mode/.test(error.message), error.message);
        // Nothing of the invalid encoder ran.
        assertEqual(Array.from(await readPixels(device, texture, {mipLevel: 1})), new Array(64).fill(0));
    }
});

test('in compatibility mode only the bind groups that the pipeline uses are compared', async () => {
    const device = await newDevice();
    if (device.features.has('core-features-and-limits')) { console.log('skipped: the device has the core features'); return; }
    const texture = mipTexture(device, 3);
    const module = device.createShaderModule({code: `
        @group(0) @binding(0) var first: texture_2d<f32>;
        @group(1) @binding(0) var second: texture_2d<f32>;
        @group(0) @binding(1) var<storage, read_write> sum: array<f32, 4>;
        @compute @workgroup_size(1) fn both() { let s = textureLoad(first, vec2u(0), 0) + textureLoad(second, vec2u(0), 0); sum[0] = s.x; }
        @compute @workgroup_size(1) fn one() { sum[1] = textureLoad(first, vec2u(0), 0).x; }`});
    const textureLayout = {binding: 0, visibility: GPUShaderStage.COMPUTE, texture: {}};
    const zero = device.createBindGroupLayout({entries: [textureLayout, {binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}}]});
    const one = device.createBindGroupLayout({entries: [textureLayout]});
    const both = device.createComputePipeline({layout: device.createPipelineLayout({bindGroupLayouts: [zero, one]}), compute: {module, entryPoint: 'both'}});
    const single = device.createComputePipeline({layout: device.createPipelineLayout({bindGroupLayouts: [zero]}), compute: {module, entryPoint: 'one'}});
    const sum = device.createBuffer({size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
    const level = (mip) => texture.createView({baseMipLevel: mip, mipLevelCount: 1});
    const group0 = device.createBindGroup({layout: zero, entries: [{binding: 0, resource: level(0)}, {binding: 1, resource: {buffer: sum}}]});
    const group1 = (mip) => device.createBindGroup({layout: one, entries: [{binding: 0, resource: level(mip)}]});
    const run = (pipeline, second) => scoped(device, () => {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setBindGroup(0, group0);
        pass.setBindGroup(1, second);
        pass.setPipeline(pipeline);
        pass.dispatchWorkgroups(1);
        pass.end();
        device.queue.submit([encoder.finish()]);
    });
    // Two groups show different levels of the texture: an error.
    assert(await run(both, group1(1)) instanceof GPUValidationError, 'a validation error');
    // Two views of the same level are fine: 40 / 255 twice.
    assertEqual(await run(both, group1(0)), null);
    // The second pipeline has no group 1: what is set there does not count.
    assertEqual(await run(single, group1(1)), null);
    const sums = Array.from(new Float32Array(await readBuffer(device, sum)), (value) => Math.round(value * 255));
    assertEqual(sums.slice(0, 2), [80, 40]);
});
