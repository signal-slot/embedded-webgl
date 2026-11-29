'use strict';
const base = __runner.args;

test('GET json, text and bytes', async () => {
    const response = await fetch(`${base}/json`);
    assertEqual([response.ok, response.status, response.statusText, response.url, response.redirected, response.type, response.bodyUsed],
        [true, 200, 'OK', `${base}/json`, false, 'basic', false]);
    assertEqual([response.headers.get('content-type'), response.headers.get('X-TEST'), response.headers.get('cache-control'), response.headers.get('nope')],
        ['application/json', 'a', 'max-age=60', null]);
    assertEqual(await response.json(), {hello: '世界', n: [1, 2, 3]});
    assertEqual(response.bodyUsed, true);
    let again = '';
    try { await response.text(); } catch (e) { again = e.constructor.name; }
    assertEqual(again, 'TypeError', 'a body is read once');
    assertEqual(await (await fetch(`${base}/text`)).text(), 'plain テキスト');
    const buffer = await (await fetch(`${base}/bytes`)).arrayBuffer();
    assert(buffer instanceof ArrayBuffer && buffer.byteLength === 256, 'ArrayBuffer');
    assertEqual(Array.from(new Uint8Array(buffer)).every((v, i) => v === i), true);
});

test('a relative URL resolves against the page', async () => {
    assertEqual(location.href, `${base}/page/index.html?q=1#frag`);
    const response = await fetch('../text');
    assertEqual([response.url, await response.text()], [`${base}/text`, 'plain テキスト']);
});

test('clone() gives a second, independent body', async () => {
    const response = await fetch(`${base}/json`);
    const copy = response.clone();
    assertEqual([(await response.text()).length, (await copy.json()).n], [26, [1, 2, 3]]);
});

test('a large body and a compressed body', async () => {
    const large = new Uint8Array(await (await fetch(`${base}/large`)).arrayBuffer());
    assertEqual([large.length, large[0], large[large.length - 1]], [3 * 1024 * 1024, 0xAB, 0xAB]);
    const text = await (await fetch(`${base}/gzip`)).text();
    assertEqual([text.length, text.slice(0, 11)], [11000, 'compressed ']);
});

test('error statuses are responses, not failures', async () => {
    const notFound = await fetch(`${base}/status?code=404`);
    assertEqual([notFound.ok, notFound.status, notFound.statusText, await notFound.text()], [false, 404, 'Not Found', 'status body']);
    const unauthorized = await fetch(`${base}/status?code=401`);
    assertEqual([unauthorized.ok, unauthorized.status], [false, 401]);
    const empty = await fetch(`${base}/status?code=204`);
    assertEqual([empty.ok, empty.status, (await empty.arrayBuffer()).byteLength], [true, 204, 0]);
});

test('a redirect is followed and reported', async () => {
    const response = await fetch(`${base}/redirect`);
    assertEqual([response.status, response.redirected, response.url, await response.text()], [200, true, `${base}/text`, 'plain テキスト']);
});

test('the request Mapbox GL JS builds arrives as it was built', async () => {
    // src/util/ajax.ts, makeFetchRequest.
    const request = new Request(`${base}/echo?access_token=pk.test&sku=101abc`, {method: 'GET', headers: {'X-Custom': 'yes'}, referrer: location.href, signal: new AbortController().signal});
    request.headers.set('Accept', 'application/json');
    const echo = await (await fetch(request)).json();
    assertEqual([echo.method, echo.url], ['GET', '/echo?access_token=pk.test&sku=101abc']);
    assertEqual([echo.headers.accept, echo.headers['x-custom'], echo.headers['user-agent']], ['application/json', 'yes', navigator.userAgent]);
    // Same origin: the page URL without its fragment.
    assertEqual([echo.headers.referer, echo.headers.origin], [`${base}/page/index.html?q=1`, undefined]);
});

test('POST sends the body and a content type', async () => {
    const text = await (await fetch(`${base}/echo`, {method: 'POST', body: JSON.stringify([{event: 'map.load'}])})).json();
    assertEqual([text.method, text.body, text.headers['content-type'], text.headers['content-length']], ['POST', '[{"event":"map.load"}]', 'text/plain;charset=UTF-8', '22']);
    const binary = await (await fetch(`${base}/echo`, {method: 'post', body: new Uint8Array([0, 1, 254, 255]), headers: {'Content-Type': 'application/octet-stream'}})).json();
    assertEqual([binary.method, binary.body.length, binary.body.charCodeAt(3), binary.headers['content-type']], ['POST', 4, 255, 'application/octet-stream']);
});

