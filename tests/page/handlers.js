'use strict';
// tests/page/handlers.html: event handlers as attributes (onclick="...") and as properties.

const byId = (id) => document.getElementById(id);
const click = (element) => element.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));

test('onload of <body> is the handler of the window', () => {
    assertEqual(seen.calls, ['body onload: this is the window true, load']);
    assertEqual(typeof window.onload, 'function');
    assertEqual(document.body.onclick !== null && window.onclick === null, true, 'onclick stays at the body');
});

test('the text of the attribute runs with the element as this, and its names and the document\'s in scope', () => {
    seen.calls.length = 0;
    click(byId('button'));
    // `name` is the button's, `readyState` the document's.
    assertEqual(seen.calls, ['click button click go complete', 'body onclick']);
    assertEqual(typeof byId('button').onclick, 'function');
});

test('a handler that returns false cancels the event', () => {
    assertEqual(click(byId('cancels')), false);
    assertEqual(click(byId('keeps')), true);
});

test('the property replaces the attribute; null removes it', () => {
    const button = byId('button');
    seen.calls.length = 0;
    button.onclick = () => seen.calls.push('property');
    click(button);
    button.onclick = null;
    click(button);
    assertEqual(seen.calls, ['property', 'body onclick', 'body onclick']);
    button.setAttribute('onclick', "seen.calls.push('attribute again')");
    click(button);
    button.removeAttribute('onclick');
    click(button);
    assertEqual(seen.calls.slice(3), ['attribute again', 'body onclick', 'body onclick']);
    assertEqual(button.onclick, null);
});

test('text that is no script is an error when the event comes', () => {
    const errors = [];
    const listener = (event) => { errors.push(event.error?.name); event.preventDefault(); };
    addEventListener('error', listener);
    click(byId('broken'));
    removeEventListener('error', listener);
    assertEqual(errors, ['SyntaxError']);
});

test('every element, the document and the window have the handler properties', () => {
    for (const target of [document.createElement('div'), document, window]) {
        for (const name of ['onclick', 'onpointerdown', 'onkeydown', 'onload', 'onerror', 'ontouchstart', 'onwheel']) {
            assert(name in target, `${name} in ${target}`);
            assertEqual(target[name], name === 'onload' && target === window ? window.onload : null, name);
        }
    }
    assert(!('onhashchange' in document.createElement('div')), 'onhashchange is of the window only');
});
