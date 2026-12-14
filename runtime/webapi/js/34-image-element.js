// <img> as far as a map needs it: an image that is fetched, decoded, and then
// drawn on a canvas or uploaded as a texture.  Nothing is laid out or shown.
// Also the window's name for the 2D context of a canvas element.
// Installed in windows, when the platform has a graphics part.
(function (native, internal) {
    'use strict';
    if (!internal.canvas2d) return;
    const {Event} = internal;
    const {HTMLImageElement} = globalThis;
    Object.defineProperty(globalThis, 'CanvasRenderingContext2D', {value: internal.canvas2d.CanvasRenderingContext2D, writable: true, configurable: true});

    const states = new WeakMap(); // element -> {src, bitmap, complete, loading, generation}
    const stateOf = (image) => {
        if (!(image instanceof HTMLImageElement)) throw new TypeError('Illegal invocation');
        let state = states.get(image);
        if (!state) states.set(image, state = {src: '', bitmap: null, complete: true, loading: null, generation: 0});
        return state;
    };
    const load = (image, state, value) => {
        const generation = ++state.generation;
        state.bitmap = null;
        state.complete = false;
        const url = internal.parseURL(value, internal.document.baseURI);
        state.src = url ? url.href : value;
        const settle = (type, bitmap) => {
            if (generation !== state.generation) return false; // src was assigned again
            state.bitmap = bitmap;
            state.complete = true;
            image.dispatchEvent(new Event(type));
            return true;
        };
        // A page that is a file of this machine shows the images that are files; fetch() does not read files.
        const fromFile = url?.protocol === 'file:' && internal.location.protocol === 'file:' && internal.pageReadFile;
        const arrived = fromFile
            ? Promise.resolve().then(() => new Blob([internal.pageReadFile(decodeURIComponent(url.pathname))]))
            : fetch(state.src).then((response) => {
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.blob();
            });
        state.loading = arrived
            .then((blob) => createImageBitmap(blob))
            .then((bitmap) => { settle('load', bitmap); }, (error) => { settle('error', null); throw error; });
        // Reported through the error event; decode() hands out the rejection itself.
        state.loading.catch(() => {});
        // The window's `load` event waits for the images of the document (js/43-page.js).
        internal.delayLoadEvent?.(state.loading);
    };
    const size = (image, name, natural) => {
        const attribute = Number.parseInt(image.getAttribute(name) ?? '', 10);
        return attribute >= 0 ? attribute : natural;
    };
    const accessors = {
        // The attribute is what counts, as in a browser: <img src="..."> in a document loads too.
        src: {get() { return stateOf(this).src; }, set(value) { this.setAttribute('src', value); }},
        currentSrc: {get() { return stateOf(this).src; }},
        complete: {get() { return stateOf(this).complete; }},
        naturalWidth: {get() { return stateOf(this).bitmap?.width ?? 0; }},
        naturalHeight: {get() { return stateOf(this).bitmap?.height ?? 0; }},
        width: {get() { return size(this, 'width', this.naturalWidth); }, set(value) { this.setAttribute('width', String(value >>> 0)); }},
        height: {get() { return size(this, 'height', this.naturalHeight); }, set(value) { this.setAttribute('height', String(value >>> 0)); }}
    };
    internal.onAttribute('img', 'src', (image) => {
        const value = image.getAttribute('src');
        const state = stateOf(image);
        if (value !== null && value !== '') load(image, state, value);
        else {
            // Without an address there is no image, and nothing that is on its way counts.
            state.generation++;
            Object.assign(state, {src: '', bitmap: null, complete: true, loading: null});
        }
    });
    for (const key of Object.keys(accessors)) Object.defineProperty(HTMLImageElement.prototype, key, {...accessors[key], configurable: true, enumerable: true});
    for (const key of ['crossOrigin', 'alt', 'decoding', 'loading', 'referrerPolicy']) {
        Object.defineProperty(HTMLImageElement.prototype, key, {value: key === 'crossOrigin' ? null : '', writable: true, configurable: true, enumerable: true});
    }
    HTMLImageElement.prototype.decode = function decode() {
        const state = stateOf(this);
        if (state.loading) return state.loading.then(() => undefined);
        return Promise.reject(new internal.DOMException('The source image cannot be decoded.', 'EncodingError'));
    };

    // The loaded bitmap of an <img>; null while there is none; undefined for anything else.
    internal.imageElementBitmap = (value) => (value instanceof HTMLImageElement ? (states.get(value)?.bitmap ?? null) : undefined);

    const Image = function Image(width, height) {
        if (!new.target) throw new TypeError("Failed to construct 'Image': Please use the 'new' operator.");
        const image = internal.document.createElement('img');
        if (width !== undefined) image.width = width;
        if (height !== undefined) image.height = height;
        return image;
    };
    Image.prototype = HTMLImageElement.prototype;
    Object.defineProperty(globalThis, 'Image', {value: Image, writable: true, configurable: true});
})
