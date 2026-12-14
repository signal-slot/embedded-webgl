'use strict';
// tests/page/implied.html: a document without <html>, <head>, <body> and a doctype still has them.

test('html, head and body are made', () => {
    assertEqual([...document.childNodes].map((node) => node.nodeName), ['HTML']);
    assertEqual([...document.documentElement.childNodes].map((node) => node.nodeName), ['HEAD', 'BODY']);
    assertEqual(seen, {body: 'BODY', head: 0, mode: 'BackCompat', doctype: null});
});

test('the content is in the body', () => {
    assertEqual(document.body.firstChild.data, 'Just text: no html, no head, no body.\n');
    assertEqual(document.getElementById('p').parentNode, document.body);
    assertEqual(document.querySelector('script').parentNode.id, 'p');
    assertEqual(document.title, '');
});
