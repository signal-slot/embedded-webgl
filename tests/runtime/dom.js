'use strict';

test('the document and the window', () => {
    assert(window === globalThis && self === window && document.defaultView === window, 'window');
    assertEqual([document.documentElement.tagName, document.body.tagName, document.body.parentNode === document.documentElement], ['HTML', 'BODY', true]);
    assertEqual([location.href, location.protocol, location.host, document.visibilityState], ['http://localhost/', 'http:', 'localhost', 'visible']);
    assert('onfullscreenchange' in document, 'onfullscreenchange');
    assertEqual([typeof navigator.userAgent, devicePixelRatio, innerWidth, innerHeight, screen.width], ['string', 1, 800, 600, 800]);
    // The languages of the system that runs the test, as a browser gives them: without a script, most preferred first.
    assert(/^[a-z]{2,3}(-[A-Z]{2}|-[0-9]{3})?$/.test(navigator.language), `navigator.language is ${navigator.language}`);
    assertEqual(navigator.languages[0], navigator.language);
    assert(navigator.hardwareConcurrency >= 1 && Number.isInteger(navigator.hardwareConcurrency), 'hardwareConcurrency');
    assertEqual(matchMedia('(prefers-reduced-motion: reduce)').matches, false);
});

test('the tree', () => {
    const div = document.createElement('div'), a = document.createElement('a'), b = document.createElement('span');
    assert(div instanceof HTMLElement && div instanceof HTMLDivElement && a instanceof HTMLAnchorElement, 'classes');
    div.appendChild(a);
    div.insertBefore(b, a);
    assertEqual([div.childNodes.length, div.firstChild === b, b.nextSibling === a, a.parentElement === div, div.children.length], [2, true, true, true, 2]);
    assertEqual([div.isConnected, div.contains(a), a.contains(div)], [false, true, false]);
    document.body.appendChild(div);
    assertEqual([div.isConnected, document.body.contains(a)], [true, true]);
    const other = document.createElement('div');
    other.appendChild(a); // moves
    assertEqual([div.childNodes.length, a.parentNode === other], [1, true]);
    b.remove();
    b.remove();
    assertEqual(div.childNodes.length, 0);
    let name = '';
    try { a.appendChild(other); } catch (e) { name = e.name; }
    assertEqual(name, 'HierarchyRequestError');
    div.remove();
});

test('attributes, classes and inline style', () => {
    const e = document.createElement('div');
    e.className = 'a b';
    e.classList.add('c', 'a');
    e.classList.remove('b');
    assertEqual([e.className, e.classList.contains('c'), e.classList.toggle('z'), e.classList.toggle('z'), e.getAttribute('class')], ['a c', true, true, false, 'a c']);
    e.setAttribute('aria-label', 'Map');
    e.id = 'x';
    assertEqual([e.getAttribute('aria-label'), e.getAttribute('ARIA-LABEL'), e.getAttribute('nope'), e.hasAttribute('id'), document.getElementById('x')], ['Map', 'Map', null, true, null]);
    e.style.width = '10px';
    e.style.pointerEvents = 'none';
    e.style.setProperty('margin-top', '2px');
    assertEqual([e.style.width, e.style.display, e.style.marginTop, e.style.getPropertyValue('pointer-events'), e.style.cssText],
        ['10px', '', '2px', 'none', 'width: 10px; pointer-events: none; margin-top: 2px;']);
    e.style.width = '';
    assertEqual(e.style.cssText, 'pointer-events: none; margin-top: 2px;');
    const button = document.createElement('button');
    button.type = 'button';
    assertEqual([button.getAttribute('type'), button.type], ['button', 'button']);
});

test('box sizes come from inline pixel sizes, else from the parent, else from the surface', () => {
    const container = document.createElement('div'), canvas = document.createElement('canvas'), inner = document.createElement('div');
    assertEqual([canvas.width, canvas.height], [300, 150]);
    assertEqual(container.getBoundingClientRect().width, 0, 'detached');
    document.body.appendChild(container);
    container.appendChild(canvas);
    container.appendChild(inner);
    const rect = container.getBoundingClientRect();
    assertEqual([rect.width, rect.height, rect.left, rect.top, rect.right, rect.bottom], [800, 600, 0, 0, 800, 600]);
    canvas.style.width = '400px';
    canvas.style.height = '300.5px';
    canvas.width = 800;
    assertEqual([canvas.getBoundingClientRect().width, canvas.offsetWidth, canvas.clientHeight, canvas.width, inner.offsetWidth], [400, 400, 300.5, 800, 800]);
    assertEqual([getComputedStyle(container).transform, getComputedStyle(container).getPropertyValue('background-color')], ['none', '']);
    container.remove();
});

