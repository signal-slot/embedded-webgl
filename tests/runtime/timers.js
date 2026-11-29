'use strict';

test('setTimeout runs later, in order of delay then of registration', async () => {
    const order = [];
    setTimeout(() => order.push('b'), 20);
    setTimeout(() => order.push('a'), 0);
    setTimeout(() => order.push('a2'), 0);
    order.push('sync');
    await sleep(60);
    assertEqual(order, ['sync', 'a', 'a2', 'b']);
});

test('setTimeout passes extra arguments and returns distinct positive ids', async () => {
    let got;
    const id1 = setTimeout((x, y) => { got = [x, y]; }, 0, 1, 'two');
    const id2 = setTimeout(() => {}, 0);
    assert(Number.isInteger(id1) && id1 > 0 && id2 > 0 && id1 !== id2, 'ids');
    await sleep(20);
    assertEqual(got, [1, 'two']);
});

test('clearTimeout cancels; unknown ids are ignored', async () => {
    let ran = false;
    const id = setTimeout(() => { ran = true; }, 5);
    clearTimeout(id);
    clearTimeout(id);
    clearTimeout(123456);
    clearTimeout(undefined);
    await sleep(30);
    assert(!ran, 'cancelled timer ran');
});

test('a timer can cancel a later timer and itself', async () => {
    const order = [];
    let second;
    const first = setTimeout(() => { order.push(1); clearTimeout(second); clearTimeout(first); }, 0);
    second = setTimeout(() => order.push(2), 0);
    await sleep(20);
    assertEqual(order, [1]);
});

test('setInterval repeats until cleared from inside its callback', async () => {
    let count = 0;
    const id = setInterval(() => { if (++count === 3) clearInterval(id); }, 5);
    await sleep(80);
    assertEqual(count, 3);
});

test('microtasks run before the next task', async () => {
    const order = [];
    setTimeout(() => order.push('task'), 0);
    Promise.resolve().then(() => order.push('promise'));
    queueMicrotask(() => order.push('microtask'));
    await sleep(20);
    assertEqual(order, ['promise', 'microtask', 'task']);
});

test('microtasks queued by a task run before the following task', async () => {
    const order = [];
    setTimeout(() => { order.push('t1'); queueMicrotask(() => order.push('m1')); }, 0);
    setTimeout(() => order.push('t2'), 0);
    await sleep(20);
    assertEqual(order, ['t1', 'm1', 't2']);
});

test('a missing or negative delay means zero; non-function handlers throw', async () => {
    let ran = 0;
    setTimeout(() => ran++);
    setTimeout(() => ran++, -5);
    setTimeout(() => ran++, NaN);
    await sleep(20);
    assertEqual(ran, 3);
    let threw = false;
    try { setTimeout('x = 1', 0); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'string handler should throw TypeError');
});

test('performance.now is monotonic and in milliseconds', async () => {
    const a = performance.now();
    await sleep(30);
    const b = performance.now();
    assert(b - a >= 29 && b - a < 500, `elapsed ${b - a}`);
    assert(Math.abs(performance.timeOrigin + b - Date.now()) < 1000, 'timeOrigin');
});

test('performance.mark and measure', async () => {
    const m1 = performance.mark('test-a');
    await sleep(15);
    performance.mark('test-b', {detail: {x: 1}});
    const measure = performance.measure('test-ab', 'test-a', 'test-b');
    assertEqual([m1.entryType, m1.duration, measure.entryType], ['mark', 0, 'measure']);
    assert(measure.duration >= 14 && measure.duration < 500, `duration ${measure.duration}`);
    assertEqual(performance.getEntriesByName('test-b')[0].detail, {x: 1});
    assertEqual(performance.getEntriesByType('mark').filter((e) => e.name.startsWith('test-')).length, 2);
    assertEqual(performance.measure('test-open', {start: 'test-a', duration: 5}).duration, 5);
    assertEqual(performance.getEntriesByType('resource'), []);
    let threw = false;
    try { performance.measure('x', 'no-such-mark'); } catch (e) { threw = true; }
    assert(threw, 'unknown mark');
    performance.clearMarks('test-a');
    assertEqual(performance.getEntriesByName('test-a').length, 0);
    performance.clearMeasures();
    assertEqual(performance.getEntriesByType('measure').length, 0);
});
