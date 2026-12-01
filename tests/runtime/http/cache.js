// The store of HTTP responses (runtime/platform/qt/qthttpclient.h).  Run with
// MBRT_HTTP_CACHE naming a directory and MBRT_HTTP_CACHE_DAYS making four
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
    const body = await number(`/revalidate?run=${run}`);
    await sleep(1600); // stale: the server is asked and answers 304
    assertEqual(await number(`/revalidate?run=${run}`), body);
    await sleep(Math.max(0, 4600 - (Date.now() - started)));
    await sleep(1200);
    assert(await number(`/revalidate?run=${run}`) !== body, 'fetched again after the time it may be kept, without asking whether it changed');
    assert(await number(`/cached?run=${run}`) !== first, 'and so is what the server allowed for ten minutes');
});
