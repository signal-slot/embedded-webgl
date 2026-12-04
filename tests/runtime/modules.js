'use strict';
// ES modules: files beside this script, loaded with import().  A classic
// script that the runner was given by its path imports relative to that path.

const rejects = async (promise, name, message) => {
    try { await promise; } catch (error) {
        assert(error instanceof Error && (!name || error.name === name), `${message}: ${error.name}: ${error.message}`);
        return error;
    }
    throw new Error(`${message}: did not reject`);
};

test('import() gives the namespace: named exports, the default, bindings that change', async () => {
    const shapes = await import('./modules/shapes.js');
    assertEqual([shapes.four, shapes.default.name, shapes.count], [4, 'shapes', 0]);
    assertEqual([shapes.bump(), shapes.count], [1, 1]);
    assert(Object.prototype.toString.call(shapes) === '[object Module]', 'a module namespace object');
    let threw = false;
    try { (function () { 'use strict'; shapes.count = 5; })(); } catch (error) { threw = error instanceof TypeError; }
    assert(threw && shapes.count === 1, 'an export cannot be assigned from outside');
});

test('import.meta.url is the address of the module', async () => {
    const {address} = await import('./modules/shapes.js');
    assert(address.startsWith('file:///') && address.endsWith('/tests/runtime/modules/shapes.js'), address);
});

test('a module runs once, however often and however it is asked for', async () => {
    const {address} = await import('./modules/shapes.js');
    const again = await Promise.all([import('./modules/shapes.js'), import(address), import('./modules/../modules/shapes.js')]);
    const first = await import('./modules/shapes.js');
    assert(again.every((ns) => ns === first), 'the same namespace object');
    assertEqual(globalThis.shapesEvaluated, 1);
});

test('modules that import each other', async () => {
    const {both} = await import('./modules/cycle-a.js');
    assertEqual(both(), 'ab');
});

test('top-level await, and import() inside a module, relative to that module', async () => {
    const numbers = await import('./modules/numbers.js');
    const late = await numbers.later();
    assertEqual(late.value, 'late');
});

test('what cannot be loaded rejects, with the reason', async () => {
    await rejects(import('./modules/not-there.js'), null, 'a file that does not exist');
    await rejects(import('./modules/imports-missing.js'), null, 'a module that imports a file that does not exist');
    await rejects(import('./modules/syntax-error.js'), null, 'a syntax error');
    await rejects(import('./modules/no-such-export.js'), 'SyntaxError', 'an export that the other module does not have');
    const bare = await rejects(import('./modules/bare.js'), 'TypeError', 'a bare specifier');
    assert(bare.message.includes('some-package'), bare.message);
    const first = await rejects(import('./modules/throws.js'), 'RangeError', 'a module that throws');
    const second = await rejects(import('./modules/throws.js'), 'RangeError', 'the same module again');
    assert(first === second, 'the same error both times');
    // What failed does not stand in the way of the rest.
    assertEqual((await import('./modules/numbers.js')).double(4), 8);
});

test('a module worker from a file: imports, and the messages posted before it ran', async () => {
    const {address} = await import('./modules/shapes.js');
    const worker = new Worker(new URL('worker.js', address), {type: 'module'});
    const answers = [];
    const done = new Promise((resolve, reject) => {
        worker.onmessage = (event) => { answers.push(event.data); if (answers.length === 2) resolve(); };
        worker.onerror = (event) => reject(new Error(event.message));
    });
    worker.postMessage(1);
    worker.postMessage(21);
    await done;
    assertEqual(answers, [{answer: 2, value: 'late', name: 'worker.js', isWorker: true}, {answer: 42, value: 'late', name: 'worker.js', isWorker: true}]);
    worker.terminate();
});

test('a module worker from a blob: its own statements, and an import by address', async () => {
    const {address} = await import('./modules/shapes.js');
    const source = `import {double} from ${JSON.stringify(new URL('numbers.js', address).href)};\n`
        + 'const answer = double(8);\nexport {answer};\nself.onmessage = () => postMessage([answer, typeof this]);\n';
    const url = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
    const worker = new Worker(url, {type: 'module'});
    URL.revokeObjectURL(url); // as libraries do: the worker has its script by now
    const data = await new Promise((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage(0);
    });
    assertEqual(data, [16, 'undefined']);
    worker.terminate();
});

test('a module worker whose script fails reports an error', async () => {
    const {address} = await import('./modules/shapes.js');
    const worker = new Worker(new URL('throws.js', address), {type: 'module'});
    const event = await new Promise((resolve) => { worker.onerror = (e) => { e.preventDefault(); resolve(e); }; });
    assert(event.message.includes('thrown while the module ran'), event.message);
    worker.terminate();
});
