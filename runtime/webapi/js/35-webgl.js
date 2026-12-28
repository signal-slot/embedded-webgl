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

    // The context was lost (the WebGL specification, "The Context Lost Event").  `how`:
    //   'extension'  WEBGL_lose_context.loseContext()
    //   'driver'     the GL thread refused a call (docs/glthread.md, 2.4)
    //   'surface'    WebGPU took the surface (js/36-webgpu.js)
    // The page learns of it in a task of its own.  When it cancels the event, the context can
    // come back: after 'driver' at once, after 'extension' when the page calls restoreContext().
    // After 'surface' it stays lost, as coming back would take the surface from WebGPU again.
    const lost = (gl, how) => {
        const state = states.get(gl);
        if (!state) return;
        state.lostBy = how;
        state.restorable = false;
        setTimeout(() => {
            const event = new WebGLContextEvent('webglcontextlost', {cancelable: true});
            state.canvas.dispatchEvent(event);
            if (!event.defaultPrevented || state.lostBy !== how) return;
            state.restorable = true;
            if (how === 'driver') setTimeout(() => restore(gl), 0);
        }, 0);
    };
    const lose = (gl, how) => {
        if (gl.isContextLost()) return false;
        priv.lose.call(gl);
        lost(gl, how);
        return true;
    };
    webgl.setLostHandler((gl) => lost(gl, 'driver'));
    // The context works again, in a task of its own ("The Context Restored Event").  Its objects
    // and extensions from before are gone; the page makes them again on webglcontextrestored.
    const restore = (gl) => {
        const state = states.get(gl);
        if (!state?.restorable || !gl.isContextLost()) return;
        // Like a new context, it takes the surface from WebGPU.
        if (!current || current.isContextLost()) internal.surfaceTakenByWebGL?.();
        if (!priv.restore.call(gl, state.canvas.width, state.canvas.height)) return;
        state.restorable = false;
        state.lostBy = null;
        state.extensions.clear();
        current = gl;
        internal.surfaceCanvas = state.canvas;
        state.canvas.dispatchEvent(new WebGLContextEvent('webglcontextrestored'));
    };

    // The formats of WEBGL_compressed_texture_astc: one name per block size, for RGBA and for sRGB.
    const astcFormats = {};
    ['4x4', '5x4', '5x5', '6x5', '6x6', '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'].forEach((size, i) => {
        astcFormats[`COMPRESSED_RGBA_ASTC_${size}_KHR`] = 0x93B0 + i;
        astcFormats[`COMPRESSED_SRGB8_ALPHA8_ASTC_${size}_KHR`] = 0x93D0 + i;
    });

    const extensions = {
        WEBGL_lose_context: (gl) => ({
            loseContext() { lose(gl, 'extension'); },
            restoreContext() {
                const state = states.get(gl);
                if (priv.restoreAllowed.call(gl, state?.lostBy === 'extension' && state.restorable)) setTimeout(() => restore(gl), 0);
            }
        }),
        WEBGL_debug_renderer_info: () => ({UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246}),
        EXT_texture_filter_anisotropic: () => ({TEXTURE_MAX_ANISOTROPY_EXT: 0x84FE, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84FF}),
        KHR_parallel_shader_compile: () => ({COMPLETION_STATUS_KHR: 0x91B1}),
        WEBGL_blend_func_extended: () => ({SRC1_COLOR_WEBGL: 0x88F9, SRC1_ALPHA_WEBGL: 0x8589, ONE_MINUS_SRC1_COLOR_WEBGL: 0x88FA,
            ONE_MINUS_SRC1_ALPHA_WEBGL: 0x88FB, MAX_DUAL_SOURCE_DRAW_BUFFERS_WEBGL: 0x88FC}),
        EXT_color_buffer_float: () => ({}),
        EXT_color_buffer_half_float: () => ({}),
        OES_texture_float_linear: () => ({}),
        // Compressed textures.  The sizes of the formats are in runtime/webgl/webgl_v8.cpp (compressedFormats).
        WEBGL_compressed_texture_s3tc: () => ({COMPRESSED_RGB_S3TC_DXT1_EXT: 0x83F0, COMPRESSED_RGBA_S3TC_DXT1_EXT: 0x83F1,
            COMPRESSED_RGBA_S3TC_DXT3_EXT: 0x83F2, COMPRESSED_RGBA_S3TC_DXT5_EXT: 0x83F3}),
        WEBGL_compressed_texture_s3tc_srgb: () => ({COMPRESSED_SRGB_S3TC_DXT1_EXT: 0x8C4C, COMPRESSED_SRGB_ALPHA_S3TC_DXT1_EXT: 0x8C4D,
            COMPRESSED_SRGB_ALPHA_S3TC_DXT3_EXT: 0x8C4E, COMPRESSED_SRGB_ALPHA_S3TC_DXT5_EXT: 0x8C4F}),
        EXT_texture_compression_rgtc: () => ({COMPRESSED_RED_RGTC1_EXT: 0x8DBB, COMPRESSED_SIGNED_RED_RGTC1_EXT: 0x8DBC,
            COMPRESSED_RED_GREEN_RGTC2_EXT: 0x8DBD, COMPRESSED_SIGNED_RED_GREEN_RGTC2_EXT: 0x8DBE}),
        EXT_texture_compression_bptc: () => ({COMPRESSED_RGBA_BPTC_UNORM_EXT: 0x8E8C, COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT: 0x8E8D,
            COMPRESSED_RGB_BPTC_SIGNED_FLOAT_EXT: 0x8E8E, COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT_EXT: 0x8E8F}),
        WEBGL_compressed_texture_etc: () => ({COMPRESSED_R11_EAC: 0x9270, COMPRESSED_SIGNED_R11_EAC: 0x9271, COMPRESSED_RG11_EAC: 0x9272,
            COMPRESSED_SIGNED_RG11_EAC: 0x9273, COMPRESSED_RGB8_ETC2: 0x9274, COMPRESSED_SRGB8_ETC2: 0x9275,
            COMPRESSED_RGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9276, COMPRESSED_SRGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9277,
            COMPRESSED_RGBA8_ETC2_EAC: 0x9278, COMPRESSED_SRGB8_ALPHA8_ETC2_EAC: 0x9279}),
        WEBGL_compressed_texture_astc: (gl) => ({...astcFormats, getSupportedProfiles() { return priv.astcProfiles.call(gl); }}),
        // In a vertex shader: "#extension GL_ANGLE_multi_draw : require" and gl_DrawID.
        WEBGL_multi_draw: (gl) => ({
            multiDrawArraysWEBGL(...args) { priv.multiDrawArrays.call(gl, ...args); },
            multiDrawElementsWEBGL(...args) { priv.multiDrawElements.call(gl, ...args); },
            multiDrawArraysInstancedWEBGL(...args) { priv.multiDrawArraysInstanced.call(gl, ...args); },
            multiDrawElementsInstancedWEBGL(...args) { priv.multiDrawElementsInstanced.call(gl, ...args); }
        }),
        EXT_clip_control: (gl) => ({LOWER_LEFT_EXT: 0x8CA1, UPPER_LEFT_EXT: 0x8CA2, NEGATIVE_ONE_TO_ONE_EXT: 0x935E, ZERO_TO_ONE_EXT: 0x935F,
            CLIP_ORIGIN_EXT: 0x935C, CLIP_DEPTH_MODE_EXT: 0x935D,
            clipControlEXT(origin, depth) { priv.clipControl.call(gl, origin, depth); }}),
        // Textures and renderbuffers of 16 bits per channel, normalized.
        EXT_texture_norm16: () => ({R16_EXT: 0x822A, RG16_EXT: 0x822C, RGB16_EXT: 0x8054, RGBA16_EXT: 0x805B, R16_SNORM_EXT: 0x8F98,
            RG16_SNORM_EXT: 0x8F99, RGB16_SNORM_EXT: 0x8F9A, RGBA16_SNORM_EXT: 0x8F9B}),
        // In a shader: "#extension GL_ANGLE_clip_cull_distance : require", gl_ClipDistance and gl_CullDistance.
        WEBGL_clip_cull_distance: () => ({MAX_CLIP_DISTANCES_WEBGL: 0x0D32, MAX_CULL_DISTANCES_WEBGL: 0x82F9,
            MAX_COMBINED_CLIP_AND_CULL_DISTANCES_WEBGL: 0x82FA, CLIP_DISTANCE0_WEBGL: 0x3000, CLIP_DISTANCE1_WEBGL: 0x3001,
            CLIP_DISTANCE2_WEBGL: 0x3002, CLIP_DISTANCE3_WEBGL: 0x3003, CLIP_DISTANCE4_WEBGL: 0x3004, CLIP_DISTANCE5_WEBGL: 0x3005,
            CLIP_DISTANCE6_WEBGL: 0x3006, CLIP_DISTANCE7_WEBGL: 0x3007})
    };
    proto.getExtension = function getExtension(name) {
        const state = states.get(this);
        if (!state || this.isContextLost()) return null;
        const wanted = String(name).toLowerCase();
        const found = this.getSupportedExtensions().find((supported) => supported.toLowerCase() === wanted);
        if (!found || !extensions[found]) return null;
        if (!state.extensions.has(found)) {
            // From now on the context takes what the extension adds.
            priv.enableExtension.call(this, found);
            state.extensions.set(found, Object.freeze(extensions[found](this)));
        }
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
    // Uploads the pixels of an image source and gives their memory back.
    const upload = function (sub, target, level, internalformat, x, y, format, type, p) {
        try {
            return priv.texImageSource.call(this, sub, target, level, internalformat, x, y, format, type, p.width, p.height, p.data, p.premultiplied, p.bitmapPremultiply);
        } finally {
            internal.releasePixels(p);
        }
    };
    // texImage2D(target, level, internalformat, format, type, source)
    // texImage2D(target, level, internalformat, width, height, border, format, type, source)
    proto.texImage2D = function (target, level, internalformat, ...rest) {
        if (rest.length === 3) {
            const p = pixelsOf(rest[2], 'texImage2D');
            return upload.call(this, false, target, level, internalformat, 0, 0, rest[0], rest[1], p);
        }
        // A number is an offset into the pixel unpack buffer.
        if (rest.length >= 6 && rest[5] !== null && rest[5] !== undefined && typeof rest[5] !== 'number' && !ArrayBuffer.isView(rest[5])) {
            const p = pixelsOf(rest[5], 'texImage2D');
            return upload.call(this, false, target, level, internalformat, 0, 0, rest[3], rest[4], p);
        }
        return texImage2D.call(this, target, level, internalformat, ...rest);
    };
    // texSubImage2D(target, level, x, y, format, type, source)
    // texSubImage2D(target, level, x, y, width, height, format, type, source)
    proto.texSubImage2D = function (target, level, x, y, ...rest) {
        if (rest.length === 3) {
            const p = pixelsOf(rest[2], 'texSubImage2D');
            return upload.call(this, true, target, level, 0, x, y, rest[0], rest[1], p);
        }
        if (rest.length >= 5 && typeof rest[4] !== 'number' && !ArrayBuffer.isView(rest[4])) {
            const p = pixelsOf(rest[4], 'texSubImage2D');
            return upload.call(this, true, target, level, 0, x, y, rest[2], rest[3], p);
        }
        return texSubImage2D.call(this, target, level, x, y, ...rest);
    };

    // The drawing buffer of a canvas with a WebGL context is an image source
    // too: for a texture upload from the canvas, and for toBlob and
    // toDataURL (not yet for drawImage).  As in a browser, the buffer is empty once its
    // frame was shown, so a page reads it in the task that drew it.
    const contexts = new WeakMap(); // canvas -> its context
    internal.imageSources.push((source) => {
        const gl = contexts.get(source);
        if (!gl || gl.isContextLost()) return null;
        const m = webgl.methods;
        const width = priv.drawingBufferWidth.call(gl), height = priv.drawingBufferHeight.call(gl);
        if (!width || !height) return null;
        const READ_FRAMEBUFFER = 0x8CA8, READ_FRAMEBUFFER_BINDING = 0x8CAA, PIXEL_PACK_BUFFER = 0x88EB, PIXEL_PACK_BUFFER_BINDING = 0x88ED;
        // PACK_ALIGNMENT, PACK_ROW_LENGTH, PACK_SKIP_PIXELS, PACK_SKIP_ROWS, and what reads whole rows from the start.
        const pack = [[0x0D05, 1], [0x0D02, 0], [0x0D04, 0], [0x0D03, 0]];
        const framebuffer = m.getParameter.call(gl, READ_FRAMEBUFFER_BINDING), buffer = m.getParameter.call(gl, PIXEL_PACK_BUFFER_BINDING);
        const saved = pack.map(([name]) => m.getParameter.call(gl, name));
        m.bindFramebuffer.call(gl, READ_FRAMEBUFFER, null);
        m.bindBuffer.call(gl, PIXEL_PACK_BUFFER, null);
        for (const [name, value] of pack) m.pixelStorei.call(gl, name, value);
        // The page may have set readBuffer(NONE) for the drawing buffer.
        const READ_BUFFER = 0x0C02, BACK = 0x0405;
        const readBuffer = m.getParameter.call(gl, READ_BUFFER);
        m.readBuffer.call(gl, BACK);
        const rows = new Uint8Array(width * height * 4);
        m.readPixels.call(gl, 0, 0, width, height, 0x1908 /* RGBA */, 0x1401 /* UNSIGNED_BYTE */, rows);
        m.readBuffer.call(gl, readBuffer);
        pack.forEach(([name], i) => m.pixelStorei.call(gl, name, saved[i]));
        m.bindBuffer.call(gl, PIXEL_PACK_BUFFER, buffer);
        m.bindFramebuffer.call(gl, READ_FRAMEBUFFER, framebuffer);
        // OpenGL's first row is the bottom one.
        const data = new Uint8Array(rows.length), stride = width * 4;
        for (let y = 0; y < height; y++) data.set(rows.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
        return {width, height, data, premultiplied: true, owned: true};
    });

    // The surface has one OpenGL ES context.  WebGL has it, or the part that
    // shows WebGPU frames (js/36-webgpu.js): the one that needs it last.
    let current = null;
    internal.loseWebGL = () => { if (current) lose(current, 'surface'); };
    internal.createContext = (canvas, type, attributes) => {
        if (type !== 'webgl2') return null;
        // A new context on the surface ends the one that was there.
        if (!current || current.isContextLost()) internal.surfaceTakenByWebGL?.();
        const gl = webgl.createContext(canvas.width, canvas.height, attributes?.alpha !== false);
        if (!gl) {
            setTimeout(() => canvas.dispatchEvent(new WebGLContextEvent('webglcontextcreationerror', {statusMessage: 'No OpenGL ES 3 context is available.'})), 0);
            return null;
        }
        Object.setPrototypeOf(gl, proto);
        states.set(gl, {canvas, extensions: new Map()});
        contexts.set(canvas, gl);
        current = gl;
        // What the surface shows, and so where the pointer is (js/41-input.js).
        internal.surfaceCanvas = canvas;
        return gl;
    };
    internal.canvasResized = (canvas, context) => {
        if (context && context.type === 'webgl2') priv.resize.call(context.value, canvas.width, canvas.height);
    };
})
