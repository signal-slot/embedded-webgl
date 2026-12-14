'use strict';
// tests/page/events.html: document.readyState, document.currentScript and the events of loading.

test('readystatechange, DOMContentLoaded, load and pageshow come in this order', () => {
    assertEqual(seen.events, [
        'readystatechange at document (interactive)',
        'DOMContentLoaded at document (interactive)',
        'DOMContentLoaded at document (interactive)', // the listener of the window: the event bubbles
        'readystatechange at document (complete)',
        'load at window (complete)',
        'pageshow at window (complete)',
    ]);
    assertEqual(seen.handler, 2, 'document.onreadystatechange');
});

test('a script in the head sees the document as far as it is parsed', () => {
    assertEqual(seen.first, {readyState: 'loading', currentScript: 'first', body: null, head: 'HEAD', later: null, scripts: 1, microtask: 'ran'});
    assertEqual(seen.second, {microtaskOfFirst: 'ran', currentScript: 'second', scripts: 2});
    assertEqual(seen.inBody, {readyState: 'loading', currentScript: 'in-body', body: 'BODY', before: true, later: false, last: 'in-body'});
});

test('document.currentScript is the classic script that runs, and null otherwise', () => {
    assertEqual(seen.current, ['external loading', 'deferred interactive']);
    assertEqual(seen.module, {currentScript: null, readyState: 'interactive', self: 'undefined'});
    assertEqual(seen.microtaskCurrentScript, null, 'in a microtask after the script');
    assertEqual(seen.currentScriptInEvent, null, 'in an event listener');
    assertEqual(document.currentScript, null, 'after the load');
});

test('the parser goes on in a later task than the script', () => {
    // The timer of the first script may run before the rest of the document is parsed, as in a browser.
    assert(['loading', 'interactive'].includes(seen.timerAt), seen.timerAt);
});

test('the whole document is there after the load', () => {
    assertEqual(document.scripts.length, 6);
    assertEqual([...document.scripts].map((script) => script.id), ['first', 'second', 'external', 'deferred', 'module', 'in-body']);
    assertEqual(document.getElementById('later').textContent, 'later');
    assertEqual(document.title, 'readyState, currentScript, and the events of loading');
});

test('document.write and document.open are refused', () => {
    for (const call of [() => document.write('<p>x</p>'), () => document.writeln('x'), () => document.open()]) {
        let error = null;
        try { call(); } catch (thrown) { error = thrown; }
        assert(error instanceof DOMException && error.name === 'NotSupportedError', `${call}: ${error}`);
    }
});
