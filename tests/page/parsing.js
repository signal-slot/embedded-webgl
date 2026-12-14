'use strict';
// tests/page/parsing.html: the tree the parser builds from a document.

const byId = (id) => document.getElementById(id);

test('the doctype, the root, and the comments around it', () => {
    assertEqual([...document.childNodes].map((node) => node.nodeName), ['html', '#comment', 'HTML', '#comment']);
    assertEqual(document.doctype.name, 'html');
    assertEqual(document.compatMode, 'CSS1Compat');
    assertEqual(document.childNodes[1].data, ' a comment before the root ');
    assertEqual([...document.documentElement.children].map((element) => element.tagName), ['HEAD', 'BODY']);
    assertEqual(document.documentElement.lang, 'ja');
    assertEqual(document.documentElement.getAttribute('data-app'), 'one "two"');
    assertEqual(document.characterSet, 'UTF-8');
    assertEqual(document.contentType, 'text/html');
});

test('the head: title, meta, link, and raw text', () => {
    assertEqual(document.title, 'Parsing & a document', 'white space is collapsed');
    assertEqual(document.querySelector('meta[name=viewport]').content, 'width=device-width, initial-scale=1');
    const [sheet, preload] = document.querySelectorAll('link');
    assertEqual([sheet.rel, preload.rel], ['stylesheet', 'modulepreload']);
    assert(sheet.href.endsWith('/files/no-such-style.css'), sheet.href);
    const style = document.querySelector('style');
    assert(style.textContent.includes('<b> is no element here, and &amp; no reference.'), style.textContent);
    assertEqual(style.children.length, 0);
    assertEqual(byId('raw').textContent, 'if (a < b && c > d) { "</p>" } <!-- not a comment --> &amp;');
});

test('the body and its attributes', () => {
    assertEqual([document.body.className, document.body.hidden], ['help', true]);
    assertEqual(document.body.firstChild.nodeType, Node.TEXT_NODE);
    assertEqual([...document.body.childNodes].find((node) => node.nodeType === Node.COMMENT_NODE).data, ' a comment in the body ');
    assertEqual(document.body.lastElementChild.id, 'last');
});

test('character references', () => {
    assertEqual(byId('entities').textContent, '<tag> & "quote" \' café \u{1F600} A © 2024 ¬it; &unknown; AT&T €€');
    const p = byId('attributes');
    assertEqual(p.title, 'a & b < c');
    // In an attribute, a name without ";" before "=" or a letter is no reference.
    assertEqual(p.dataset.href, '?a=1&copy=2&b=3');
    assertEqual([p.getAttribute('data-upper'), p.hidden, p.getAttribute('data-empty'), p.dataset.single], ['Yes', true, '', 'it"s']);
});

test('end tags that are left out', () => {
    assertEqual(byId('one').textContent, 'first\n');
    assertEqual(byId('two').innerHTML, 'second <b>bold <i>both</i></b>\n');
    assertEqual(byId('after-p').parentNode, document.body);
    const list = byId('list');
    assertEqual([...list.children].map((li) => li.firstChild.data), ['one', 'two', 'three']);
    assertEqual(list.children[1].querySelector('ul').textContent, 'inner');
    assertEqual([...byId('terms').children].map((element) => `${element.localName}:${element.textContent}`),
        ['dt:term', 'dd:description', 'dt:term 2', 'dd:description 2']);
    assertEqual([...byId('choice').children].map((option) => option.textContent), ['one', 'two']);
});

test('void elements have no content', () => {
    const p = byId('void');
    assertEqual([...p.childNodes].map((node) => node.nodeName), ['#text', 'BR', '#text', 'IMG', 'INPUT', 'HR', 'WBR', '#text'].slice(0, 5),
        'the <hr> ends the paragraph');
    assertEqual(byId('image').childNodes.length, 0);
    assertEqual([byId('field').getAttribute('value'), byId('field').hasAttribute('disabled')], ['v', true]);
});

test('a table gets its tbody', () => {
    const table = byId('table');
    assertEqual([...table.children].map((element) => element.localName), ['caption', 'tbody']);
    assertEqual([...table.querySelectorAll('tr')].map((row) => [...row.children].map((cell) => `${cell.localName}:${cell.textContent}`).join(' ')),
        ['td:a td:b', 'th:c td:d']);
});

test('textarea and pre', () => {
    // The line break right after the start tag is dropped.
    assertEqual(byId('area').textContent, ' <b>not bold</b> <');
    assertEqual(byId('pre').textContent, 'first line\nsecond');
});

test('svg is foreign content', () => {
    const svg = byId('drawing');
    assertEqual([svg.namespaceURI, svg.localName, svg.getAttribute('viewBox')], ['http://www.w3.org/2000/svg', 'svg', '0 0 10 10']);
    assert(svg instanceof SVGElement, 'an SVGElement');
    const group = byId('group');
    assertEqual([...group.children].map((element) => `${element.localName}:${element.namespaceURI === svg.namespaceURI}`), ['path:true', 'circle:true']);
    assertEqual(group.firstChild.childNodes.length, 0, '<path/> closes itself');
    const p = byId('in-svg');
    assertEqual([p.namespaceURI, p.tagName, p.parentNode.localName], ['http://www.w3.org/1999/xhtml', 'P', 'foreignObject']);
});

test('"/>" does not close an HTML element', () => {
    assertEqual(byId('inside-self-closing').parentNode.id, 'self-closing');
});

test('other elements of a page', () => {
    assertEqual([byId('button').type, byId('button').getAttribute('aria-label')], ['button', 'Go']);
    const canvas = byId('canvas');
    assertEqual([canvas.width, canvas.height, canvas.tabIndex], [64, 32, 0]);
    assert(canvas.getContext('2d') !== null, 'a canvas of the document has contexts');
});

test('the comment after </html> belongs to the document', () => {
    assertEqual(document.lastChild.data, ' a comment after the root ');
});

test('a style sheet is not loaded and stops nothing', () => {
    assertEqual(document.readyState, 'complete');
});
