// The HTML parser: the text of a document, or of a fragment (innerHTML),
// becomes nodes (https://html.spec.whatwg.org/multipage/parsing.html).
//
// The tokenizer follows the standard: tags, attributes, comments, the
// doctype, character references, and the text of <script>, <style>, <title>
// and <textarea>, which is not markup.
//
// The tree builder follows the standard for the frame of a document (<html>,
// <head> and <body> are made when their tags are missing), for end tags that
// may be left out (<p>, <li>, <dd>, <dt>, <option>, table rows and cells,
// headings) and for SVG and MathML.  It leaves out the parts of the standard
// that repair markup which is wrong (docs/compatibility.md lists them):
//  - formatting elements (<b>, <i>, <a>, ...) are ordinary elements: they
//    are not opened again after a block closed them, and the "adoption agency
//    algorithm" for '<b><p></b></p>' does not exist;
//  - what stands in a <table> without being a row or a cell stays in the
//    table ("foster parenting" moves it in front of the table);
//  - <template> has no content fragment, <select> and <form> have no rules of
//    their own, and <frameset> documents are not known;
//  - there are no parse errors and no quirks mode.
// Installed in windows.
(function (native, internal) {
    'use strict';
    const {Text, Comment, DocumentType, HTMLElement, SVGElement, MathMLElement, voidElements} = internal;
    const SVG = 'http://www.w3.org/2000/svg', MATHML = 'http://www.w3.org/1998/Math/MathML';
    const set = (names) => new Set(names.split(' '));

    // ------------------------------------------------ character references
    let entities = null; // name -> text, made from the table at the first use
    const namedReference = (name) => {
        if (!entities) {
            entities = new Map();
            for (const entry of internal.htmlEntityTable.trim().split(/\s+/)) {
                const colon = entry.indexOf(':');
                entities.set(entry.slice(0, colon), String.fromCodePoint(...entry.slice(colon + 1).split(',').map((hex) => parseInt(hex, 16))));
            }
        }
        return entities.get(name);
    };
    // What the numbers 0x80 to 0x9F mean: the characters of windows-1252.
    const windows1252 = [0x20AC, 0x81, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x8D, 0x017D, 0x8F,
        0x90, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x9D, 0x017E, 0x0178];
    const numericReference = (code) => {
        if (code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return '�';
        if (code >= 0x80 && code <= 0x9F) code = windows1252[code - 0x80];
        return String.fromCodePoint(code);
    };
    const reference = /&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z0-9]+)(;?))/g;
    // Text with its character references replaced.  A name without ';' is one
    // of the old ones (&amp, &copy); in an attribute value it stays as it is
    // when a letter, a digit or '=' follows, so that '?a=1&copy=2' is kept.
    const decode = (text, inAttribute) => {
        if (!text.includes('&')) return text;
        return text.replace(reference, (match, hex, decimal, name, semicolon, offset) => {
            if (hex !== undefined) return numericReference(parseInt(hex.slice(-8), 16));
            if (decimal !== undefined) return numericReference(parseInt(decimal.slice(-10), 10));
            if (semicolon) {
                const whole = namedReference(`${name};`);
                if (whole !== undefined) return whole;
            }
            // The longest old name that begins the run of letters; the longest of them has six.
            for (let length = Math.min(name.length, 6); length > 1; length--) {
                const value = namedReference(name.slice(0, length));
                if (value === undefined) continue;
                const next = text[offset + 1 + length] ?? '';
                if (inAttribute && /[=0-9a-zA-Z]/.test(next)) return match;
                return value + name.slice(length) + semicolon;
            }
            return match;
        });
    };

    // ------------------------------------------------------------ elements
    // The names and attributes of SVG that are not in lower case; the tokenizer makes everything lower case.
    const adjusted = (names) => new Map(names.split(' ').map((name) => [name.toLowerCase(), name]));
    const svgNames = adjusted('altGlyph altGlyphDef altGlyphItem animateColor animateMotion animateTransform clipPath feBlend feColorMatrix '
        + 'feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB '
        + 'feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile '
        + 'feTurbulence foreignObject glyphRef linearGradient radialGradient textPath');
    const svgAttributes = adjusted('attributeName attributeType baseFrequency baseProfile calcMode clipPathUnits diffuseConstant edgeMode '
        + 'filterUnits glyphRef gradientTransform gradientUnits kernelMatrix kernelUnitLength keyPoints keySplines keyTimes lengthAdjust '
        + 'limitingConeAngle markerHeight markerUnits markerWidth maskContentUnits maskUnits numOctaves pathLength patternContentUnits '
        + 'patternTransform patternUnits pointsAtX pointsAtY pointsAtZ preserveAlpha preserveAspectRatio primitiveUnits refX refY repeatCount '
        + 'repeatDur requiredExtensions requiredFeatures specularConstant specularExponent spreadMethod startOffset stdDeviation stitchTiles '
        + 'surfaceScale systemLanguage tableValues targetX targetY textLength viewBox viewTarget xChannelSelector yChannelSelector zoomAndPan');
    // HTML tags that end SVG or MathML content when they appear in it.
    const breakout = set('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p '
        + 'pre ruby s small span strong strike sub sup table tt u ul var');

    // The standard's "special" elements: an end tag does not reach past one of them.
    const special = set('address applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details '
        + 'dir div dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input '
        + 'keygen li link listing main marquee menu meta nav noembed noframes noscript object ol p param plaintext pre script search section select '
        + 'source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp');
    // Where a search for an open element stops ("has an element in scope").
    const scopeEnd = set('applet caption html table td th marquee object template');
    // A start tag of these closes an open <p>.
    const closesP = set('address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer header hgroup main menu '
        + 'nav ol p search section summary ul h1 h2 h3 h4 h5 h6 pre listing form table hr xmp plaintext li dd dt');
    const headings = set('h1 h2 h3 h4 h5 h6');
    // End tags that close their element when it is in scope, with what was left open inside it.
    const blockEnd = set('address article aside blockquote button center details dialog dir div dl fieldset figcaption figure footer form header '
        + 'hgroup listing main menu nav ol pre search section summary ul applet marquee object');
    // Elements whose end tag may be left out: they end where their parent ends.
    const impliedEnd = set('dd dt li optgroup option p rb rp rt rtc');
    // Elements whose text is not markup: character references count (RCDATA) or not (RAWTEXT, script).
    const rawKinds = {title: 'rcdata', textarea: 'rcdata', style: 'rawtext', xmp: 'rawtext', iframe: 'rawtext', noembed: 'rawtext', noframes: 'rawtext',
        noscript: 'rawtext', script: 'script', plaintext: 'plaintext'};
    const inHeadTags = set('base basefont bgsound link meta noframes script style title');
    const tableParts = set('caption col colgroup tbody td tfoot th thead tr');
    const tableSections = set('tbody thead tfoot');
    const whitespace = /^[\t\n\f\r ]*/;
    const P = set('p'), BUTTON = set('button'), LI = set('li'), LISTS = set('ol ul'), DD_DT = set('dd dt'), RUBY = set('ruby');
    const isForeign = (node) => node instanceof SVGElement || node instanceof MathMLElement;

    class Parser {
        // `document`: the document to fill, or null for a fragment whose nodes go into `root`.
        // `context`: for a fragment, the element whose innerHTML this is.
        constructor(source, {document = null, root = null, context = null}) {
            // "Preprocessing the input stream": a line ends with one LF.
            this.source = source.replace(/\r\n?/g, '\n');
            this.at = 0;
            this.document = document;
            this.fragment = !document;
            this.owner = internal.document;
            // The open elements; the last is the current node.  Of a fragment the first is where its nodes go.
            this.stack = this.fragment ? [root] : [];
            this.mode = this.fragment ? 'inBody' : 'initial';
            this.returnMode = '';
            this.head = null;
            this.headPushed = false;  // the head is on the stack again for an element that came after it
            this.raw = null;          // {name, kind}: the tokenizer is inside an element whose text is not markup
            this.skipNewline = false; // the newline right after <pre> or <textarea> is not text
            this.contextName = context instanceof HTMLElement ? context.localName : '';
            this.done = false;
            if (rawKinds[this.contextName]) this.raw = {name: this.contextName, kind: rawKinds[this.contextName], fragment: true};
        }

        get current() { return this.stack.at(-1); }

        // -------------------------------------------------------- tokenizer
        // The next token, or null at the end of the text:
        // {type: 'text', data}, {type: 'start', name, attributes, selfClosing},
        // {type: 'end', name}, {type: 'comment', data}, {type: 'doctype', name, publicId, systemId}.
        next() {
            const s = this.source, i = this.at;
            if (i >= s.length) return null;
            if (this.raw) return this.rawText();
            if (s[i] !== '<') {
                let end = s.indexOf('<', i);
                if (end < 0) end = s.length;
                this.at = end;
                return {type: 'text', data: decode(s.slice(i, end), false)};
            }
            const c = s[i + 1] ?? '';
            if (/[a-zA-Z]/.test(c)) return this.tag(i + 1, 'start');
            if (c === '/') {
                if (/[a-zA-Z]/.test(s[i + 2] ?? '')) return this.tag(i + 2, 'end');
                if (s[i + 2] === '>') { this.at = i + 3; return this.next(); } // '</>' is nothing
                if (i + 2 >= s.length) { this.at = s.length; return {type: 'text', data: '</'}; }
                return this.bogusComment(i + 2);
            }
            if (c === '!') {
                if (s.startsWith('--', i + 2)) return this.comment(i + 4);
                if (/^doctype/i.test(s.slice(i + 2, i + 9))) return this.doctype(i + 9);
                // In SVG and MathML a CDATA section is text; in HTML it is a comment.
                if (s.startsWith('[CDATA[', i + 2) && isForeign(this.current)) {
                    let end = s.indexOf(']]>', i + 9);
                    if (end < 0) end = s.length;
                    this.at = Math.min(end + 3, s.length);
                    return {type: 'text', data: s.slice(i + 9, end)};
                }
                return this.bogusComment(i + 2);
            }
            if (c === '?') return this.bogusComment(i + 1);
            // A '<' that begins no tag is text.
            let end = s.indexOf('<', i + 1);
            if (end < 0) end = s.length;
            this.at = end;
            return {type: 'text', data: decode(s.slice(i, end), false)};
        }
        // '<!-- ... -->'; `from` is after '<!--'.
        comment(from) {
            const s = this.source;
            // '<!-->' and '<!--->' are empty comments.
            if (s[from] === '>') { this.at = from + 1; return {type: 'comment', data: ''}; }
            if (s.startsWith('->', from)) { this.at = from + 2; return {type: 'comment', data: ''}; }
            const m = /--!?>/g;
            m.lastIndex = from;
            const found = m.exec(s);
            if (!found) {
                // Not closed: the rest of the text, without a '--' or '-' at its very end.
                this.at = s.length;
                return {type: 'comment', data: s.slice(from).replace(/--?!?$/, '')};
            }
            this.at = found.index + found[0].length;
            return {type: 'comment', data: s.slice(from, found.index)};
        }
        // '<!x>', '<?x>', '</ x>': a comment up to the next '>'.
        bogusComment(from) {
            const s = this.source;
            let end = s.indexOf('>', from);
            if (end < 0) end = s.length;
            this.at = Math.min(end + 1, s.length);
            return {type: 'comment', data: s.slice(from, end)};
        }
        doctype(from) {
            const s = this.source;
            let end = s.indexOf('>', from);
            if (end < 0) end = s.length;
            this.at = Math.min(end + 1, s.length);
            const m = /^\s*([^\s]*)(?:\s+public\s*(?:"([^"]*)"|'([^']*)')(?:\s*(?:"([^"]*)"|'([^']*)'))?|\s+system\s*(?:"([^"]*)"|'([^']*)'))?/i.exec(s.slice(from, end));
            return {type: 'doctype', name: m[1].toLowerCase(), publicId: m[2] ?? m[3] ?? '', systemId: m[4] ?? m[5] ?? m[6] ?? m[7] ?? ''};
        }
        // A start or end tag; `from` is at the first letter of its name.
        tag(from, type) {
            const s = this.source;
            let i = from;
            while (i < s.length && !/[\t\n\f />]/.test(s[i])) i++;
            const token = {type, name: s.slice(from, i).toLowerCase().replace(/\0/g, '�'), attributes: [], selfClosing: false};
            const seen = new Set();
            for (;;) {
                while (i < s.length && /[\t\n\f ]/.test(s[i])) i++;
                // A tag that the text ends in is dropped.
                if (i >= s.length) { this.at = s.length; return null; }
                if (s[i] === '>') { i++; break; }
                if (s[i] === '/') {
                    i++;
                    if (s[i] === '>') { token.selfClosing = true; i++; break; }
                    continue;
                }
                // The name: an '=' at its start belongs to it.
                const nameStart = i++;
                while (i < s.length && !/[\t\n\f />=]/.test(s[i])) i++;
                const name = s.slice(nameStart, i).toLowerCase().replace(/\0/g, '�');
                while (i < s.length && /[\t\n\f ]/.test(s[i])) i++;
                let value = '';
                if (s[i] === '=') {
                    i++;
                    while (i < s.length && /[\t\n\f ]/.test(s[i])) i++;
                    const quote = s[i];
                    if (quote === '"' || quote === "'") {
                        let end = s.indexOf(quote, i + 1);
                        if (end < 0) { this.at = s.length; return null; }
                        value = s.slice(i + 1, end);
                        i = end + 1;
                    } else {
                        const valueStart = i;
                        while (i < s.length && !/[\t\n\f >]/.test(s[i])) i++;
                        value = s.slice(valueStart, i);
                    }
                }
                // Of two attributes with one name the first counts.
                if (!seen.has(name)) { seen.add(name); token.attributes.push([name, decode(value, true)]); }
            }
            this.at = i;
            return token;
        }
        // The text of the element named in this.raw, up to its end tag.
        rawText() {
            const s = this.source, {name, kind} = this.raw;
            let end = -1;
            if (kind === 'script') end = this.scriptEnd();
            else if (kind !== 'plaintext') {
                const closing = new RegExp(`</${name}(?=[\\t\\n\\f />])`, 'gi');
                closing.lastIndex = this.at;
                end = closing.exec(s)?.index ?? -1;
            }
            const from = this.at;
            // Of a fragment the text is the whole content: there is no end tag to find.
            if (end < 0 || this.raw.fragment) end = s.length;
            this.at = end;
            this.raw = null;
            if (end === from) return this.next();
            const data = s.slice(from, end).replace(/\0/g, '�');
            return {type: 'text', data: kind === 'rcdata' ? decode(data, false) : data};
        }
        // Where the text of a script ends: at '</script', but not at one
        // between '<!--' and '-->' that follows a '<script' there (the
        // standard's "script data double escaped" states).
        scriptEnd() {
            const part = /<!--|-->|<\/?script(?=[\t\n\f />])/gi;
            part.lastIndex = this.at;
            let state = 0; // 1: after '<!--'; 2: after '<script' in that
            for (let m; (m = part.exec(this.source));) {
                const found = m[0].toLowerCase();
                if (found === '<!--') {
                    // The two dashes may begin the '-->' that ends it: '<!-->'.
                    if (state === 0) { state = 1; part.lastIndex = m.index + 2; }
                } else if (found === '-->') state = 0;
                else if (found === '<script') { if (state === 1) state = 2; }
                else if (state === 2) state = 1;
                else return m.index;
            }
            return -1;
        }

        // ------------------------------------------------------ tree builder
        // Parses on.  Returns a <script> element when the parser of a
        // document has come to its end tag: the caller runs the script and
        // calls again.  Returns null when everything is parsed.
        run() {
            while (!this.done) {
                const token = this.next() ?? {type: 'eof'};
                const script = this.process(token);
                if (script) return script;
            }
            return null;
        }

        createElement(token, namespace) {
            let element;
            if (namespace === SVG) element = new SVGElement(svgNames.get(token.name) ?? token.name);
            else if (namespace === MATHML) element = new MathMLElement(token.name);
            else {
                // A name the DOM cannot make an element of ('<a:b>' is fine, '<a"b>' too): all are valid to the parser.
                try { element = this.owner.createElement(token.name); } catch (error) { element = new HTMLElement(token.name); }
            }
            for (const [name, value] of token.attributes) {
                const attribute = namespace === SVG ? svgAttributes.get(name) ?? name : namespace === MATHML && name === 'definitionurl' ? 'definitionURL' : name;
                element.setAttribute(attribute, value);
            }
            if (element.localName === 'script' && element instanceof HTMLElement) {
                const state = internal.scriptState(element);
                state.forceAsync = false;
                // The script of a fragment never runs; the script of a document is run by who called the parser.
                if (this.fragment || this.document !== internal.document) state.started = true;
                else state.parserInserted = true;
            }
            return element;
        }
        insert(token, namespace) {
            const element = this.createElement(token, namespace);
            this.current.appendChild(element);
            this.stack.push(element);
            return element;
        }
        insertText(data) {
            if (this.skipNewline) {
                this.skipNewline = false;
                if (data[0] === '\n') data = data.slice(1);
            }
            if (!data) return;
            const parent = this.current, last = parent.lastChild;
            if (last instanceof Text) last.data += data;
            else parent.appendChild(new Text(data));
        }
        mergeAttributes(element, token) {
            for (const [name, value] of token.attributes) if (element && !element.hasAttribute(name)) element.setAttribute(name, value);
        }
        // The element on the stack with one of `names`, searched from the
        // current node down to a boundary of the scope; the bottom of the
        // stack is always a boundary.
        inScope(names, alsoEnds) {
            for (let i = this.stack.length - 1; i > 0 || (i === 0 && !this.fragment); i--) {
                const node = this.stack[i];
                if (!(node instanceof HTMLElement)) { if (/^(foreignObject|desc|title|mi|mo|mn|ms|mtext|annotation-xml)$/.test(node.localName)) return null; continue; }
                if (names.has(node.localName)) return node;
                if (scopeEnd.has(node.localName) || alsoEnds?.has(node.localName)) return null;
            }
            return null;
        }
        // Pops down to and including `element`.
        popThrough(element) {
            while (this.stack.length > (this.fragment ? 1 : 0) && this.stack.pop() !== element);
        }
        // "Generate implied end tags", but not for `except`.
        closeImplied(except) {
            while (this.stack.length > 1 && this.current instanceof HTMLElement && impliedEnd.has(this.current.localName) && this.current.localName !== except) this.stack.pop();
        }
        closeP() {
            const p = this.inScope(P, BUTTON);
            if (p) { this.closeImplied('p'); this.popThrough(p); }
        }
        // An element whose text is not markup: the tokenizer reads up to its
        // end tag, and the mode comes back after that.
        rawElement(token) {
            const element = this.insert(token);
            // Where in the document the text of a script begins: for the lines in its stack traces.
            if (token.name === 'script') internal.scriptState(element).line = this.source.slice(0, this.at).split('\n').length - 1;
            this.raw = {name: token.name, kind: rawKinds[token.name]};
            this.returnMode = this.mode;
            this.mode = 'text';
        }

        process(token) {
            for (;;) {
                const again = this[this.mode](token);
                if (again !== true) return again ?? null;
            }
        }
        // Each mode handles a token and returns true when the token is to be
        // handled again in the mode it has set.

        initial(token) {
            if (token.type === 'text') {
                token.data = token.data.replace(whitespace, '');
                if (!token.data) return false;
            } else if (token.type === 'comment') {
                this.document.appendChild(new Comment(token.data));
                return false;
            } else if (token.type === 'doctype') {
                this.document.appendChild(new DocumentType(token.name, token.publicId, token.systemId));
                this.mode = 'beforeHtml';
                return false;
            }
            this.mode = 'beforeHtml';
            return true;
        }
        beforeHtml(token) {
            if (token.type === 'doctype') return false;
            if (token.type === 'comment') { this.document.appendChild(new Comment(token.data)); return false; }
            if (token.type === 'text') {
                token.data = token.data.replace(whitespace, '');
                if (!token.data) return false;
            }
            if (token.type === 'end' && !/^(head|body|html|br)$/.test(token.name)) return false;
            const own = token.type === 'start' && token.name === 'html';
            const html = this.createElement(own ? token : {name: 'html', attributes: []});
            this.document.appendChild(html);
            this.stack.push(html);
            this.mode = 'beforeHead';
            return !own;
        }
        beforeHead(token) {
            if (token.type === 'doctype') return false;
            if (token.type === 'comment') { this.current.appendChild(new Comment(token.data)); return false; }
            if (token.type === 'text') {
                token.data = token.data.replace(whitespace, '');
                if (!token.data) return false;
            }
            if (token.type === 'start' && token.name === 'html') return this.inBody(token);
            if (token.type === 'end' && !/^(head|body|html|br)$/.test(token.name)) return false;
            const own = token.type === 'start' && token.name === 'head';
            this.head = this.insert(own ? token : {name: 'head', attributes: []});
            this.mode = 'inHead';
            return !own;
        }
        inHead(token) {
            if (token.type === 'doctype') return false;
            if (token.type === 'comment') { this.current.appendChild(new Comment(token.data)); return false; }
            if (token.type === 'text') {
                const space = whitespace.exec(token.data)[0];
                this.insertText(space);
                token.data = token.data.slice(space.length);
                if (!token.data) return false;
            } else if (token.type === 'start') {
                if (token.name === 'html') return this.inBody(token);
                if (inHeadTags.has(token.name) || token.name === 'noscript') {
                    if (rawKinds[token.name]) this.rawElement(token);
                    else { this.insert(token); this.stack.pop(); }
                    return false;
                }
                if (token.name === 'head') return false;
            } else if (token.type === 'end') {
                if (token.name === 'head') { this.stack.pop(); this.mode = 'afterHead'; return false; }
                if (!/^(body|html|br)$/.test(token.name)) return false;
            }
            this.stack.pop();
            this.mode = 'afterHead';
            return true;
        }
        afterHead(token) {
            if (token.type === 'doctype') return false;
            if (token.type === 'comment') { this.current.appendChild(new Comment(token.data)); return false; }
            if (token.type === 'text') {
                const space = whitespace.exec(token.data)[0];
                this.insertText(space);
                token.data = token.data.slice(space.length);
                if (!token.data) return false;
            } else if (token.type === 'start') {
                if (token.name === 'html') return this.inBody(token);
                if (token.name === 'body') { this.insert(token); this.mode = 'inBody'; return false; }
                if (inHeadTags.has(token.name)) {
                    // What belongs in the head goes there, also after the head ended.
                    this.stack.push(this.head);
                    if (rawKinds[token.name]) { this.rawElement(token); this.headPushed = true; }
                    else { this.insert(token); this.stack.pop(); this.stack.pop(); }
                    return false;
                }
                if (token.name === 'head') return false;
            } else if (token.type === 'end' && !/^(body|html|br)$/.test(token.name)) return false;
            this.insert({name: 'body', attributes: []});
            this.mode = 'inBody';
            return true;
        }
        // Inside an element whose text is not markup: its text, then its end tag.
        text(token) {
            if (token.type === 'text') { this.insertText(token.data); return false; }
            const element = this.stack.pop();
            if (this.headPushed) { this.headPushed = false; this.stack.pop(); }
            this.mode = this.returnMode;
            this.skipNewline = false;
            // The end of the text without an end tag: the token is for what is around the element.
            if (token.type !== 'end') return true;
            const state = element.localName === 'script' && element instanceof HTMLElement ? internal.scriptState(element) : null;
            return state?.parserInserted ? element : false;
        }
        afterBody(token) {
            if (token.type === 'comment') { this.stack[0].appendChild(new Comment(token.data)); return false; }
            if (token.type === 'doctype') return false;
            if (token.type === 'eof') { this.done = true; return false; }
            if (token.type === 'end' && token.name === 'html') { this.mode = 'afterAfterBody'; return false; }
            if (token.type === 'text' && !token.data.replace(whitespace, '')) return this.inBody(token);
            if (token.type === 'start' && token.name === 'html') return this.inBody(token);
            this.mode = 'inBody';
            return true;
        }
        afterAfterBody(token) {
            if (token.type === 'comment') { this.document.appendChild(new Comment(token.data)); return false; }
            if (token.type === 'doctype') return false;
            if (token.type === 'eof') { this.done = true; return false; }
            if (token.type === 'text' && !token.data.replace(whitespace, '')) return this.inBody(token);
            if (token.type === 'start' && token.name === 'html') return this.inBody(token);
            this.mode = 'inBody';
            return true;
        }

        inBody(token) {
            if (token.type === 'eof') { this.done = true; return false; }
            if (token.type === 'doctype') return false;
            if (token.type === 'comment') { this.current.appendChild(new Comment(token.data)); return false; }
            if (token.type === 'text') { this.insertText(token.data); return false; }
            if (isForeign(this.current) && this.foreign(token)) return false;
            return token.type === 'start' ? this.startTag(token) : this.endTag(token);
        }
        // A tag while the current node is an SVG or MathML element.  True when it was handled here.
        foreign(token) {
            const current = this.current, name = token.name;
            const namespace = current instanceof SVGElement ? SVG : MATHML;
            // HTML content inside: the content of <foreignObject>, <desc>, <title>, and of MathML's text elements.
            const integration = namespace === SVG ? /^(foreignObject|desc|title)$/.test(current.localName) : /^(mi|mo|mn|ms|mtext)$/.test(current.localName);
            if (token.type === 'start') {
                if (integration && !(namespace === MATHML && /^(mglyph|malignmark)$/.test(name))) return false;
                if (breakout.has(name) || (name === 'font' && token.attributes.some(([key]) => /^(color|face|size)$/.test(key)))) {
                    // The HTML tag ends the foreign content it stands in.
                    while (this.stack.length > 1 && !(this.current instanceof HTMLElement)
                        && !/^(foreignObject|desc|title|mi|mo|mn|ms|mtext)$/.test(this.current.localName)) this.stack.pop();
                    return false;
                }
                this.insert(token, name === 'svg' ? SVG : name === 'math' ? MATHML : namespace);
                if (token.selfClosing) this.stack.pop();
                return true;
            }
            // An end tag closes the nearest foreign element of that name, whatever the case of its letters.
            for (let i = this.stack.length - 1; i > 0; i--) {
                const node = this.stack[i];
                if (node instanceof HTMLElement) return false;
                if (node.localName.toLowerCase() === name) { this.popThrough(node); return true; }
            }
            return true;
        }
        // The parts of a table: each ends the parts that cannot contain it,
        // and the parts it needs around it are made (<tbody>, <tr>).
        tablePart(token) {
            const name = token.name;
            const bottom = this.fragment ? 1 : 0;
            const table = this.stack.findLast((node, i) => i >= bottom && node instanceof HTMLElement && node.localName === 'table');
            // In a fragment the context element stands for what is around it (tr.innerHTML = '<td>').
            const rootName = this.fragment ? this.contextName : '';
            if (!table && !(this.fragment && (tableParts.has(rootName) || rootName === 'table'))) return false; // not in a table: the tag is ignored
            const nameOf = (node) => (node === this.stack[0] && this.fragment ? rootName : node instanceof HTMLElement ? node.localName : '');
            const popTo = (names) => { while (this.stack.length > bottom && !names.has(nameOf(this.current))) this.stack.pop(); };
            if (name === 'td' || name === 'th') {
                popTo(set('tr tbody thead tfoot table'));
                if (nameOf(this.current) === 'table') this.insert({name: 'tbody', attributes: []});
                if (tableSections.has(nameOf(this.current))) this.insert({name: 'tr', attributes: []});
            } else if (name === 'tr') {
                popTo(set('tbody thead tfoot table'));
                if (nameOf(this.current) === 'table') this.insert({name: 'tbody', attributes: []});
            } else if (name === 'col') {
                popTo(set('colgroup table'));
                if (nameOf(this.current) === 'table') this.insert({name: 'colgroup', attributes: []});
                this.insert(token);
                this.stack.pop();
                return false;
            } else popTo(set('table'));
            this.insert(token);
            return false;
        }
        startTag(token) {
            const name = token.name;
            if (name === 'html') { if (!this.fragment) this.mergeAttributes(this.stack[0], token); return false; }
            if (name === 'body') { if (!this.fragment && this.stack[1]?.localName === 'body') this.mergeAttributes(this.stack[1], token); return false; }
            if (name === 'head' || name === 'frameset' || name === 'frame') return false;
            if (tableParts.has(name)) return this.tablePart(token);
            if (closesP.has(name)) this.closeP();
            if (headings.has(name) && headings.has(this.current.localName) && this.current instanceof HTMLElement && this.stack.length > 1) this.stack.pop();
            if (name === 'li' || name === 'dd' || name === 'dt') {
                // An open item of the same list ends here.
                const ends = name === 'li' ? LI : DD_DT;
                for (let i = this.stack.length - 1; i > 0; i--) {
                    const node = this.stack[i];
                    if (!(node instanceof HTMLElement)) break;
                    if (ends.has(node.localName)) { this.closeImplied(node.localName); this.popThrough(node); break; }
                    if (special.has(node.localName) && !/^(address|div|p)$/.test(node.localName)) break;
                }
                this.closeP();
            } else if (name === 'button' || name === 'a' || name === 'nobr') {
                // One cannot be inside another: the open one ends.
                const open = this.inScope(set(name), null);
                if (open) { this.closeImplied(); this.popThrough(open); }
            } else if (name === 'option' || name === 'optgroup') {
                if (this.current.localName === 'option' && this.stack.length > 1) this.stack.pop();
                if (name === 'optgroup' && this.current.localName === 'optgroup' && this.stack.length > 1) this.stack.pop();
            } else if (name === 'rb' || name === 'rtc') {
                if (this.inScope(RUBY, null)) this.closeImplied();
            } else if (name === 'rp' || name === 'rt') {
                if (this.inScope(RUBY, null)) this.closeImplied('rtc');
            }
            if (name === 'svg' || name === 'math') {
                this.insert(token, name === 'svg' ? SVG : MATHML);
                if (token.selfClosing) this.stack.pop();
                return false;
            }
            if (rawKinds[name]) {
                this.rawElement(token);
                if (name === 'textarea') this.skipNewline = true;
                return false;
            }
            if (name === 'image') token.name = 'img'; // an old name the standard keeps
            this.insert(token);
            if (voidElements.has(token.name)) this.stack.pop();
            else if (name === 'pre' || name === 'listing') this.skipNewline = true;
            return false;
        }
        endTag(token) {
            const name = token.name;
            if (name === 'body' || name === 'html') {
                if (this.fragment || this.stack[1]?.localName !== 'body') return false;
                this.mode = 'afterBody';
                return name === 'html';
            }
            if (name === 'br') return this.startTag({type: 'start', name: 'br', attributes: [], selfClosing: false});
            if (name === 'p') {
                // '</p>' without a <p> is an empty paragraph.
                if (!this.inScope(P, BUTTON)) this.insert({name: 'p', attributes: []});
                this.closeP();
                return false;
            }
            let scoped = null;
            if (name === 'li') scoped = this.inScope(LI, LISTS);
            else if (name === 'dd' || name === 'dt' || blockEnd.has(name)) scoped = this.inScope(set(name), null);
            else if (headings.has(name)) scoped = this.inScope(headings, null);
            else if (name === 'table' || tableParts.has(name)) {
                // In a table everything that is open inside the part ends with it.
                for (let i = this.stack.length - 1; i > (this.fragment ? 0 : -1); i--) {
                    if (this.stack[i] instanceof HTMLElement && this.stack[i].localName === name) { this.popThrough(this.stack[i]); break; }
                    if (this.stack[i] instanceof HTMLElement && this.stack[i].localName === 'table') break;
                }
                return false;
            } else {
                // Any other end tag: the nearest open element of that name, unless a special element is in the way.
                for (let i = this.stack.length - 1; i > (this.fragment ? 0 : -1); i--) {
                    const node = this.stack[i];
                    if (node instanceof HTMLElement && node.localName === name) { this.closeImplied(name); this.popThrough(node); break; }
                    if (node instanceof HTMLElement && special.has(node.localName)) break;
                }
                return false;
            }
            if (scoped) { this.closeImplied(name); this.popThrough(scoped); }
            return false;
        }
    }

    internal.html = {
        // The parser of a whole document: fills `document`, which must be empty.  The caller drives it with run().
        documentParser(document, text) { return new Parser(text, {document}); },
        // The same for a document whose scripts never run (DOMParser).
        parseDocument(document, text) { new Parser(text, {document}).run(); },
        // The nodes of `text` as children of `element` (innerHTML).  Their scripts never run.
        parseFragment(element, text) { new Parser(text, {root: element, context: element}).run(); },
        decodeReferences: decode,
    };
})
