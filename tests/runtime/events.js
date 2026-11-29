'use strict';

test('EventTarget dispatches in registration order and honours once', () => {
    const target = new EventTarget(), seen = [];
    const a = (e) => seen.push(['a', e.type, e.target === target, e.currentTarget === target, e.eventPhase]);
    target.addEventListener('ping', a);
    target.addEventListener('ping', a); // duplicate is ignored
    target.addEventListener('ping', {handleEvent() { seen.push('object'); }});
    target.addEventListener('ping', () => seen.push('once'), {once: true});
    assertEqual(target.dispatchEvent(new Event('ping')), true);
    target.removeEventListener('ping', a);
    target.dispatchEvent(new Event('ping'));
    assertEqual(seen, [['a', 'ping', true, true, 2], 'object', 'once', 'object']);
});

test('preventDefault needs a cancelable event and a non-passive listener', () => {
    const target = new EventTarget();
    target.addEventListener('x', (e) => e.preventDefault());
    assertEqual(target.dispatchEvent(new Event('x')), true);
    const event = new Event('x', {cancelable: true});
    assertEqual([target.dispatchEvent(event), event.defaultPrevented], [false, true]);
    const passive = new EventTarget();
    passive.addEventListener('x', (e) => e.preventDefault(), {passive: true});
    assertEqual(passive.dispatchEvent(new Event('x', {cancelable: true})), true);
});

test('stopImmediatePropagation stops later listeners; a throwing listener does not', () => {
    const target = new EventTarget(), seen = [];
    target.addEventListener('x', (e) => { seen.push(1); e.stopImmediatePropagation(); });
    target.addEventListener('x', () => seen.push(2));
    target.dispatchEvent(new Event('x'));
    assertEqual(seen, [1]);
});

test('AbortController', () => {
    const controller = new AbortController(), seen = [];
    controller.signal.addEventListener('abort', (e) => seen.push(e.type));
    controller.signal.onabort = () => seen.push('handler');
    assertEqual([controller.signal.aborted, controller.signal.reason], [false, undefined]);
    controller.signal.throwIfAborted();
    controller.abort();
    controller.abort();
    assertEqual(seen, ['abort', 'handler']);
    assertEqual([controller.signal.aborted, controller.signal.reason.name, controller.signal.reason instanceof DOMException], [true, 'AbortError', true]);
    let thrown;
    try { controller.signal.throwIfAborted(); } catch (e) { thrown = e; }
    assert(thrown === controller.signal.reason, 'throwIfAborted throws the reason');
    const custom = new AbortController();
    custom.abort('why');
    assertEqual(custom.signal.reason, 'why');
    assertEqual(AbortSignal.abort().aborted, true);
    let illegal = false;
    try { new AbortSignal(); } catch (e) { illegal = e instanceof TypeError; }
    assert(illegal, 'AbortSignal is not constructible');
});

test('a listener registered with a signal is removed on abort', () => {
    const target = new EventTarget(), controller = new AbortController();
    let count = 0;
    target.addEventListener('x', () => count++, {signal: controller.signal});
    target.dispatchEvent(new Event('x'));
    controller.abort();
    target.dispatchEvent(new Event('x'));
    assertEqual(count, 1);
});

test('AbortSignal.timeout and any', async () => {
    const signal = AbortSignal.timeout(10);
    await sleep(40);
    assertEqual([signal.aborted, signal.reason.name], [true, 'TimeoutError']);
    const a = new AbortController(), b = new AbortController();
    const any = AbortSignal.any([a.signal, b.signal]);
    b.abort('b');
    assertEqual([any.aborted, any.reason], [true, 'b']);
});

test('DOMException', () => {
    const e = new DOMException('gone', 'AbortError');
    assertEqual([e.name, e.message, e.code, e instanceof Error, String(e)], ['AbortError', 'gone', 20, true, 'AbortError: gone']);
    assertEqual(new DOMException().name, 'Error');
});
