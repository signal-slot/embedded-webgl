// A diagnostic for the cost of drawing lines on a GPU: changes the line
// shaders of Mapbox GL JS as the page compiles them, and counts the draws.
// Load it before mapbox-gl.js, with tools/perf/drive.js as the page:
//
//   DIAG_LINE=flat mbgl-run --window 1080x1080 --wait --arg '' --arg "$(cat examples/quick/DemoStyle.js)" \
//       tools/perf/line-diag.js mapbox-gl.js tools/perf/drive.js
//
// DIAG_LINE:
//   none      nothing changed (the wrappers alone, for comparing)
//   skip      no fragments: the vertices of the lines leave the screen
//   flat      one colour for every fragment, blended as before
//   opaque    one opaque colour, drawn without blending
//   noblend   the shader as it is, drawn without blending
//   nodiscard the shader without its `discard`
//   nodash, noborder, neither   the branches for dashes and for borders
//             compiled out (u_has_dash, u_has_border as constants)
// Compare the time of the GPU's jobs between the modes (on a Raspberry Pi,
// tools/perf/v3d-jobs.py).  The pictures of the changed modes are wrong on
// purpose.  Prints `result diag ...` when drive.js ends.  docs/rpi4.md, 11.4.
'use strict';
(function () {
    const mode = __runner.env('DIAG_LINE') || 'none';
    const P = WebGL2RenderingContext.prototype;
    const kind = new WeakMap(), lineProgram = new WeakSet();
    let current = null, blend = false, changed = 0;
    const stats = {draws: 0, lineDraws: 0, lineIndices: 0, indices: 0, frames: 0};
    const shaderSource = P.shaderSource, attachShader = P.attachShader, useProgram = P.useProgram;
    const enable = P.enable, disable = P.disable, drawElements = P.drawElements, createShader = P.createShader;
    P.createShader = function (type) { const s = createShader.call(this, type); if (s) kind.set(s, {type}); return s; };
    P.shaderSource = function (shader, source) {
        const line = /\bv_gamma_scale\b/.test(source) && /\bv_width2/.test(source);
        const info = kind.get(shader);
        if (info) info.line = line;
        if (line && mode !== 'none') {
            const fragment = info && info.type === this.FRAGMENT_SHADER;
            if (fragment && (mode === 'flat' || mode === 'opaque')) {
                const out = /out\s+(?:highp\s+|mediump\s+|lowp\s+)?vec4\s+(\w+)\s*;/.exec(source);
                if (out) {
                    source = source.replace(/void\s+main\s*\(\s*\)/, 'void diag_main()') + `\nvoid main() { ${out[1]} = ${mode === 'opaque' ? 'vec4(0.3, 0.3, 0.3, 1.0)' : 'vec4(0.18, 0.18, 0.18, 0.6)'}; }\n`;
                    changed++;
                } else console.log('result diag no output variable found');
            } else if (fragment && mode === 'nodiscard') {
                const before = source;
                source = source.replace(/\bdiscard\s*;/g, ';');
                if (source !== before) changed++;
            } else if (fragment && (mode === 'nodash' || mode === 'noborder' || mode === 'neither')) {
                const before = source;
                if (mode !== 'noborder') source = source.replace(/uniform\s+bool\s+u_has_dash\s*;/, 'const bool u_has_dash = false;');
                if (mode !== 'nodash') source = source.replace(/uniform\s+bool\s+u_has_border\s*;/, 'const bool u_has_border = false;');
                if (source !== before) changed++;
            } else if (!fragment && mode === 'skip') {
                source = source.replace(/void\s+main\s*\(\s*\)/, 'void diag_main()') + '\nvoid main() { diag_main(); gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }\n';
                changed++;
            }
        }
        return shaderSource.call(this, shader, source);
    };
    P.attachShader = function (program, shader) {
        const info = kind.get(shader);
        if (info && info.line) lineProgram.add(program);
        return attachShader.call(this, program, shader);
    };
    P.useProgram = function (program) { current = program; return useProgram.call(this, program); };
    P.enable = function (cap) { if (cap === this.BLEND) blend = true; return enable.call(this, cap); };
    P.disable = function (cap) { if (cap === this.BLEND) blend = false; return disable.call(this, cap); };
    P.drawElements = function (m, count, type, offset) {
        stats.draws++; stats.indices += count;
        const line = current && lineProgram.has(current);
        if (line) { stats.lineDraws++; stats.lineIndices += count; }
        if (line && blend && (mode === 'noblend' || mode === 'opaque')) {
            disable.call(this, this.BLEND);
            drawElements.call(this, m, count, type, offset);
            enable.call(this, this.BLEND);
            return;
        }
        return drawElements.call(this, m, count, type, offset);
    };
    let reported = false;
    globalThis.__lineDiag = () => {
        if (reported) return; reported = true;
        console.log(`result diag mode ${mode}, shaders changed ${changed}, draws ${stats.draws}, line draws ${stats.lineDraws}, line triangles ${Math.round(stats.lineIndices / 3)}, all triangles ${Math.round(stats.indices / 3)}`);
    };
})();
