'use strict';
// tests/page/dynamic.html: script elements that a script puts into the document.

test('an inline script runs at its insertion, the others before the load event', () => {
    assertEqual(log.slice(0, 3), ['inline ran, currentScript inline', 'after the insertion of inline', 'after the insertion of external']);
    assertEqual(log[log.length - 1], 'load');
    for (const entry of ['external', 'load external', 'ordered 1', 'load ordered-1', 'ordered 2', 'load ordered-2', 'module shapes']) {
        assert(log.includes(entry), `${entry} in ${JSON.stringify(log)}`);
    }
    assert(log.indexOf('ordered 1') < log.indexOf('ordered 2'), 'async = false keeps the order');
    assert(log.indexOf('load ordered-1') < log.indexOf('ordered 2'), 'load of one before the next runs');
});

test('the async property of a script made by a script', () => {
    const script = document.createElement('script');
    assertEqual([script.async, script.hasAttribute('async')], [true, false]);
    script.async = false;
    assertEqual([script.async, script.hasAttribute('async')], [false, false]);
    script.async = true;
    assertEqual([script.async, script.hasAttribute('async')], [true, true]);
    assertEqual(document.querySelector('script').async, false, 'a script of the parser without the attribute');
});

test('after the load: scripts still run, once each', async () => {
    log.length = 0;
    const inline = add({id: 'late'}, "log.push('late')");
    assertEqual(log, ['late']);
    // Moving it or changing its text does not run it again.
    document.body.appendChild(inline);
    inline.textContent = "log.push('again')";
    assertEqual(log, ['late']);

    // A script without content waits for it: it runs when the src comes.
    const empty = add({id: 'empty'});
    assertEqual(log, ['late']);
    await new Promise((resolve) => { empty.addEventListener('load', resolve); empty.src = 'files/log.js?late%20external'; });
    assertEqual(log, ['late', 'late external', 'load empty']);

    // Not in the document: it does not run.
    const detached = document.createElement('script');
    detached.textContent = "log.push('detached')";
    document.createElement('div').appendChild(detached);
    assertEqual(log.includes('detached'), false);
    document.body.appendChild(detached.parentNode);
    assertEqual(log.includes('detached'), true, 'it runs when its parent enters the document');

    // innerHTML does not run scripts.
    const holder = document.createElement('div');
    document.body.appendChild(holder);
    holder.innerHTML = "<script>log.push('from innerHTML')<\/script>";
    assertEqual(log.includes('from innerHTML'), false);
});

test('a script of the document that had no content runs when a script gives it some', async () => {
    const empty = document.getElementById('empty-in-document');
    log.length = 0;
    empty.textContent = "log.push('filled')";
    assertEqual(log, ['filled']);
});
