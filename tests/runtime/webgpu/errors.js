// Error scopes, the uncapturederror event, device loss and labels.
'use strict';

// Something that is a validation error: a buffer with usages that do not go together.
const invalid = (device) => device.createBuffer({size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE});

test('an error scope catches the first error of its kind', async () => {
    const device = await newDevice();
    device.pushErrorScope('validation');
    invalid(device);
    device.createTexture({size: [0, 0], format: 'rgba8unorm', usage: 0});
    const error = await device.popErrorScope();
    assert(error instanceof GPUValidationError && error instanceof GPUError, `a GPUValidationError, got ${error}`);
    assert(/usage/i.test(error.message), `the first error, of the buffer: ${error.message}`);
    // Without an error the scope gives null.
    device.pushErrorScope('validation');
    device.createBuffer({size: 8, usage: GPUBufferUsage.COPY_DST});
    assertEqual(await device.popErrorScope(), null);
});

test('scopes nest, and each takes its own kind', async () => {
    const device = await newDevice();
    device.pushErrorScope('validation');
    device.pushErrorScope('out-of-memory');
    device.pushErrorScope('internal');
    invalid(device);
    assertEqual(await device.popErrorScope(), null, 'internal');
    assertEqual(await device.popErrorScope(), null, 'out-of-memory');
    assert(await device.popErrorScope() instanceof GPUValidationError, 'validation, the outer scope');
    // An inner scope hides the error from the outer one.
    device.pushErrorScope('validation');
    device.pushErrorScope('validation');
    invalid(device);
    assert(await device.popErrorScope() instanceof GPUValidationError, 'inner');
    assertEqual(await device.popErrorScope(), null, 'outer');
});

test('popErrorScope() without a scope, and a filter that does not exist', async () => {
    const device = await newDevice();
    let rejection = null;
    try { await device.popErrorScope(); } catch (error) { rejection = error; }
    assert(rejection instanceof DOMException && rejection.name === 'OperationError', `an OperationError, got ${rejection}`);
    let thrown = null;
    try { device.pushErrorScope('everything'); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `a TypeError, got ${thrown}`);
});

test('an error outside a scope is an uncapturederror event', async () => {
    const device = await newDevice();
    const events = [];
    device.addEventListener('uncapturederror', (event) => { events.push(event); event.preventDefault(); });
    let handled = 0;
    device.onuncapturederror = () => { handled++; };
    invalid(device);
    assertEqual(events.length, 0, 'the event comes in a task of its own');
    await sleep(10);
    assertEqual([events.length, handled], [1, 1]);
    assert(events[0] instanceof GPUUncapturedErrorEvent && events[0] instanceof Event, 'a GPUUncapturedErrorEvent');
    assert(events[0].error instanceof GPUValidationError, 'with the error');
    assertEqual([events[0].type, events[0].target === device], ['uncapturederror', true]);
    // The errors of another device do not come here.
    const other = await newDevice();
    other.addEventListener('uncapturederror', (event) => event.preventDefault());
    invalid(other);
    await sleep(10);
    assertEqual(events.length, 1);
});

test('an out-of-memory scope catches a buffer that is too large', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice({requiredLimits: {maxBufferSize: adapter.limits.maxBufferSize}});
    device.pushErrorScope('validation');
    device.pushErrorScope('out-of-memory');
    // More than any machine has; the limit of the device allows the size.
    const size = Math.min(adapter.limits.maxBufferSize, 2 ** 46);
    const buffer = device.createBuffer({size, usage: GPUBufferUsage.COPY_DST});
    const memory = await device.popErrorScope(), validation = await device.popErrorScope();
    // Where the driver gives such a buffer without having the memory, there is nothing to see.
    if (!memory && !validation) { console.log(`skipped: the driver made a buffer of ${size} bytes`); buffer.destroy(); return; }
    assert(memory instanceof GPUOutOfMemoryError, `a GPUOutOfMemoryError, got ${memory ?? validation}: ${(memory ?? validation).message}`);
});