test('innerHTML, DOMParser and selectors', () => {
    const div = document.createElement('div');
    div.innerHTML = '<a href="https://www.mapbox.com/about/maps/" target="_blank" title="Mapbox">&copy; Mapbox</a> <b>bold <i>x</i></b> '
        + '<a class="mapbox-improve-map" href="https://apps.mapbox.com/feedback/?a=1&amp;b=2">Improve this map</a><br>tail';
    assertEqual(div.querySelectorAll('*').map((e) => e.tagName), ['A', 'B', 'I', 'A', 'BR']);
    const link = div.querySelector('.mapbox-improve-map');
    assertEqual([link.href, link.textContent, link.getAttribute('href'), div.querySelector('a').textContent], ['https://apps.mapbox.com/feedback/?a=1&b=2', 'Improve this map', 'https://apps.mapbox.com/feedback/?a=1&b=2', '© Mapbox']);
    assertEqual(div.textContent, '© Mapbox bold x Improve this maptail');
    assertEqual(div.innerHTML, '<a href="https://www.mapbox.com/about/maps/" target="_blank" title="Mapbox">© Mapbox</a> <b>bold <i>x</i></b> '
        + '<a class="mapbox-improve-map" href="https://apps.mapbox.com/feedback/?a=1&amp;b=2">Improve this map</a><br>tail');
    assertEqual([div.querySelector('a.mapbox-improve-map') === link, div.querySelectorAll('b, i').length, link.matches('a'), link.closest('div') === div], [true, 2, true, true]);

    // What src/util/sanitize.ts does with an attribution string.
    const doc = new DOMParser().parseFromString('<a href="javascript:alert(1)">bad</a> <script>x<\/script> <a href="https://ok.example/" class="k">ok</a>', 'text/html');
    for (const el of Array.from(doc.body.querySelectorAll('*')).reverse()) {
        if (el.tagName !== 'A') { el.replaceWith(...el.childNodes); continue; }
        const href = el.getAttribute('href');
        if (!/^(https?:|mailto:)/i.test(href)) { el.replaceWith(doc.createTextNode(el.textContent)); continue; }
        const a = doc.createElement('a');
        a.href = href;
        a.textContent = el.textContent;
        a.rel = 'noopener nofollow';
        a.className = el.getAttribute('class');
        el.replaceWith(a);
    }
    assertEqual(doc.body.innerHTML, 'bad x <a href="https://ok.example/" rel="noopener nofollow" class="k">ok</a>');
    div.textContent = '<not markup>';
    assertEqual(div.innerHTML, '&lt;not markup&gt;');
});

test('events travel window > document > ... > target and back', () => {
    const outer = document.createElement('div'), inner = document.createElement('canvas'), seen = [];
    document.body.appendChild(outer).appendChild(inner);
    const note = (label) => (e) => seen.push(`${label}:${e.eventPhase}`);
    const capture = note('doc-capture'), bubble = note('doc-bubble'), win = note('window');
    document.addEventListener('mousemove', capture, {capture: true});
    document.addEventListener('mousemove', bubble);
    window.addEventListener('mousemove', win);
    outer.addEventListener('mousemove', note('outer'));
    inner.addEventListener('mousemove', note('inner'));
    const event = new MouseEvent('mousemove', {bubbles: true, cancelable: true, clientX: 12, clientY: 34, buttons: 1, ctrlKey: true});
    inner.dispatchEvent(event);
    assertEqual(seen, ['doc-capture:1', 'inner:2', 'outer:3', 'doc-bubble:3', 'window:3']);
    assertEqual([event.target === inner, event.clientX, event.pageY, event.buttons, event.ctrlKey, event.shiftKey, event.touches, event instanceof UIEvent], [true, 12, 34, 1, true, false, undefined, true]);
    seen.length = 0;
    inner.dispatchEvent(new MouseEvent('mousemove', {clientX: 1})); // does not bubble
    assertEqual(seen, ['doc-capture:1', 'inner:2']);
    seen.length = 0;
    outer.addEventListener('mousemove', (e) => e.stopPropagation());
    inner.dispatchEvent(new MouseEvent('mousemove', {bubbles: true}));
    assertEqual(seen, ['doc-capture:1', 'inner:2', 'outer:3']);
    document.removeEventListener('mousemove', capture, {capture: true});
    document.removeEventListener('mousemove', bubble);
    window.removeEventListener('mousemove', win);
    outer.remove();
});

