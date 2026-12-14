'use strict';
// tests/page/implied-head.html: the head ends at the first element that does not belong to it.

test('title and meta are in the head, the rest in the body', () => {
    assertEqual([...document.head.children].map((element) => element.localName), ['title', 'meta']);
    assertEqual([...document.body.children].map((element) => element.localName), ['div', 'script', 'p']);
    assertEqual(seen.script, 'BODY');
    assertEqual(document.title, 'Implied');
    assertEqual(document.compatMode, 'CSS1Compat');
});

test('content after </body></html> goes into the body', () => {
    assertEqual(document.getElementById('late').parentNode, document.body);
    assertEqual(document.getElementById('late').textContent, 'after the end tags');
});
