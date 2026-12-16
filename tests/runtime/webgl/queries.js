// Queries (WebGL 2): the rules for beginning and ending them, and their
// results.  WebGL lets a result appear only after the task that ended the
// query has ended, and keeps the answer the same within one task.
'use strict';

const canvas = document.createElement('canvas');
canvas.width = 16;
canvas.height = 16;
const gl = canvas.getContext('webgl2');

const expectError = (code, message) => {
    assertEqual(gl.getError(), code, message);
    assertEqual(gl.getError(), gl.NO_ERROR, `${message}: the error is reported once`);
};
const throwsTypeError = (fn, message) => {
    let thrown = null;
    try { fn(); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, `${message}: a TypeError is expected, got ${thrown}`);
};
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));
// Waits, task after task, for the result of `query`.
const resultOf = async query => {
    for (let task = 0; task < 500; ++task) {
        await nextTask();
        if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE))
            return gl.getQueryParameter(query, gl.QUERY_RESULT);
    }
    throw new Error('the result never became available');
};

test('beginQuery and endQuery', () => {
    const query = gl.createQuery(), other = gl.createQuery();
    assert(query instanceof WebGLQuery, 'a WebGLQuery');
    gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE);
    expectError(gl.INVALID_OPERATION, 'a query that was never begun has no result');
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, query);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(gl.isQuery(query), true);
    assertEqual(gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY), query);
    assertEqual(gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY), null, 'of the other occlusion target');
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, other);
    expectError(gl.INVALID_OPERATION, 'a second query of the same target');
    gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, other);
    expectError(gl.INVALID_OPERATION, 'the two occlusion targets are one');
    gl.getQueryParameter(query, gl.QUERY_RESULT);
    expectError(gl.INVALID_OPERATION, 'an active query has no result');
    gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
    expectError(gl.INVALID_OPERATION, 'ending the other occlusion target');
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    assertEqual(gl.getError(), gl.NO_ERROR);
    assertEqual(gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY), null, 'none active after endQuery');
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    expectError(gl.INVALID_OPERATION, 'ending twice');
    gl.beginQuery(gl.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN, query);
    expectError(gl.INVALID_OPERATION, 'a query keeps the target of its first use');

    gl.beginQuery(gl.TEXTURE_2D, other);
    expectError(gl.INVALID_ENUM, 'not a query target');
    gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.QUERY_RESULT);
    expectError(gl.INVALID_ENUM, 'getQuery takes CURRENT_QUERY only');
    gl.getQueryParameter(query, gl.CURRENT_QUERY);
    expectError(gl.INVALID_ENUM, 'getQueryParameter takes the two results only');
    throwsTypeError(() => gl.beginQuery(gl.ANY_SAMPLES_PASSED, null), 'null');

    // Deleting an active query ends it: its target is free again.
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, other);
    gl.deleteQuery(other);
    assertEqual(gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY), null, 'deleting ends it');
    assertEqual(gl.isQuery(other), false);
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, query);
    assertEqual(gl.getError(), gl.NO_ERROR, 'the target is free again');
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, other);
    expectError(gl.INVALID_OPERATION, 'a deleted query');
    gl.deleteQuery(query);
});

test('occlusion results appear in a later task', async () => {
    const program = gl.createProgram();
    const shader = (type, source) => { const s = gl.createShader(type); gl.shaderSource(s, source); gl.compileShader(s); gl.attachShader(program, s); };
    shader(gl.VERTEX_SHADER, '#version 300 es\nlayout(location = 0) in vec2 p;\nvoid main() { gl_Position = vec4(p, 0.0, 1.0); }');
    shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(1.0); }');
    gl.linkProgram(program);
    gl.useProgram(program);
    const vertexArray = gl.createVertexArray();
    gl.bindVertexArray(vertexArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const drawn = gl.createQuery(), hidden = gl.createQuery();
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, drawn);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    // Every sample fails the scissor test: none passes.
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, 0, 0);
    gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, hidden);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE);
    gl.disable(gl.SCISSOR_TEST);
    gl.finish();
    assertEqual(gl.getQueryParameter(drawn, gl.QUERY_RESULT_AVAILABLE), false, 'not in the task that ended it, even after finish()');
    assertEqual(gl.getQueryParameter(drawn, gl.QUERY_RESULT), 0, 'and its result reads 0 until then');
    await Promise.resolve();
    assertEqual(gl.getQueryParameter(drawn, gl.QUERY_RESULT_AVAILABLE), false, 'a microtask is the same task');

    assertEqual(await resultOf(drawn), 1, 'samples passed');
    assertEqual(gl.getQueryParameter(drawn, gl.QUERY_RESULT_AVAILABLE), true, 'it stays available');
    assertEqual(await resultOf(hidden), 0, 'no sample passed');
    assertEqual(gl.getError(), gl.NO_ERROR);

    // A query begun again has no result until that use has ended.
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, drawn);
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    assertEqual(gl.getQueryParameter(drawn, gl.QUERY_RESULT_AVAILABLE), false, 'the new use is pending');
    assertEqual(await resultOf(drawn), 0, 'nothing was drawn in the new use');
    gl.deleteQuery(drawn);
    gl.deleteQuery(hidden);
    gl.bindVertexArray(null);
    gl.useProgram(null);
});

test('fences are signaled in a later task', async () => {
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.finish();
    assertEqual(gl.getSyncParameter(sync, gl.SYNC_STATUS), gl.UNSIGNALED, 'not in the same task');
    assertEqual(gl.clientWaitSync(sync, 0, 0), gl.TIMEOUT_EXPIRED, 'clientWaitSync agrees');
    assertEqual(gl.getSyncParameter(sync, gl.OBJECT_TYPE), gl.SYNC_FENCE, 'the other parameters are there at once');
    let status = gl.UNSIGNALED;
    for (let task = 0; task < 500 && status !== gl.SIGNALED; ++task) {
        await nextTask();
        status = gl.getSyncParameter(sync, gl.SYNC_STATUS);
    }
    assertEqual(status, gl.SIGNALED);
    assertEqual(gl.clientWaitSync(sync, 0, 0), gl.ALREADY_SIGNALED);
    gl.deleteSync(sync);
    assertEqual(gl.getError(), gl.NO_ERROR);
});
