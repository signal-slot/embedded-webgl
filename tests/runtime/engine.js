'use strict';

test('the global scope', () => {
    assert(self === globalThis && window === globalThis, 'self and window');
    assert(typeof WorkerGlobalScope === 'undefined', 'WorkerGlobalScope must not exist in a window');
    assert(window instanceof EventTarget, 'the window is an EventTarget');
    assert(__runner.engine.startsWith('V8 '), __runner.engine);
});

test('language features the Mapbox GL JS bundle relies on', async () => {
    assert(typeof WebAssembly === 'object' && typeof WebAssembly.instantiate === 'function', 'WebAssembly');
    assert(typeof WeakRef === 'function' && typeof FinalizationRegistry === 'function', 'WeakRef');
    assertEqual(new Intl.NumberFormat('ja-JP', {style: 'currency', currency: 'JPY'}).format(1234), '￥1,234');
    assertEqual(['b', 'a', 'ä'].sort(new Intl.Collator('de').compare), ['a', 'ä', 'b']);
    assert(Object.hasOwn({a: 1}, 'a') && [1, 2].at(-1) === 2, 'ES2022');
    assertEqual([...new Set([1, 2, 3]).intersection(new Set([2, 3, 4]))], [2, 3], 'ES2025 Set methods');
    assertEqual(await (async () => 1)(), 1);
    const f = function (a, b) { return a + b; };
    assertEqual(f.toString(), 'function (a, b) { return a + b; }', 'functions keep their source');
});

test('a tiny WebAssembly module runs', async () => {
    // (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
    const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100, 100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11]);
    const {instance} = await WebAssembly.instantiate(wasm);
    assertEqual(instance.exports.add(2, 3), 5);
});

test('console accepts any value', () => {
    console.log('string', 1, null, undefined, {a: [1, {b: 2}]}, new Uint8Array([1, 2]), new Error('shown on purpose'), () => {});
    console.debug('debug');
    console.info('info');
    console.warn('warn');
    const cyclic = {};
    cyclic.self = cyclic;
    console.log(cyclic);
    console.assert(true, 'not printed');
});
