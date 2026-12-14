'use strict';
// Pointer Lock (https://w3c.github.io/pointerlock/): Element.requestPointerLock(),
// document.exitPointerLock(), the events, movementX/movementY, and what ends a lock.
// __runner.pointerLock() is what the embedder was last told.

const ESCAPE = 0x01000000, KEY_W = 0x57; // key codes of Qt, which both runners take
const next = (target, type) => new Promise((resolve) => target.addEventListener(type, resolve, {once: true}));
// Resolves with the name of the error the promise rejects with.
const rejection = (promise) => promise.then(() => 'resolved', (error) => `${error.constructor.name}:${error.name}`);
// Lets the input that was sent, and the events it causes, arrive.
const settle = async () => { for (let i = 0; i < 3; i++) await sleep(0); };

const canvas = document.createElement('canvas');
const box = document.createElement('div');
box.id = 'box';
document.body.append(canvas, box);

// The events of the document, in the order they come.
const lockEvents = [];
document.addEventListener('pointerlockchange', () => lockEvents.push(`change ${document.pointerLockElement?.localName ?? null}`));
document.addEventListener('pointerlockerror', () => lockEvents.push('error'));

// A press of the left button at (x, y): the gesture a lock needs.
const press = async (x, y) => {
    __runner.input('mouse', 'press', x, y, 0, 1, 0);
    await next(window, 'mousedown');
    __runner.input('mouse', 'release', x, y, 0, 0, 0);
    await next(window, 'mouseup');
};
const lock = async (element) => {
    const changed = next(document, 'pointerlockchange');
    await element.requestPointerLock();
    await changed;
};

test('the interface is there', () => {
    assertEqual(typeof Element.prototype.requestPointerLock, 'function');
    assertEqual(typeof document.exitPointerLock, 'function');
    assertEqual(document.pointerLockElement, null);
    assert('onpointerlockchange' in document && 'onpointerlockerror' in document, 'the handler properties');
    const event = new MouseEvent('mousemove', {movementX: 3, movementY: -4});
    assertEqual([event.movementX, event.movementY, new PointerEvent('pointermove').movementX], [3, -4, 0]);
    assertEqual(__runner.pointerLock(), false);
});

test('without a gesture of the user the request is refused', async () => {
    const failed = next(document, 'pointerlockerror');
    assertEqual(await rejection(box.requestPointerLock()), 'DOMException:NotAllowedError');
    await failed;
    assertEqual(lockEvents.splice(0), ['error']);
    assertEqual(document.pointerLockElement, null);
});

test('movementX and movementY without a lock: the way from the last position', async () => {
    const moves = [];
    const listener = (event) => moves.push([event.type, event.clientX, event.clientY, event.movementX, event.movementY]);
    window.addEventListener('pointermove', listener);
    window.addEventListener('mousemove', listener);
    __runner.input('mouse', 'move', 10, 20, 0, 0, 0);
    __runner.input('mouse', 'move', 25, 12, 0, 0, 0);
    await settle();
    window.removeEventListener('pointermove', listener);
    window.removeEventListener('mousemove', listener);
    // The first event has nothing to count from.
    assertEqual(moves, [['pointermove', 10, 20, 0, 0], ['mousemove', 10, 20, 0, 0], ['pointermove', 25, 12, 15, -8], ['mousemove', 25, 12, 15, -8]]);
});

test('an element that is not in the document cannot have the lock', async () => {
    await press(40, 30);
    assertEqual(await rejection(document.createElement('div').requestPointerLock()), 'DOMException:WrongDocumentError');
    await next(document, 'pointerlockerror');
    assertEqual(lockEvents.splice(0), ['error']);
});

test('unadjustedMovement is not supported, and false is accepted', async () => {
    assertEqual(await rejection(box.requestPointerLock({unadjustedMovement: true})), 'DOMException:NotSupportedError');
    await next(document, 'pointerlockerror');
    assertEqual(lockEvents.splice(0), ['error']);
    assertEqual(document.pointerLockElement, null);
    await lock(box);
    assertEqual(lockEvents.splice(0), ['change div']);
    document.exitPointerLock();
    await next(document, 'pointerlockchange');
    assertEqual(lockEvents.splice(0), ['change null']);
});

