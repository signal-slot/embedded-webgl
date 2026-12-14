// The store of HTTP responses (runtime/platform/qt/qthttpclient.h).  Run with
// EWGL_HTTP_CACHE naming a directory and EWGL_HTTP_CACHE_DAYS making four
// seconds of the thirty days a response may be kept.
'use strict';

const base = __runner.args;
const run = Date.now(); // what earlier runs left in the directory is not met again
const number = async (path) => (await (await fetch(`${base}${path}`)).json()).n;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let first = 0;
const started = Date.now();

test('a response that may be stored is answered from the store the next time', async () => {
    first = await number(`/cached?run=${run}`);
    assertEqual(await number(`/cached?run=${run}`), first);
    assert(await number(`/cached?run=${run}&other=1`) !== first, 'another URL is another response');
});

test('responses are stored for each access token; a sku is left out for Mapbox only', async () => {
    const a = await number(`/cached?run=${run}&access_token=AAA`);
    assertEqual(await number(`/cached?run=${run}&access_token=AAA`), a);
    assert(await number(`/cached?run=${run}&access_token=BBB`) !== a, 'another token');
    const one = await number(`/cached?run=${run}&sku=1`);
    assert(await number(`/cached?run=${run}&sku=2`) !== one, 'a sku of another server is part of the URL');
});

test('what the server says has not changed is used again, but nothing for longer than it may be kept', async () => {
    // With an access token as well: the entry is stored under another name than the URL.
    for (const query of [`run=${run}`, `run=${run}&access_token=CCC`]) {
        const from = Date.now(), asked = await number('/unchanged');
        const body = await number(`/revalidate?${query}`);
        await sleep(2600 - (Date.now() - from)); // stale: the server is asked and answers 304
        assertEqual(await number(`/revalidate?${query}`), body);
        assertEqual(await number('/unchanged'), asked + 1, 'the server was asked whether it changed');
        await sleep(400); // that answer made the entry fresh again
        assertEqual(await number(`/revalidate?${query}`), body);
        assertEqual(await number('/unchanged'), asked + 1, 'the answer was stored with the entry');
        // The four seconds count from when the body came, not from the 304.
        await sleep(5600 - (Date.now() - from));
        assert(await number(`/revalidate?${query}`) !== body, 'fetched again after the time it may be kept, without asking whether it changed');
        assertEqual(await number('/unchanged'), asked + 1);
    }
    assert(await number(`/cached?run=${run}`) !== first, 'and so is what the server allowed for ten minutes');
});
