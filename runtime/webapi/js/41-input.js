// Input, size, focus and visibility from the embedder (runtime/input.h), as
// the DOM events a browser would dispatch.
//
// There is no layout, so there is no hit testing: the pointer is always over
// the canvas the map is drawn on, and over the body when there is none.
// Installed in windows.
(function (native, internal) {
    'use strict';
    const {Event, MouseEvent, WheelEvent, KeyboardEvent, TouchEvent, Touch, UIEvent, document} = internal;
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
    const hover = (target, x, y, buttons, modifiers) => {
        if (hovered === target) return;
        if (hovered) {
            send(hovered, mouseEvent('mouseout', x, y, 0, buttons, modifiers, {relatedTarget: target}));
            send(hovered, mouseEvent('mouseleave', x, y, 0, buttons, modifiers, {bubbles: false, cancelable: false, relatedTarget: target}));
        }
        const old = hovered;
        hovered = target;
        if (target) {
            send(target, mouseEvent('mouseover', x, y, 0, buttons, modifiers, {relatedTarget: old}));
            send(target, mouseEvent('mouseenter', x, y, 0, buttons, modifiers, {bubbles: false, cancelable: false, relatedTarget: old}));
        }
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
        mouse(type, x, y, button, buttons, modifiers, clickCount) {
            if (type === 'leave') {
                hover(null, last.x, last.y, buttons, modifiers);
                return false;
            }
            const target = pointerTarget();
            const movement = {movementX: x - last.x, movementY: y - last.y};
            last = {x, y};
            hover(target, x, y, buttons, modifiers);
            if (type === 'move') return send(target, mouseEvent('mousemove', x, y, 0, buttons, modifiers, movement));
            if (type === 'down') {
                pressed.set(button, target);
                const prevented = send(target, mouseEvent('mousedown', x, y, button, buttons, modifiers, {detail: clickCount}));
                // The default action of mousedown is to move the focus.
                if (!prevented) setActive(focusable(target));
                if (button === 2) send(target, mouseEvent('contextmenu', x, y, button, buttons, modifiers));
                return prevented;
            }
            const prevented = send(target, mouseEvent('mouseup', x, y, button, buttons, modifiers, {detail: clickCount}));
            const same = pressed.get(button) === target;
            pressed.delete(button);
            if (same && button === 0) {
                send(target, mouseEvent('click', x, y, 0, buttons, modifiers, {detail: clickCount}));
                if (clickCount === 2) send(target, mouseEvent('dblclick', x, y, 0, buttons, modifiers, {detail: 2}));
            } else if (same && button === 1) {
                send(target, mouseEvent('auxclick', x, y, 1, buttons, modifiers, {detail: clickCount}));
            }
            return prevented;
        },
        wheel(x, y, deltaX, deltaY, buttons, modifiers) {
            const target = pointerTarget();
            hover(target, x, y, buttons, modifiers);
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