test('a request in a pointerdown listener locks; pointerlockchange comes before the promise resolves', async () => {
    const order = [];
    const done = new Promise((resolve) => {
        window.addEventListener('pointerdown', () => {
            const promise = box.requestPointerLock({unadjustedMovement: false});
            assertEqual(document.pointerLockElement, null, 'not locked before the request is answered');
            document.addEventListener('pointerlockchange', () => order.push('pointerlockchange'), {once: true});
            promise.then((value) => { order.push(`resolved ${value}`); resolve(); });
        }, {once: true});
    });
    await press(40, 30);
    await done;
    assertEqual(order, ['pointerlockchange', 'resolved undefined']);
    assertEqual(document.pointerLockElement, box);
    assertEqual(lockEvents.splice(0), ['change div']);
    assertEqual(__runner.pointerLock(), true, 'the embedder was asked to keep the pointer');
});

test('locked: the events go to the element, the position is frozen, the motion is in movementX and movementY', async () => {
    const seen = [];
    const types = ['pointermove', 'mousemove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'wheel',
        'mouseover', 'mouseout', 'mouseenter', 'mouseleave', 'pointerover', 'pointerout'];
    const listener = (event) => seen.push(`${event.type} ${event.target.id || event.target.localName} ${event.clientX},${event.clientY} ${event.screenX},${event.screenY}`
        + ` ${event.movementX ?? '-'},${event.movementY ?? '-'}`);
    for (const type of types) window.addEventListener(type, listener, true);

    // What a window that keeps the pointer sends.
    __runner.input('motion', 5, -3, 0, 0);
    __runner.input('motion', -120.5, 2000, 0, 0);
    await settle();
    assertEqual(seen.splice(0), ['pointermove box 40,30 40,30 5,-3', 'mousemove box 40,30 40,30 5,-3',
        'pointermove box 40,30 40,30 -120.5,2000', 'mousemove box 40,30 40,30 -120.5,2000']);

    // What a window that cannot keep it sends: positions.  The motion is counted from them.
    __runner.input('mouse', 'move', 100, 80, 0, 0, 0);
    __runner.input('mouse', 'move', 90, 85, 0, 0, 0);
    await settle();
    assertEqual(seen.splice(0), ['pointermove box 40,30 40,30 60,50', 'mousemove box 40,30 40,30 60,50',
        'pointermove box 40,30 40,30 -10,5', 'mousemove box 40,30 40,30 -10,5']);

    // A position that is repeated is no motion: no event.
    __runner.input('mouse', 'move', 90, 85, 0, 0, 0);
    __runner.input('motion', 0, 0, 0, 0);
    await settle();
    assertEqual(seen.splice(0), []);

    // Buttons and the wheel go to the element too, at the frozen position.
    __runner.input('mouse', 'press', 90, 85, 0, 1, 0);
    __runner.input('mouse', 'release', 90, 85, 0, 0, 0);
    __runner.input('wheel', 300, 200, 120, 0);
    __runner.input('leave');
    await settle();
    assertEqual(seen.splice(0), ['pointerdown box 40,30 40,30 0,0', 'mousedown box 40,30 40,30 0,0', 'pointerup box 40,30 40,30 0,0',
        'mouseup box 40,30 40,30 0,0', 'click box 40,30 40,30 0,0', 'wheel box 40,30 40,30 0,0']);
    for (const type of types) window.removeEventListener(type, listener, true);
});

test('locked: a pointer cannot be captured', async () => {
    let error = null;
    const pressed = next(window, 'pointerdown').then((event) => {
        try { canvas.setPointerCapture(event.pointerId); } catch (thrown) { error = thrown; }
    });
    __runner.input('mouse', 'press', 90, 85, 0, 1, 0);
    await pressed;
    __runner.input('mouse', 'release', 90, 85, 0, 0, 0);
    await next(window, 'mouseup');
    assert(error instanceof DOMException && error.name === 'InvalidStateError', `${error}`);
});

test('the same element again changes nothing; another element takes the lock over', async () => {
    assertEqual(await rejection(box.requestPointerLock()), 'resolved');
    await settle();
    assertEqual(lockEvents.splice(0), []);
    await lock(canvas);
    assertEqual(document.pointerLockElement, canvas);
    assertEqual(lockEvents.splice(0), ['change canvas']);
    assertEqual(__runner.pointerLock(), true);
    await lock(box);
    assertEqual(lockEvents.splice(0), ['change div']);
});

test('exitPointerLock() ends the lock', async () => {
    const changed = next(document, 'pointerlockchange');
    document.exitPointerLock();
    assertEqual(document.pointerLockElement, null, 'at once');
    await changed;
    assertEqual(lockEvents.splice(0), ['change null']);
    assertEqual(__runner.pointerLock(), false, 'the embedder was told');
    // Without a lock nothing ends, and motion without a position is dropped.
    document.exitPointerLock();
    let moved = 0;
    const count = () => moved++;
    window.addEventListener('mousemove', count);
    __runner.input('motion', 7, 7, 0, 0);
    await settle();
    window.removeEventListener('mousemove', count);
    assertEqual(moved, 0);
    assertEqual(lockEvents.splice(0), []);
});

