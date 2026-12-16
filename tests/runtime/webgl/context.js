// WebGL 2 on a real OpenGL ES context: what is drawn is read back and compared.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 64;
canvas.height = 32;
const gl = canvas.getContext('webgl2', {antialias: false, alpha: true, stencil: true, depth: true});

const pixel = (x, y) => { const p = new Uint8Array(4); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p); return Array.from(p); };
const near = (actual, expected, message) => {
    assert(actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= 2), `${message || ''}: expected ${expected}, got ${actual}`);
};
const noError = (message) => assertEqual(gl.getError(), gl.NO_ERROR, message || 'getError');
const program = (vertex, fragment) => {
    const p = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        assert(gl.getShaderParameter(shader, gl.COMPILE_STATUS) === true, gl.getShaderInfoLog(shader));
        gl.attachShader(p, shader);
        gl.deleteShader(shader);
    }
    gl.linkProgram(p);
    assert(gl.getProgramParameter(p, gl.LINK_STATUS) === true, gl.getProgramInfoLog(p));
    return p;
};
const VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;
const FS_COLOR = `#version 300 es
precision mediump float;
uniform vec4 u_color;
out vec4 color;
void main() { color = u_color; }`;
// Two triangles that cover the viewport.
const quad = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
const quadBuffer = () => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW); return b; };

test('getContext gives a WebGL2RenderingContext with the canvas as its drawing buffer', () => {
    assert(gl instanceof WebGL2RenderingContext, 'instance');
    assert(canvas.getContext('webgl2') === gl, 'the same context again');
    assert(canvas.getContext('2d') === null, 'no other context for the canvas');
    assert(gl.canvas === canvas, 'canvas');
    assertEqual([gl.drawingBufferWidth, gl.drawingBufferHeight], [64, 32]);
    assertEqual(Array.from(gl.getParameter(gl.VIEWPORT)), [0, 0, 64, 32]);
    assert(gl.getParameter(gl.VERSION).startsWith('WebGL 2.0'), gl.getParameter(gl.VERSION));
    assert(gl.getParameter(gl.SHADING_LANGUAGE_VERSION).startsWith('WebGL GLSL ES 3.00'), 'GLSL');
    assert(gl.getParameter(gl.MAX_TEXTURE_SIZE) >= 2048, 'MAX_TEXTURE_SIZE');
    const attributes = gl.getContextAttributes();
    assertEqual([attributes.alpha, attributes.depth, attributes.stencil, attributes.antialias, attributes.premultipliedAlpha], [true, true, true, false, true]);
    assertEqual(gl.isContextLost(), false);
    assertEqual(gl.TEXTURE_2D, 0x0DE1, 'constants on the context');
    noError();
});

test('a second canvas gets no context while the first has one', () => {
    assert(document.createElement('canvas').getContext('webgl2') === null, 'second context');
    assert(document.createElement('canvas').getContext('webgl') === null, 'WebGL 1 is not offered');
});

test('the drawing buffer starts transparent and clear() fills it', () => {
    assertEqual(pixel(0, 0), [0, 0, 0, 0]);
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    assertEqual(pixel(63, 31), [255, 0, 0, 255]);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 32, 32);
    gl.clearColor(0, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
    assertEqual([pixel(0, 0), pixel(40, 0)], [[0, 0, 255, 255], [255, 0, 0, 255]]);
    noError();
});

test('WebGL objects are instances of their classes and cannot be constructed', () => {
    const buffer = gl.createBuffer(), texture = gl.createTexture();
    assert(buffer instanceof WebGLBuffer && texture instanceof WebGLTexture && !(buffer instanceof WebGLTexture), 'instanceof');
    assert(gl.createVertexArray() instanceof WebGLVertexArrayObject && gl.createFramebuffer() instanceof WebGLFramebuffer, 'more classes');
    let threw = false;
    try { new WebGLBuffer(); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'Illegal constructor');
    threw = false;
    try { gl.bindBuffer(gl.ARRAY_BUFFER, texture); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'a texture is not a buffer');
    threw = false;
    try { gl.clear.call({}, 0); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'Illegal invocation');
    noError();
});