test('event classes copy their init dictionaries', () => {
    const wheel = new WheelEvent('wheel', {deltaY: -120, deltaMode: 1, clientX: 5, shiftKey: true});
    assertEqual([wheel.deltaY, wheel.deltaMode, wheel.clientX, wheel.shiftKey, wheel instanceof MouseEvent, WheelEvent.DOM_DELTA_LINE], [-120, 1, 5, true, true, 1]);
    const key = new KeyboardEvent('keydown', {key: 'ArrowRight', keyCode: 39});
    assertEqual([key.key, key.keyCode, key.altKey, key.clientX], ['ArrowRight', 39, false, undefined]);
    // new MouseEvent(type, event): Mapbox re-creates events from existing ones.
    const copy = new MouseEvent('click', new MouseEvent('mousedown', {clientX: 7, button: 2, bubbles: true}));
    assertEqual([copy.type, copy.clientX, copy.button, copy.bubbles], ['click', 7, 2, true]);
    const touch = new TouchEvent('touchstart', {touches: [new Touch({identifier: 1, clientX: 3, clientY: 4})]});
    assertEqual([touch.touches.length, touch.touches[0].clientX, touch.touches[0].pageY], [1, 3, 4]);
});

test('requestAnimationFrame', async () => {
    const order = [];
    const id = requestAnimationFrame(() => order.push('cancelled'));
    requestAnimationFrame((t) => { order.push(typeof t); requestAnimationFrame(() => order.push('next frame')); });
    cancelAnimationFrame(id);
    await sleep(25);
    assertEqual(order, ['number']);
    await sleep(40);
    assertEqual(order, ['number', 'next frame']);
});

test('localStorage and history', () => {
    localStorage.setItem('k', 1);
    assertEqual([localStorage.getItem('k'), localStorage.getItem('none'), localStorage.length], ['1', null, 1]);
    localStorage.removeItem('k');
    assertEqual(localStorage.length, 0);
    history.replaceState(null, '', '#14/35.68/139.76');
    assertEqual([location.hash, location.href], ['#14/35.68/139.76', 'http://localhost/#14/35.68/139.76']);
    history.replaceState(null, '', location.pathname);
    assertEqual(location.href, 'http://localhost/');
});

test('ResizeObserver reports an element once, and again when its box changes', async () => {
    const element = document.createElement('div');
    element.style.width = '120px';
    element.style.height = '80px';
    document.body.appendChild(element);
    const seen = [];
    const observer = new ResizeObserver((entries, self) => {
        for (const entry of entries) seen.push([entry.target === element, entry.contentRect.width, entry.contentRect.height, entry.borderBoxSize[0].inlineSize, self === observer]);
    });
    observer.observe(element);
    assertEqual(seen, [], 'not before the script returns');
    await sleep(30);
    assertEqual(seen, [[true, 120, 80, 120, true]], 'the first observation');
    await sleep(60);
    assertEqual(seen.length, 1, 'nothing while the box stays');
    element.style.width = '200px';
    await sleep(30);
    assertEqual(seen[1], [true, 200, 80, 200, true], 'a new width');
    element.style.cssText = 'width: 50px; height: 60px';
    await sleep(30);
    assertEqual(seen[2], [true, 50, 60, 50, true], 'a new style text');
    observer.unobserve(element);
    element.style.width = '10px';
    await sleep(30);
    assertEqual(seen.length, 3, 'nothing after unobserve');
    observer.observe(element);
    await sleep(30);
    assertEqual(seen.length, 4, 'observed again');
    observer.disconnect();
    element.style.width = '300px';
    await sleep(30);
    assertEqual(seen.length, 4, 'nothing after disconnect');
    element.remove();
    let threw = false;
    try { new ResizeObserver(() => {}).observe({}); } catch (error) { threw = error instanceof TypeError; }
    assert(threw, 'observe() wants an element');
});

