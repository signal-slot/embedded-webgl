// A render pass into a texture: clear, a triangle, vertex and index buffers,
// uniforms, textures and samplers, depth, blending, multisampling.
'use strict';

const format = 'rgba8unorm';
const target = (device, width = 8, height = 8, extra = {}) => device.createTexture({
    size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING, ...extra
});
// A triangle that covers the whole target, from the vertex index.
const fullScreen = `
@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
    let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    return vec4f(corners[index], 0, 1);
}`;
const draw = (device, texture, pipeline, body, attachment = {}) => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1], ...attachment}]});
    if (pipeline) pass.setPipeline(pipeline);
    body?.(pass);
    pass.end();
    device.queue.submit([encoder.finish()]);
};

test('a texture and its view say what they were made with', async () => {
    const device = await newDevice();
    const texture = device.createTexture({label: 't', size: {width: 16, height: 8}, format, mipLevelCount: 3, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
    assert(texture instanceof GPUTexture, 'a GPUTexture');
    assertEqual([texture.width, texture.height, texture.depthOrArrayLayers, texture.mipLevelCount, texture.sampleCount, texture.dimension, texture.format, texture.usage, texture.label],
        [16, 8, 1, 3, 1, '2d', format, 6, 't']);
    // In compatibility mode a texture says with which view dimension it is bound; with the core features it has none to say.
    const core = device.features.has('core-features-and-limits');
    assertEqual(texture.textureBindingViewDimension, core ? undefined : '2d');
    const layers = device.createTexture({size: [4, 4, 2], format, usage: GPUTextureUsage.TEXTURE_BINDING});
    assertEqual(layers.textureBindingViewDimension, core ? undefined : '2d-array');
    const cube = device.createTexture({size: [4, 4, 6], format, usage: GPUTextureUsage.TEXTURE_BINDING, textureBindingViewDimension: 'cube'});
    assertEqual(cube.textureBindingViewDimension, 'cube');
    const view = texture.createView({label: 'v', baseMipLevel: 1, mipLevelCount: 1});
    assert(view instanceof GPUTextureView, 'a GPUTextureView');
    assertEqual(view.label, 'v');
    assert(device.createSampler() instanceof GPUSampler, 'a GPUSampler');
    assert(device.createSampler({magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', maxAnisotropy: 4}) instanceof GPUSampler, 'a sampler with options');
    let thrown = null;
    try { device.createTexture({size: [4, 4], format: 'no-such-format', usage: GPUTextureUsage.COPY_DST}); } catch (e) { thrown = e; }
    assert(thrown instanceof TypeError, `an unknown format is a TypeError, got ${thrown}`);
});

test('a render pass clears to the clear value', async () => {
    const device = await newDevice();
    const texture = target(device, 4, 4);
    await valid(device, async () => {
        // 0.4 is 102 of 255 exactly.  A value between two steps, such as 0.5
        // (127.5), may be rounded either way: GPUs differ.
        draw(device, texture, null, null, {clearValue: {r: 1, g: 0.4, b: 0, a: 1}});
        const pixels = await readPixels(device, texture);
        for (let i = 0; i < 16; i++) assertEqual(Array.from(pixels.subarray(i * 4, i * 4 + 4)), [255, 102, 0, 255], `pixel ${i}`);
    });
});

test('a triangle covers the pixels inside it, and only those', async () => {
    const device = await newDevice();
    const texture = target(device);
    const module = device.createShaderModule({code: `
        @vertex fn vertex(@location(0) position: vec2f) -> @builtin(position) vec4f { return vec4f(position, 0, 1); }
        @fragment fn fragment() -> @location(0) vec4f { return vec4f(0, 1, 0, 1); }`});
    await valid(device, async () => {
        const pipeline = device.createRenderPipeline({
            layout: 'auto',
            vertex: {module, entryPoint: 'vertex', buffers: [{arrayStride: 8, attributes: [{shaderLocation: 0, offset: 0, format: 'float32x2'}]}]},
            fragment: {module, entryPoint: 'fragment', targets: [{format}]}
        });
        assert(pipeline instanceof GPURenderPipeline, 'a GPURenderPipeline');
        // The left half of the target: x from -1 to 0.
        const vertices = device.createBuffer({size: 48, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true});
        new Float32Array(vertices.getMappedRange()).set([-1, -1, 0, -1, -1, 1, -1, 1, 0, -1, 0, 1]);
        vertices.unmap();
        draw(device, texture, pipeline, (pass) => {
            pass.setVertexBuffer(0, vertices);
            pass.draw(6);
        }, {clearValue: [0, 0, 1, 1]});
        const pixels = await readPixels(device, texture);
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) assertEqual(pixelAt(pixels, 8, x, y), x < 4 ? [0, 255, 0, 255] : [0, 0, 255, 255], `pixel ${x},${y}`);
        }
    });
});

test('the first row of a texture is the top of clip space', async () => {
    const device = await newDevice();
    const texture = target(device, 4, 4);
    const module = device.createShaderModule({code: `${fullScreen}
        @fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f { return vec4f(position.x / 4, position.y / 4, 0, 1); }`});
    const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}});
    // The upper half only: y from 0 to 1 in clip space.
    draw(device, texture, pipeline, (pass) => {
        pass.setViewport(0, 0, 4, 2, 0, 1);
        pass.draw(3);
    });
    const pixels = await readPixels(device, texture);
    // Pixel centres: (x + 0.5) / 4 and (y + 0.5) / 4.
    assertEqual(pixelAt(pixels, 4, 0, 0), [32, 32, 0, 255]);
    assertEqual(pixelAt(pixels, 4, 3, 1), [223, 96, 0, 255]);
    assertEqual(pixelAt(pixels, 4, 0, 2), [0, 0, 0, 255], 'below the viewport');
});

