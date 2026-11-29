// Builds the WebGL 2 -> OpenGL ES 3.0 correspondence table for the members
// Mapbox GL JS references (docs/research/data/webgl2-matrix.csv).
// Inputs: the static inventory and the two runtime traces under docs/research/data.
import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const data = resolve(dirname(fileURLToPath(import.meta.url)), '../../docs/research/data');
const csv = (name) => readFileSync(resolve(data, name), 'utf8').trim().split('\n').slice(1);

// class: direct  = forwarded after scalar conversion
//        object  = takes or returns a WebGL object; needs the wrapper <-> GL name table
//        data    = takes an ArrayBuffer, a typed array or an image source
//        convert = the GLES call differs in name, arguments or meaning
//        runtime = answered by the runtime; no GLES call of the same meaning
const direct = (gles) => ['direct', gles];
const table = {
    activeTexture: direct('glActiveTexture'), blendColor: direct('glBlendColor'), blendEquationSeparate: direct('glBlendEquationSeparate'),
    blendFuncSeparate: direct('glBlendFuncSeparate'), blitFramebuffer: direct('glBlitFramebuffer'), clear: direct('glClear'),
    clearColor: direct('glClearColor'), clearStencil: direct('glClearStencil'), colorMask: direct('glColorMask'),
    copyTexImage2D: direct('glCopyTexImage2D'), copyTexSubImage2D: direct('glCopyTexSubImage2D'), cullFace: direct('glCullFace'),
    depthFunc: direct('glDepthFunc'), depthMask: direct('glDepthMask'), disable: direct('glDisable'), enable: direct('glEnable'),
    drawArrays: direct('glDrawArrays'), drawElements: direct('glDrawElements'), drawElementsInstanced: direct('glDrawElementsInstanced'),
    enableVertexAttribArray: direct('glEnableVertexAttribArray'), flush: direct('glFlush'), frontFace: direct('glFrontFace'),
    generateMipmap: direct('glGenerateMipmap'), renderbufferStorage: direct('glRenderbufferStorage'), scissor: direct('glScissor'),
    stencilFunc: direct('glStencilFunc'), stencilMask: direct('glStencilMask'), stencilOp: direct('glStencilOp'),
    texParameterf: direct('glTexParameterf'), texParameteri: direct('glTexParameteri'), texStorage2D: direct('glTexStorage2D'),
    vertexAttribDivisor: direct('glVertexAttribDivisor'), vertexAttribIPointer: direct('glVertexAttribIPointer'),
    vertexAttribPointer: direct('glVertexAttribPointer'), vertexAttribI4ui: direct('glVertexAttribI4ui'), viewport: direct('glViewport'),

    attachShader: ['object', 'glAttachShader'], bindBuffer: ['object', 'glBindBuffer'], bindBufferBase: ['object', 'glBindBufferBase'],
    bindRenderbuffer: ['object', 'glBindRenderbuffer'], bindTexture: ['object', 'glBindTexture'], bindVertexArray: ['object', 'glBindVertexArray'],
    compileShader: ['object', 'glCompileShader'], createBuffer: ['object', 'glGenBuffers'], createFramebuffer: ['object', 'glGenFramebuffers'],
    createProgram: ['object', 'glCreateProgram'], createQuery: ['object', 'glGenQueries'], createRenderbuffer: ['object', 'glGenRenderbuffers'],
    createShader: ['object', 'glCreateShader'], createTexture: ['object', 'glGenTextures'], createVertexArray: ['object', 'glGenVertexArrays'],
    deleteBuffer: ['object', 'glDeleteBuffers'], deleteFramebuffer: ['object', 'glDeleteFramebuffers'], deleteQuery: ['object', 'glDeleteQueries'],
    deleteRenderbuffer: ['object', 'glDeleteRenderbuffers'], deleteShader: ['object', 'glDeleteShader'], deleteSync: ['object', 'glDeleteSync'],
    deleteTexture: ['object', 'glDeleteTextures'], deleteVertexArray: ['object', 'glDeleteVertexArrays'], beginQuery: ['object', 'glBeginQuery'],
    endQuery: direct('glEndQuery'), fenceSync: ['object', 'glFenceSync'], framebufferRenderbuffer: ['object', 'glFramebufferRenderbuffer'],
    framebufferTexture2D: ['object', 'glFramebufferTexture2D'], getAttribLocation: ['object', 'glGetAttribLocation'],
    getUniformBlockIndex: ['object', 'glGetUniformBlockIndex'], getUniformLocation: ['object', 'glGetUniformLocation', 'returns a WebGLUniformLocation object, or null'],
    linkProgram: ['object', 'glLinkProgram'], uniformBlockBinding: ['object', 'glUniformBlockBinding'], useProgram: ['object', 'glUseProgram'],
    uniform1f: ['object', 'glUniform1f', 'a null location is ignored'], uniform1i: ['object', 'glUniform1i', 'a null location is ignored'],
    uniform2f: ['object', 'glUniform2f', 'a null location is ignored'], uniform3f: ['object', 'glUniform3f', 'a null location is ignored'],
    uniform4f: ['object', 'glUniform4f', 'a null location is ignored'], uniform4ui: ['object', 'glUniform4ui', 'a null location is ignored'],

    bufferData: ['data', 'glBufferData', 'overloads: size, ArrayBuffer, view, view with srcOffset and length'],
    bufferSubData: ['data', 'glBufferSubData', 'srcOffset and length count elements of the view'],
    texImage2D: ['data', 'glTexImage2D', 'overloads for views and image sources; WebGL unpack parameters apply'],
    texSubImage2D: ['data', 'glTexSubImage2D', 'overloads for views and image sources; image sources are converted to the requested format'],
    texImage3D: ['data', 'glTexImage3D'], readPixels: ['data', 'glReadPixels', 'writes into a view'],
    uniformMatrix2fv: ['data', 'glUniformMatrix2fv', 'Float32Array or JS array'], uniformMatrix3fv: ['data', 'glUniformMatrix3fv', 'Float32Array or JS array'],
    uniformMatrix4fv: ['data', 'glUniformMatrix4fv', 'Float32Array or JS array'],
    getBufferSubData: ['data', 'glMapBufferRange + copy', 'GLES has no glGetBufferSubData'],

    clearDepth: ['convert', 'glClearDepthf'], depthRange: ['convert', 'glDepthRangef'],
    bindFramebuffer: ['convert', 'glBindFramebuffer', 'null means the canvas drawing buffer, which is an FBO of the runtime'],
    drawBuffers: ['convert', 'glDrawBuffers', 'JS array; BACK must become COLOR_ATTACHMENT0 for the drawing buffer'],
    pixelStorei: ['convert', 'glPixelStorei', 'UNPACK_FLIP_Y_WEBGL, UNPACK_PREMULTIPLY_ALPHA_WEBGL and UNPACK_COLORSPACE_CONVERSION_WEBGL are emulated at upload'],
    shaderSource: ['convert', 'glShaderSource', 'GLSL ES 3.00 passes unchanged on a GLES 3 context'],
    getParameter: ['convert', 'glGetIntegerv, glGetFloatv, glGetString', 'result type depends on the name; binding queries return the JS wrapper'],
    getProgramParameter: ['convert', 'glGetProgramiv', 'boolean or number depending on the name'],
    getBufferParameter: ['convert', 'glGetBufferParameteriv'], getQueryParameter: ['convert', 'glGetQueryObjectuiv'],
    getSyncParameter: ['convert', 'glGetSynciv'], getProgramInfoLog: ['convert', 'glGetProgramInfoLog', 'returns a string'],
    getShaderInfoLog: ['convert', 'glGetShaderInfoLog', 'returns a string'],
    getExtension: ['runtime', '', 'returns an extension object when the native extension is present'],
    isContextLost: ['runtime', ''], loseContext: ['runtime', '', 'WEBGL_lose_context; called once from Map#remove'],
    drawingBufferWidth: ['runtime', ''], drawingBufferHeight: ['runtime', ''],
};
const webglOnlyConstants = {
    UNPACK_FLIP_Y_WEBGL: 'emulated at upload', UNPACK_PREMULTIPLY_ALPHA_WEBGL: 'emulated at upload',
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 'emulated at upload', BROWSER_DEFAULT_WEBGL: 'value of the above',
    CONTEXT_LOST_WEBGL: 'getError value', UNMASKED_RENDERER_WEBGL: 'glGetString(GL_RENDERER)', UNMASKED_VENDOR_WEBGL: 'glGetString(GL_VENDOR)',
};

