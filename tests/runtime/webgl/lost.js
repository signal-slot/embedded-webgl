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
});
