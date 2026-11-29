// The window: the global object as an EventTarget, with the document, the
// location, the environment values and animation frames.
// Installed on the main thread only.
(function (native, internal) {
    'use strict';
    const {Event, EventTarget, URL} = internal;
    const env = native.environment;

    // The global object dispatches events like any EventTarget.
    Object.setPrototypeOf(Object.getPrototypeOf(globalThis), EventTarget.prototype);
    for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
        Object.defineProperty(globalThis, name, {value: EventTarget.prototype[name].bind(globalThis), writable: true, configurable: true, enumerable: true});
    }
    for (const type of ['load', 'error', 'unhandledrejection', 'resize', 'blur', 'focus', 'online', 'offline', 'message', 'unload', 'beforeunload', 'hashchange', 'popstate', 'orientationchange']) {
        internal.handlerAttribute(globalThis, type);
    }

    // The size of the surface the map is shown on, in CSS pixels.  The host updates it.
    internal.surface = {width: env.width, height: env.height};

    const pageUrl = new URL(env.url);
    internal.origin = () => pageUrl.origin;
    const location = {
        get href() { return pageUrl.href; },
        get origin() { return pageUrl.origin; },
        get protocol() { return pageUrl.protocol; },
        get host() { return pageUrl.host; },
        get hostname() { return pageUrl.hostname; },
        get port() { return pageUrl.port; },
        get pathname() { return pageUrl.pathname; },
        get search() { return pageUrl.search; },
        get hash() { return pageUrl.hash; },
        // Only the fragment can change: there is no navigation.
        set hash(value) {
            const old = pageUrl.href;
            pageUrl.hash = value;
            if (pageUrl.href !== old) setTimeout(() => internal.dispatch(globalThis, new Event('hashchange'), true), 0);
        },
        assign() {}, replace() {}, reload() {},
        toString() { return pageUrl.href; }
    };
    internal.location = location;
    const history = {
        length: 1, state: null, scrollRestoration: 'auto',
        // The URL may change within the same document, as the `hash` option of a map does.
        pushState(state, unused, url) { this.replaceState(state, unused, url); },
        replaceState(state, unused, url) {
            this.state = state === undefined ? null : state;
            if (url !== undefined && url !== null) { const next = new URL(url, pageUrl.href); if (next.origin === pageUrl.origin) pageUrl.href = next.href; }
        },
        back() {}, forward() {}, go() {}
    };

    const navigator = {
        userAgent: env.userAgent, language: env.languages[0], languages: Object.freeze(env.languages.slice()), onLine: true,
        platform: env.platform, vendor: '', hardwareConcurrency: env.hardwareConcurrency, maxTouchPoints: 0, cookieEnabled: false
    };
    const screen = {
        get width() { return env.screenWidth; }, get height() { return env.screenHeight; },
        get availWidth() { return env.screenWidth; }, get availHeight() { return env.screenHeight; },
        colorDepth: 24, pixelDepth: 24, orientation: {type: 'landscape-primary', angle: 0, addEventListener() {}, removeEventListener() {}}
    };

    // Storage.  In memory for now; persistence comes with the platform's storage interface.
    class Storage {
        #items = new Map();
        get length() { return this.#items.size; }
        key(i) { return [...this.#items.keys()][i] ?? null; }
        getItem(key) { return this.#items.get(String(key)) ?? null; }
        setItem(key, value) { this.#items.set(String(key), String(value)); }
        removeItem(key) { this.#items.delete(String(key)); }
        clear() { this.#items.clear(); }
    }

    // There is no style engine.  A computed style answers with the element's inline style, plus
    // the one value Map#_detectMissingCSS() looks for: this runtime does not need mapbox-gl.css,
    // so the check must not warn.
    const getComputedStyle = (element) => ({
        get transform() { return element.style.transform || 'none'; },
        getPropertyValue(name) {
            if (name === 'background-color' && element.classList.contains('mapboxgl-canary')) return 'rgb(250, 128, 114)';
            return element.style.getPropertyValue(name);
        }
    });

    class MediaQueryList extends EventTarget {
        #media;
        constructor(media) { super(); this.#media = String(media); }
        get media() { return this.#media; }
        // No media feature is evaluated except the resolution, which the surface knows.
        get matches() {
            const m = /^\(\s*resolution\s*:\s*([\d.]+)dppx\s*\)$/.exec(this.#media);
            return m ? Number(m[1]) === env.devicePixelRatio : false;
        }
        addListener(listener) { this.addEventListener('change', listener); }
        removeListener(listener) { this.removeEventListener('change', listener); }
    }

    // Animation frames follow the surface's display; without a surface they come from a timer.
    const requestFrame = internal.requestFrame ?? ((callback) => setTimeout(callback, env.frameInterval));
    let frameId = 0, frameTimer = 0, frameCallbacks = new Map();
    const requestAnimationFrame = (callback) => {
        if (typeof callback !== 'function') throw new TypeError("Failed to execute 'requestAnimationFrame': parameter 1 is not of type 'Function'.");
        frameCallbacks.set(++frameId, callback);
        if (!frameTimer) { frameTimer = 1; requestFrame(runFrame); }
        return frameId;
    };
    const cancelAnimationFrame = (id) => { frameCallbacks.delete(id); };
    const runFrame = () => {
        frameTimer = 0;
        const callbacks = frameCallbacks;
        frameCallbacks = new Map();
        const time = performance.now();
        for (const callback of callbacks.values()) {
            try { callback(time); } catch (error) { internal.reportError(error); }
        }
        // What the frame changed in the logo and the attribution (js/42-overlay.js).
        internal.overlayUpdate?.();
    };

    const define = (values) => {
        for (const key of Object.keys(values)) Object.defineProperty(globalThis, key, {value: values[key], writable: true, configurable: true, enumerable: true});
    };
    define({
        window: globalThis, parent: globalThis, top: globalThis, frames: globalThis,
        document: internal.document, location, history, navigator, screen,
        localStorage: new Storage(), sessionStorage: new Storage(), Storage,
        getComputedStyle, matchMedia: (query) => new MediaQueryList(query), MediaQueryList,
        requestAnimationFrame, cancelAnimationFrame,
        scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0, scrollTo() {}, scroll() {},
        isSecureContext: pageUrl.protocol === 'https:' || pageUrl.hostname === 'localhost',
        origin: pageUrl.origin
    });
    for (const [name, get] of Object.entries({devicePixelRatio: () => env.devicePixelRatio, innerWidth: () => internal.surface.width,
        innerHeight: () => internal.surface.height, outerWidth: () => internal.surface.width, outerHeight: () => internal.surface.height})) {
        Object.defineProperty(globalThis, name, {get, configurable: true, enumerable: true});
    }
})