test('a program draws with attributes and uniforms', () => {
    const p = program(VS, FS_COLOR);
    gl.useProgram(p);
    const buffer = quadBuffer();
    const location = gl.getAttribLocation(p, 'a_pos');
    assert(location >= 0, 'attribute location');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    const color = gl.getUniformLocation(p, 'u_color');
    assert(color instanceof WebGLUniformLocation, 'uniform location');
    assert(gl.getUniformLocation(p, 'u_missing') === null, 'null for a uniform the program does not have');
    gl.uniform4f(color, 0, 1, 0, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(pixel(10, 10), [0, 255, 0, 255]);
    gl.uniform4fv(color, new Float32Array([1, 1, 0, 1]));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(pixel(10, 10), [255, 255, 0, 255]);
    gl.uniform4fv(color, [0, 1, 1, 1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    assertEqual(pixel(10, 10), [0, 255, 255, 255], 'a plain array as the value');
    gl.uniform4f(null, 1, 1, 1, 1); // ignored
    noError();
    gl.disableVertexAttribArray(location);
    gl.deleteBuffer(buffer);
});

test('indexed drawing with a vertex array and a uniform block', () => {
    const p = program(VS, `#version 300 es
precision mediump float;
layout(std140) uniform Colors { vec4 u_a; vec4 u_b; };
out vec4 color;
void main() { color = u_a + u_b; }`);
    gl.useProgram(p);
    const block = gl.getUniformBlockIndex(p, 'Colors');
    assert(block !== gl.INVALID_INDEX, 'block index');
    gl.uniformBlockBinding(p, block, 3);
    const ubo = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
    gl.bufferData(gl.UNIFORM_BUFFER, new Float32Array([0.5, 0, 0, 1, 0, 0.25, 0, 0]), gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 3, ubo);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vertices = quadBuffer();
    gl.enableVertexAttribArray(0);
    gl.bindAttribLocation(p, 0, 'a_pos');
    gl.vertexAttribPointer(gl.getAttribLocation(p, 'a_pos'), 2, gl.FLOAT, false, 8, 0);
    const indices = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 2, 1, 3]), gl.STATIC_DRAW);
    assert(gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING) === indices && gl.getParameter(gl.VERTEX_ARRAY_BINDING) === vao, 'bindings');
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    near(pixel(60, 30), [128, 64, 0, 255]);
    noError();
    gl.bindVertexArray(null);
    assert(gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING) === null, 'the index buffer belongs to the vertex array');
    gl.deleteVertexArray(vao);
    gl.deleteBuffer(vertices); gl.deleteBuffer(indices); gl.deleteBuffer(ubo);
});

// Draws `texture` over the whole drawing buffer.
const FS_TEXTURE = `#version 300 es
precision mediump float;
uniform sampler2D u_image;
in vec2 v_uv;
out vec4 color;
void main() { color = texture(u_image, v_uv); }`;
const drawTexture = (p) => {
    gl.useProgram(p);
    const buffer = quadBuffer();
    const location = gl.getAttribLocation(p, 'a_pos');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    gl.uniform1i(gl.getUniformLocation(p, 'u_image'), 0);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disableVertexAttribArray(location);
    gl.deleteBuffer(buffer);
};
const texture2x2 = () => {
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 2, 2);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return texture;
};
// First row red and green, second row blue and half-transparent white.
const fourPixels = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 128];

test('textures from arrays: row order, flip and premultiplication', () => {
    const p = program(VS, FS_TEXTURE);
    const texture = texture2x2();
    assert(gl.getParameter(gl.TEXTURE_BINDING_2D) === texture, 'TEXTURE_BINDING_2D is the object that was bound');
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(fourPixels));
    drawTexture(p);
    // The first row of the array is the bottom row of the texture.
    assertEqual([pixel(5, 5), pixel(60, 5), pixel(5, 28), pixel(60, 28)], [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 255, 128]]);

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    assertEqual([gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL), gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL)], [true, true]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(fourPixels));
    drawTexture(p);
    assertEqual([pixel(5, 28), pixel(60, 28), pixel(5, 5), pixel(60, 5)], [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [128, 128, 128, 128]]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    noError();
    gl.deleteTexture(texture);
    assert(gl.getParameter(gl.TEXTURE_BINDING_2D) === null, 'deleting unbinds');
});