test('the error classes can be constructed, as the standard says', () => {
    const error = new GPUValidationError('text');
    assertEqual([error.message, error instanceof GPUError], ['text', true]);
    assertEqual(new GPUOutOfMemoryError('m').message, 'm');
    assertEqual(new GPUInternalError('i').message, 'i');
    const pipeline = new GPUPipelineError('p', {reason: 'internal'});
    assertEqual([pipeline.name, pipeline.reason, pipeline.message], ['GPUPipelineError', 'internal', 'p']);
    const event = new GPUUncapturedErrorEvent('uncapturederror', {error});
    assert(event.error === error, 'the error of the event');
    let thrown = null;
    try { new GPUError('x'); } catch (e) { thrown = e; }
    assert(thrown instanceof TypeError, 'GPUError itself cannot be constructed');
});

test('after destroy() the device is lost: calls do nothing and raise nothing', async () => {
    const device = await newDevice();
    const events = [];
    device.addEventListener('uncapturederror', (event) => { events.push(event.error.message); event.preventDefault(); });
    const texture = device.createTexture({size: [4, 4], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT});
    device.destroy();
    const info = await device.lost;
    assertEqual(info.reason, 'destroyed');
    // What a page does in the frame after the loss: all of it is accepted.
    const buffer = device.createBuffer({size: 8, usage: GPUBufferUsage.COPY_DST});
    assert(buffer instanceof GPUBuffer, 'createBuffer() still gives an object');
    device.queue.writeBuffer(buffer, 0, new Uint8Array(8));
    const encoder = device.createCommandEncoder();
    encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store'}]}).end();
    device.queue.submit([encoder.finish()]);
    device.destroy(); // again: nothing
    await sleep(20);
    assertEqual(events, [], 'no error of a lost device is reported');
    // A scope of a lost device gives null.
    device.pushErrorScope('validation');
    device.createBuffer({size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE});
    assertEqual(await device.popErrorScope(), null);
    // mapAsync() of a lost device rejects.
    const mappable = device.createBuffer({size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
    let rejection = null;
    try { await mappable.mapAsync(GPUMapMode.READ); } catch (error) { rejection = error; }
    assert(rejection instanceof DOMException, `mapAsync() rejects, got ${rejection}`);
});

test('every object has a label that can be set', async () => {
    const device = await newDevice();
    const module = device.createShaderModule({label: 'module', code: `
        @vertex fn vertex() -> @builtin(position) vec4f { return vec4f(0, 0, 0, 1); }
        @fragment fn fragment() -> @location(0) vec4f { return vec4f(1); }
        @compute @workgroup_size(1) fn compute() {}`});
    const layout = device.createBindGroupLayout({label: 'layout', entries: []});
    const texture = device.createTexture({label: 'texture', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT});
    const encoder = device.createCommandEncoder({label: 'encoder'});
    const objects = {
        module, layout, texture, encoder,
        queue: (await newDevice({defaultQueue: {label: 'queue'}})).queue,
        buffer: device.createBuffer({label: 'buffer', size: 4, usage: GPUBufferUsage.COPY_DST}),
        view: texture.createView({label: 'view'}),
        sampler: device.createSampler({label: 'sampler'}),
        pipelineLayout: device.createPipelineLayout({label: 'pipelineLayout', bindGroupLayouts: [layout]}),
        group: device.createBindGroup({label: 'group', layout, entries: []}),
        render: device.createRenderPipeline({label: 'render', layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'rgba8unorm'}]}}),
        compute: device.createComputePipeline({label: 'compute', layout: 'auto', compute: {module}}),
        pass: encoder.beginRenderPass({label: 'pass', colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store'}]}),
        bundleEncoder: device.createRenderBundleEncoder({label: 'bundleEncoder', colorFormats: ['rgba8unorm']}),
        querySet: device.createQuerySet({label: 'querySet', type: 'occlusion', count: 1})
    };
    for (const [name, object] of Object.entries(objects)) {
        assertEqual(object.label, name, name);
        object.label = `${name}!`;
        assertEqual(object.label, `${name}!`, `${name} set`);
    }
    assertEqual(device.createBuffer({size: 4, usage: GPUBufferUsage.COPY_DST}).label, '', 'the label is empty when none was given');
});

test('an error message names the label of the object', async () => {
    const device = await newDevice();
    const buffer = device.createBuffer({label: 'my-vertices', size: 8, usage: GPUBufferUsage.VERTEX});
    const error = await scoped(device, () => device.queue.writeBuffer(buffer, 0, new Uint8Array(8)));
    assert(error instanceof GPUValidationError, 'writeBuffer() to a buffer without COPY_DST');
    assert(error.message.includes('my-vertices'), `the message has the label: ${error.message}`);
});
