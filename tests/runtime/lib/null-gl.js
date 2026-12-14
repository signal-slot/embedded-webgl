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
    const glslTypes = Object.fromEntries(Object.entries({
        float: 'FLOAT', vec2: 'FLOAT_VEC2', vec3: 'FLOAT_VEC3', vec4: 'FLOAT_VEC4', int: 'INT', ivec2: 'INT_VEC2', ivec3: 'INT_VEC3', ivec4: 'INT_VEC4',
        uint: 'UNSIGNED_INT', uvec2: 'UNSIGNED_INT_VEC2', uvec3: 'UNSIGNED_INT_VEC3', uvec4: 'UNSIGNED_INT_VEC4',
        bool: 'BOOL', bvec2: 'BOOL_VEC2', bvec3: 'BOOL_VEC3', bvec4: 'BOOL_VEC4', mat2: 'FLOAT_MAT2', mat3: 'FLOAT_MAT3', mat4: 'FLOAT_MAT4',
        sampler2D: 'SAMPLER_2D', sampler3D: 'SAMPLER_3D', samplerCube: 'SAMPLER_CUBE', sampler2DShadow: 'SAMPLER_2D_SHADOW',
        sampler2DArray: 'SAMPLER_2D_ARRAY', sampler2DArrayShadow: 'SAMPLER_2D_ARRAY_SHADOW', samplerCubeShadow: 'SAMPLER_CUBE_SHADOW',
        isampler2D: 'INT_SAMPLER_2D', usampler2D: 'UNSIGNED_INT_SAMPLER_2D'
    }).map(([glsl, name]) => [glsl, C[name]]));
    const interfaceOf = (shaders) => {
        // `active` and `inputs` are what getActiveUniform() and getActiveAttrib()
        // tell: the uniforms and vertex inputs of the basic GLSL types, with
        // type and size.  A uniform of a struct type is not listed (its
        // members would be), so a renderer that sets uniforms from this
        // list, as three.js does, sets no struct members here.
        const uniforms = new Set(), blocks = [], attributes = [], active = [], inputs = [];
        const typed = (list, declaration) => {
            const m = /(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\])?\s*$/.exec(declaration);
            const type = m && glslTypes[m[1]];
            if (type !== undefined && !list.some((entry) => entry.name.replace(/\[0\]$/, '') === m[2]))
                list.push({name: m[3] ? `${m[2]}[0]` : m[2], type, size: m[3] ? Number(m[3]) : 1});
        };
        for (const shader of shaders) {
            let text = preprocess(shader.source ?? '');
            text = text.replace(/\buniform\s+(\w+)\s*\{[^}]*\}[^;]*;/g, (m, name) => { if (!blocks.includes(name)) blocks.push(name); return ''; });
            for (const m of text.matchAll(/\buniform\s+[^;{]+;/g)) {
                for (const part of m[0].replace(/;$/, '').split(',')) uniforms.add(/(\w+)\s*(\[[^\]]*\])?\s*$/.exec(part)[1]);
                if (!m[0].includes(',')) typed(active, m[0].replace(/;$/, ''));
            }
            if (shader.type === C.VERTEX_SHADER) {
                for (const m of text.matchAll(/(?:^|[;\n}])\s*(?:layout\s*\([^)]*\)\s*)?(?:flat\s+)?in\s+[^;]+;/g)) {
                    attributes.push(/(\w+)\s*(\[[^\]]*\])?\s*;$/.exec(m[0])[1]);
                    typed(inputs, m[0].replace(/^[;\n}]/, '').replace(/;$/, ''));
                }
            }
        }
        return {uniforms, blocks, attributes, active, inputs};
    };

    const parameters = new Map([[C.MAX_TEXTURE_SIZE, 8192], [0x84FF, 16], [C.MAX_UNIFORM_BLOCK_SIZE, 65536],
        [C.MAX_TEXTURE_IMAGE_UNITS, 16], [C.MAX_VERTEX_TEXTURE_IMAGE_UNITS, 16], [C.MAX_COMBINED_TEXTURE_IMAGE_UNITS, 32],
        [C.MAX_CUBE_MAP_TEXTURE_SIZE, 8192], [C.MAX_3D_TEXTURE_SIZE, 2048], [C.MAX_VERTEX_ATTRIBS, 16], [C.MAX_VERTEX_UNIFORM_VECTORS, 4096],
        [C.MAX_FRAGMENT_UNIFORM_VECTORS, 1024], [C.MAX_VARYING_VECTORS, 30], [C.MAX_SAMPLES, 4], [0x9245, 'null-gl'], [0x9246, 'null-gl'],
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
            getParameter: (pname) => (pname === C.TEXTURE_BINDING_2D ? bound.get(C.TEXTURE_2D) ?? null
                : pname === C.VIEWPORT || pname === C.SCISSOR_BOX ? new Int32Array([0, 0, canvas.width, canvas.height])
                : parameters.get(pname) ?? null),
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
            getProgramParameter: (program, pname) => (pname === C.ACTIVE_UNIFORMS ? linked(program).active.length
                : pname === C.ACTIVE_ATTRIBUTES ? linked(program).inputs.length : true),
            getActiveUniform: (program, index) => linked(program).active[index] ?? null,
            getActiveAttrib: (program, index) => linked(program).inputs[index] ?? null,
            // What a desktop GPU answers for every precision.
            getShaderPrecisionFormat: () => ({rangeMin: 127, rangeMax: 127, precision: 23}),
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
