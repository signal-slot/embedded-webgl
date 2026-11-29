'use strict';

test('URL matches a WHATWG implementation on the recorded cases', () => {
    const failures = [];
    for (const {input, base, result} of urlCases) {
        let actual = null;
        try {
            const url = base === undefined ? new URL(input) : new URL(input, base);
            actual = {};
            for (const key of Object.keys(result || {href: 1})) actual[key] = url[key];
        } catch (e) {
            if (!(e instanceof TypeError)) throw e;
        }
        if (JSON.stringify(actual) !== JSON.stringify(result)) failures.push(`${JSON.stringify(input)}${base ? ' against ' + base : ''}\n  expected ${JSON.stringify(result)}\n  got      ${JSON.stringify(actual)}`);
    }
    assert(failures.length === 0, `${failures.length} of ${urlCases.length} differ:\n${failures.join('\n')}`);
});

test('searchParams matches on the recorded cases', () => {
    for (const {input, base, result, params} of urlCases) {
        if (!result) continue;
        assertEqual([...new URL(input, base).searchParams], params, input);
    }
});

test('URLSearchParams', () => {
    const p = new URLSearchParams('a=1&b=two%20words&a=3&c=x+y');
    assertEqual([p.get('a'), p.getAll('a'), p.get('b'), p.get('c'), p.get('zz'), p.has('b')], ['1', ['1', '3'], 'two words', 'x y', null, true]);
    p.set('a', '9');
    p.append('d', 'ü&=');
    p.delete('c');
    assertEqual(p.toString(), 'a=9&b=two+words&d=%C3%BC%26%3D');
    assertEqual(new URLSearchParams({x: 1, y: 'z'}).toString(), 'x=1&y=z');
    assertEqual(new URLSearchParams([['k', 'v']]).toString(), 'k=v');
    assertEqual(new URLSearchParams('?q=1').get('q'), '1');
});

test('searchParams and search stay in step', () => {
    const url = new URL('https://example.com/p?a=1');
    url.searchParams.set('b', '2');
    assertEqual(url.href, 'https://example.com/p?a=1&b=2');
    url.search = '?c=3';
    assertEqual([url.searchParams.get('c'), url.searchParams.get('a')], ['3', null]);
    url.searchParams.delete('c');
    assertEqual(url.href, 'https://example.com/p');
    url.hash = 'x';
    url.pathname = '/q r';
    assertEqual(url.href, 'https://example.com/q%20r#x');
});

test('URL statics and errors', () => {
    assert(URL.canParse('https://example.com') && !URL.canParse('nope'), 'canParse');
    let threw = false;
    try { new URL('relative'); } catch (e) { threw = e instanceof TypeError; }
    assert(threw, 'relative without base');
    assertEqual(String(new URL('https://example.com/a')), 'https://example.com/a');
    assertEqual(JSON.stringify({u: new URL('https://example.com/a')}), '{"u":"https://example.com/a"}');
});

test('Blob and object URLs', async () => {
    const blob = new Blob(['héllo ', new Uint8Array([119, 111]), new Uint8Array([114, 108, 100]).buffer], {type: 'Text/JavaScript'});
    assertEqual([blob.size, blob.type], [12, 'text/javascript']);
    assertEqual(await blob.text(), 'héllo world');
    assertEqual(new Uint8Array(await blob.slice(7, 9).arrayBuffer()), new Uint8Array([119, 111]));
    assertEqual(await new Blob([blob, '!']).text(), 'héllo world!');
    const url = URL.createObjectURL(blob);
    assert(/^blob:http:\/\/localhost\/[0-9a-f-]+$/.test(url), url);
    assertEqual(new URL(url).origin, 'http://localhost');
    URL.revokeObjectURL(url);
});

test('atob and btoa', () => {
    assertEqual([btoa(''), btoa('a'), btoa('ab'), btoa('abc'), btoa('\xff\x00')], ['', 'YQ==', 'YWI=', 'YWJj', '/wA=']);
    assertEqual([atob('YQ=='), atob('YWI='), atob('YWJj'), atob(' Y W\nJj '), atob('/wA=').charCodeAt(0)], ['a', 'ab', 'abc', 'abc', 255]);
    for (const bad of [() => btoa('東'), () => atob('a'), () => atob('a$bc')]) {
        let name = '';
        try { bad(); } catch (e) { name = e.name; }
        assertEqual(name, 'InvalidCharacterError');
    }
});