const uses = new Map();
for (const line of csv('api-inventory.csv')) {
    const [category, api] = line.split(',');
    if (category !== 'WebGL 2') continue;
    const member = api.split('.').pop();
    uses.set(member, (uses.get(member) ?? 0) + 1);
}
const runtime = (file) => {
    const totals = new Map();
    for (const line of csv(file)) {
        const m = line.match(/^main,"?WebGL2RenderingContext\.([A-Za-z0-9_]+)/);
        if (!m) continue;
        const total = Number(line.split(',').pop());
        totals.set(m[1], (totals.get(m[1]) ?? 0) + total);
    }
    return totals;
};
const streets = runtime('runtime-trace-streets-v12.csv'), standard = runtime('runtime-trace-standard.csv');

const rows = [['member', 'kind', 'source_references', 'calls_streets', 'calls_standard', 'class', 'gles', 'note']];
const summary = {};
const missing = [];
for (const [member, count] of [...uses].sort()) {
    if (/^(WebGL|EXT_|OES_|KHR_|WEBGL_)/.test(member) && !table[member]) continue; // type names
    if (/^[A-Z0-9_]+$/.test(member)) {
        const note = webglOnlyConstants[member];
        rows.push([member, 'constant', count, '', '', note ? 'runtime' : 'direct', note ? '' : `GL_${member}`, note ?? '']);
        summary[note ? 'constant: WebGL only' : 'constant: same value in GLES'] = (summary[note ? 'constant: WebGL only' : 'constant: same value in GLES'] ?? 0) + 1;
        continue;
    }
    const entry = table[member];
    if (!entry) { missing.push(member); continue; }
    rows.push([member, 'method', count, streets.get(member) ?? 0, standard.get(member) ?? 0, entry[0], entry[1], (entry[2] ?? '').replaceAll(',', ';')]);
    summary[entry[0]] = (summary[entry[0]] ?? 0) + 1;
}
writeFileSync(resolve(data, 'webgl2-matrix.csv'), rows.map((r) => r.join(',')).join('\n') + '\n');
console.log(summary);
if (missing.length) console.log('unclassified:', missing.join(' '));
