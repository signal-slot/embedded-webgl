'use strict';
// Pointer events from the embedder's mouse and touch input: their order
// among the mouse and touch events, pointer capture, and what a cancelled
// pointerdown stops (https://w3c.github.io/pointerevents/).
//
// The pointer is over the canvas that has the WebGL context; `box` is another
// element, which takes the pointer by capturing it.
const canvas = document.createElement('canvas');
document.body.appendChild(canvas);
canvas.getContext('webgl2');
const box = document.createElement('div');
document.body.appendChild(box);
const seen = [];
const types = ['pointerover', 'pointerenter', 'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerout', 'pointerleave',
    'gotpointercapture', 'lostpointercapture', 'mouseover', 'mouseenter', 'mousedown', 'mousemove', 'mouseup', 'mouseout', 'mouseleave', 'click',
    'touchstart', 'touchmove', 'touchend'];
for (const [name, element] of [['canvas', canvas], ['box', box]]) {
    for (const type of types) element.addEventListener(type, (event) => { if (event.target === element) seen.push(`${type}@${name}`); });
}
// The input goes through the window system, so it arrives in later tasks.
const take = async () => { await sleep(60); return seen.splice(0).join(' '); };

test('the mouse: each pointer event comes before its mouse event', async () => {
    __runner.input('mouse', 'move', 10, 10, 0, 0);
    assertEqual(await take(), 'pointerover@canvas pointerenter@canvas mouseover@canvas mouseenter@canvas pointermove@canvas mousemove@canvas');
});

test('only the first button down and the last button up are pointerdown and pointerup', async () => {
    __runner.input('mouse', 'press', 10, 10, 0, 1);
    __runner.input('mouse', 'press', 10, 10, 2, 3);
    __runner.input('mouse', 'release', 10, 10, 2, 1);
    __runner.input('mouse', 'release', 10, 10, 0, 0);
    assertEqual(await take(), 'pointerdown@canvas mousedown@canvas pointermove@canvas mousedown@canvas pointermove@canvas mouseup@canvas '
        + 'pointerup@canvas mouseup@canvas click@canvas');
});

test('what a pointer event says about the mouse', async () => {
    const events = [];
    const listener = (event) => events.push(event);
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) canvas.addEventListener(type, listener);
    __runner.input('mouse', 'press', 40, 30, 0, 1);
    __runner.input('mouse', 'move', 46, 33, 0, 1);
    __runner.input('mouse', 'release', 46, 33, 0, 0);
    await take();
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) canvas.removeEventListener(type, listener);
    const [down, move, up] = events;
    assert(events.every((event) => event instanceof PointerEvent && event instanceof MouseEvent && event.isTrusted), 'trusted PointerEvents');
    assertEqual([down.pointerId, down.pointerType, down.isPrimary, down.button, down.buttons, down.pressure, down.clientX, down.clientY],
        [1, 'mouse', true, 0, 1, 0.5, 40, 30]);
    assertEqual([move.button, move.buttons, move.movementX, move.movementY, move.bubbles], [-1, 1, 6, 3, true]);
    assertEqual([up.button, up.buttons, up.pressure], [0, 0, 0]);
});

test('an element that captures the pointer gets its events until the button is up', async () => {
    canvas.addEventListener('pointerdown', (event) => box.setPointerCapture(event.pointerId), {once: true});
    __runner.input('mouse', 'press', 20, 20, 0, 1);
    __runner.input('mouse', 'move', 30, 20, 0, 1);
    // The capture takes effect before the pointer's next event; the pointer is then over the capturing element.
    assertEqual(await take(), 'pointerdown@canvas mousedown@canvas gotpointercapture@box '
        + 'pointerout@canvas pointerleave@canvas mouseout@canvas mouseleave@canvas pointerover@box pointerenter@box mouseover@box mouseenter@box '
        + 'pointermove@box mousemove@box');
    assert(box.hasPointerCapture(1) && !canvas.hasPointerCapture(1), 'the box has the pointer');
    __runner.input('mouse', 'release', 30, 20, 0, 0);
    assertEqual(await take(), 'pointerup@box mouseup@box lostpointercapture@box '
        + 'pointerout@box pointerleave@box mouseout@box mouseleave@box pointerover@canvas pointerenter@canvas mouseover@canvas mouseenter@canvas');
    assert(!box.hasPointerCapture(1), 'released with the button');
});

test('releasePointerCapture gives the pointer back; what cannot be captured is refused', async () => {
    canvas.addEventListener('pointerdown', (event) => box.setPointerCapture(event.pointerId), {once: true});
    __runner.input('mouse', 'press', 20, 20, 0, 1);
    __runner.input('mouse', 'move', 21, 20, 0, 1);
    await take();
    box.releasePointerCapture(1);
    __runner.input('mouse', 'move', 22, 20, 0, 1);
    const after = await take();
    assert(after.startsWith('lostpointercapture@box ') && after.endsWith('pointermove@canvas mousemove@canvas'), after);
    __runner.input('mouse', 'release', 22, 20, 0, 0);
    await take();

    const name = (call) => { try { call(); return 'no error'; } catch (error) { return error instanceof DOMException ? error.name : String(error); } };
    assertEqual(name(() => box.setPointerCapture(99)), 'NotFoundError', 'a pointer that does not exist');
    assertEqual(name(() => box.releasePointerCapture(99)), 'NotFoundError');
    assertEqual(name(() => document.createElement('div').setPointerCapture(1)), 'InvalidStateError', 'an element outside the document');
    // A pointer that is not down is not captured.
    box.setPointerCapture(1);
    assert(!box.hasPointerCapture(1), 'the mouse without a button');
});

test('a cancelled pointerdown stops the mouse events of that press, not the click', async () => {
    canvas.addEventListener('pointerdown', (event) => event.preventDefault(), {once: true});
    __runner.input('mouse', 'press', 20, 20, 0, 1);
    __runner.input('mouse', 'move', 30, 20, 0, 1);
    __runner.input('mouse', 'release', 30, 20, 0, 0);
    __runner.input('mouse', 'move', 31, 20, 0, 0);
    assertEqual(await take(), 'pointerdown@canvas pointermove@canvas pointerup@canvas click@canvas pointermove@canvas mousemove@canvas');
});

test('a touch is a pointer of its own, captured by the element it began on', async () => {
    let down = null;
    canvas.addEventListener('pointerdown', (event) => { down = event; }, {once: true});
    __runner.input('touch', 'begin', '1:p:50:50');
    assertEqual(await take(), 'pointerover@canvas pointerenter@canvas pointerdown@canvas touchstart@canvas');
    assertEqual([down.pointerType, down.isPrimary, down.button, down.buttons, down.clientX, down.clientY], ['touch', true, 0, 1, 50, 50]);
    assert(down.pointerId !== 1, 'not the pointer of the mouse');
    assert(canvas.hasPointerCapture(down.pointerId), 'captured from the start');
    __runner.input('touch', 'update', '1:u:60:50');
    assertEqual(await take(), 'gotpointercapture@canvas pointermove@canvas touchmove@canvas');
    __runner.input('touch', 'end', '1:r:60:50');
    assertEqual(await take(), 'pointerup@canvas lostpointercapture@canvas pointerout@canvas pointerleave@canvas touchend@canvas');
    assertEqual((() => { try { canvas.setPointerCapture(down.pointerId); } catch (error) { return error.name; } })(), 'NotFoundError', 'the pointer ended with the touch');
});