test('indexed drawing, uniforms and bind groups', async () => {
    const device = await newDevice();
    const texture = target(device);
    const module = device.createShaderModule({code: `
        struct Params { color: vec4f, offset: vec2f }
        @group(0) @binding(0) var<uniform> params: Params;
        @vertex fn vertex(@location(0) position: vec2f) -> @builtin(position) vec4f { return vec4f(position + params.offset, 0, 1); }
        @fragment fn fragment() -> @location(0) vec4f { return params.color; }`});
    await valid(device, async () => {
        const layout = device.createBindGroupLayout({entries: [{binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true}}]});
        assert(layout instanceof GPUBindGroupLayout, 'a GPUBindGroupLayout');
        const pipelineLayout = device.createPipelineLayout({bindGroupLayouts: [layout]});
        assert(pipelineLayout instanceof GPUPipelineLayout, 'a GPUPipelineLayout');
        const pipeline = device.createRenderPipeline({
            layout: pipelineLayout,
            vertex: {module, buffers: [{arrayStride: 8, attributes: [{shaderLocation: 0, offset: 0, format: 'float32x2'}]}]},
            fragment: {module, targets: [{format}]},
            primitive: {topology: 'triangle-list', cullMode: 'none'}
        });
        // A square, the lower left quarter of clip space: rows 4..7, columns 0..3.
        const vertices = device.createBuffer({size: 32, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(vertices, 0, new Float32Array([-1, -1, 0, -1, 0, 0, -1, 0]));
        const indices = device.createBuffer({size: 12, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 0, 2, 3]));
        // Two sets of parameters in one buffer, 256 bytes apart.
        const uniforms = device.createBuffer({size: 512, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
        device.queue.writeBuffer(uniforms, 0, new Float32Array([1, 0, 0, 1, 0, 0]));
        device.queue.writeBuffer(uniforms, 256, new Float32Array([0, 0, 1, 1, 1, 1]));
        const group = device.createBindGroup({layout, entries: [{binding: 0, resource: {buffer: uniforms, size: 32}}]});
        assert(group instanceof GPUBindGroup, 'a GPUBindGroup');
        draw(device, texture, pipeline, (pass) => {
            pass.setVertexBuffer(0, vertices);
            pass.setIndexBuffer(indices, 'uint16');
            pass.setBindGroup(0, group, [0]);
            pass.drawIndexed(6);
            // The same square moved to the upper right, in blue; the offsets from a Uint32Array.
            pass.setBindGroup(0, group, new Uint32Array([7, 256, 7]), 1, 1);
            pass.drawIndexed(6);
        });
        const pixels = await readPixels(device, texture);
        assertEqual(pixelAt(pixels, 8, 1, 6), [255, 0, 0, 255], 'lower left');
        assertEqual(pixelAt(pixels, 8, 6, 1), [0, 0, 255, 255], 'upper right');
        assertEqual(pixelAt(pixels, 8, 1, 1), [0, 0, 0, 255], 'upper left');
        assertEqual(pixelAt(pixels, 8, 6, 6), [0, 0, 0, 255], 'lower right');
    });
});

test('a texture is sampled; getBindGroupLayout() of an automatic layout', async () => {
    const device = await newDevice();
    const texture = target(device, 2, 2);
    const module = device.createShaderModule({code: `${fullScreen}
        @group(0) @binding(0) var image: texture_2d<f32>;
        @group(0) @binding(1) var smp: sampler;
        @fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f { return textureSample(image, smp, position.xy / 2); }`});
    await valid(device, async () => {
        const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}});
        const image = device.createTexture({size: [2, 2], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
        // 2 x 2 pixels, rows from the top: red, green / blue, white.
        device.queue.writeTexture({texture: image}, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), {bytesPerRow: 8}, [2, 2]);
        const layout = pipeline.getBindGroupLayout(0);
        assert(layout instanceof GPUBindGroupLayout, 'a GPUBindGroupLayout');
        const group = device.createBindGroup({layout, entries: [{binding: 0, resource: image.createView()}, {binding: 1, resource: device.createSampler()}]});
        draw(device, texture, pipeline, (pass) => {
            pass.setBindGroup(0, group);
            pass.draw(3);
        });
        const pixels = await readPixels(device, texture);
        assertEqual([pixelAt(pixels, 2, 0, 0), pixelAt(pixels, 2, 1, 0), pixelAt(pixels, 2, 0, 1), pixelAt(pixels, 2, 1, 1)],
            [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 255, 255]]);
    });
});