test('abort before and during a request', async () => {
    const before = new AbortController();
    before.abort();
    let name = '';
    try { await fetch(`${base}/text`, {signal: before.signal}); } catch (e) { name = e.name; }
    assertEqual(name, 'AbortError');

    const during = new AbortController();
    const started = performance.now();
    const pending = fetch(`${base}/slow`, {signal: during.signal});
    setTimeout(() => during.abort(), 50);
    let error;
    try { await pending; } catch (e) { error = e; }
    assert(error === during.signal.reason && error.name === 'AbortError', String(error));
    assert(performance.now() - started < 1500, 'the abort did not wait for the response');
    assertEqual(await (await fetch(`${base}/text`)).text(), 'plain テキスト', 'requests still work afterwards');
});

test('a failed connection rejects with TypeError', async () => {
    for (const url of [`${base}/reset`, 'http://127.0.0.1:1/', 'ftp://example.com/x', 'mapbox://styles/mapbox/streets-v12']) {
        let error;
        try { await fetch(url); } catch (e) { error = e; }
        assert(error instanceof TypeError, `${url}: ${error}`);
    }
});

test('blob: and data: URLs', async () => {
    const url = URL.createObjectURL(new Blob(['self.x = 1;'], {type: 'text/javascript'}));
    const response = await fetch(url);
    assertEqual([response.status, response.headers.get('content-type'), await response.text()], [200, 'text/javascript', 'self.x = 1;']);
    URL.revokeObjectURL(url);
    let revoked = false;
    try { await fetch(url); } catch (e) { revoked = e instanceof TypeError; }
    assert(revoked, 'a revoked object URL fails');
    assertEqual(await (await fetch('data:text/plain;base64,aGVsbG8=')).text(), 'hello');
    assertEqual(await (await fetch('data:application/json,%7B%22a%22%3A1%7D')).json(), {a: 1});
});

test('many requests at once', async () => {
    const results = await Promise.all(Array.from({length: 24}, (v, i) => fetch(`${base}/echo?i=${i}`).then((r) => r.json())));
    assertEqual(results.map((r) => r.url), Array.from({length: 24}, (v, i) => `/echo?i=${i}`));
});

test('Headers', () => {
    const h = new Headers({'Content-Type': 'text/plain', 'X-B': '1'});
    h.append('x-b', '2');
    h.append('Accept', 'a');
    assertEqual([h.get('x-b'), h.has('CONTENT-TYPE'), [...h].map(([k]) => k)], ['1, 2', true, ['accept', 'content-type', 'x-b']]);
    h.set('X-B', '3');
    h.delete('accept');
    assertEqual([...h], [['content-type', 'text/plain'], ['x-b', '3']]);
    assertEqual([...new Headers([['a', '1']])], [['a', '1']]);
    assertEqual([...new Headers(h)].length, 2);
    let bad = false;
    try { h.set('bad name', 'x'); } catch (e) { bad = e instanceof TypeError; }
    assert(bad, 'invalid name');
});

test('Request and Response constructors', async () => {
    const r = new Request('/x?y=1', {method: 'put', body: 'abc', headers: {a: 'b'}, credentials: 'include', referrerPolicy: 'no-referrer'});
    assertEqual([r.url, r.method, r.headers.get('content-type'), r.credentials, r.referrerPolicy, r.referrer, r.signal instanceof AbortSignal, await r.clone().text()],
        [`${base}/x?y=1`, 'PUT', 'text/plain;charset=UTF-8', 'include', 'no-referrer', 'about:client', true, 'abc']);
    let threw = false;
    try { new Request('/x', {method: 'GET', body: 'no'}); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'GET with a body');
    const response = new Response('{"a":1}', {status: 201, statusText: 'Created', headers: {'Content-Type': 'application/json', Expires: 'x'}});
    assertEqual([response.status, response.ok, response.statusText, response.headers.get('expires'), await response.json()], [201, true, 'Created', 'x', {a: 1}]);
    assertEqual([new Response(null, {status: 204}).status, (await new Response().arrayBuffer()).byteLength, Response.error().type], [204, 0, 'error']);
    assertEqual(await new Response(new Uint8Array([104, 105])).text(), 'hi');
});
