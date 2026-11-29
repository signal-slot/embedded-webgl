'use strict';

test('a worker has no window and no document', () => {
    assertEqual([typeof window, typeof document, typeof HTMLElement, typeof requestAnimationFrame, typeof localStorage],
        ['undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
});

test('the global object is a WorkerGlobalScope', () => {
    assert(self === globalThis && self instanceof WorkerGlobalScope && self instanceof EventTarget, 'instanceof');
    let seen = null;
    self.addEventListener('message', (e) => { seen = e.type; });
    self.dispatchEvent(new Event('message'));
    assertEqual(seen, 'message');
    assertEqual(self.onmessage, null);
});

test('what both kinds of scope share is present', async () => {
    assertEqual([typeof URL, typeof Blob, typeof AbortController, typeof TextDecoder, typeof ImageData, typeof ImageBitmap, typeof setTimeout,
        typeof performance.now, typeof atob, typeof console.log, typeof queueMicrotask],
    ['function', 'function', 'function', 'function', 'function', 'function', 'function', 'function', 'function', 'function', 'function']);
    assertEqual([WebGL2RenderingContext.LINEAR, WebGL2RenderingContext.NEAREST, WebGL2RenderingContext.REPEAT, WebGL2RenderingContext.RGBA8], [9729, 9728, 10497, 32856]);
    assertEqual(new ImageData(2, 3).data.length, 24);
});
