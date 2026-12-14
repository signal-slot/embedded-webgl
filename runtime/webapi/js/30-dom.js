// A minimal DOM: a node tree, attributes, class lists, inline style storage,
// box sizes and event dispatch.  There is no CSS and no layout
// (docs/research/web-platform.md, section 4).  HTML text becomes nodes in
// js/32-html-parser.js; a whole page is loaded by js/43-page.js.
// Installed on the main thread only.
(function (native, internal) {
    'use strict';
    const {Event, EventTarget, DOMException} = internal;
    // The runtime's own timers and encoding do not go through what the page later assigns to these names.
    const {setTimeout, btoa, Blob} = globalThis;

    // internal.domVersion grows with every change of the document that
    // something outside of the page may show: the tree, attributes, text,
    // and what hides an element.  The overlay (js/42-overlay.js) reads the
    // document again only when it has grown.
    internal.domVersion = 0;
    internal.treeVersion = 0; // grows when a node enters or leaves a tree
    const changed = () => { internal.domVersion++; internal.boxesChanged?.(); };

    // ------------------------------------------------ mutation observers
    // What is recorded: children added and removed, attributes set and
    // removed, the data of text nodes.  Not recorded: changes made through
    // element.style (a page moves its elements every frame that way), and
    // changes in a subtree after it left the observed tree.
    const observing = new WeakMap(); // Node -> [{observer, options}]
    const observerState = new WeakMap(); // MutationObserver -> {callback, records, nodes}
    const toDeliver = new Set();
    let anyObserver = false; // nothing is looked up before the first observe()
    const deliverRecords = () => {
        const observers = [...toDeliver];
        toDeliver.clear();
        for (const observer of observers) {
            const state = observerState.get(observer);
            const records = state.records.splice(0);
            if (!records.length) continue;
            try { state.callback.call(observer, records, observer); } catch (error) { internal.reportError(error); }
        }
    };
    // Queues a record for the observers of `target` and of its ancestors.
    const mutated = (type, target, details) => {
        if (!anyObserver) return;
        const told = new Set();
        for (let node = target; node; node = node.parentNode) {
            for (const {observer, options} of observing.get(node) ?? []) {
                if (told.has(observer) || (node !== target && !options.subtree)) continue;
                if (type === 'childList' && !options.childList) continue;
                if (type === 'characterData' && !options.characterData) continue;
                if (type === 'attributes' && (!options.attributes || (options.attributeFilter && !options.attributeFilter.includes(details.attributeName)))) continue;
                told.add(observer);
                const withOld = (type === 'attributes' && options.attributeOldValue) || (type === 'characterData' && options.characterDataOldValue);
                observerState.get(observer).records.push(Object.freeze({
                    type, target, addedNodes: details.addedNodes ?? [], removedNodes: details.removedNodes ?? [],
                    previousSibling: details.previousSibling ?? null, nextSibling: details.nextSibling ?? null,
                    attributeName: details.attributeName ?? null, attributeNamespace: null,
                    oldValue: withOld ? details.oldValue : null,
                }));
                if (!toDeliver.size) queueMicrotask(deliverRecords);
                toDeliver.add(observer);
            }
        }
    };
    class MutationObserver {
        constructor(callback) {
            if (typeof callback !== 'function') throw new TypeError("Failed to construct 'MutationObserver': parameter 1 is not of type 'Function'.");
            observerState.set(this, {callback, records: [], nodes: new Set()});
        }
        observe(target, options = {}) {
            if (!(target instanceof Node)) throw new TypeError("Failed to execute 'observe' on 'MutationObserver': parameter 1 is not of type 'Node'.");
            const o = {
                childList: !!options.childList, subtree: !!options.subtree,
                attributeOldValue: !!options.attributeOldValue, characterDataOldValue: !!options.characterDataOldValue,
                attributeFilter: options.attributeFilter ? [...options.attributeFilter].map(String) : null,
            };
            // As the DOM standard has it: the "old value" and filter options imply their kind.
            o.attributes = options.attributes ?? (o.attributeOldValue || !!o.attributeFilter);
            o.characterData = options.characterData ?? o.characterDataOldValue;
            if (!o.childList && !o.attributes && !o.characterData) {
                throw new TypeError("Failed to execute 'observe' on 'MutationObserver': The options object must set at least one of 'attributes', 'characterData', or 'childList' to true.");
            }
            // Observing a node again replaces the options.
            const list = (observing.get(target) ?? []).filter((r) => r.observer !== this);
            list.push({observer: this, options: o});
            observing.set(target, list);
            observerState.get(this).nodes.add(target);
            anyObserver = true;
        }
        disconnect() {
            const state = observerState.get(this);
            for (const node of state.nodes) observing.set(node, observing.get(node).filter((r) => r.observer !== this));
            state.nodes.clear();
            state.records.length = 0;
        }
        takeRecords() { return observerState.get(this).records.splice(0); }
    }

    // ------------------------------------------------------------- nodes
    const kids = new WeakMap(); // Node -> child array
    const childrenOf = (node) => kids.get(node);
    class Node extends EventTarget {
        static ELEMENT_NODE = 1; static TEXT_NODE = 3; static COMMENT_NODE = 8; static DOCUMENT_NODE = 9;
        static DOCUMENT_TYPE_NODE = 10; static DOCUMENT_FRAGMENT_NODE = 11;
        #parent = null;
        constructor() { super(); kids.set(this, []); }
        get parentNode() { return this.#parent; }
        get parentElement() { return this.#parent instanceof Element ? this.#parent : null; }
        get childNodes() { return childrenOf(this).slice(); }
        get firstChild() { return childrenOf(this)[0] ?? null; }
        get lastChild() { return childrenOf(this).at(-1) ?? null; }
        get nextSibling() { const s = this.#parent ? childrenOf(this.#parent) : []; return s[s.indexOf(this) + 1] ?? null; }
        get previousSibling() { const s = this.#parent ? childrenOf(this.#parent) : []; return s[s.indexOf(this) - 1] ?? null; }
        get isConnected() { return this.getRootNode() instanceof Document; }
        get ownerDocument() { return this instanceof Document ? null : internal.document; }
        hasChildNodes() { return childrenOf(this).length > 0; }
        getRootNode() { let n = this; while (n.parentNode) n = n.parentNode; return n; }
        contains(other) { for (let n = other; n; n = n.parentNode) if (n === this) return true; return false; }
        #adopt(child) {
            if (!(child instanceof Node)) throw new TypeError("parameter 1 is not of type 'Node'.");
            if (child.contains(this)) throw new DOMException('The new child element contains the parent.', 'HierarchyRequestError');
            if (child.#parent) child.#parent.removeChild(child);
            child.#parent = this;
            internal.treeVersion++;
            changed();
            internal.treeChanged?.();
        }
        // After `child` is in its place: a script element that enters the
        // document is prepared to run, and so is one that gets its text (js/43-page.js).
        #inserted(child) {
            if (!internal.nodeInserted) return;
            if (child instanceof Element || child instanceof DocumentFragment) internal.nodeInserted(child);
            else if (this.localName === 'script') internal.nodeInserted(this);
        }
        // A fragment gives its children instead of itself.
        appendChild(child) {
            if (child instanceof DocumentFragment) { for (const c of child.childNodes) this.appendChild(c); return child; }
            this.#adopt(child);
            const list = childrenOf(this);
            list.push(child);
            mutated('childList', this, {addedNodes: [child], previousSibling: list.at(-2)});
            this.#inserted(child);
            return child;
        }
        insertBefore(child, reference) {
            if (reference === null || reference === undefined) return this.appendChild(child);
            if (reference.parentNode !== this) throw new DOMException('The node before which the new node is to be inserted is not a child of this node.', 'NotFoundError');
            if (child === reference) return child;
            if (child instanceof DocumentFragment) { for (const c of child.childNodes) this.insertBefore(c, reference); return child; }
            this.#adopt(child);
            const list = childrenOf(this), at = list.indexOf(reference);
            list.splice(at, 0, child);
            mutated('childList', this, {addedNodes: [child], previousSibling: list[at - 1], nextSibling: reference});
            this.#inserted(child);
            return child;
        }
        removeChild(child) {
            const list = childrenOf(this), i = list.indexOf(child);
            if (i < 0) throw new DOMException('The node to be removed is not a child of this node.', 'NotFoundError');
            list.splice(i, 1);
            child.#parent = null;
            mutated('childList', this, {removedNodes: [child], previousSibling: list[i - 1], nextSibling: list[i]});
            internal.treeVersion++;
            changed();
            internal.treeChanged?.();
            internal.nodeRemoved?.(child);
            return child;
        }
        replaceChild(child, old) { this.insertBefore(child, old); return this.removeChild(old); }
        remove() { if (this.#parent) this.#parent.removeChild(this); }
        replaceWith(...nodes) {
            const parent = this.#parent;
            if (!parent) return;
            const next = this.nextSibling;
            parent.removeChild(this);
            for (const n of nodes) parent.insertBefore(typeof n === 'string' ? new Text(n) : n, next && next.parentNode === parent ? next : null);
        }
        append(...nodes) { for (const n of nodes) this.appendChild(typeof n === 'string' ? new Text(n) : n); }
        prepend(...nodes) { const first = this.firstChild; for (const n of nodes) this.insertBefore(typeof n === 'string' ? new Text(n) : n, first); }
        replaceChildren(...nodes) { for (const c of this.childNodes) this.removeChild(c); this.append(...nodes); }
        // The text of the descendants; comments are not text.
        get textContent() { return childrenOf(this).map((n) => (n instanceof Comment || n instanceof DocumentType ? '' : n.textContent)).join(''); }
        set textContent(value) {
            for (const c of this.childNodes) this.removeChild(c);
            if (value !== null && value !== undefined && String(value) !== '') this.appendChild(new Text(String(value)));
        }
    }
    class Text extends Node {
        #data = '';
        constructor(data = '') { super(); this.#data = String(data); }
        get data() { return this.#data; }
        set data(value) {
            const oldValue = this.#data;
            this.#data = String(value);
            changed();
            mutated('characterData', this, {oldValue});
        }
        get nodeType() { return 3; }
        get nodeName() { return '#text'; }
        get textContent() { return this.data; }
        set textContent(value) { this.data = String(value); }
        get nodeValue() { return this.data; }
        set nodeValue(value) { this.data = String(value); }
        get length() { return this.data.length; }
    }
    class Comment extends Node {
        #data;
        constructor(data = '') { super(); this.#data = String(data); }
        get data() { return this.#data; }
        set data(value) { this.#data = String(value); }
        get nodeType() { return 8; }
        get nodeName() { return '#comment'; }
        get textContent() { return this.#data; }
        set textContent(value) { this.#data = String(value); }
        get nodeValue() { return this.#data; }
        set nodeValue(value) { this.#data = String(value); }
        get length() { return this.#data.length; }
    }
    // <!DOCTYPE html>.  The parser makes it; there is no constructor in a browser either.
    class DocumentType extends Node {
        #name; #publicId; #systemId;
        constructor(name = 'html', publicId = '', systemId = '') { super(); this.#name = name; this.#publicId = publicId; this.#systemId = systemId; }
        get name() { return this.#name; }
        get publicId() { return this.#publicId; }
        get systemId() { return this.#systemId; }
        get nodeType() { return 10; }
        get nodeName() { return this.#name; }
        get textContent() { return null; }
        set textContent(value) {}
    }

    // ------------------------------------------------- attributes, style
    class DOMTokenList {
        #element;
        constructor(element) { this.#element = element; }
        #tokens() { return this.#element.className.split(/\s+/).filter(Boolean); }
        get length() { return this.#tokens().length; }
        get value() { return this.#element.className; }
        item(i) { return this.#tokens()[i] ?? null; }
        contains(token) { return this.#tokens().includes(String(token)); }
        add(...tokens) { this.#element.className = [...new Set([...this.#tokens(), ...tokens.map(String)])].join(' '); }
        remove(...tokens) { const drop = tokens.map(String); this.#element.className = this.#tokens().filter((t) => !drop.includes(t)).join(' '); }
        toggle(token, force) {
            const on = force === undefined ? !this.contains(token) : !!force;
            if (on) this.add(token); else this.remove(token);
            return on;
        }
        replace(a, b) { if (!this.contains(a)) return false; this.remove(a); this.add(b); return true; }
        forEach(callback, thisArg) { this.#tokens().forEach((t, i) => callback.call(thisArg, t, i, this)); }
        [Symbol.iterator]() { return this.#tokens()[Symbol.iterator](); }
        toString() { return this.value; }
    }

    // Of an inline style, only what hides an element counts as a change of the
    // document (see `changed` above): a page moves its elements every frame.
    // A width or height may change the box of an element (ResizeObserver, js/40-window.js).
    const styleChanged = (key) => {
        if (key === 'display' || key === 'visibility' || key === 'cssText') changed();
        if (key === 'width' || key === 'height' || key === 'cssText') internal.boxesChanged?.();
    };
    const camel = (name) => name.replace(/-([a-z])/g, (m, c) => c.toUpperCase());
    const dashed = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    // Inline style: whatever is assigned is stored and returned.  Nothing is computed from it
    // except the box size of the element (width and height in px).
    const createStyle = () => {
        const values = new Map();
        const methods = {
            setProperty(name, value) { styleChanged(camel(String(name))); if (value === null || value === '') values.delete(camel(String(name))); else values.set(camel(String(name)), String(value)); },
            getPropertyValue(name) { return values.get(camel(String(name))) ?? ''; },
            removeProperty(name) { const old = methods.getPropertyValue(name); styleChanged(camel(String(name))); values.delete(camel(String(name))); return old; },
            item(i) { return dashed([...values.keys()][i] ?? ''); }
        };
        return new Proxy(methods, {
            get(target, key) {
                if (typeof key === 'symbol') return undefined;
                if (key in target) return target[key];
                if (key === 'cssText') return [...values].map(([k, v]) => `${dashed(k)}: ${v};`).join(' ');
                if (key === 'length') return values.size;
                return values.get(camel(key)) ?? '';
            },
            set(target, key, value) {
                if (typeof key === 'symbol') return true;
                styleChanged(camel(key));
                if (key === 'cssText') {
                    values.clear();
                    for (const part of String(value).split(';')) {
                        const i = part.indexOf(':');
                        if (i > 0) values.set(camel(part.slice(0, i).trim()), part.slice(i + 1).trim());
                    }
                } else if (value === null || value === '') {
                    values.delete(camel(key));
                } else {
                    values.set(camel(key), String(value));
                }
                return true;
            },
            has(target, key) { return typeof key === 'string'; }
        });
    };

    class DOMRect {
        constructor(x = 0, y = 0, width = 0, height = 0) { this.x = x; this.y = y; this.width = width; this.height = height; }
        get left() { return this.x; }
        get top() { return this.y; }
        get right() { return this.x + this.width; }
        get bottom() { return this.y + this.height; }
        toJSON() { return {x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, right: this.right, bottom: this.bottom, left: this.left}; }
    }

    // ---------------------------------------------------------- elements
    const escapeText = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/ /g, '&nbsp;');
    const escapeAttribute = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/ /g, '&nbsp;');
    const voidElements = new Set(['area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr', 'img', 'input', 'keygen', 'link', 'meta',
        'param', 'source', 'track', 'wbr']);
    // Elements whose text is not escaped when they are written as HTML.
    const rawTextElements = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'noscript']);

    // "Serializing HTML fragments" of the HTML standard.
    const serialize = (node) => {
        if (node instanceof Text) {
            const parent = node.parentNode;
            return parent instanceof HTMLElement && rawTextElements.has(parent.localName) ? node.data : escapeText(node.data);
        }
        if (node instanceof Comment) return `<!--${node.data}-->`;
        if (node instanceof DocumentType) return `<!DOCTYPE ${node.name}>`;
        const attributes = node.getAttributeNames().map((name) => ` ${name}="${escapeAttribute(node.getAttribute(name))}"`).join('');
        const isVoid = node instanceof HTMLElement && voidElements.has(node.localName);
        return isVoid ? `<${node.localName}${attributes}>` : `<${node.localName}${attributes}>${node.innerHTML}</${node.localName}>`;
    };

    // Selectors: a tag name or '*', '#id', '.class', '[attribute]' with the
    // operators = ~= |= ^= $= *=, ':not(...)' of those, joined by descendant
    // (space) and child ('>') combinators, in comma-separated lists.  Not
    // supported: sibling combinators and the other pseudo-classes.
    const compileSelector = (selector) => {
        const unsupported = () => new DOMException(`'${selector}' is not a supported selector.`, 'SyntaxError');
        const text = String(selector);
        let at = 0;
        const skipSpace = () => { const from = at; while (/\s/.test(text[at] ?? '')) at++; return at > from; };
        const name = () => {
            const m = /^(?:[\w-]|[^\x00-\x7f]|\\.)+/.exec(text.slice(at));
            if (!m) throw unsupported();
            at += m[0].length;
            return m[0].replace(/\\(.)/g, '$1');
        };
        const attribute = () => {
            skipSpace();
            const key = name().toLowerCase();
            skipSpace();
            let test = (value) => value !== null;
            const op = /^([~|^$*]?=)/.exec(text.slice(at));
            if (op) {
                at += op[1].length;
                skipSpace();
                const quoted = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/.exec(text.slice(at));
                let wanted;
                if (quoted) { at += quoted[0].length; wanted = (quoted[1] ?? quoted[2]).replace(/\\(.)/g, '$1'); } else wanted = name();
                test = {
                    '=': (v) => v === wanted,
                    '~=': (v) => v !== null && wanted !== '' && v.split(/\s+/).includes(wanted),
                    '|=': (v) => v !== null && (v === wanted || v.startsWith(`${wanted}-`)),
                    '^=': (v) => v !== null && wanted !== '' && v.startsWith(wanted),
                    '$=': (v) => v !== null && wanted !== '' && v.endsWith(wanted),
                    '*=': (v) => v !== null && wanted !== '' && v.includes(wanted),
                }[op[1]];
                skipSpace();
            }
            if (text[at++] !== ']') throw unsupported();
            return (e) => test(e.getAttribute(key));
        };
        // One element: 'tag#id.class[attribute]:not(...)'.
        const compound = () => {
            const tests = [];
            if (text[at] === '*') at++;
            else if (/[\w-]|[^\x00-\x7f]/.test(text[at] ?? '')) {
                // HTML elements match whatever the case; SVG and MathML elements by their exact name.
                const exact = name(), tag = exact.toLowerCase();
                tests.push((e) => e.localName === (e instanceof HTMLElement ? tag : exact));
            }
            else if (!'#.[:'.includes(text[at] ?? ' ')) throw unsupported();
            for (;;) {
                const c = text[at];
                if (c === '#') { at++; const id = name(); tests.push((e) => e.id === id); }
                else if (c === '.') { at++; const cls = name(); tests.push((e) => e.classList.contains(cls)); }
                else if (c === '[') { at++; tests.push(attribute()); }
                else if (text.startsWith(':not(', at)) {
                    at += 5;
                    skipSpace();
                    const inner = compound();
                    skipSpace();
                    if (text[at++] !== ')') throw unsupported();
                    tests.push((e) => !inner(e));
                } else break;
            }
            return (e) => tests.every((t) => t(e));
        };
        // 'a b > c': the last compound is the element itself, the others its ancestors.
        const complex = () => {
            const steps = [{test: compound(), child: false}];
            for (;;) {
                const spaced = skipSpace();
                if (at >= text.length || text[at] === ',') break;
                let child = false;
                if (text[at] === '>') { child = true; at++; skipSpace(); } else if (!spaced) throw unsupported();
                steps.push({test: compound(), child});
            }
            const matches = (e, index) => {
                if (!steps[index].test(e)) return false;
                if (index === 0) return true;
                let parent = e.parentElement;
                if (steps[index].child) return !!parent && matches(parent, index - 1);
                for (; parent; parent = parent.parentElement) if (matches(parent, index - 1)) return true;
                return false;
            };
            return (e) => matches(e, steps.length - 1);
        };
        const parts = [];
        for (;;) {
            skipSpace();
            parts.push(complex());
            if (at >= text.length) break;
            if (text[at++] !== ',') throw unsupported();
        }
        return (e) => parts.some((p) => p(e));
    };
    const descendants = function* (node) {
        for (const child of childrenOf(node)) {
            if (child instanceof Element) { yield child; yield* descendants(child); }
        }
    };

    // Properties that are attributes.  'httpEquiv:http-equiv' names an attribute that is not the property in lower case.
    const reflected = (Class, names) => {
        for (const entry of names) {
            const [name, attribute = name.toLowerCase()] = entry.split(':');
            Object.defineProperty(Class.prototype, name, {
                configurable: true, enumerable: true,
                get() { return this.getAttribute(attribute) ?? ''; },
                set(value) { this.setAttribute(attribute, value); }
            });
        }
    };
    // The same for attributes that are true by being there (defer), and for addresses (src), which are read in full.
    const reflectedBoolean = (Class, names) => {
        for (const name of names) {
            Object.defineProperty(Class.prototype, name, {
                configurable: true, enumerable: true,
                get() { return this.hasAttribute(name.toLowerCase()); },
                set(value) { this.toggleAttribute(name.toLowerCase(), !!value); }
            });
        }
    };
    const reflectedUrl = (Class, names) => {
        for (const name of names) {
            Object.defineProperty(Class.prototype, name, {
                configurable: true, enumerable: true,
                get() {
                    const value = this.getAttribute(name);
                    return value === null ? '' : internal.parseURL(value, internal.document.baseURI)?.href ?? value;
                },
                set(value) { this.setAttribute(name, value); }
            });
        }
    };

    // Event handlers (https://html.spec.whatwg.org/#event-handlers): the
    // property element.onclick, and the attribute onclick="..." whose text is
    // compiled when the event first comes.  Elements, the document and the window have these.
    const handlerTypes = new Set(['abort', 'animationend', 'animationiteration', 'animationstart', 'auxclick', 'beforeinput', 'blur', 'cancel', 'change',
        'click', 'close', 'contextmenu', 'copy', 'cut', 'dblclick', 'drag', 'dragend', 'dragenter', 'dragleave', 'dragover', 'dragstart', 'drop',
        'error', 'focus', 'focusin', 'focusout', 'fullscreenchange', 'fullscreenerror', 'gotpointercapture', 'input', 'invalid', 'keydown', 'keypress',
        'keyup', 'load', 'lostpointercapture', 'mousedown', 'mouseenter', 'mouseleave', 'mousemove', 'mouseout', 'mouseover', 'mouseup', 'paste',
        'pointercancel', 'pointerdown', 'pointerenter', 'pointerleave', 'pointermove', 'pointerout', 'pointerover', 'pointerup', 'reset', 'resize',
        'scroll', 'scrollend', 'select', 'submit', 'toggle', 'touchcancel', 'touchend', 'touchmove', 'touchstart', 'transitioncancel',
        'transitionend', 'transitionrun', 'transitionstart', 'webglcontextcreationerror', 'webglcontextlost', 'webglcontextrestored', 'wheel']);
    // On <body> these, and the handlers only a window has, are the window's.
    const windowHandlerTypes = new Set(['blur', 'error', 'focus', 'load', 'resize', 'scroll', 'afterprint', 'beforeprint', 'beforeunload', 'hashchange',
        'languagechange', 'message', 'messageerror', 'offline', 'online', 'pagehide', 'pageshow', 'popstate', 'rejectionhandled', 'storage',
        'unhandledrejection', 'unload']);
    for (const type of windowHandlerTypes) handlerTypes.add(type);
    internal.windowHandlerTypes = windowHandlerTypes;
    internal.elementHandlerTypes = handlerTypes;
    const handlerAttributeChanged = (element, type) => {
        const text = element.getAttribute(`on${type}`);
        const target = element.localName === 'body' && windowHandlerTypes.has(type) && element.ownerDocument === internal.document ? globalThis : element;
        if (text === null) { target[`on${type}`] = null; return; }
        let compiled = null;
        target[`on${type}`] = function (event) {
            // The names of the element and of the document are in scope, as the standard says.
            compiled ??= new Function('document', 'element', `with (document) { with (element) { return function on${type}(event) {\n${text}\n}; } }`)(
                element.ownerDocument, element);
            return compiled.call(this, event);
        };
    };

    const attributeHooks = new Map(); // 'local name attribute name' -> function (element)
    internal.onAttribute = (localName, name, hook) => { attributeHooks.set(`${localName} ${name}`, hook); };

    class Element extends Node {
        #attributes = new Map();
        #classList = null;
        #style = null;
        #localName;
        constructor(localName) { super(); this.#localName = localName; }
        // Element.prototype has it of its own, as in a browser.
        remove() { super.remove(); }
        get nodeType() { return 1; }
        get localName() { return this.#localName; }
        get namespaceURI() {
            return this instanceof SVGElement ? 'http://www.w3.org/2000/svg' : this instanceof MathMLElement ? 'http://www.w3.org/1998/Math/MathML'
                : 'http://www.w3.org/1999/xhtml';
        }
        get tagName() { return this instanceof HTMLElement ? this.#localName.toUpperCase() : this.#localName; }
        get nodeName() { return this.tagName; }
        get id() { return this.getAttribute('id') ?? ''; }
        set id(v) { this.setAttribute('id', v); }
        get className() { return this.getAttribute('class') ?? ''; }
        set className(v) { this.setAttribute('class', v); }
        get classList() { return this.#classList ??= new DOMTokenList(this); }
        get style() { return this.#style ??= createStyle(); }
        set style(v) { this.style.cssText = v; }
        // The names of the attributes of an HTML element are in lower case; SVG and MathML keep theirs (viewBox).
        #attributeName(name) { return this instanceof HTMLElement ? String(name).toLowerCase() : String(name); }
        // What a part of the runtime does when an attribute it gives meaning to changes: the src of an <img>.
        #attributeChanged(name) {
            if (name.startsWith('on') && handlerTypes.has(name.slice(2))) handlerAttributeChanged(this, name.slice(2));
            const hook = attributeHooks.get(`${this.#localName} ${name}`);
            if (hook && this instanceof HTMLElement) hook(this);
        }
        getAttribute(name) { name = this.#attributeName(name); return name === 'style' && this.#style ? this.#style.cssText : this.#attributes.get(name) ?? null; }
        setAttribute(name, value) {
            name = this.#attributeName(name);
            const oldValue = this.getAttribute(name);
            if (name === 'style') this.style.cssText = value;
            else this.#attributes.set(name, String(value));
            changed();
            mutated('attributes', this, {attributeName: name, oldValue});
            this.#attributeChanged(name);
        }
        setAttributeNS(namespace, name, value) {
            name = String(name);
            const oldValue = this.#attributes.get(name) ?? null;
            this.#attributes.set(name, String(value));
            changed();
            mutated('attributes', this, {attributeName: name, oldValue});
            this.#attributeChanged(name);
        }
        getAttributeNS(namespace, name) { return this.#attributes.get(String(name)) ?? null; }
        removeAttribute(name) {
            name = this.#attributeName(name);
            const oldValue = this.#attributes.get(name) ?? null;
            if (!this.#attributes.delete(name)) return;
            changed();
            mutated('attributes', this, {attributeName: name, oldValue});
            this.#attributeChanged(name);
        }
        hasAttribute(name) { return this.#attributes.has(this.#attributeName(name)); }
        toggleAttribute(name, force) {
            const on = force === undefined ? !this.hasAttribute(name) : !!force;
            if (on) this.setAttribute(name, ''); else this.removeAttribute(name);
            return on;
        }
        getAttributeNames() {
            const names = [...this.#attributes.keys()];
            if (this.#style && this.#style.length) names.push('style');
            return names;
        }
        get children() { return childrenOf(this).filter((n) => n instanceof Element); }
        get childElementCount() { return this.children.length; }
        get firstElementChild() { return this.children[0] ?? null; }
        get lastElementChild() { return this.children.at(-1) ?? null; }
        get innerHTML() { return childrenOf(this).map(serialize).join(''); }
        set innerHTML(html) { for (const c of this.childNodes) this.removeChild(c); internal.html.parseFragment(this, String(html)); }
        get outerHTML() { return serialize(this); }
        querySelectorAll(selector) { const test = compileSelector(selector); return [...descendants(this)].filter(test); }
        querySelector(selector) { const test = compileSelector(selector); for (const e of descendants(this)) if (test(e)) return e; return null; }
        getElementsByClassName(name) { return this.querySelectorAll(String(name).trim().split(/\s+/).map((c) => `.${c}`).join('')); }
        getElementsByTagName(name) { return this.querySelectorAll(name); }
        matches(selector) { return compileSelector(selector)(this); }
        closest(selector) { const test = compileSelector(selector); for (let e = this; e; e = e.parentElement) if (test(e)) return e; return null; }
        // The box: explicit pixel sizes from the inline style, otherwise the parent's box.  The
        // root's box is the surface.  Everything is at the origin: there is no layout.
        getBoundingClientRect() {
            const size = (name) => {
                for (let e = this; e; e = e.parentElement) {
                    const m = /^(-?\d+(?:\.\d+)?)px$/.exec(e.style[name]);
                    if (m) return Number(m[1]);
                    if (e instanceof HTMLCanvasElement && !e.isConnected) return e[name];
                }
                return this.isConnected ? internal.surface[name] : 0;
            };
            return new DOMRect(0, 0, size('width'), size('height'));
        }
        getClientRects() { return [this.getBoundingClientRect()]; }
        get clientWidth() { return this.getBoundingClientRect().width; }
        get clientHeight() { return this.getBoundingClientRect().height; }
        get clientLeft() { return 0; }
        get clientTop() { return 0; }
        get scrollWidth() { return this.clientWidth; }
        get scrollHeight() { return this.clientHeight; }
        scrollLeft = 0;
        scrollTop = 0;
        scrollIntoView() {}
    }
    class HTMLElement extends Element {
        #dataset = null;
        get offsetWidth() { return this.getBoundingClientRect().width; }
        get offsetHeight() { return this.getBoundingClientRect().height; }
        get offsetLeft() { return 0; }
        get offsetTop() { return 0; }
        get offsetParent() { return this.parentElement; }
        get innerText() { return this.textContent; }
        set innerText(v) { this.textContent = v; }
        get hidden() { return this.hasAttribute('hidden'); }
        set hidden(v) { this.toggleAttribute('hidden', !!v); }
        get tabIndex() { return Number(this.getAttribute('tabindex') ?? -1); }
        set tabIndex(v) { this.setAttribute('tabindex', v); }
        get dataset() {
            return this.#dataset ??= new Proxy({}, {
                get: (t, key) => (typeof key === 'string' ? this.getAttribute(`data-${dashed(key)}`) ?? undefined : undefined),
                set: (t, key, value) => { this.setAttribute(`data-${dashed(key)}`, value); return true; }
            });
        }
        focus() { internal.document.activeElement = this; }
        blur() { if (internal.document.activeElement === this) internal.document.activeElement = internal.document.body; }
        click() { internal.dispatch(this, new MouseEvent('click', {bubbles: true, cancelable: true}), false); }
    }
    reflected(HTMLElement, ['title', 'lang', 'dir', 'role']);
    class SVGElement extends Element {}
    class MathMLElement extends Element {}

    class HTMLDivElement extends HTMLElement {}
    class HTMLSpanElement extends HTMLElement {}
    class HTMLButtonElement extends HTMLElement { get disabled() { return this.hasAttribute('disabled'); } set disabled(v) { this.toggleAttribute('disabled', !!v); } }
    reflected(HTMLButtonElement, ['type', 'name', 'value']);
    class HTMLAnchorElement extends HTMLElement {
        #url() { const href = this.getAttribute('href'); return href === null ? null : internal.parseURL(href, internal.document.baseURI); }
        get href() { const href = this.getAttribute('href'); return href === null ? '' : this.#url()?.href ?? href; }
        set href(v) { this.setAttribute('href', v); }
        get protocol() { return this.#url()?.protocol ?? ':'; }
        get host() { return this.#url()?.host ?? ''; }
        get hostname() { return this.#url()?.hostname ?? ''; }
        get port() { return this.#url()?.port ?? ''; }
        get pathname() { return this.#url()?.pathname ?? ''; }
        get search() { return this.#url()?.search ?? ''; }
        get hash() { return this.#url()?.hash ?? ''; }
        get origin() { return this.#url()?.origin ?? ''; }
        toString() { return this.href; }
    }
    reflected(HTMLAnchorElement, ['target', 'rel', 'download']);
    class HTMLImageElement extends HTMLElement {}
    class HTMLVideoElement extends HTMLElement {}
    class HTMLCanvasElement extends HTMLElement {
        #width = 300; #height = 150; #context = null;
        // The size is the width and height attributes, as in a browser: <canvas width="64"> in a document has it too.
        get width() { return this.#width; }
        set width(v) { this.setAttribute('width', String(Math.max(0, Math.trunc(Number(v)) || 0))); }
        get height() { return this.#height; }
        set height(v) { this.setAttribute('height', String(Math.max(0, Math.trunc(Number(v)) || 0))); }
        static {
            // "Rules for parsing non-negative integers"; without a valid attribute the size is 300 x 150.
            const sizeOf = (canvas, name, missing) => { const value = /^[\t\n\f\r ]*\+?(\d+)/.exec(canvas.getAttribute(name) ?? ''); return value ? Number(value[1]) : missing; };
            internal.onAttribute('canvas', 'width', (canvas) => { canvas.#width = sizeOf(canvas, 'width', 300); canvas.#resized(); });
            internal.onAttribute('canvas', 'height', (canvas) => { canvas.#height = sizeOf(canvas, 'height', 150); canvas.#resized(); });
        }
        #resized() {
            if (this.#context?.type === '2d') internal.canvas2d.resized(this.#context.value, this.#width, this.#height);
            else internal.canvasResized?.(this, this.#context);
        }
        // The rendering contexts are provided by the Canvas 2D (js/29-canvas.js) and WebGL (js/35-webgl.js) parts of the runtime.
        getContext(type, attributes) {
            type = String(type);
            if (this.#context) return this.#context.type === type ? this.#context.value : null;
            const value = (type === '2d' ? internal.canvas2d?.createContext(this, false, attributes) : internal.createContext?.(this, type, attributes)) ?? null;
            if (value) this.#context = {type, value};
            return value;
        }
        // The canvas as an image file (js/29-canvas.js).  A canvas with a
        // WebGL context gives what its drawing buffer holds (js/35-webgl.js).
        #encode(name, type, quality) {
            if (!internal.canvas2d) throw new DOMException(`Failed to execute '${name}' on 'HTMLCanvasElement': this runtime was built without images.`, 'NotSupportedError');
            return internal.canvas2d.encode(this, type, quality);
        }
        toDataURL(type, quality) {
            const file = this.#encode('toDataURL', type, quality);
            if (!file) return 'data:,';
            let text = '';
            for (let i = 0; i < file.bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, file.bytes.subarray(i, i + 0x8000));
            return `data:${file.type};base64,${btoa(text)}`;
        }
        toBlob(callback, type, quality) {
            if (typeof callback !== 'function') throw new TypeError("Failed to execute 'toBlob' on 'HTMLCanvasElement': parameter 1 is not of type 'Function'.");
            const file = this.#encode('toBlob', type, quality);
            // The page gets the blob in a task of its own, as in a browser.
            setTimeout(() => callback(file ? new Blob([file.bytes], {type: file.type}) : null), 0);
        }
    }
    // The elements of a document's frame.  They exist and keep their
    // attributes; a style sheet is not read and styles nothing.
    class HTMLHtmlElement extends HTMLElement {}
    class HTMLHeadElement extends HTMLElement {}
    class HTMLBodyElement extends HTMLElement {}
    class HTMLTitleElement extends HTMLElement {
        get text() { return this.textContent; }
        set text(value) { this.textContent = value; }
    }
    class HTMLMetaElement extends HTMLElement {}
    reflected(HTMLMetaElement, ['name', 'content', 'httpEquiv:http-equiv', 'media']);
    let baseElements = 0; // how many <base> elements were made: most pages have none, and then nothing is searched
    class HTMLBaseElement extends HTMLElement {
        constructor(localName) { super(localName); baseElements++; }
        // Relative to the document's own address, not to what a <base> says.
        get href() {
            const value = this.getAttribute('href');
            return value === null ? internal.document.baseURI : internal.parseURL(value, internal.document.URL)?.href ?? value;
        }
        set href(value) { this.setAttribute('href', value); }
    }
    reflected(HTMLBaseElement, ['target']);
    class HTMLLinkElement extends HTMLElement {
        get sheet() { return null; }
    }
    reflected(HTMLLinkElement, ['rel', 'type', 'media', 'as', 'hreflang', 'integrity', 'referrerPolicy']);
    reflectedUrl(HTMLLinkElement, ['href']);
    class HTMLStyleElement extends HTMLElement {
        get sheet() { return null; }
    }
    reflected(HTMLStyleElement, ['media', 'type']);

    // <script>.  When and how it runs is in js/43-page.js; this is the state that page code can see.
    // forceAsync: a script made by a script runs as soon as it has arrived, unless `async` is set to false.
    // parserInserted: the HTML parser made it, and runs it.  started: it ran, or will never run.
    const scriptStates = new WeakMap();
    const scriptState = (element) => {
        let state = scriptStates.get(element);
        if (!state) scriptStates.set(element, state = {forceAsync: true, parserInserted: false, started: false});
        return state;
    };
    internal.scriptElements = 0; // how many were made: before the first, nothing looks for scripts to run
    class HTMLScriptElement extends HTMLElement {
        constructor(localName) { super(localName); internal.scriptElements++; }
        static supports(type) { return type === 'classic' || type === 'module' || type === 'importmap'; }
        get async() { return scriptState(this).forceAsync || this.hasAttribute('async'); }
        set async(value) { scriptState(this).forceAsync = false; this.toggleAttribute('async', !!value); }
        get text() { return childrenOf(this).filter((n) => n instanceof Text).map((n) => n.data).join(''); }
        set text(value) { this.textContent = value; }
    }
    reflected(HTMLScriptElement, ['type', 'charset', 'integrity', 'referrerPolicy', 'crossOrigin', 'event', 'htmlFor:for']);
    reflectedBoolean(HTMLScriptElement, ['defer', 'noModule']);
    reflectedUrl(HTMLScriptElement, ['src']);
    internal.scriptState = scriptState;

    const elementClasses = {div: HTMLDivElement, span: HTMLSpanElement, button: HTMLButtonElement, a: HTMLAnchorElement, img: HTMLImageElement,
        video: HTMLVideoElement, canvas: HTMLCanvasElement, html: HTMLHtmlElement, head: HTMLHeadElement, body: HTMLBodyElement,
        title: HTMLTitleElement, meta: HTMLMetaElement, base: HTMLBaseElement, link: HTMLLinkElement, style: HTMLStyleElement,
        script: HTMLScriptElement};

    // ---------------------------------------------------------- document
    // What the loader of a page (js/43-page.js) sets and page code reads.
    const documentStates = new WeakMap(); // Document -> {readyState, currentScript, encoding, base}
    internal.documentState = (document) => documentStates.get(document);
    const notSupported = (what) => new DOMException(
        `Failed to execute '${what}' on 'Document': this runtime does not write into a document that is being parsed.`, 'NotSupportedError');
    class Document extends Node {
        #active = null;
        // A new document is empty, as in a browser; the window's document is filled below.
        constructor() {
            super();
            // A document that no page was loaded into is complete: the embedder's scripts are its page.
            documentStates.set(this, {readyState: 'complete', currentScript: null, encoding: 'UTF-8', base: null});
        }
        // Accessors of the prototype, as in a browser: a library may take them from there.
        get documentElement() { return childrenOf(this).find((n) => n instanceof Element) ?? null; }
        get head() { return this.documentElement?.children.find((e) => e.localName === 'head') ?? null; }
        get body() { return this.documentElement?.children.find((e) => e.localName === 'body' || e.localName === 'frameset') ?? null; }
        get doctype() { return childrenOf(this).find((n) => n instanceof DocumentType) ?? null; }
        // An element that left the document no longer has the focus.
        get activeElement() { return this.#active?.isConnected ? this.#active : this.body; }
        // Not in a browser, where focus moves it: the input layer and focus() set it.
        set activeElement(element) { this.#active = element; }
        get nodeType() { return 9; }
        get nodeName() { return '#document'; }
        get URL() { return internal.location?.href ?? 'about:blank'; }
        get documentURI() { return this.URL; }
        // The document base URL: the first <base href> of the document, read against the document's address.
        get baseURI() {
            if (!baseElements) return this.URL;
            const state = documentStates.get(this);
            if (!state.base || state.base.version !== internal.domVersion || state.base.url !== this.URL) {
                let href = this.URL;
                for (const e of descendants(this)) {
                    if (e.localName !== 'base' || !e.hasAttribute('href')) continue;
                    href = internal.parseURL(e.getAttribute('href'), href)?.href ?? href;
                    break;
                }
                state.base = {version: internal.domVersion, url: this.URL, href};
            }
            return state.base.href;
        }
        get location() { return internal.location; }
        get defaultView() { return this === internal.document ? globalThis : null; }
        get readyState() { return documentStates.get(this).readyState; }
        get visibilityState() { return internal.visibilityState ?? 'visible'; }
        get hidden() { return this.visibilityState === 'hidden'; }
        get fullscreenElement() { return null; }
        get fullscreenEnabled() { return false; }
        get currentScript() { return documentStates.get(this).currentScript; }
        get characterSet() { return documentStates.get(this).encoding; }
        get charset() { return this.characterSet; }
        get inputEncoding() { return this.characterSet; }
        get contentType() { return 'text/html'; }
        // Quirks mode changes layout only, and there is none; the name follows the doctype.
        get compatMode() { return this.doctype?.name === 'html' ? 'CSS1Compat' : 'BackCompat'; }
        get title() { return this.querySelector('title')?.textContent.replace(/[\t\n\f\r ]+/g, ' ').trim() ?? ''; }
        set title(value) {
            let title = this.querySelector('title');
            if (!title && this.head) title = this.head.appendChild(this.createElement('title'));
            if (title) title.textContent = value;
        }
        get children() { return childrenOf(this).filter((n) => n instanceof Element); }
        get scripts() { return this.querySelectorAll('script'); }
        get images() { return this.querySelectorAll('img'); }
        createElement(name) {
            const localName = String(name).toLowerCase();
            if (!/^[a-z][^\t\n\f\r \/>\0]*$/.test(localName)) throw new DOMException(`The tag name provided ('${name}') is not a valid name.`, 'InvalidCharacterError');
            return new (elementClasses[localName] ?? HTMLElement)(localName);
        }
        createElementNS(namespace, name) {
            if (namespace === 'http://www.w3.org/2000/svg') return new SVGElement(String(name));
            if (namespace === 'http://www.w3.org/1998/Math/MathML') return new MathMLElement(String(name));
            return this.createElement(name);
        }
        createTextNode(data) { return new Text(data); }
        createComment(data) { return new Comment(data); }
        createDocumentFragment() { return new DocumentFragment(); }
        getElementById(id) { for (const e of descendants(this)) if (e.id === String(id)) return e; return null; }
        querySelectorAll(selector) { const test = compileSelector(selector); return [...descendants(this)].filter(test); }
        querySelector(selector) { const test = compileSelector(selector); for (const e of descendants(this)) if (test(e)) return e; return null; }
        getElementsByClassName(name) { return this.documentElement?.getElementsByClassName(name) ?? []; }
        getElementsByTagName(name) { return this.querySelectorAll(name); }
        exitFullscreen() { return Promise.resolve(); }
        // document.write() puts text into the parser's input while it runs.  The parser here
        // has the whole document before it starts, so these fail instead of doing something else.
        write() { throw notSupported('write'); }
        writeln() { throw notSupported('writeln'); }
        open() { throw notSupported('open'); }
        // Without open() there is nothing to close: the standard says to do nothing.
        close() {}
    }
    // Present so that `'onfullscreenchange' in document` is true, as in current browsers.
    internal.handlerAttribute(Document.prototype, 'fullscreenchange');
    internal.handlerAttribute(Document.prototype, 'visibilitychange');
    internal.handlerAttribute(Document.prototype, 'readystatechange');
    for (const type of handlerTypes) {
        if (windowHandlerTypes.has(type) && !['blur', 'error', 'focus', 'load', 'resize', 'scroll'].includes(type)) continue; // only the window has these
        for (const prototype of [Element.prototype, Document.prototype]) internal.handlerAttribute(prototype, type);
    }

    class DocumentFragment extends Node {
        get nodeType() { return 11; }
        get nodeName() { return '#document-fragment'; }
        get children() { return childrenOf(this).filter((n) => n instanceof Element); }
        querySelectorAll(selector) { const test = compileSelector(selector); return [...descendants(this)].filter(test); }
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    }

    // The scripts of such a document never run.
    class DOMParser {
        parseFromString(text, type) {
            if (type !== 'text/html') throw new TypeError(`Failed to execute 'parseFromString' on 'DOMParser': '${type}' is not supported.`);
            const document = new Document();
            internal.html.parseDocument(document, String(text));
            return document;
        }
    }

    // ------------------------------------------------------------ events
    const defineEvent = (name, Base, defaults) => {
        const Class = ({[name]: class extends Base {
            constructor(type, init = {}) {
                super(type, init);
                // Web IDL reads each dictionary member from the argument.
                for (const key of Object.keys(defaults)) Object.defineProperty(this, key, {value: init[key] === undefined ? defaults[key] : init[key], enumerable: true, configurable: true});
            }
        }})[name];
        return Class;
    };
    const modifiers = {ctrlKey: false, shiftKey: false, altKey: false, metaKey: false};
    const UIEvent = defineEvent('UIEvent', Event, {view: null, detail: 0});
    const MouseEvent = defineEvent('MouseEvent', UIEvent, {screenX: 0, screenY: 0, clientX: 0, clientY: 0, button: 0, buttons: 0, relatedTarget: null,
        movementX: 0, movementY: 0, ...modifiers});
    for (const [alias, key] of [['pageX', 'clientX'], ['pageY', 'clientY'], ['x', 'clientX'], ['y', 'clientY'], ['offsetX', 'clientX'], ['offsetY', 'clientY']]) {
        Object.defineProperty(MouseEvent.prototype, alias, {get() { return this[key]; }, configurable: true});
    }
    MouseEvent.prototype.getModifierState = function (key) { return !!this[{Control: 'ctrlKey', Shift: 'shiftKey', Alt: 'altKey', Meta: 'metaKey'}[key]]; };
    const WheelEvent = defineEvent('WheelEvent', MouseEvent, {deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0});
    Object.assign(WheelEvent, {DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2});
    Object.assign(WheelEvent.prototype, {DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2});
    const PointerEvent = defineEvent('PointerEvent', MouseEvent, {pointerId: 0, pointerType: '', isPrimary: false, width: 1, height: 1, pressure: 0,
        tangentialPressure: 0, tiltX: 0, tiltY: 0, twist: 0, altitudeAngle: Math.PI / 2, azimuthAngle: 0});
    // The embedder reports each change of a pointer by itself: nothing was merged, and nothing is predicted.
    PointerEvent.prototype.getCoalescedEvents = function () { return []; };
    PointerEvent.prototype.getPredictedEvents = function () { return []; };
    const KeyboardEvent = defineEvent('KeyboardEvent', UIEvent, {key: '', code: '', keyCode: 0, which: 0, location: 0, repeat: false, isComposing: false, ...modifiers});
    const FocusEvent = defineEvent('FocusEvent', UIEvent, {relatedTarget: null});
    const TouchEvent = defineEvent('TouchEvent', UIEvent, {touches: [], targetTouches: [], changedTouches: [], ...modifiers});
    class Touch {
        constructor(init) {
            Object.assign(this, {identifier: 0, target: null, clientX: 0, clientY: 0, screenX: 0, screenY: 0, radiusX: 0, radiusY: 0, rotationAngle: 0, force: 0}, init);
            this.pageX = this.clientX;
            this.pageY = this.clientY;
        }
    }

    // An event travels from its target up through the document to the window.
    // The `load` event of an element (an image, a script) is not for the window, which has its own.
    internal.eventPath = (target, type) => {
        if (!(target instanceof Node)) return [target];
        const path = [];
        for (let n = target; n; n = n.parentNode) path.push(n);
        if (path.at(-1) === internal.document && type !== 'load') path.push(globalThis);
        return path;
    };

    // What relative addresses in the page are relative to.
    internal.baseURL = () => internal.document.baseURI;

    // The window's document until a page is loaded into it: what
    // '<!DOCTYPE html><html><head></head><body></body></html>' gives.
    internal.document = new Document();
    {
        const document = internal.document;
        document.appendChild(new DocumentType('html'));
        const html = document.appendChild(document.createElement('html'));
        html.appendChild(document.createElement('head'));
        html.appendChild(document.createElement('body'));
    }
    Object.assign(globalThis, {Comment, DocumentType, MathMLElement, HTMLHtmlElement, HTMLHeadElement, HTMLBodyElement, HTMLTitleElement, HTMLMetaElement,
        HTMLBaseElement, HTMLLinkElement, HTMLStyleElement, HTMLScriptElement});
    Object.assign(globalThis, {Node, Text, Element, HTMLElement, SVGElement, HTMLDivElement, HTMLSpanElement, HTMLButtonElement, HTMLAnchorElement,
        HTMLImageElement, HTMLVideoElement, HTMLCanvasElement, Document, HTMLDocument: Document, DocumentFragment, DOMParser, MutationObserver, DOMRect, DOMTokenList,
        UIEvent, MouseEvent, WheelEvent, PointerEvent, KeyboardEvent, FocusEvent, TouchEvent, Touch});
    Object.assign(internal, {Text, Comment, DocumentType, DocumentFragment, HTMLElement, SVGElement, MathMLElement, HTMLScriptElement, voidElements});
    Object.assign(internal, {Node, Element, HTMLCanvasElement, MouseEvent, PointerEvent, WheelEvent, KeyboardEvent, TouchEvent, Touch, UIEvent});
})
