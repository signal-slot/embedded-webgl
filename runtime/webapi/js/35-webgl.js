// The JavaScript side of WebGL 2: what is called rarely and is easier to
// say here than in C++ (runtime/webgl/webgl_v8.cpp has the rest).
//
//  - canvas.getContext('webgl2') and the resizing of the drawing buffer;
//  - extensions, which are objects with constants;
//  - texture uploads from images, which are turned into pixels first;
//  - the loss of the context and its event.
//
// Without a surface there is no internal.webgl, and getContext('webgl2')
// answers null.
(function (native, internal) {
    'use strict';
    const webgl = internal.webgl;
    if (!webgl) return;
    delete internal.webgl;
    const {Event} = internal;
    const proto = internal.WebGL2RenderingContext.prototype;
    const priv = webgl.private;
    const setTimeout = globalThis.setTimeout;

    for (const [name, value] of Object.entries(webgl.methods)) {
        Object.defineProperty(proto, name, {value, writable: true, configurable: true, enumerable: true});
    }
    for (const name of ['drawingBufferWidth', 'drawingBufferHeight']) {
        Object.defineProperty(proto, name, {get: priv[name], configurable: true, enumerable: true});
    }
    for (const [name, value] of Object.entries(webgl.classes)) {
        Object.defineProperty(globalThis, name, {value, writable: true, configurable: true});
    }

    class WebGLContextEvent extends Event {
        #statusMessage;
        constructor(type, init) { super(type, init); this.#statusMessage = String(init?.statusMessage ?? ''); }
        get statusMessage() { return this.#statusMessage; }
    }
    Object.defineProperty(globalThis, 'WebGLContextEvent', {value: WebGLContextEvent, writable: true, configurable: true});

    // context -> {canvas, extensions}
    const states = new WeakMap();
    Object.defineProperty(proto, 'canvas', {get() { return states.get(this)?.canvas ?? null; }, configurable: true, enumerable: true});
    Object.defineProperty(proto, 'drawingBufferColorSpace', {value: 'srgb', writable: true, configurable: true, enumerable: true});

    const lose = (gl) => {
        if (gl.isContextLost()) return false;
        priv.lose.call(gl);
        const canvas = states.get(gl)?.canvas;
        // The page learns of it in a task of its own, as in a browser.
        if (canvas) setTimeout(() => canvas.dispatchEvent(new WebGLContextEvent('webglcontextlost', {cancelable: true})), 0);
        return true;
    };

    const extensions = {
        WEBGL_lose_context: (gl) => ({
            loseContext() { lose(gl); },
            // A lost context is not brought back; the page gets a new one from a new canvas.
            restoreContext() { console.warn('WebGL: restoreContext() is not supported'); }
        }),
        WEBGL_debug_renderer_info: () => ({UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246}),
        EXT_texture_filter_anisotropic: () => ({TEXTURE_MAX_ANISOTROPY_EXT: 0x84FE, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84FF}),
        KHR_parallel_shader_compile: () => ({COMPLETION_STATUS_KHR: 0x91B1}),
        WEBGL_blend_func_extended: () => ({SRC1_COLOR_WEBGL: 0x88F9, SRC1_ALPHA_WEBGL: 0x8589, ONE_MINUS_SRC1_COLOR_WEBGL: 0x88FA,
            ONE_MINUS_SRC1_ALPHA_WEBGL: 0x88FB, MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL: 0x88FC}),
        EXT_color_buffer_float: () => ({}),
        EXT_color_buffer_half_float: () => ({}),
        OES_texture_float_linear: () => ({})
    };
    proto.getExtension = function getExtension(name) {
        const state = states.get(this);
        if (!state || this.isContextLost()) return null;
        const wanted = String(name).toLowerCase();
        const found = this.getSupportedExtensions().find((supported) => supported.toLowerCase() === wanted);
        if (!found || !extensions[found]) return null;
        if (!state.extensions.has(found)) state.extensions.set(found, Object.freeze(extensions[found](this)));
        return state.extensions.get(found);
    };

    const pixelsOf = (source, name) => {
        for (const read of internal.imageSources) {
            const pixels = read(source);
            if (pixels) return pixels;
        }
        throw new TypeError(`Failed to execute '${name}' on 'WebGL2RenderingContext': the image source is not supported.`);
    };
    const {texImage2D, texSubImage2D} = webgl.methods;
    const upload = priv.texImageSource;
    // texImage2D(target, level, internalformat, format, type, source)
    // texImage2D(target, level, internalformat, width, height, border, format, type, source)
    proto.texImage2D = function (target, level, internalformat, ...rest) {
        if (rest.length === 3) {
            const p = pixelsOf(rest[2], 'texImage2D');
            return upload.call(this, false, target, level, internalformat, 0, 0, rest[0], rest[1], p.width, p.height, p.data, p.premultiplied);
        }
        if (rest.length >= 6 && rest[5] !== null && rest[5] !== undefined && !ArrayBuffer.isView(rest[5])) {
            const p = pixelsOf(rest[5], 'texImage2D');
            return upload.call(this, false, target, level, internalformat, 0, 0, rest[3], rest[4], p.width, p.height, p.data, p.premultiplied);
        }
        return texImage2D.call(this, target, level, internalformat, ...rest);
    };
    // texSubImage2D(target, level, x, y, format, type, source)
    // texSubImage2D(target, level, x, y, width, height, format, type, source)
    proto.texSubImage2D = function (target, level, x, y, ...rest) {
        if (rest.length === 3) {
            const p = pixelsOf(rest[2], 'texSubImage2D');
            return upload.call(this, true, target, level, 0, x, y, rest[0], rest[1], p.width, p.height, p.data, p.premultiplied);
        }
        if (rest.length >= 5 && !ArrayBuffer.isView(rest[4])) {
            const p = pixelsOf(rest[4], 'texSubImage2D');
            return upload.call(this, true, target, level, 0, x, y, rest[2], rest[3], p.width, p.height, p.data, p.premultiplied);
        }
        return texSubImage2D.call(this, target, level, x, y, ...rest);
    };

    internal.createContext = (canvas, type, attributes) => {
        if (type !== 'webgl2') return null;
        const gl = webgl.createContext(canvas.width, canvas.height, attributes?.alpha !== false);
        if (!gl) {
            setTimeout(() => canvas.dispatchEvent(new WebGLContextEvent('webglcontextcreationerror', {statusMessage: 'No OpenGL ES 3 context is available.'})), 0);
            return null;
        }
        Object.setPrototypeOf(gl, proto);
        states.set(gl, {canvas, extensions: new Map()});
        // What the surface shows, and so where the pointer is (js/41-input.js).
        internal.surfaceCanvas = canvas;
        return gl;
    };
    internal.canvasResized = (canvas, context) => {
        if (context && context.type === 'webgl2') priv.resize.call(context.value, canvas.width, canvas.height);
    };
})
