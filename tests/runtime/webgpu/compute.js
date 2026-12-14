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
