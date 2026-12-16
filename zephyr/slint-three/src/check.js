// A page for the pixel check of slint-three (-DSLINT_THREE_SCENE=.../check.js
// with CONFIG_SLINT_THREE_PIXEL_CHECK=y): every frame fills the whole page
// with one colour, drawn as a triangle and not cleared, so that it is the
// GPU that writes it.  The colour tells the frame:
//
//   red = 40 + frame % 200, green = 255 - red, blue = 128
//
// src/main.cpp reads back what Slint drew of the page.  A window in which
// the page has two such colours shows that Slint read the page's texture
// while the GPU still wrote it; see pixelCheck there.
'use strict';
(function () {
    const canvas = document.createElement('canvas');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    document.body.appendChild(canvas);
    const gl = canvas.getContext('webgl2', {alpha: false, antialias: false, depth: false});

    const shader = (type, source) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, source);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
            throw new Error(gl.getShaderInfoLog(s));
        return s;
    };
    const program = gl.createProgram();
    // One triangle that covers the viewport.
    gl.attachShader(program, shader(gl.VERTEX_SHADER, `#version 300 es
        void main() {
            vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
            gl_Position = vec4(p, 0.0, 1.0);
        }`));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, `#version 300 es
        precision mediump float;
        uniform vec3 colour;
        out vec4 result;
        void main() { result = vec4(colour, 1.0); }`));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
        throw new Error(gl.getProgramInfoLog(program));
    const colour = gl.getUniformLocation(program, 'colour');
    gl.useProgram(program);
    gl.bindVertexArray(gl.createVertexArray());
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    let frame = 0;
    const draw = () => {
        const red = 40 + frame % 200;
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform3f(colour, red / 255, (255 - red) / 255, 128 / 255);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ++frame;
        requestAnimationFrame(draw);
    };
    console.log(`check: ${canvas.width}x${canvas.height}, one colour a frame`);
    requestAnimationFrame(draw);
})();