test('depth test, with the usual and the reversed depth', async () => {
    const device = await newDevice();
    const module = device.createShaderModule({code: `
        struct Out { @builtin(position) position: vec4f, @location(0) color: vec4f }
        @vertex fn vertex(@builtin(vertex_index) index: u32, @builtin(instance_index) instance: u32) -> Out {
            let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
            // Instance 0 is red at depth 0.25, instance 1 green at 0.75.
            let depth = 0.25 + 0.5 * f32(instance);
            return Out(vec4f(corners[index], depth, 1), vec4f(1 - f32(instance), f32(instance), 0, 1));
        }
        @fragment fn fragment(in: Out) -> @location(0) vec4f { return in.color; }`});
    for (const [depthCompare, depthClearValue, expected] of [['less', 1, [255, 0, 0, 255]], ['greater', 0, [0, 255, 0, 255]]]) {
        await valid(device, async () => {
            const texture = target(device, 2, 2);
            const depth = device.createTexture({size: [2, 2], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT});
            const pipeline = device.createRenderPipeline({
                layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]},
                depthStencil: {format: 'depth24plus', depthWriteEnabled: true, depthCompare}
            });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({
                colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store'}],
                depthStencilAttachment: {view: depth.createView(), depthClearValue, depthLoadOp: 'clear', depthStoreOp: 'store'}
            });
            pass.setPipeline(pipeline);
            pass.draw(3, 2);
            pass.end();
            device.queue.submit([encoder.finish()]);
            assertEqual(pixelAt(await readPixels(device, texture), 2, 0, 0), expected, depthCompare);
        });
    }
});

test('blending, the blend constant, the scissor and the write mask', async () => {
    const device = await newDevice();
    const texture = target(device, 4, 4);
    const module = device.createShaderModule({code: `${fullScreen}
        @fragment fn fragment() -> @location(0) vec4f { return vec4f(1, 1, 1, 0.4); }`});
    await valid(device, async () => {
        const blended = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{
            format, blend: {color: {srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add'}, alpha: {srcFactor: 'one', dstFactor: 'zero'}}
        }]}});
        const constant = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{
            format, blend: {color: {srcFactor: 'constant', dstFactor: 'zero'}, alpha: {srcFactor: 'one', dstFactor: 'zero'}}, writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN
        }]}});
        draw(device, texture, blended, (pass) => {
            // Row 0: white at an alpha of 0.4 over black: 102 of 255 exactly.
            pass.setScissorRect(0, 0, 4, 1);
            pass.draw(3);
            // Row 1: white times the constant, and blue is not written.
            pass.setPipeline(constant);
            pass.setScissorRect(0, 1, 4, 1);
            pass.setBlendConstant([0.2, 0.4, 0.6, 1]);
            pass.draw(3);
        }, {clearValue: [0, 0, 0, 1]});
        const pixels = await readPixels(device, texture);
        assertEqual(pixelAt(pixels, 4, 2, 0), [102, 102, 102, 102]);
        assertEqual(pixelAt(pixels, 4, 2, 1), [51, 102, 0, 255]);
        assertEqual(pixelAt(pixels, 4, 2, 2), [0, 0, 0, 255], 'outside the scissor');
    });
});

