// DOMException, Event, EventTarget, AbortController and AbortSignal.
// Installed in every global scope.
(function (native, internal) {
    'use strict';

    const codes = {IndexSizeError: 1, HierarchyRequestError: 3, InvalidCharacterError: 5, NotFoundError: 8, NotSupportedError: 9,
        InvalidStateError: 11, SyntaxError: 12, InvalidAccessError: 15, NetworkError: 19, AbortError: 20, QuotaExceededError: 22,
        TimeoutError: 23, DataCloneError: 25};
    class DOMException extends Error {
        #name;
        constructor(message = '', name = 'Error') {
            super(message);
            this.#name = String(name);
        }
        get name() { return this.#name; }
        get code() { return codes[this.#name] || 0; }
    }

    const state = new WeakMap(); // Event -> dispatch state
    class Event {
        static NONE = 0; static CAPTURING_PHASE = 1; static AT_TARGET = 2; static BUBBLING_PHASE = 3;
        constructor(type, init = {}) {
            if (arguments.length === 0) throw new TypeError("Failed to construct 'Event': 1 argument required, but only 0 present.");
            state.set(this, {type: String(type), bubbles: !!init.bubbles, cancelable: !!init.cancelable, composed: !!init.composed,
                target: null, currentTarget: null, phase: 0, canceled: false, stop: false, stopNow: false, passive: false,
                timeStamp: native.now(), trusted: false});
        }
        get type() { return state.get(this).type; }
        get bubbles() { return state.get(this).bubbles; }
        get cancelable() { return state.get(this).cancelable; }
        get composed() { return state.get(this).composed; }
        get target() { return state.get(this).target; }
        get srcElement() { return state.get(this).target; }
        get currentTarget() { return state.get(this).currentTarget; }
        get eventPhase() { return state.get(this).phase; }
        get defaultPrevented() { return state.get(this).canceled; }
        get timeStamp() { return state.get(this).timeStamp; }
        get isTrusted() { return state.get(this).trusted; }
        get cancelBubble() { return state.get(this).stop; }
        set cancelBubble(v) { if (v) state.get(this).stop = true; }
        get returnValue() { return !state.get(this).canceled; }
        preventDefault() { const s = state.get(this); if (s.cancelable && !s.passive) s.canceled = true; }
        stopPropagation() { state.get(this).stop = true; }
        stopImmediatePropagation() { const s = state.get(this); s.stop = s.stopNow = true; }
        composedPath() { const s = state.get(this); return s.path ? s.path.slice() : []; }
    }
    class CustomEvent extends Event {
        #detail;
        constructor(type, init = {}) { super(type, init); this.#detail = init.detail === undefined ? null : init.detail; }
        get detail() { return this.#detail; }
    }

    const listeners = new WeakMap(); // EventTarget -> [{type, callback, capture, once, passive, removed}]
    const flag = (options, name) => (options !== null && typeof options === 'object' ? !!options[name] : name === 'capture' && !!options);
    class EventTarget {
        addEventListener(type, callback, options) {
            if (callback === null || callback === undefined) return;
            type = String(type);
            const capture = flag(options, 'capture');
            let list = listeners.get(this);
            if (!list) listeners.set(this, list = []);
            if (list.some((l) => l.type === type && l.callback === callback && l.capture === capture)) return;
            const entry = {type, callback, capture, once: flag(options, 'once'), passive: flag(options, 'passive'), removed: false};
            const signal = options !== null && typeof options === 'object' ? options.signal : undefined;
            if (signal) {
                if (signal.aborted) return;
                signal.addEventListener('abort', () => this.removeEventListener(type, callback, capture), {once: true});
            }
            list.push(entry);
        }
        removeEventListener(type, callback, options) {
            const list = listeners.get(this);
            if (!list) return;
            type = String(type);
            const capture = flag(options, 'capture');
            const i = list.findIndex((l) => l.type === type && l.callback === callback && l.capture === capture);
            if (i >= 0) { list[i].removed = true; list.splice(i, 1); }
        }
        dispatchEvent(event) {
            if (!(event instanceof Event)) throw new TypeError("Failed to execute 'dispatchEvent' on 'EventTarget': parameter 1 is not of type 'Event'.");
            return internal.dispatch(this, event, false);
        }
    }

    // The path of an event from its target outwards.  The DOM replaces this.
    internal.eventPath = (target, type) => [target];

    const invoke = (node, event, s, capturePhase) => {
        const list = listeners.get(node);
        if (!list) return;
        s.currentTarget = node;
        for (const l of list.slice()) {
            if (l.removed || l.type !== s.type) continue;
            if (capturePhase !== null && l.capture !== capturePhase) continue;
            if (l.once) node.removeEventListener(l.type, l.callback, l.capture);
            s.passive = l.passive;
            try {
                if (typeof l.callback === 'function') l.callback.call(node, event);
                else l.callback.handleEvent(event);
            } catch (error) {
                // An exception in a listener is reported and does not stop the dispatch.
                internal.reportError(error);
            }
            s.passive = false;
            if (s.stopNow) return;
        }
    };
    internal.dispatch = (target, event, trusted) => {
        const s = state.get(event);
        const path = internal.eventPath(target, s.type);
        s.target = target;
        s.trusted = trusted;
        s.path = path;
        s.stop = s.stopNow = false;
        for (let i = path.length - 1; i > 0 && !s.stop; i--) { s.phase = 1; invoke(path[i], event, s, true); }
        if (!s.stop) { s.phase = 2; invoke(target, event, s, null); }
        if (s.bubbles) for (let i = 1; i < path.length && !s.stop; i++) { s.phase = 3; invoke(path[i], event, s, false); }
        s.phase = 0;
        s.currentTarget = null;
        return !s.canceled;
    };
    // An uncaught exception: the global object gets an `error` event, as in a
    // browser, and unless a listener cancels it the host is told.
    let reporting = false;
    internal.reportError = (error) => {
        const ErrorEvent = internal.ErrorEvent;
        if (ErrorEvent && !reporting && typeof globalThis.dispatchEvent === 'function') {
            reporting = true; // an exception in an error listener is not reported to the listeners again
            try {
                const event = new ErrorEvent('error', {cancelable: true, error, message: `Uncaught ${error}`});
                if (!internal.dispatch(globalThis, event, true)) return;
            } finally {
                reporting = false;
            }
        }
        native.reportError(error);
    };

    // on<type> handler attributes, e.g. worker.onmessage.
    internal.handlerAttribute = (prototype, type) => {
        const slot = new WeakMap();
        Object.defineProperty(prototype, `on${type}`, {
            configurable: true, enumerable: true,
            get() { return slot.get(this)?.handler ?? null; },
            set(handler) {
                const old = slot.get(this);
                if (old) this.removeEventListener(type, old.listener);
                if (typeof handler === 'function') {
                    // A handler that returns false cancels the event.  (For `error` at the global object the
                    // standard reads the value the other way round; that handler is called with the event here.)
                    const listener = (event) => { if (handler.call(this, event) === false && !(type === 'error' && this === globalThis)) event.preventDefault(); };
                    slot.set(this, {handler, listener});
                    this.addEventListener(type, listener);
                } else {
                    slot.delete(this);
                }
            }
        });
    };

    const signals = new WeakMap(); // AbortSignal -> {aborted, reason}
    let constructing = false;
    const newSignal = () => { constructing = true; try { return new AbortSignal(); } finally { constructing = false; } };
    const abort = (signal, reason) => {
        const s = signals.get(signal);
        if (s.aborted) return;
        s.aborted = true;
        s.reason = reason === undefined ? new DOMException('signal is aborted without reason', 'AbortError') : reason;
        internal.dispatch(signal, new Event('abort'), true);
    };
    class AbortSignal extends EventTarget {
        constructor() {
            if (!constructing) throw new TypeError('Illegal constructor');
            super();
            signals.set(this, {aborted: false, reason: undefined});
        }
        get aborted() { return signals.get(this).aborted; }
        get reason() { return signals.get(this).reason; }
        throwIfAborted() { const s = signals.get(this); if (s.aborted) throw s.reason; }
        static abort(reason) { const signal = newSignal(); abort(signal, reason); return signal; }
        static timeout(ms) {
            const signal = newSignal();
            setTimeout(() => abort(signal, new DOMException('signal timed out', 'TimeoutError')), ms);
            return signal;
        }
        static any(list) {
            const signal = newSignal();
            for (const other of list) {
                if (other.aborted) { abort(signal, other.reason); break; }
                other.addEventListener('abort', () => abort(signal, other.reason), {once: true});
            }
            return signal;
        }
    }
    internal.handlerAttribute(AbortSignal.prototype, 'abort');
    class AbortController {
        #signal = newSignal();
        get signal() { return this.#signal; }
        abort(reason) { abort(this.#signal, reason); }
    }

    Object.assign(globalThis, {DOMException, Event, CustomEvent, EventTarget, AbortSignal, AbortController});
    globalThis.reportError = (error) => internal.reportError(error);
    Object.assign(internal, {DOMException, Event, EventTarget, eventState: state});
})
