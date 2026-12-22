// The GL thread refuses a call (docs/glthread.md, 2.4): the page is told that
// the context is lost, and it gets the context back when it asks for that.
// CMakeLists.txt runs this file with EWGL_GLQUEUE_REFUSE_BUFFER=4099: the GL
// thread acts as if the driver refused every bufferData of 4099 bytes.
'use strict';

const refusedBytes = 4099;

// The event `type` at `target`, or a failure after `ms` milliseconds.
const nextEvent = (target, type, ms = 3000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type} event in ${ms} ms`)), ms);
    target.addEventListener(type, (event) => { clearTimeout(timer); resolve(event); }, {once: true});
});
const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const newContext = () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    return canvas.getContext('webgl2');
};
// A call the GL thread refuses, and frames drawn after it, as a page draws
// every frame.  The GL thread runs the calls of a frame after the frame is
// shown, so the runtime finds out when it shows a later frame.
const refuse = async (gl) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, refusedBytes, gl.STATIC_DRAW);
    for (let i = 0; i < 3 && !gl.isContextLost(); i++) {
        gl.clear(gl.COLOR_BUFFER_BIT);
        await nextFrame();
    }
};

test('a refused call loses the context, and the page is told', async () => {
    const gl = newContext();
    const lost = nextEvent(gl.canvas, 'webglcontextlost');
    let restored = false;
    gl.canvas.addEventListener('webglcontextrestored', () => { restored = true; });
    await refuse(gl);
    const event = await lost;
    assert(event instanceof WebGLContextEvent && event.cancelable, 'the event');
    assertEqual(gl.isContextLost(), true);
    assertEqual(gl.getError(), gl.CONTEXT_LOST_WEBGL);
    // The page did not cancel the event: the context stays lost.
    await nextFrame();
    await nextFrame();
    assertEqual(gl.isContextLost(), true, 'still lost');
    assertEqual(restored, false, 'no webglcontextrestored');
});

test('a refused call loses the context in frames that draw nothing', async () => {
    // Nothing is shown at the end of such a frame, so no call of the surface
    // hands the frame's calls to the GL thread: the runtime does it itself.
    const gl = newContext();
    const lost = nextEvent(gl.canvas, 'webglcontextlost');
    gl.clear(gl.COLOR_BUFFER_BIT);
    await nextFrame();
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, refusedBytes, gl.STATIC_DRAW);
    for (let i = 0; i < 3 && !gl.isContextLost(); i++)
        await nextFrame();
    await lost;
    assertEqual(gl.isContextLost(), true);
});

test('the context comes back when the page cancels webglcontextlost', async () => {
    const gl = newContext();
    const lost = nextEvent(gl.canvas, 'webglcontextlost');
    const restored = nextEvent(gl.canvas, 'webglcontextrestored');
    let lostInEvent = null;
    gl.canvas.addEventListener('webglcontextlost', (event) => { event.preventDefault(); lostInEvent = gl.isContextLost(); }, {once: true});
    const before = gl.createBuffer();
    assert(gl.getExtension('EXT_texture_filter_anisotropic'), 'the extension, before the loss');
    await refuse(gl);
    await lost;
    assertEqual(lostInEvent, true, 'lost while webglcontextlost is dispatched');
    const event = await restored;
    assert(event instanceof WebGLContextEvent, 'the event');
    assertEqual(gl.isContextLost(), false);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the error state is new');
    assertEqual(gl.getParameter(gl.ARRAY_BUFFER_BINDING), null, 'the state WebGL starts with');
    assertEqual(gl.getParameter(0x84FF /* MAX_TEXTURE_MAX_ANISOTROPY_EXT */), null, 'the extension must be enabled again');
    assertEqual(gl.getError(), gl.INVALID_ENUM);
    gl.bindBuffer(gl.ARRAY_BUFFER, before);
    assertEqual(gl.getError(), gl.INVALID_OPERATION, 'a buffer from before the loss');
    assert(gl.getExtension('EXT_texture_filter_anisotropic'), 'the extension, enabled again');
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const p = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
    assertEqual(Array.from(p), [0, 255, 0, 255], 'it draws');
    assertEqual(gl.getError(), gl.NO_ERROR);
});
