'use strict';
// tests/page/slow.html: scripts and an image that arrive late (from a web server).

test('the parser waits for a blocking script, DOMContentLoaded for the deferred, load for all', () => {
    const at = (entry) => { const index = log.indexOf(entry); assert(index >= 0, `${entry} in ${JSON.stringify(log)}`); return index; };
    assert(at('blocking slow&delay=300') < at('inline after blocking'), 'the parser waits for a blocking script');
    // Deferred scripts and modules run in the order of the document, however late the first arrives.
    assert(at('inline after blocking') < at('deferred slow&delay=400'), 'deferred scripts run after the parser');
    assert(at('deferred slow&delay=400') < at('deferred fast'), 'deferred scripts keep their order');
    assert(at('deferred fast') < at('module module&delay=100'), 'a module is deferred too');
    assert(at('module module&delay=100') < at('DOMContentLoaded'), 'DOMContentLoaded waits for the deferred scripts');
    assert(at('async fast') < at('load') && at('async slow&delay=700') < at('load'), 'load waits for the async scripts');
    assert(at('image') < at('load'), 'load waits for the image');
    assertEqual(at('load'), log.length - 1);
    if (location.protocol !== 'file:') {
        assert(at('async fast') < at('blocking slow&delay=300'), 'an async script does not wait for the parser');
        assert(at('DOMContentLoaded') < at('async slow&delay=700'), 'DOMContentLoaded does not wait for an async script');
        assert(at('DOMContentLoaded') < at('image'), 'DOMContentLoaded does not wait for an image');
    }
});
