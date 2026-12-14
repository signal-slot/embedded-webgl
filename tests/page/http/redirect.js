// page: /to-page?name=base.html%3Fq%3D1#fragment
'use strict';
// The server redirects to the document: the address of the page is where it came from in the end.

test('location is the address after the redirect, with the fragment that was asked for', () => {
    assertEqual(location.pathname, '/pages/base.html');
    assertEqual([location.search, location.hash], ['?q=1', '#fragment']);
    assertEqual(document.URL, location.href);
    assertEqual(location.origin, __runner.args);
    assertEqual(origin, __runner.args);
});

test('the scripts of the document are relative to that address', async () => {
    assertEqual(seen.log, ['classic']);
    assertEqual(await seen.image, '3x2');
});

test('requests come from the page', async () => {
    const echo = await (await fetch('/echo')).json();
    assertEqual(echo.headers.referer, `${__runner.args}/pages/base.html?q=1`);
});
