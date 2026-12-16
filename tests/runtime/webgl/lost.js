// Losing the context: WEBGL_lose_context, the event, and a new context afterwards.
'use strict';

const canvas = document.createElement('canvas');
const gl = canvas.getContext('webgl2');

test('objects made and never deleted do not disturb later work', () => {
    // Enough garbage for the engine to collect some of it while the test runs.
    for (let i = 0; i < 20000; i++) {
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, 64, gl.STATIC_DRAW);
        gl.createTexture();
    }
    // The bound buffer is still reachable through the context.
    const bound = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    assert(bound instanceof WebGLBuffer, 'the bound buffer');
    assertEqual(gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE), 64);
    assertEqual(gl.getError(), gl.NO_ERROR);
});

test('loseContext() makes every call a no-op and tells the canvas', async () => {
    const buffer = gl.createBuffer();
    const lost = new Promise((resolve) => canvas.addEventListener('webglcontextlost', resolve));
    gl.getExtension('WEBGL_lose_context').loseContext();
    assertEqual(gl.isContextLost(), true);
    const event = await lost;
    assert(event instanceof WebGLContextEvent && event.type === 'webglcontextlost' && event.cancelable, 'the event');
    assertEqual(gl.getError(), gl.CONTEXT_LOST_WEBGL);
    assertEqual(gl.getError(), gl.NO_ERROR, 'reported once');
    assert(gl.createBuffer() === undefined || gl.createBuffer() === null, 'nothing is created');
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, 16, gl.STATIC_DRAW);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    assert(gl.getParameter(gl.MAX_TEXTURE_SIZE) === undefined || gl.getParameter(gl.MAX_TEXTURE_SIZE) === null, 'no answers');
    assert(gl.getExtension('WEBGL_lose_context') === null, 'no extensions');
    assert(canvas.getContext('webgl2') === gl, 'the canvas keeps its context');
});

test('a new canvas gets a new context after the loss', () => {
    const next = document.createElement('canvas');
    next.width = next.height = 8;
    const gl2 = next.getContext('webgl2');
    assert(gl2 && gl2 !== gl && !gl2.isContextLost(), 'a second context');
    gl2.clearColor(0, 1, 0, 1);
    gl2.clear(gl2.COLOR_BUFFER_BIT);
    const p = new Uint8Array(4);
    gl2.readPixels(0, 0, 1, 1, gl2.RGBA, gl2.UNSIGNED_BYTE, p);
    assertEqual(Array.from(p), [0, 255, 0, 255]);
    // An object of the lost context is not accepted.
    const old = gl.createBuffer();
    assert(!old, 'the lost context makes nothing');
    assertEqual(gl2.getError(), gl2.NO_ERROR);
    // The surface has one context: the tests below make their own.
    gl2.getExtension('WEBGL_lose_context').loseContext();
});

// The event `type` at `target`, or a failure after `ms` milliseconds.
const nextEvent = (target, type, ms = 3000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type} event in ${ms} ms`)), ms);
    target.addEventListener(type, (event) => { clearTimeout(timer); resolve(event); }, {once: true});
});
const tasks = (n) => new Promise((resolve) => {
    const step = () => (n-- > 0 ? setTimeout(step, 0) : resolve());
    step();
});
// A new canvas with a context; the context before it must be lost.
const freshContext = () => {
    const next = document.createElement('canvas');
    next.width = next.height = 8;
    return next.getContext('webgl2');
};

test('restoreContext() needs a context lost by loseContext() and a cancelled event', async () => {
    const live = freshContext();
    assert(live && !live.isContextLost(), 'a context');
    const extension = live.getExtension('WEBGL_lose_context');
    extension.restoreContext();
    assertEqual(live.getError(), live.INVALID_OPERATION, 'the context is not lost');
    // Not cancelled: the context stays lost.
    let restored = false;
    live.canvas.addEventListener('webglcontextrestored', () => { restored = true; });
    const lost = nextEvent(live.canvas, 'webglcontextlost');
    extension.loseContext();
    extension.restoreContext(); // before webglcontextlost: refused
    await lost;
    extension.restoreContext();
    await tasks(5);
    assertEqual(live.isContextLost(), true, 'still lost');
    assertEqual(restored, false, 'no webglcontextrestored');
});

test('restoreContext() brings the context back in a later task, as new', async () => {
    const gl3 = freshContext();
    assert(gl3 && !gl3.isContextLost(), 'a context');
    const extension = gl3.getExtension('WEBGL_lose_context');
    const before = gl3.createTexture();
    gl3.clearColor(1, 0, 0, 1);
    gl3.enable(gl3.BLEND);
    gl3.canvas.addEventListener('webglcontextlost', (event) => event.preventDefault(), {once: true});
    const lost = nextEvent(gl3.canvas, 'webglcontextlost');
    extension.loseContext();
    await lost;
    const restored = nextEvent(gl3.canvas, 'webglcontextrestored');
    extension.restoreContext();
    assertEqual(gl3.isContextLost(), true, 'not in the same task');
    await restored;
    assertEqual(gl3.isContextLost(), false);
    assertEqual(gl3.getError(), gl3.NO_ERROR);
    assertEqual(gl3.getParameter(gl3.BLEND), false, 'the state WebGL starts with');
    assertEqual(Array.from(gl3.getParameter(gl3.COLOR_CLEAR_VALUE)), [0, 0, 0, 0]);
    gl3.bindTexture(gl3.TEXTURE_2D, before);
    assertEqual(gl3.getError(), gl3.INVALID_OPERATION, 'a texture from before the loss');
    assertEqual(gl3.isTexture(before), false);
    // It draws, and the extension object from before still works.
    gl3.clearColor(0, 0, 1, 1);
    gl3.clear(gl3.COLOR_BUFFER_BIT);
    const p = new Uint8Array(4);
    gl3.readPixels(0, 0, 1, 1, gl3.RGBA, gl3.UNSIGNED_BYTE, p);
    assertEqual(Array.from(p), [0, 0, 255, 255]);
    const lostAgain = nextEvent(gl3.canvas, 'webglcontextlost');
    extension.loseContext();
    await lostAgain;
    assertEqual(gl3.isContextLost(), true, 'lost again');
});
