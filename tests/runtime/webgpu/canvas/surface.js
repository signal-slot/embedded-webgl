// WebGL and WebGPU on one surface.  The surface shows one canvas: the one
// that got its context last.  WebGL loses its context when a WebGPU canvas
// shows a frame.
'use strict';

// A draw that throws fails the test; it must not leave the test waiting for ever.
const frame = (draw) => new Promise((resolve, reject) => requestAnimationFrame(() => { try { draw(); resolve(); } catch (error) { reject(error); } }));
const shown = async () => {
    await sleep(50);
    const image = __runner.frame();
    assert(image, 'a frame');
    return Array.from(new Uint8Array(image.data, 0, 4));
};
const webgl = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    return {canvas, gl: canvas.getContext('webgl2')};
};
let first, device, context;

test('WebGL draws on the surface', async () => {
    first = webgl();
    assert(first.gl, 'a WebGL context');
    await frame(() => { first.gl.clearColor(1, 0, 0, 1); first.gl.clear(first.gl.COLOR_BUFFER_BIT); });
    assertEqual(await shown(), [255, 0, 0, 255]);
});

test('a WebGPU canvas beside it does nothing to WebGL until it draws', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    context = canvas.getContext('webgpu');
    device = await newDevice();
    context.configure({device, format: navigator.gpu.getPreferredCanvasFormat()});
    assertEqual(first.gl.isContextLost(), false);
    await frame(() => { first.gl.clearColor(1, 1, 0, 1); first.gl.clear(first.gl.COLOR_BUFFER_BIT); });
    assertEqual(await shown(), [255, 255, 0, 255]);
});

const drawGpu = (color) => {
    const encoder = device.createCommandEncoder();
    encoder.beginRenderPass({colorAttachments: [{view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: color}]}).end();
    device.queue.submit([encoder.finish()]);
};

test('a WebGPU frame takes the surface, and the WebGL context is lost', async () => {
    let lost = 0;
    const event = new Promise((resolve) => first.canvas.addEventListener('webglcontextlost', () => { lost++; resolve(); }));
    await frame(() => drawGpu([0, 1, 0, 1]));
    assertEqual(await shown(), [0, 255, 0, 255]);
    // The event is a task of its own, after the frame was shown.  The test
    // waits for the event and not for a time: showing the first frame takes
    // longer than shown() waits when the machine is busy.
    await Promise.race([event, sleep(5000).then(() => { throw new Error('no webglcontextlost event within 5 s'); })]);
    assertEqual([first.gl.isContextLost(), lost], [true, 1]);
    await frame(() => drawGpu([0, 0, 1, 1]));
    assertEqual(await shown(), [0, 0, 255, 255]);
});

test('a new WebGL context takes the surface back; a new WebGPU canvas takes it again', async () => {
    const second = webgl();
    assert(second.gl, 'a WebGL context');
    await frame(() => { second.gl.clearColor(1, 0, 1, 1); second.gl.clear(second.gl.COLOR_BUFFER_BIT); });
    assertEqual(await shown(), [255, 0, 255, 255]);
    await valid(device, async () => {
        // The first WebGPU canvas still draws, but the surface is not its any more.
        await frame(() => drawGpu([0, 1, 1, 1]));
        assertEqual(await shown(), [255, 0, 255, 255]);
        assertEqual(second.gl.isContextLost(), false);
        const canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 16;
        context = canvas.getContext('webgpu');
        context.configure({device, format: navigator.gpu.getPreferredCanvasFormat()});
        await frame(() => drawGpu([0, 1, 1, 1]));
        assertEqual(await shown(), [0, 255, 255, 255]);
    });
    assertEqual(second.gl.isContextLost(), true);
});
