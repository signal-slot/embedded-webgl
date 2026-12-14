// Input, size, focus and visibility from the embedder (runtime/input.h), as
// the DOM events a browser would dispatch.
//
// There is no layout, so there is no hit testing: the pointer is always over
// the canvas the page draws on, and over the body when there is none.
//
// The mouse and each touch are also pointers (https://w3c.github.io/pointerevents/):
// a pointer event is dispatched before the mouse or touch event it belongs
// to, and an element can capture a pointer.
// Installed in windows.
(function (native, internal) {
    'use strict';
    const {Event, MouseEvent, PointerEvent, WheelEvent, KeyboardEvent, TouchEvent, Touch, UIEvent, Element, DOMException, document} = internal;
    const env = native.environment;
    const SHIFT = 1, CONTROL = 2, ALT = 4, META = 8;
    const keys = (modifiers) => ({shiftKey: !!(modifiers & SHIFT), ctrlKey: !!(modifiers & CONTROL), altKey: !!(modifiers & ALT), metaKey: !!(modifiers & META)});

    const pointerTarget = () => {
        const canvas = internal.surfaceCanvas;
        return canvas && canvas.isConnected ? canvas : document.body;
    };
    const focusable = (element) => {
        for (let e = element; e && e.hasAttribute; e = e.parentElement) if (e.hasAttribute('tabindex')) return e;
        return document.body;
    };
    const setActive = (element) => {
        const old = document.activeElement;
        if (old === element) return;
        document.activeElement = element;
        const FocusEvent = globalThis.FocusEvent;
        if (old && old !== document.body) {
            internal.dispatch(old, new FocusEvent('blur', {relatedTarget: element}), true);
            internal.dispatch(old, new FocusEvent('focusout', {bubbles: true, relatedTarget: element}), true);
        }
        if (element !== document.body) {
            internal.dispatch(element, new FocusEvent('focus', {relatedTarget: old}), true);
            internal.dispatch(element, new FocusEvent('focusin', {bubbles: true, relatedTarget: old}), true);
        }
    };

    let hovered = null;          // the element the pointer is over
    const pressed = new Map();   // button -> the element it went down on
    let last = {x: 0, y: 0};
    const mouseEvent = (type, x, y, button, buttons, modifiers, extra) => new MouseEvent(type, {
        bubbles: true, cancelable: true, composed: true, view: globalThis, clientX: x, clientY: y, screenX: x, screenY: y, button, buttons,
        ...keys(modifiers), ...extra});
    // True when a listener cancelled the event.
    const send = (target, event) => !internal.dispatch(target, event, true);

    // ---- pointers
    //
    // A pointer: {id, type, primary, width, height, force, buttons, x, y,
    // modifiers, preventMouse}.  The mouse is pointer 1 from its first event
    // on; a touch is a pointer from its start to its end.
    const MOUSE = 1;
    const touchPointer = (identifier) => identifier + 2;
    const pointers = new Map();         // pointerId -> pointer, the active ones
    const capturing = new Map();        // pointerId -> the element that has the pointer
    const pendingCapture = new Map();   // pointerId -> the element that gets it before the pointer's next event
    const pointerEvent = (type, p, button, extra) => new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true, view: globalThis, clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y,
        button, buttons: p.buttons, pointerId: p.id, pointerType: p.type, isPrimary: p.primary, width: p.width, height: p.height,
        // Without a measured force a pointer that is down reports 0.5, as the standard says.
        pressure: p.buttons ? p.force || 0.5 : 0, ...keys(p.modifiers), ...extra});
    // "Process pending pointer capture": what setPointerCapture and
    // releasePointerCapture asked for takes effect here, before the pointer's next event.
    const processCapture = (p) => {
        const now = capturing.get(p.id), next = pendingCapture.get(p.id);
        if (now === next) return;
        if (now) {
            capturing.delete(p.id);
            // An element that left the document cannot be reached; its document hears of it.
            send(now.isConnected ? now : document, pointerEvent('lostpointercapture', p, -1, {cancelable: false}));
        }
        if (next) {
            capturing.set(p.id, next);
            send(next, pointerEvent('gotpointercapture', p, -1, {cancelable: false}));
        }
    };
    // Where the events of a pointer go: to the element that captured it, else to what is under it.
    const targetOf = (p) => capturing.get(p.id) ?? pointerTarget();
    const boundary = (p, target, entering, relatedTarget) => {
        send(target, pointerEvent(entering ? 'pointerover' : 'pointerout', p, -1, {relatedTarget}));
        send(target, pointerEvent(entering ? 'pointerenter' : 'pointerleave', p, -1, {bubbles: false, cancelable: false, relatedTarget}));
    };
    // The end of a pointer's press: nothing holds the pointer any longer.
    const releaseCapture = (p) => {
        pendingCapture.delete(p.id);
        processCapture(p);
    };

    const noPointer = (method) => new DOMException(`Failed to execute '${method}' on 'Element': No active pointer with the given id is found.`, 'NotFoundError');
    const captureMethods = {
        setPointerCapture(pointerId) {
            const p = pointers.get(Number(pointerId));
            if (!p) throw noPointer('setPointerCapture');
            if (!this.isConnected) throw new DOMException("Failed to execute 'setPointerCapture' on 'Element': The element is not in a document.", 'InvalidStateError');
            // Only a pointer that is down can be captured.
            if (p.buttons) pendingCapture.set(p.id, this);
        },
        releasePointerCapture(pointerId) {
            const p = pointers.get(Number(pointerId));
            if (!p) throw noPointer('releasePointerCapture');
            if (pendingCapture.get(p.id) === this) pendingCapture.delete(p.id);
        },
        hasPointerCapture(pointerId) { return pendingCapture.get(Number(pointerId)) === this; }
    };
    for (const [name, value] of Object.entries(captureMethods)) {
        Object.defineProperty(Element.prototype, name, {value, writable: true, configurable: true, enumerable: true});
    }

    const hover = (target, p) => {
        if (hovered === target) return;
        const {x, y, buttons, modifiers} = p;
        if (hovered) {
            boundary(p, hovered, false, target);
            send(hovered, mouseEvent('mouseout', x, y, 0, buttons, modifiers, {relatedTarget: target}));
            send(hovered, mouseEvent('mouseleave', x, y, 0, buttons, modifiers, {bubbles: false, cancelable: false, relatedTarget: target}));
        }
        const old = hovered;
        hovered = target;
        if (target) {
            boundary(p, target, true, old);
            send(target, mouseEvent('mouseover', x, y, 0, buttons, modifiers, {relatedTarget: old}));
            send(target, mouseEvent('mouseenter', x, y, 0, buttons, modifiers, {bubbles: false, cancelable: false, relatedTarget: old}));
        }
    };
    const mousePointer = (x, y, modifiers) => {
        let p = pointers.get(MOUSE);
        if (!p) pointers.set(MOUSE, p = {id: MOUSE, type: 'mouse', primary: true, width: 1, height: 1, force: 0, buttons: 0, preventMouse: false});
        Object.assign(p, {x, y, modifiers});
        return p;
    };

    const touches = new Map(); // identifier -> the element the touch began on
    // Six numbers per point: id, x, y, radiusX, radiusY, force.
    const touchList = (flat, fallback) => {
        const list = [];
        for (let i = 0; i < flat.length; i += 6) {
            const target = touches.get(flat[i]) ?? fallback;
            list.push(new Touch({identifier: flat[i], target, clientX: flat[i + 1], clientY: flat[i + 2], screenX: flat[i + 1], screenY: flat[i + 2],
                radiusX: flat[i + 3], radiusY: flat[i + 4], force: flat[i + 5]}));
        }
        return list;
    };

    const raw = {
        // Each pointer event comes before the mouse event of the same input.
        // A page that cancels pointerdown gets no mousedown, mousemove and
        // mouseup until the last button is up again.
        mouse(type, x, y, button, buttons, modifiers, clickCount) {
            if (type === 'leave') {
                const p = mousePointer(last.x, last.y, modifiers);
                p.buttons = buttons;
                hover(null, p);
                return false;
            }
            const p = mousePointer(x, y, modifiers);
            const wasDown = p.buttons !== 0;
            p.buttons = buttons;
            const movement = {movementX: x - last.x, movementY: y - last.y};
            last = {x, y};
            processCapture(p);
            const target = targetOf(p);
            hover(target, p);
            if (type === 'move') {
                const prevented = send(target, pointerEvent('pointermove', p, -1, movement));
                return (!p.preventMouse && send(target, mouseEvent('mousemove', x, y, 0, buttons, modifiers, movement))) || prevented;
            }
            if (type === 'down') {
                // Only the first button that goes down is a pointerdown; a further one changes the pointer.
                const pointerPrevented = send(target, pointerEvent(wasDown ? 'pointermove' : 'pointerdown', p, button, {detail: wasDown ? 0 : clickCount}));
                if (!wasDown && pointerPrevented) p.preventMouse = true;
                pressed.set(button, target);
                const prevented = !p.preventMouse && send(target, mouseEvent('mousedown', x, y, button, buttons, modifiers, {detail: clickCount}));
                // The default action of mousedown is to move the focus.
                if (!prevented && !p.preventMouse) setActive(focusable(target));
                if (button === 2) send(target, mouseEvent('contextmenu', x, y, button, buttons, modifiers));
                return prevented || pointerPrevented;
            }
            const pointerPrevented = send(target, pointerEvent(buttons ? 'pointermove' : 'pointerup', p, button, {detail: buttons ? 0 : clickCount}));
            const prevented = (!p.preventMouse && send(target, mouseEvent('mouseup', x, y, button, buttons, modifiers, {detail: clickCount}))) || pointerPrevented;
            if (!buttons) p.preventMouse = false;
            const same = pressed.get(button) === target;
            pressed.delete(button);
            if (same && button === 0) {
                send(target, mouseEvent('click', x, y, 0, buttons, modifiers, {detail: clickCount}));
                if (clickCount === 2) send(target, mouseEvent('dblclick', x, y, 0, buttons, modifiers, {detail: 2}));
            } else if (same && button === 1) {
                send(target, mouseEvent('auxclick', x, y, 1, buttons, modifiers, {detail: clickCount}));
            }
            if (!buttons) {
                // With the last button up nothing holds the pointer; it is over what is under it again.
                releaseCapture(p);
                hover(targetOf(p), p);
            }
            return prevented;
        },
        wheel(x, y, deltaX, deltaY, buttons, modifiers) {
            const p = mousePointer(x, y, modifiers);
            const target = targetOf(p);
            hover(target, p);
            return send(target, new WheelEvent('wheel', {bubbles: true, cancelable: true, composed: true, view: globalThis, clientX: x, clientY: y,
                screenX: x, screenY: y, buttons, deltaX, deltaY, deltaMode: 0, ...keys(modifiers)}));
        },
        key(down, key, code, keyCode, location, repeat, modifiers) {
            const target = document.activeElement?.isConnected ? document.activeElement : document.body;
            return send(target, new KeyboardEvent(down ? 'keydown' : 'keyup', {bubbles: true, cancelable: true, composed: true, view: globalThis,
                key, code, keyCode, which: keyCode, location, repeat, ...keys(modifiers)}));
        },
        touch(type, changed, active, modifiers) {
            const fallback = pointerTarget();
            if (type === 'start') for (let i = 0; i < changed.length; i += 6) touches.set(changed[i], fallback);
            // The pointer events of the changed points come before the touch
            // event.  A touch is captured by the element it began on.
            for (let i = 0; i < changed.length; i += 6) {
                const id = touchPointer(changed[i]);
                let p = pointers.get(id);
                if (type === 'start') {
                    const primary = ![...pointers.values()].some((other) => other.type === 'touch');
                    pointers.set(id, p = {id, type: 'touch', primary, buttons: 0, preventMouse: false});
                }
                if (!p) continue;
                Object.assign(p, {x: changed[i + 1], y: changed[i + 2], width: changed[i + 3] * 2 || 1, height: changed[i + 4] * 2 || 1,
                    force: changed[i + 5], modifiers});
                if (type === 'start') {
                    boundary(p, fallback, true, null);
                    p.buttons = 1;
                    pendingCapture.set(id, fallback);
                    send(fallback, pointerEvent('pointerdown', p, 0));
                } else if (type === 'move') {
                    processCapture(p);
                    send(targetOf(p), pointerEvent('pointermove', p, -1));
                } else {
                    processCapture(p);
                    const target = targetOf(p);
                    p.buttons = 0;
                    send(target, pointerEvent(type === 'end' ? 'pointerup' : 'pointercancel', p, type === 'end' ? 0 : -1, {cancelable: type === 'end'}));
                    releaseCapture(p);
                    boundary(p, target.isConnected ? target : fallback, false, null);
                    pointers.delete(id);
                }
            }
            const changedTouches = touchList(changed, fallback);
            const all = touchList(active, fallback);
            if (type === 'end' || type === 'cancel') for (let i = 0; i < changed.length; i += 6) touches.delete(changed[i]);
            if (!changedTouches.length) return false;
            // The event goes to the element the first changed touch began on.
            const target = changedTouches[0].target;
            const event = new TouchEvent(`touch${type}`, {bubbles: true, cancelable: type !== 'cancel', composed: true, view: globalThis,
                touches: all, targetTouches: all.filter((touch) => touch.target === target), changedTouches, ...keys(modifiers)});
            const prevented = send(target.isConnected ? target : fallback, event);
            if (type === 'start' && !prevented) setActive(focusable(target));
            return prevented;
        },
        resize(width, height, devicePixelRatio) {
            const changed = internal.surface.width !== width || internal.surface.height !== height || env.devicePixelRatio !== devicePixelRatio;
            internal.surface.width = width;
            internal.surface.height = height;
            env.devicePixelRatio = devicePixelRatio;
            if (changed) internal.dispatch(globalThis, new UIEvent('resize', {view: globalThis}), true);
            return false;
        },
        focus(focused) {
            internal.dispatch(globalThis, new Event(focused ? 'focus' : 'blur'), true);
            return false;
        },
        visible(visible) {
            const state = visible ? 'visible' : 'hidden';
            if ((internal.visibilityState ?? 'visible') === state) return false;
            internal.visibilityState = state;
            internal.dispatch(document, new Event('visibilitychange', {bubbles: true}), true);
            return false;
        }
    };
    // After input the logo and the attribution may differ (js/42-overlay.js).
    internal.input = {};
    for (const name of Object.keys(raw)) {
        internal.input[name] = (...args) => {
            const prevented = raw[name](...args);
            if (name !== 'mouse' || args[0] !== 'move') internal.overlayUpdate?.();
            return prevented;
        };
    }
})
