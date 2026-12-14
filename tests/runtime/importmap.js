'use strict';
// The import map (tests/runtime/importmap/map.json, given with --import-map):
// bare module names, prefixes, scopes, and what it must refuse.

const rejects = async (promise, message) => {
    try { await promise; } catch (error) {
        assert(error instanceof TypeError, `${message}: ${error.name}: ${error.message}`);
        return error;
    }
    throw new Error(`${message}: did not reject`);
};

test('a bare name, in import() and in an import statement', async () => {
    const shapes = await import('shapes');
    assertEqual(shapes.name, 'shapes');
    assert(shapes.address.endsWith('/tests/runtime/importmap/pkg/shapes.js'), shapes.address);
    // pkg/lib/area.js imports 'shapes' itself.
    const area = await import('shapes/area.js');
    assertEqual([area.area(3, 4), area.from], [12, 'shapes']);
});

test('the mapped module is the same module as by its address', async () => {
    const byName = await import('shapes'), byAddress = await import('./importmap/pkg/shapes.js');
    assert(byName === byAddress, 'one namespace object');
});

test('an address can be mapped too', async () => {
    const moved = await import('./importmap/pkg/moved.js');
    assert(moved === await import('shapes'), 'the address in the map leads to the other module');
});

test('a scope gives the modules below it their own answer', async () => {
    assertEqual((await import('./importmap/scoped/user.js')).which, 'scoped');
    assertEqual((await import('./importmap/pkg/user.js')).which, 'top');
});

test('what the map does not resolve is refused', async () => {
    const unknown = await rejects(import('no-such-package'), 'a name the map does not have');
    assert(unknown.message.includes('no-such-package'), unknown.message);
    await rejects(import('blocked'), 'a name whose address is null');
    await rejects(import('no-slash/area.js'), 'a prefix whose address does not end with a slash');
    await rejects(import('shapes/../../modules/shapes.js'), 'a path that leaves the address of its prefix');
    // The prefix "shapes/" does not make "shapesX" known.
    await rejects(import('shapesX'), 'a name that only begins like a key');
});

test('a worker has no import map', async () => {
    const worker = new Worker(URL.createObjectURL(new Blob([
        "import('shapes').then(() => postMessage('resolved'), (error) => postMessage(error.name));"])));
    const answer = await new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data); });
    worker.terminate();
    assertEqual(answer, 'TypeError');
});
