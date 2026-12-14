'use strict';
// tests/page/missing.html: a script that does not arrive.  The runner ends
// with 1 for this page: the embedder is told of each of them.

test('the element gets an error event, and the scripts after it run', () => {
    assertEqual(seen.elementEvents, ['error missing', 'error empty-src', 'load arrives', 'error map-with-src', 'error missing-deferred', 'error missing-module',
        'error module-imports-missing', 'load module-arrives']);
    assertEqual(seen.ran, ['after-missing', 'arrives', 'last']);
});

test('the window gets no error event and no rejection', () => {
    assertEqual(seen.windowErrors, []);
    assertEqual(seen.rejections, []);
});

test('the document still completes', () => {
    assertEqual(document.readyState, 'complete');
});

test('a script that a script adds and that does not arrive gets an error event too', async () => {
    const script = document.createElement('script');
    script.src = 'files/no-such-script.js?dynamic';
    const event = await new Promise((resolve) => { script.onerror = resolve; script.onload = resolve; document.head.appendChild(script); });
    assertEqual(event.type, 'error');
    assertEqual(event.target, script);
    assertEqual(seen.windowErrors, []);
});