test('a multisampled pass resolves into its resolve target', async () => {
    const device = await newDevice();
    const texture = target(device, 4, 4);
    const multisampled = device.createTexture({size: [4, 4], format, sampleCount: 4, usage: GPUTextureUsage.RENDER_ATTACHMENT});
    assertEqual(multisampled.sampleCount, 4);
    const module = device.createShaderModule({code: `
        @vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
            // The half of the target below the diagonal from the upper left to the lower right.
            let corners = array(vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1));
            return vec4f(corners[index], 0, 1);
        }
        @fragment fn fragment() -> @location(0) vec4f { return vec4f(1, 1, 1, 1); }`});
    await valid(device, async () => {
        const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}, multisample: {count: 4}});
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({colorAttachments: [{view: multisampled.createView(), resolveTarget: texture.createView(), loadOp: 'clear', storeOp: 'discard', clearValue: [0, 0, 0, 1]}]});
        pass.setPipeline(pipeline);
        pass.draw(3);
        pass.end();
        device.queue.submit([encoder.finish()]);
        const pixels = await readPixels(device, texture);
        assertEqual(pixelAt(pixels, 4, 0, 3), [255, 255, 255, 255], 'inside');
        assertEqual(pixelAt(pixels, 4, 3, 0), [0, 0, 0, 255], 'outside');
        // On the edge some of the 4 samples are covered.
        const edge = pixelAt(pixels, 4, 1, 1)[0];
        assert(edge > 0 && edge < 255, `the edge is between: ${edge}`);
    });
});

test('errors of a pass are validation errors', async () => {
    const device = await newDevice();
    const texture = target(device, 4, 4);
    const module = device.createShaderModule({code: `${fullScreen}
        @fragment fn fragment() -> @location(0) vec4f { return vec4f(1); }`});
    const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'bgra8unorm'}]}});
    // The pipeline is for another format than the attachment.
    const wrongFormat = await scoped(device, () => draw(device, texture, pipeline, (pass) => pass.draw(3)));
    assert(wrongFormat instanceof GPUValidationError, `a validation error, got ${wrongFormat}`);
    // A draw without a pipeline.
    const noPipeline = await scoped(device, () => draw(device, texture, null, (pass) => pass.draw(3)));
    assert(noPipeline instanceof GPUValidationError, `a validation error, got ${noPipeline}`);
    // A command after end().
    const afterEnd = await scoped(device, () => {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store'}]});
        pass.end();
        pass.draw(3);
    });
    assert(afterEnd instanceof GPUValidationError, `a validation error, got ${afterEnd}`);
    // The encoder is locked while a pass is open.
    const locked = await scoped(device, () => {
        const encoder = device.createCommandEncoder();
        encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store'}]});
        encoder.finish();
    });
    assert(locked instanceof GPUValidationError, `a validation error, got ${locked}`);
    // And a good frame still draws after all that.
    await valid(device, async () => {
        draw(device, texture, null, null, {clearValue: [1, 1, 1, 1]});
        assertEqual(pixelAt(await readPixels(device, texture), 4, 0, 0), [255, 255, 255, 255]);
    });
});

test('createRenderPipelineAsync() resolves, or rejects with a GPUPipelineError', async () => {
    const device = await newDevice();
    const module = device.createShaderModule({code: `${fullScreen}
        @fragment fn fragment() -> @location(0) vec4f { return vec4f(1); }`});
    const pipeline = await device.createRenderPipelineAsync({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}});
    assert(pipeline instanceof GPURenderPipeline, 'a GPURenderPipeline');
    let rejection = null;
    const scope = await scoped(device, async () => {
        try { await device.createRenderPipelineAsync({layout: 'auto', vertex: {module, entryPoint: 'missing'}, fragment: {module, targets: [{format}]}}); } catch (error) { rejection = error; }
    });
    assert(rejection instanceof GPUPipelineError && rejection instanceof DOMException, `a GPUPipelineError, got ${rejection}`);
    assertEqual([rejection.name, rejection.reason], ['GPUPipelineError', 'validation']);
    assert(rejection.message.length > 0, 'with a message');
    assertEqual(scope, null, 'the error is not in the error scope');
});