test('DocumentFragment gives its children to the node it is appended to', () => {
    const fragment = document.createDocumentFragment();
    assertEqual([fragment.nodeType, fragment.hasChildNodes(), fragment instanceof DocumentFragment], [11, false, true]);
    const link = document.createElement('a');
    link.textContent = 'one';
    fragment.append(link, ' | ', 'two');
    assertEqual([fragment.childNodes.length, fragment.textContent, fragment.querySelectorAll('a').length], [3, 'one | two', 1]);
    const inner = document.createDocumentFragment();
    inner.append('zero ');
    const parent = document.createElement('div');
    parent.appendChild(document.createElement('span'));
    parent.replaceChildren(fragment);
    parent.insertBefore(inner, parent.firstChild);
    assertEqual([parent.innerHTML, fragment.childNodes.length, inner.childNodes.length, link.parentNode === parent], ['zero <a>one</a> | two', 0, 0, true]);
});

test('namespaceURI of HTML and SVG elements', () => {
    const get = Object.getOwnPropertyDescriptor(Element.prototype, 'namespaceURI').get;
    assertEqual([get.call(document.createElement('a')), document.createElementNS('http://www.w3.org/2000/svg', 'svg').namespaceURI],
        ['http://www.w3.org/1999/xhtml', 'http://www.w3.org/2000/svg']);
});

test('accessors and methods a library may take from the prototypes', () => {
    // MapLibre GL JS 6 keeps these to clean the HTML of an attribution.
    const body = Object.getOwnPropertyDescriptor(Document.prototype, 'body').get;
    const parsed = new DOMParser().parseFromString('<b>bold</b><i>italic</i>', 'text/html');
    assert(body.call(parsed) === parsed.body && body.call(document) === document.body, 'Document.prototype.body');
    for (const name of ['documentElement', 'head', 'activeElement'])
        assert(typeof Object.getOwnPropertyDescriptor(Document.prototype, name).get === 'function', name);
    const remove = Object.getOwnPropertyDescriptor(Element.prototype, 'remove').value;
    remove.call(parsed.body.firstChild);
    assertEqual(parsed.body.innerHTML, '<i>italic</i>');
    const childNodes = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes').get;
    assertEqual(childNodes.call(parsed.body).length, 1);
});

test('selectors: attributes, combinators and :not', () => {
    const div = document.createElement('div');
    div.innerHTML = '<ul id="list" class="menu main"><li class="item first" data-kind="a b" lang="en-US"><a href="https://example.com/x.png" rel="modulepreload">one</a></li>'
        + '<li class="item"><span><a href="/y.jpg">two</a></span></li></ul><a title="outside">three</a>';
    const texts = (selector) => div.querySelectorAll(selector).map((e) => e.textContent);
    assertEqual(texts('a[rel="modulepreload"]'), ['one']);
    assertEqual(texts("a[rel='modulepreload']"), ['one']);
    assertEqual(texts('a[rel=modulepreload]'), ['one']);
    assertEqual(texts('a[href]'), ['one', 'two']);
    assertEqual(texts('[href^="https:"]'), ['one']);
    assertEqual(texts('[href$=".jpg"]'), ['two']);
    assertEqual(texts('[href*="example"]'), ['one']);
    assertEqual(div.querySelectorAll('[data-kind~="b"]').length, 1);
    assertEqual(div.querySelectorAll('[data-kind~="a b"]').length, 0);
    assertEqual(div.querySelectorAll('[lang|="en"]').length, 1);
    // Descendants and children.
    assertEqual(texts('ul a'), ['one', 'two']);
    assertEqual(texts('li > a'), ['one']);
    assertEqual(texts('#list > li.item > span a'), ['two']);
    assertEqual(texts('ul.menu.main li.first a, a[title]'), ['one', 'three']);
    // As in a browser: the ancestors a selector names may lie outside of the element asked.
    assertEqual(texts('div a'), ['one', 'two', 'three']);
    assertEqual(texts('div > a'), ['three']);
    assertEqual(texts('li:not(.first) a'), ['two']);
    assertEqual(texts('a:not([href])'), ['three']);
    assertEqual(texts('*'), ['onetwo', 'one', 'one', 'two', 'two', 'two', 'three']);
    const link = div.querySelector('li > a');
    assertEqual([link.matches('ul a'), link.matches('span a'), link.closest('li.item').className, link.closest('ul > li') === link.parentNode], [true, false, 'item first', true]);
    // What is not supported says so, instead of matching the wrong elements.
    for (const selector of ['a + b', 'a ~ b', 'a:hover', 'li:first-child', '', 'a,', '> a', 'a[href', 'a[href=]']) {
        let error;
        try { div.querySelectorAll(selector); } catch (e) { error = e; }
        assert(error instanceof DOMException && error.name === 'SyntaxError', `'${selector}': ${error}`);
    }
});