test('textures from ImageData: the top row of the image is the first row, and channels are dropped on request', () => {
    const p = program(VS, FS_TEXTURE);
    const texture = texture2x2();
    const image = new ImageData(new Uint8ClampedArray(fourPixels), 2, 2);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    drawTexture(p);
    assertEqual([pixel(5, 5), pixel(60, 28)], [[255, 0, 0, 255], [255, 255, 255, 128]]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    drawTexture(p);
    assertEqual([pixel(5, 28), pixel(60, 5)], [[255, 0, 0, 255], [128, 128, 128, 128]]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.deleteTexture(texture);

    // An RGBA image into a one-channel texture: the red channel is kept.
    const red = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, red);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, 2, 2);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RED, gl.UNSIGNED_BYTE, image);
    drawTexture(p);
    assertEqual([pixel(5, 5), pixel(60, 5)], [[255, 0, 0, 255], [0, 0, 0, 255]]);
    noError();
    gl.deleteTexture(red);
});

test('textures from an ImageBitmap, a 2D canvas and an Image', async () => {
    const p = program(VS, FS_TEXTURE);
    const texture = texture2x2();
    const image = new ImageData(new Uint8ClampedArray(fourPixels), 2, 2);
    // An ImageBitmap is uploaded as createImageBitmap() made it: premultiplied
    // unless premultiplyAlpha is "none".  The unpack parameters do not apply to it.
    const bitmap = await createImageBitmap(image, {premultiplyAlpha: 'none'});
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    drawTexture(p);
    assertEqual([pixel(5, 5), pixel(60, 28)], [[255, 0, 0, 255], [255, 255, 255, 128]], 'bitmap, as it is');
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, await createImageBitmap(image));
    drawTexture(p);
    assertEqual(pixel(60, 28), [128, 128, 128, 128], 'bitmap, premultiplied by default');
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

    // A canvas holds premultiplied pixels; they are uploaded as they are.
    const canvas = new OffscreenCanvas(2, 2), ctx = canvas.getContext('2d');
    ctx.putImageData(image, 0, 0);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    drawTexture(p);
    assertEqual([pixel(5, 5), pixel(60, 28)], [[255, 0, 0, 255], [128, 128, 128, 128]], 'canvas');
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    drawTexture(p);
    const straight = pixel(60, 28);
    assert(straight[3] === 128 && straight[0] >= 254, `canvas, un-premultiplied on upload: ${straight}`);
    gl.deleteTexture(texture);

    // An <img>, 4 x 2, as a whole texture.
    const element = new Image();
    await new Promise((resolve, reject) => { element.onload = resolve; element.onerror = reject; element.src = `data:image/png;base64,${testImages.png}`; });
    const whole = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, whole);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, element);
    drawTexture(p);
    assertEqual([pixel(2, 2), pixel(62, 30)], [[255, 0, 0, 255], [10, 20, 30, 255]], 'image element');
    let threw = false;
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, new Image()); } catch { threw = true; }
    assert(threw, 'an image that has not loaded');
    noError();
    gl.deleteTexture(whole);
});

test('rendering into a texture through a framebuffer object', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 8);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    assert(gl.getParameter(gl.FRAMEBUFFER_BINDING) === framebuffer, 'FRAMEBUFFER_BINDING');
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    assertEqual(pixel(4, 4), [0, 255, 0, 255]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    assert(gl.getParameter(gl.FRAMEBUFFER_BINDING) === null, 'null is the drawing buffer');
    gl.clearColor(0, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    assertEqual(pixel(4, 4), [0, 0, 255, 255], 'the drawing buffer is a different one');
    // Deleting the bound framebuffer falls back to the drawing buffer.
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.deleteFramebuffer(framebuffer);
    assertEqual(pixel(4, 4), [0, 0, 255, 255]);
    gl.deleteTexture(texture);
    noError();
});

// WebGL 2 keeps DEPTH_STENCIL, the format of WebGL 1 that has no size, for
// renderbuffers; OpenGL ES 3 has only the sized ones.  Mapbox GL JS asks for
// it where it draws the map onto terrain.
test('a renderbuffer of the format DEPTH_STENCIL completes a framebuffer', () => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 8);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const renderbuffer = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, renderbuffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, 8, 8);
    noError();
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, renderbuffer);
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    assertEqual([gl.getParameter(gl.DEPTH_BITS), gl.getParameter(gl.STENCIL_BITS)], [24, 8]);
    gl.clearColor(0, 0, 1, 1);
    gl.clearStencil(5);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    noError();
    assertEqual(pixel(4, 4), [0, 0, 255, 255]);
    // The same for the multisampled kind, and what is no renderbuffer format is still refused.
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 0, gl.DEPTH_STENCIL, 8, 8);
    noError();
    assertEqual(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA, 8, 8);
    assertEqual(gl.getError(), gl.INVALID_ENUM, 'RGBA without a size');
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, -1, 8);
    assertEqual(gl.getError(), gl.INVALID_VALUE, 'a negative size');
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, 8, 8);
    noError();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteRenderbuffer(renderbuffer);
    gl.deleteTexture(texture);
});

