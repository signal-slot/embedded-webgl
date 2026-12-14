// navigator.gpu, GPUAdapter and GPUDevice: what a page reads before it draws.
'use strict';

test('navigator.gpu comes with the classes and constants of WebGPU', () => {
    assert(navigator.gpu instanceof GPU, 'navigator.gpu is a GPU');
    assert('gpu' in navigator, 'in');
    assertEqual(navigator.gpu.getPreferredCanvasFormat(), 'rgba8unorm');
    assert(navigator.gpu.wgslLanguageFeatures instanceof WGSLLanguageFeatures, 'wgslLanguageFeatures');
    assertEqual([GPUBufferUsage.MAP_READ, GPUBufferUsage.COPY_DST, GPUBufferUsage.QUERY_RESOLVE], [1, 8, 0x200]);
    assertEqual([GPUTextureUsage.COPY_SRC, GPUTextureUsage.RENDER_ATTACHMENT], [1, 0x10]);
    assertEqual([GPUMapMode.READ, GPUMapMode.WRITE], [1, 2]);
    assertEqual([GPUShaderStage.VERTEX, GPUShaderStage.FRAGMENT, GPUShaderStage.COMPUTE], [1, 2, 4]);
    assertEqual(GPUColorWrite.ALL, 15);
    for (const Class of [GPU, GPUAdapter, GPUDevice, GPUBuffer, GPUTexture, GPUCanvasContext]) {
        let thrown = null;
        try { new Class(); } catch (error) { thrown = error; }
        assert(thrown instanceof TypeError, `${Class.name} cannot be constructed`);
    }
});

test('requestAdapter() gives an adapter with features, limits and info', async () => {
    const promise = navigator.gpu.requestAdapter();
    assert(promise instanceof Promise, 'a promise');
    const adapter = await promise;
    assert(adapter instanceof GPUAdapter, 'a GPUAdapter');
    assert(adapter.features instanceof GPUSupportedFeatures, 'features');
    assertEqual(adapter.features.size, [...adapter.features].length);
    for (const feature of adapter.features) assert(typeof feature === 'string' && adapter.features.has(feature), feature);
    assert(!adapter.features.has('no-such-feature'), 'unknown feature');
    assert(adapter.limits instanceof GPUSupportedLimits, 'limits');
    assert(adapter.limits.maxTextureDimension2D >= 2048, `maxTextureDimension2D ${adapter.limits.maxTextureDimension2D}`);
    assert(adapter.limits.maxBindGroups >= 4, `maxBindGroups ${adapter.limits.maxBindGroups}`);
    assert(adapter.limits.maxBufferSize >= 1 << 20, `maxBufferSize ${adapter.limits.maxBufferSize}`);
    assert(adapter.limits.minUniformBufferOffsetAlignment >= 1, 'minUniformBufferOffsetAlignment');
    assert(adapter.info instanceof GPUAdapterInfo, 'info');
    for (const name of ['vendor', 'architecture', 'device', 'description']) assertEqual(typeof adapter.info[name], 'string', name);
    assertEqual(typeof adapter.info.isFallbackAdapter, 'boolean');
    console.log(`adapter: ${JSON.stringify({vendor: adapter.info.vendor, description: adapter.info.description, features: [...adapter.features]})}`);
});

test('requestAdapter() takes options', async () => {
    assert(await navigator.gpu.requestAdapter({powerPreference: 'high-performance'}) instanceof GPUAdapter, 'high-performance');
    assert(await navigator.gpu.requestAdapter({powerPreference: 'low-power', forceFallbackAdapter: false}) instanceof GPUAdapter, 'low-power');
    let thrown = null;
    try { await navigator.gpu.requestAdapter({powerPreference: 'fast'}); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `an unknown powerPreference is a TypeError, got ${thrown}`);
});

test('requestDevice() gives a device with the default limits', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice({label: 'main'});
    assert(device instanceof GPUDevice && device instanceof EventTarget, 'a GPUDevice');
    assertEqual(device.label, 'main');
    device.label = 'renamed';
    assertEqual(device.label, 'renamed');
    assert(device.queue instanceof GPUQueue, 'queue');
    assert(device.queue === device.queue, 'the same queue');
    assert(device.adapterInfo instanceof GPUAdapterInfo, 'adapterInfo');
    // No feature was asked for.  A core adapter gives the core features to every device.
    assertEqual(Array.from(device.features), adapter.features.has('core-features-and-limits') ? ['core-features-and-limits'] : []);
    // The defaults of the standard, or less where the adapter has less.
    assertEqual(device.limits.maxTextureDimension2D, Math.min(8192, adapter.limits.maxTextureDimension2D));
    assertEqual(device.limits.maxBindGroups, Math.min(4, adapter.limits.maxBindGroups));
    assert(device.lost instanceof Promise, 'lost');
});

test('requestDevice() takes features and limits, and refuses what the adapter lacks', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const features = [...adapter.features];
    const wanted = Math.min(adapter.limits.maxTextureDimension2D, 16384);
    const device = await adapter.requestDevice({requiredFeatures: features, requiredLimits: {maxTextureDimension2D: wanted, maxBindGroups: undefined}});
    assertEqual([...device.features].sort(), features.sort());
    assertEqual(device.limits.maxTextureDimension2D, wanted);

    const failure = async (descriptor) => {
        const other = await navigator.gpu.requestAdapter();
        try { await other.requestDevice(descriptor); } catch (error) { return error; }
        return null;
    };
    assert(await failure({requiredFeatures: ['no-such-feature']}) instanceof TypeError, 'an unknown feature is a TypeError');
    const tooMuch = await failure({requiredLimits: {maxTextureDimension2D: adapter.limits.maxTextureDimension2D * 2}});
    assert(tooMuch instanceof DOMException && tooMuch.name === 'OperationError', `a limit above the adapter's is an OperationError, got ${tooMuch}`);
    const unknown = await failure({requiredLimits: {noSuchLimit: 1}});
    assert(unknown instanceof DOMException && unknown.name === 'OperationError', `an unknown limit is an OperationError, got ${unknown}`);
});

test('an adapter gives one device; the next is lost', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    await adapter.requestDevice();
    const second = await adapter.requestDevice();
    const info = await second.lost;
    assert(info instanceof GPUDeviceLostInfo, 'GPUDeviceLostInfo');
    assertEqual(info.reason, 'unknown');
});

test('destroy() loses the device', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice();
    let lost = null;
    device.lost.then((info) => { lost = info; });
    await sleep(20);
    assertEqual(lost, null, 'not lost before destroy()');
    device.destroy();
    const info = await device.lost;
    assertEqual([info.reason, typeof info.message], ['destroyed', 'string']);
});
