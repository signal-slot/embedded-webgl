'use strict';
// ES modules over HTTP (tests/runtime/http/run.mjs serves files/modules).
const base = __runner.args;

test('a module from a server, with what it imports beside it', async () => {
    const entry = await import(`${base}/modules/entry.js`);
    assertEqual([entry.answer, entry.where], [42, `${base}/modules/entry.js`]);
});

test('a module that is not there rejects with the status', async () => {
    let message = '';
    try { await import(`${base}/modules/not-there.js`); } catch (error) { message = error.message; }
    assert(message.includes('404'), message);
});

test('a module from the network cannot import a file of this machine', async () => {
    let message = '';
    try { await import(`${base}/modules/wants-file.js`); } catch (error) { message = error.message; }
    assert(message.includes('cannot import'), message);
});

test('a module worker from a server', async () => {
    const worker = new Worker(`${base}/modules/worker.js`, {type: 'module'});
    const data = await new Promise((resolve, reject) => {
        worker.onmessage = (event) => resolve(event.data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage(21);
    });
    assertEqual(data, 42);
    worker.terminate();
});

test('a worker from a file is refused where no module came from a file', async () => {
    const worker = new Worker('file:///tmp/a-file-of-this-machine.js', {type: 'module'});
    const event = await new Promise((resolve) => { worker.onerror = (e) => { e.preventDefault(); resolve(e); }; });
    assert(event.message.includes('Failed to load worker script'), event.message);
    worker.terminate();
});