test('extensions are objects with constants, the same each time', () => {
    const supported = gl.getSupportedExtensions();
    assert(supported.includes('WEBGL_lose_context') && supported.includes('WEBGL_debug_renderer_info'), supported.join());
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    assert(info && gl.getExtension('WEBGL_debug_renderer_info') === info, 'same object');
    const renderer = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    assert(typeof renderer === 'string' && renderer.length > 0, 'renderer');
    assert(gl.getExtension('NO_such_extension') === null, 'unknown extension');
    const anisotropic = gl.getExtension('EXT_texture_filter_anisotropic');
    if (anisotropic) assert(gl.getParameter(anisotropic.MAX_TEXTURE_MAX_ANISOTROPY_EXT) >= 1, 'anisotropy');
    noError();
});

test('pixel pack buffers: readPixels into a buffer, read back with getBufferSubData', async () => {
    gl.clearColor(1, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 4, gl.STREAM_READ);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    assert(sync instanceof WebGLSync, 'sync');
    gl.finish();
    // Signaled only after this task has ended (WebGL 2, sync objects).
    assertEqual(gl.getSyncParameter(sync, gl.SYNC_STATUS), gl.UNSIGNALED, 'in the same task');
    await new Promise(resolve => setTimeout(resolve, 0));
    assertEqual(gl.getSyncParameter(sync, gl.SYNC_STATUS), gl.SIGNALED, 'in a later task');
    const out = new Uint8Array(4);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    assertEqual(Array.from(out), [255, 0, 255, 255]);
    gl.readPixels(0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    assertEqual(gl.getError(), gl.INVALID_OPERATION, 'two pixels do not fit in four bytes');
    gl.deleteSync(sync);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.deleteBuffer(buffer);
    noError();
});

test('resizing the canvas resizes and clears the drawing buffer', () => {
    gl.clearColor(1, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    canvas.width = 40;
    assertEqual([gl.drawingBufferWidth, gl.drawingBufferHeight], [40, 32]);
    assertEqual(pixel(1, 1), [0, 0, 0, 0]);
    assertEqual(Array.from(gl.getParameter(gl.VIEWPORT)), [0, 0, 64, 32], 'the viewport is the page\'s business');
    gl.clear(gl.COLOR_BUFFER_BIT);
    assertEqual(pixel(39, 31), [255, 255, 255, 255], 'the clear colour survives the resize');
    canvas.width = 64;
    noError();
});

test('a frame that draws is presented, and can be saved', async () => {
    const order = [];
    await new Promise((resolve) => requestAnimationFrame((time) => {
        order.push(typeof time);
        gl.clearColor(0.2, 0.4, 0.6, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        resolve();
    }));
    await sleep(0);
    assertEqual(order, ['number']);
    const path = __runner.args.split('\n')[0];
    if (path) assert(__runner.screenshot(path), 'screenshot');
});

test('a frame that was shown leaves a cleared drawing buffer: colour, depth and stencil', async () => {
    // A draw that throws fails the test; it must not leave the test waiting for ever.
    const frame = (draw) => new Promise((resolve, reject) => requestAnimationFrame(() => { try { draw(); resolve(); } catch (error) { reject(error); } }));
    // A frame that leaves colour, a depth and a stencil value behind.
    await frame(() => {
        gl.clearColor(1, 0, 0, 1);
        gl.clearDepth(0);
        gl.clearStencil(5);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    });
    await sleep(0);
    await sleep(0);
    // Reading comes first: it must see the cleared buffer too.
    assertEqual(pixel(3, 3), [0, 0, 0, 0], 'colour after the frame was shown');

    await frame(() => {
        gl.clearColor(0, 0, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    });
    await sleep(0);
    await sleep(0);
    // Drawing comes first, without a clear: the left half only, behind a depth
    // test that passes against a cleared depth (1) and not against the 0 of
    // the frame before, and a stencil test that wants the cleared 0.
    const p = program(VS, FS_COLOR);
    gl.useProgram(p);
    const buffer = quadBuffer();
    const location = gl.getAttribLocation(p, 'a_pos');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(gl.getUniformLocation(p, 'u_color'), 0, 1, 0, 1);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 32, 32);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.enable(gl.STENCIL_TEST);
    gl.stencilFunc(gl.EQUAL, 0, 0xff);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);
    assertEqual(pixel(3, 3), [0, 255, 0, 255], 'drawn where the scissor allows');
    assertEqual(pixel(60, 3), [0, 0, 0, 0], 'cleared where nothing was drawn, whatever the page\'s scissor');
    assertEqual(Array.from(gl.getParameter(gl.COLOR_CLEAR_VALUE)), [0, 0, 1, 1], 'the page\'s clear colour is kept');
    assertEqual(gl.getParameter(gl.STENCIL_CLEAR_VALUE), 5, 'and its clear stencil');
    gl.clearDepth(1);
    gl.clearStencil(0);
    gl.disableVertexAttribArray(location);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(p);
    noError();
});

test('bufferSubData changes a part of a buffer that was drawn from, and keeps the rest', () => {
    const p = program(VS, FS_COLOR);
    gl.useProgram(p);
    gl.uniform4f(gl.getUniformLocation(p, 'u_color'), 0, 1, 0, 1);
    for (const usage of [gl.DYNAMIC_DRAW, gl.STREAM_DRAW, gl.STATIC_DRAW]) {
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, quad, usage);
        const location = gl.getAttribLocation(p, 'a_pos');
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
        const draw = () => {
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };
        draw();
        assertEqual(pixel(60, 3), [0, 255, 0, 255], 'all of the viewport at first');
        // The first two vertices: what is left is the triangle at the top left.
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array([-1, -1, -1, -1]));
        draw();
        assertEqual(pixel(60, 3), [0, 0, 0, 0], 'the first part changed');
        assertEqual(pixel(3, 28), [0, 255, 0, 255], 'the rest is as it was');
        // The last vertex, through an offset into the buffer and into the array.
        gl.bufferSubData(gl.ARRAY_BUFFER, 24, new Float32Array([9, 9, -1, 1]), 2);
        draw();
        assertEqual(pixel(3, 28), [0, 0, 0, 0], 'the last part changed');
        const read = new Float32Array(8);
        gl.getBufferSubData(gl.ARRAY_BUFFER, 0, read);
        assertEqual(Array.from(read), [-1, -1, -1, -1, -1, 1, -1, 1], 'the contents');
        gl.disableVertexAttribArray(location);
        gl.deleteBuffer(buffer);
    }
    gl.deleteProgram(p);
    noError();
});