test('after the lock the events are those of the pointer again', async () => {
    const moved = next(window, 'mousemove');
    __runner.input('mouse', 'move', 50, 60, 0, 0, 0);
    const event = await moved;
    // Without a canvas that is drawn on, the pointer is over the body.
    assertEqual([event.target === document.body, event.clientX, event.clientY], [true, 50, 60]);
});

test('a lock taken with the mouse down releases the capture of the pointer', async () => {
    const events = [];
    canvas.addEventListener('lostpointercapture', () => events.push('lostpointercapture'));
    const pressed = next(window, 'pointerdown').then((event) => canvas.setPointerCapture(event.pointerId));
    __runner.input('mouse', 'press', 50, 60, 0, 1, 0);
    await pressed;
    __runner.input('mouse', 'move', 51, 60, 0, 1, 0);
    await next(canvas, 'gotpointercapture');
    assertEqual(canvas.hasPointerCapture(1), true);
    await lock(box);
    assertEqual(events, ['lostpointercapture']);
    assertEqual(canvas.hasPointerCapture(1), false);
    __runner.input('mouse', 'release', 51, 60, 0, 0, 0);
    await next(window, 'mouseup');
    assertEqual(lockEvents.splice(0), ['change div']);
});

test('Escape ends the lock, and the page does not get that press', async () => {
    const keys = [];
    const listener = (event) => keys.push(`${event.type} ${event.key}`);
    window.addEventListener('keydown', listener);
    window.addEventListener('keyup', listener);
    const changed = next(document, 'pointerlockchange');
    __runner.input('key', 'press', KEY_W, 'w', 0);
    __runner.input('key', 'press', ESCAPE, '', 0);
    __runner.input('key', 'release', ESCAPE, '', 0);
    __runner.input('key', 'release', KEY_W, 'w', 0);
    await changed;
    await settle();
    assertEqual(document.pointerLockElement, null);
    assertEqual(__runner.pointerLock(), false);
    assertEqual(keys.splice(0), ['keydown w', 'keyup w']);
    assertEqual(lockEvents.splice(0), ['change null']);
    // Without a lock Escape is a key like any other.
    __runner.input('key', 'press', ESCAPE, '', 0);
    __runner.input('key', 'release', ESCAPE, '', 0);
    await settle();
    assertEqual(keys, ['keydown Escape', 'keyup Escape']);
    window.removeEventListener('keydown', listener);
    window.removeEventListener('keyup', listener);
});

test('the lock ends when the element leaves the document', async () => {
    await press(40, 30);
    await lock(box);
    lockEvents.length = 0;
    const changed = next(document, 'pointerlockchange');
    box.remove();
    assertEqual(document.pointerLockElement, null);
    await changed;
    assertEqual(lockEvents.splice(0), ['change null']);
    assertEqual(__runner.pointerLock(), false);
    document.body.append(box);

    // Also when an element around it leaves.
    const holder = document.createElement('div');
    document.body.append(holder);
    holder.append(box);
    await lock(box);
    const again = next(document, 'pointerlockchange');
    holder.remove();
    await again;
    assertEqual(document.pointerLockElement, null);
    document.body.append(box);
    lockEvents.length = 0;
});

test('the lock ends when the window loses the focus, and cannot be taken without it', async () => {
    await lock(box);
    lockEvents.length = 0;
    const order = [];
    window.addEventListener('blur', () => order.push(`blur, locked ${document.pointerLockElement !== null}`), {once: true});
    document.addEventListener('pointerlockchange', () => order.push('pointerlockchange'), {once: true});
    __runner.input('focus', false);
    await next(document, 'pointerlockchange');
    assertEqual(order, ['blur, locked false', 'pointerlockchange']);
    assertEqual(document.hasFocus(), false);
    assertEqual(__runner.pointerLock(), false);
    assertEqual(await rejection(box.requestPointerLock()), 'DOMException:WrongDocumentError');
    await next(document, 'pointerlockerror');
    __runner.input('focus', true);
    await next(window, 'focus');
    assertEqual(document.hasFocus(), true);
    assertEqual(lockEvents.splice(0), ['change null', 'error']);
});

test('the lock ends when the embedder takes the pointer back', async () => {
    await press(40, 30);
    await lock(box);
    assertEqual(__runner.pointerLock(), true);
    const changed = next(document, 'pointerlockchange');
    __runner.input('unlock');
    await changed;
    assertEqual(document.pointerLockElement, null);
    assertEqual(__runner.pointerLock(), false);
    assertEqual(lockEvents.splice(0), ['change div', 'change null']);
});
