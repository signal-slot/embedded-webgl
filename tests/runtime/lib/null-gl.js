// A WebGL 2 context that draws nothing, for tests of everything around the
// rendering.  It is installed the way a page could install it: by replacing
// HTMLCanvasElement.prototype.getContext.  It goes away when the runtime has
// its own WebGL.
//
// getUniformLocation() answers from the shader sources, after applying the
// preprocessor, because Mapbox GL JS relies on null for uniforms a shader
// variant does not have.
'use strict';
(function () {
    // The constants are the runtime's own.
    const C = Object.fromEntries(Object.getOwnPropertyNames(WebGL2RenderingContext).filter((n) => n === n.toUpperCase()).map((n) => [n, WebGL2RenderingContext[n]]));

    const preprocess = (source) => {
        const defines = new Map(), stack = [], out = [];
        const active = () => stack.every((s) => s.on);
        const evaluate = (expression) => {
            const js = expression.replace(/\/\/.*$/, '')
                .replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (m, a, b) => (defines.has(a ?? b) ? '1' : '0'))
                .replace(/\b[A-Za-z_]\w*\b/g, (id) => (defines.has(id) ? (defines.get(id) || '1') : '0'));
            try { return !!Function(`return (${js});`)(); } catch (e) { return false; }
        };
        for (const line of source.split('\n')) {
            const m = /^\s*#\s*(\w+)\s*(.*)$/.exec(line);
            if (!m) { if (active()) out.push(line); continue; }
            const [, directive, rest] = m;
            if (directive === 'ifdef' || directive === 'ifndef' || directive === 'if') {
                const value = directive === 'if' ? evaluate(rest) : defines.has(rest.trim().split(/\s/)[0]) === (directive === 'ifdef');
                stack.push({on: value, taken: value});
            } else if (directive === 'elif') {
                const top = stack.at(-1);
                top.on = !top.taken && evaluate(rest);
                top.taken ||= top.on;
            } else if (directive === 'else') {
                const top = stack.at(-1);
                top.on = !top.taken;
                top.taken = true;
            } else if (directive === 'endif') {
                stack.pop();
            } else if (directive === 'define' && active()) {
                const [name, ...value] = rest.trim().split(/\s+/);
                defines.set(name.replace(/\(.*$/, ''), value.join(' '));
            } else if (directive === 'undef' && active()) {
                defines.delete(rest.trim());
            }
        }
        return out.join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    };
    const interfaceOf = (shaders) => {
        const uniforms = new Set(), blocks = [], attributes = [];
        for (const shader of shaders) {
            let text = preprocess(shader.source ?? '');
            text = text.replace(/\buniform\s+(\w+)\s*\{[^}]*\}[^;]*;/g, (m, name) => { if (!blocks.includes(name)) blocks.push(name); return ''; });
            for (const m of text.matchAll(/\buniform\s+[^;{]+;/g)) {
                for (const part of m[0].replace(/;$/, '').split(',')) uniforms.add(/(\w+)\s*(\[[^\]]*\])?\s*$/.exec(part)[1]);
            }
            if (shader.type === C.VERTEX_SHADER) {
                for (const m of text.matchAll(/(?:^|[;\n}])\s*(?:layout\s*\([^)]*\)\s*)?(?:flat\s+)?in\s+[^;]+;/g)) attributes.push(/(\w+)\s*(\[[^\]]*\])?\s*;$/.exec(m[0])[1]);
            }
        }
        return {uniforms, blocks, attributes};
    };

    const parameters = new Map([[C.MAX_TEXTURE_SIZE, 8192], [0x84FF, 16], [C.MAX_UNIFORM_BLOCK_SIZE, 65536], [0x9245, 'null-gl'], [0x9246, 'null-gl'],
        [C.VERSION, 'WebGL 2.0 (null-gl)'], [C.SHADING_LANGUAGE_VERSION, 'WebGL GLSL ES 3.00 (null-gl)']]);
    const extensions = {
        EXT_color_buffer_float: {}, EXT_color_buffer_half_float: {}, OES_texture_float_linear: {},
        EXT_texture_filter_anisotropic: {TEXTURE_MAX_ANISOTROPY_EXT: 0x84FE, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84FF},
        WEBGL_debug_renderer_info: {UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246}
    };

    const stats = globalThis.nullGL = {contexts: 0, calls: 0, draws: 0, lost: 0, methods: new Set()};
    const create = (canvas, attributes) => {
        const bound = new Map();
        let lost = false;
        const object = (kind) => () => ({kind});
        const linked = (program) => (program.interface ??= interfaceOf(program.shaders));
        const gl = {
            ...C,
            canvas,
            get drawingBufferWidth() { return canvas.width; },
            get drawingBufferHeight() { return canvas.height; },
            getContextAttributes: () => ({alpha: true, antialias: false, depth: true, stencil: true, premultipliedAlpha: true, preserveDrawingBuffer: false, ...attributes}),
            isContextLost: () => lost,
            getError: () => 0,
            getParameter: (pname) => (pname === C.TEXTURE_BINDING_2D ? bound.get(C.TEXTURE_2D) ?? null : parameters.get(pname) ?? null),
            getExtension(name) {
                if (name === 'WEBGL_lose_context') return {loseContext() { lost = true; stats.lost++; }, restoreContext() {}};
                return extensions[name] ?? null;
            },
            getSupportedExtensions: () => [...Object.keys(extensions), 'WEBGL_lose_context'],
            createShader: (type) => ({kind: 'shader', type}),
            createProgram: () => ({kind: 'program', shaders: []}),
            shaderSource(shader, source) { shader.source = source; },
            attachShader(program, shader) { program.shaders.push(shader); },
            createBuffer: object('buffer'), createTexture: object('texture'), createFramebuffer: object('framebuffer'),
            createRenderbuffer: object('renderbuffer'), createVertexArray: object('vertexArray'), createQuery: object('query'),
            getShaderParameter: () => true,
            getProgramParameter: () => true,
            getShaderInfoLog: () => '',
            getProgramInfoLog: () => '',
            getUniformLocation: (program, name) => (linked(program).uniforms.has(name) ? {kind: 'uniformLocation', name} : null),
            getAttribLocation: (program, name) => linked(program).attributes.indexOf(name),
            getUniformBlockIndex: (program, name) => { const i = linked(program).blocks.indexOf(name); return i < 0 ? 0xFFFFFFFF : i; },
            checkFramebufferStatus: () => C.FRAMEBUFFER_COMPLETE,
            bindTexture(target, texture) { bound.set(target, texture); }
        };
        const noop = () => undefined;
        stats.contexts++;
        return new Proxy(gl, {
            get(target, key) {
                if (typeof key === 'symbol') return undefined;
                const value = key in target ? target[key] : noop;
                if (typeof value === 'function') {
                    stats.calls++;
                    stats.methods.add(key);
                    if (key.startsWith('draw')) stats.draws++;
                }
                return value;
            }
        });
    };

    const original = HTMLCanvasElement.prototype.getContext;
    const contexts = new WeakMap();
    HTMLCanvasElement.prototype.getContext = function (type, attributes) {
        if (type !== 'webgl2') return original.call(this, type, attributes);
        if (!contexts.has(this)) contexts.set(this, create(this, attributes));
        return contexts.get(this);
    };
})();
