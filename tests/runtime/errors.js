'use strict';
// Uncaught exceptions and unhandled rejections reach the page first, as
// `error` and `unhandledrejection` events; what a listener cancels is not
// reported to the host.  (mbgl-run exits with 1 for anything that is reported,
// so this test fails if a cancelled error gets through.)

const nextEvent = (type) => new Promise((resolve) => addEventListener(type, function listener(event) {
    removeEventListener(type, listener);
    event.preventDefault();
    resolve(event);
}));

test('an exception in a timer callback is an error event on the window', async () => {
    const seen = nextEvent('error');
    setTimeout(() => { throw new RangeError('from a timer'); }, 0);
    const event = await seen;
    assert(event instanceof ErrorEvent && event.cancelable, 'ErrorEvent');
    assert(event.error instanceof RangeError && event.error.message === 'from a timer', 'the exception itself');
    assertEqual(event.message, 'Uncaught RangeError: from a timer');
});

test('an exception in an event listener is reported the same way, and the dispatch goes on', async () => {
    const target = new EventTarget(), order = [];
    target.addEventListener('x', () => { order.push(1); throw new Error('in a listener'); });
    target.addEventListener('x', () => order.push(2));
    const seen = nextEvent('error');
    target.dispatchEvent(new Event('x'));
    assertEqual([(await seen).error.message, order], ['in a listener', [1, 2]]);
});

test('onerror is the handler attribute of the same event', async () => {
    const seen = new Promise((resolve) => { globalThis.onerror = (event) => { globalThis.onerror = null; event.preventDefault(); resolve(event); }; });
    queueMicrotask(() => { reportError(new TypeError('reported by hand')); });
    assertEqual((await seen).error.message, 'reported by hand');
});

test('a rejection nothing handles is an unhandledrejection event', async () => {
    const seen = nextEvent('unhandledrejection');
    Promise.reject(new Error('nobody listens'));
    const event = await seen;
    assert(event instanceof PromiseRejectionEvent && event.reason.message === 'nobody listens', 'the reason');
    // A rejection that gets its handler in time is not reported.
    let fired = false;
    const listener = () => { fired = true; };
    addEventListener('unhandledrejection', listener);
    const promise = Promise.reject(new Error('handled'));
    promise.catch(() => {});
    await sleep(10);
    removeEventListener('unhandledrejection', listener);
    assert(!fired, 'handled in time');
});