test('reading the canvas as an image leaves no error and no changed state', () => {
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    noError();
    assert(canvas.toDataURL().startsWith('data:image/png'), 'toDataURL');
    noError();
    // The row length and skip parameters are always zero (pixelStorei refuses other values).
    for (const name of ['PACK_ROW_LENGTH', 'PACK_SKIP_PIXELS', 'PACK_SKIP_ROWS', 'UNPACK_ROW_LENGTH', 'UNPACK_SKIP_ROWS',
        'UNPACK_SKIP_PIXELS', 'UNPACK_IMAGE_HEIGHT', 'UNPACK_SKIP_IMAGES']) {
        assertEqual(gl.getParameter(gl[name]), 0, name);
    }
    noError();
});

// A page may ask for the next frame first and do its work after (three.js
// does).  The work must not add to the time between the frames: the surface
// counts the interval from when the frame was asked for.
test('the time between frames does not grow by the work a page does after requestAnimationFrame()', async () => {
    const period = (askFirst) => new Promise((resolve) => {
        const times = [];
        let last = performance.now();
        const frame = () => {
            const now = performance.now();
            times.push(now - last);
            last = now;
            const done = times.length === 40;
            if (askFirst && !done) requestAnimationFrame(frame);
            while (performance.now() - now < 8) { /* the work of the page */ }
            if (done) {
                times.splice(0, 10);
                resolve(times.sort((a, b) => a - b)[15]);
            } else if (!askFirst) {
                requestAnimationFrame(frame);
            }
        };
        requestAnimationFrame(frame);
    });
    const [after, first] = [await period(false), await period(true)];
    assert(first - after < 4, `asked after the work: ${after.toFixed(1)} ms between frames; asked first: ${first.toFixed(1)} ms`);
});