test('MutationObserver reports children, attributes and text, in a microtask', async () => {
    const root = document.createElement('div'), child = document.createElement('p');
    const seen = [];
    const observer = new MutationObserver((records, self) => { assert(self === observer, 'the observer is the second argument'); seen.push(...records); });
    observer.observe(root, {childList: true, subtree: true, attributes: true, attributeOldValue: true, characterData: true, characterDataOldValue: true});
    root.appendChild(child);
    assertEqual(seen.length, 0, 'nothing is reported before the script ends');
    child.setAttribute('title', 'a');
    child.setAttribute('title', 'b');
    child.className = 'c';
    child.removeAttribute('title');
    child.removeAttribute('title'); // not there any more: no record
    const text = document.createTextNode('one');
    child.appendChild(text);
    text.data = 'two';
    const before = document.createElement('i');
    root.insertBefore(before, child);
    root.removeChild(child);
    await Promise.resolve();
    assertEqual(seen.map((r) => r.type), ['childList', 'attributes', 'attributes', 'attributes', 'attributes', 'childList', 'characterData', 'childList', 'childList']);
    assertEqual([seen[0].target === root, seen[0].addedNodes[0] === child, seen[0].removedNodes.length, seen[0].previousSibling], [true, true, 0, null]);
    assertEqual(seen.slice(1, 5).map((r) => [r.target === child, r.attributeName, r.oldValue]), [[true, 'title', null], [true, 'title', 'a'], [true, 'class', null], [true, 'title', 'b']]);
    assertEqual([seen[5].target === child, seen[5].addedNodes[0] === text], [true, true]);
    assertEqual([seen[6].target === text, seen[6].oldValue], [true, 'one']);
    assertEqual([seen[7].addedNodes[0] === before, seen[7].nextSibling === child, seen[7].previousSibling], [true, true, null]);
    assertEqual([seen[8].removedNodes[0] === child, seen[8].previousSibling === before, seen[8].nextSibling], [true, true, null]);

    // Without subtree only the node itself counts; a filter names the attributes; old values are not kept unless asked for.
    seen.length = 0;
    observer.disconnect();
    observer.observe(root, {attributeFilter: ['id']});
    root.id = 'x';
    root.title = 'y';
    before.id = 'z';
    root.appendChild(document.createElement('b'));
    assertEqual(observer.takeRecords().map((r) => [r.type, r.attributeName, r.oldValue]), [['attributes', 'id', null]]);
    await Promise.resolve();
    assertEqual(seen.length, 0, 'takeRecords() empties the queue');

    // After disconnect() nothing comes, also not what was queued.
    root.id = 'again';
    observer.disconnect();
    root.id = 'later';
    await Promise.resolve();
    assertEqual(seen.length, 0);

    // Two observers of one node; one that observes a node twice gets a record once.
    const counts = [0, 0];
    const first = new MutationObserver((records) => { counts[0] += records.length; });
    const second = new MutationObserver((records) => { counts[1] += records.length; });
    first.observe(root, {childList: true, subtree: true});
    first.observe(before, {childList: true});
    second.observe(before, {childList: true});
    before.appendChild(document.createElement('u'));
    await Promise.resolve();
    assertEqual(counts, [1, 1]);
    first.disconnect();
    second.disconnect();

    let error;
    try { new MutationObserver(() => {}).observe(root, {}); } catch (e) { error = e; }
    assert(error instanceof TypeError, 'options that observe nothing');
});
