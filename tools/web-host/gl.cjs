// A WebGL 2 context that draws nothing.  Constants come from the OpenGL ES
// header, and getParameter()/getExtension() answer with the values Chrome
// returned in a recorded session (tools/gl-capture).
'use strict';

const fs = require('node:fs');
const {record, traced} = require('./record.cjs');

function constants(header) {
    const out = {};
    for (const m of fs.readFileSync(header, 'utf8').matchAll(/^#define GL_(\w+)\s+(0x[0-9A-Fa-f]+|\d+)\s*$/gm)) out[m[1]] = Number(m[2]);
    Object.assign(out, {UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, CONTEXT_LOST_WEBGL: 0x9242,
        UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243, BROWSER_DEFAULT_WEBGL: 0x9244, DEPTH_STENCIL: 0x84F9, DEPTH_STENCIL_ATTACHMENT: 0x821A});
    return out;
}

// pname -> value and extension name -> available, from a recorded op stream.
function recorded(opsFile) {
    const parameters = new Map(), extensions = new Map();
    for (const line of fs.readFileSync(opsFile, 'utf8').split('\n')) {
        if (line.startsWith('["getParameter"')) {
            const [, [pname], result] = JSON.parse(line);
            if (result === null || typeof result !== 'object' || Array.isArray(result)) parameters.set(pname, result);
        } else if (line.startsWith('["getExtension"')) {
            const [, [name], result] = JSON.parse(line);
            extensions.set(name, !!result);
        }
    }
    return {parameters, extensions};
}

// Applies #define/#if/#ifdef/#else/#endif, so that only the declarations a
// real compiler would see are left.  Mapbox selects shader variants this way
// and expects getUniformLocation() to return null for what a variant lacks.
function preprocess(source) {
    const defines = new Map();
    const stack = [];
    const out = [];
    const active = () => stack.every((s) => s.on);
    const evaluate = (expression) => {
        const js = expression.replace(/\/\/.*$/, '')
            .replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (m, a, b) => (defines.has(a ?? b) ? '1' : '0'))
            .replace(/\b[A-Za-z_]\w*\b/g, (id) => (defines.has(id) ? (defines.get(id) || '1') : '0'));
        try { return !!Function(`return (${js});`)(); } catch { return false; }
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
}

// Names a linked program would report: uniforms outside blocks, uniform blocks, vertex inputs.
function interfaceOf(shaders, vertexType) {
    const uniforms = new Set(), blocks = new Set(), attributes = [];
    for (const shader of shaders) {
        let text = preprocess(shader.source ?? '');
        text = text.replace(/\buniform\s+(\w+)\s*\{[^}]*\}[^;]*;/g, (m, name) => { blocks.add(name); return ''; });
        for (const m of text.matchAll(/\buniform\s+[^;{]+;/g)) {
            for (const part of m[0].replace(/;$/, '').split(',')) uniforms.add(/(\w+)\s*(\[[^\]]*\])?\s*$/.exec(part)[1]);
        }
        if (shader.type === vertexType) {
            for (const m of text.matchAll(/(?:^|[;\n}])\s*(?:layout\s*\([^)]*\)\s*)?(?:flat\s+)?in\s+[^;]+;/g)) {
                attributes.push(/(\w+)\s*(\[[^\]]*\])?\s*;$/.exec(m[0])[1]);
            }
        }
    }
    return {uniforms, blocks, attributes};
}

const extensionMembers = {
    WEBGL_debug_renderer_info: {UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246},
    EXT_texture_filter_anisotropic: {TEXTURE_MAX_ANISOTROPY_EXT: 0x84FE, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84FF}
};

function createGL(canvas, attributes, {header, opsFile}) {
    const C = constants(header);
    const {parameters, extensions} = recorded(opsFile);
    const bound = new Map();
    let lost = false;
    const object = (kind) => () => ({kind});
    const linked = (program) => (program.interface ??= interfaceOf(program.shaders, C.VERTEX_SHADER));
    const gl = {
        ...C,
        canvas,
        get drawingBufferWidth() { return canvas.width; },
        get drawingBufferHeight() { return canvas.height; },
        getContextAttributes: () => ({...attributes, premultipliedAlpha: true}),
        isContextLost: () => lost,
        getError: () => 0,
        getParameter(pname) {
            record('WebGL2RenderingContext', `getParameter(0x${pname.toString(16)})`, 'call');
            if (pname === C.TEXTURE_BINDING_2D) return bound.get(C.TEXTURE_2D) ?? null;
            if (pname === 0x9245 || pname === 0x9246) return parameters.get(pname) ?? 'web-host';
            if (!parameters.has(pname)) record('WebGL2RenderingContext', `getParameter(0x${pname.toString(16)})`, 'missing');
            return parameters.get(pname) ?? null;
        },
        getExtension(name) {
            record('WebGL2RenderingContext', `getExtension(${name})`, 'call');
            if (!extensions.get(name)) return null;
            if (name === 'WEBGL_lose_context') {
                return {loseContext() { record('WEBGL_lose_context', 'loseContext', 'call'); lost = true; }, restoreContext() {}};
            }
            return extensionMembers[name] ?? {};
        },
        getSupportedExtensions: () => [...extensions].filter(([, ok]) => ok).map(([name]) => name),
        createShader: (type) => ({kind: 'shader', type}),
        createProgram: () => ({kind: 'program', shaders: []}),
        shaderSource(shader, source) { shader.source = source; },
        attachShader(program, shader) { program.shaders.push(shader); },
        createBuffer: object('buffer'), createTexture: object('texture'),
        createFramebuffer: object('framebuffer'), createRenderbuffer: object('renderbuffer'), createVertexArray: object('vertexArray'),
        createQuery: object('query'), createSampler: object('sampler'),
        getShaderParameter: () => true,
        getProgramParameter: () => true,
        getShaderInfoLog: () => '',
        getProgramInfoLog: () => '',
        getUniformLocation: (program, name) => (linked(program).uniforms.has(name) ? {kind: 'uniformLocation', name} : null),
        getAttribLocation: (program, name) => linked(program).attributes.indexOf(name),
        getUniformBlockIndex: (program, name) => (linked(program).blocks.has(name) ? [...linked(program).blocks].indexOf(name) : 0xFFFFFFFF),
        checkFramebufferStatus: () => C.FRAMEBUFFER_COMPLETE,
        bindTexture(target, texture) { bound.set(target, texture); }
    };
    const noop = () => undefined;
    return traced(gl, 'WebGL2RenderingContext', {fallback: (p) => {
        record('WebGL2RenderingContext', p, 'call');
        return noop;
    }});
}

module.exports = {createGL, constants};
