// A minimal DOM: a node tree, attributes, class lists, inline style storage,
// box sizes, event dispatch and an HTML fragment parser.  There is no CSS and
// no layout (docs/research/web-platform.md, section 4).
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

    // ------------------------------------------------------------- nodes
    const kids = new WeakMap(); // Node -> child array
    const childrenOf = (node) => kids.get(node);
    class Node extends EventTarget {
        static ELEMENT_NODE = 1; static TEXT_NODE = 3; static DOCUMENT_NODE = 9;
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
        // A fragment gives its children instead of itself.
        appendChild(child) {
            if (child instanceof DocumentFragment) { for (const c of child.childNodes) this.appendChild(c); return child; }
            this.#adopt(child); childrenOf(this).push(child); return child;
        }
        insertBefore(child, reference) {
            if (reference === null || reference === undefined) return this.appendChild(child);
            if (reference.parentNode !== this) throw new DOMException('The node before which the new node is to be inserted is not a child of this node.', 'NotFoundError');
            if (child === reference) return child;
            if (child instanceof DocumentFragment) { for (const c of child.childNodes) this.insertBefore(c, reference); return child; }
            this.#adopt(child);
            const list = childrenOf(this);
            list.splice(list.indexOf(reference), 0, child);
            return child;
        }
        removeChild(child) {
            const list = childrenOf(this), i = list.indexOf(child);
            if (i < 0) throw new DOMException('The node to be removed is not a child of this node.', 'NotFoundError');
            list.splice(i, 1);
            child.#parent = null;
            internal.treeVersion++;
            changed();
            internal.treeChanged?.();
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
        get textContent() { return childrenOf(this).map((n) => n.textContent).join(''); }
        set textContent(value) {
            for (const c of this.childNodes) this.removeChild(c);
            if (value !== null && value !== undefined && String(value) !== '') this.appendChild(new Text(String(value)));
        }
    }
    class Text extends Node {
        #data = '';
        constructor(data = '') { super(); this.#data = String(data); }
        get data() { return this.#data; }
        set data(value) { this.#data = String(value); changed(); }
        get nodeType() { return 3; }
        get nodeName() { return '#text'; }
        get textContent() { return this.data; }
        set textContent(value) { this.data = String(value); }
        get nodeValue() { return this.data; }
        set nodeValue(value) { this.data = String(value); }
        get length() { return this.data.length; }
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
    const entities = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', middot: '·'};
    const unescape = (t) => t.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, name) => {
        if (name[0] === '#') return String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
        return entities[name] ?? m;
    });
    const voidElements = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

    // Parses an HTML fragment into children of `parent`: elements, attributes and text.
    // Enough for attribution strings such as '<a href="...">© Mapbox</a>'; not a conforming parser.
    const parseInto = (parent, html, document) => {
        let current = parent;
        const token = /<!--[\s\S]*?-->|<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*(\/?)>|([^<]+|<)/g;
        for (const m of String(html).matchAll(token)) {
            if (m[1]) {
                for (let n = current; n !== parent; n = n.parentNode) {
                    if (n.localName === m[1].toLowerCase()) { current = n.parentNode; break; }
                }
            } else if (m[2]) {
                const element = document.createElement(m[2]);
                for (const a of m[3].matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g)) {
                    element.setAttribute(a[1], unescape(a[2] ?? a[3] ?? a[4] ?? ''));
                }
                current.appendChild(element);
                if (!m[4] && !voidElements.has(element.localName)) current = element;
            } else if (m[5] !== undefined) {
                current.appendChild(new Text(unescape(m[5])));
            }
        }
    };
    const serialize = (node) => {
        if (node instanceof Text) return escapeText(node.data);
        const attributes = node.getAttributeNames().map((name) => ` ${name}="${escapeAttribute(node.getAttribute(name))}"`).join('');
        return voidElements.has(node.localName) ? `<${node.localName}${attributes}>` : `<${node.localName}${attributes}>${node.innerHTML}</${node.localName}>`;
    };

    // Only what is needed: '*', a tag name, '.class', '#id', 'tag.class', and comma-separated lists of those.
    const compileSelector = (selector) => {
        const parts = String(selector).split(',').map((s) => s.trim()).map((s) => {
            const m = /^(\*|[\w-]+)?((?:[.#][\w-]+)*)$/.exec(s);
            if (!m) throw new DOMException(`'${selector}' is not a supported selector.`, 'SyntaxError');
            const tag = m[1] && m[1] !== '*' ? m[1].toLowerCase() : null;
            const classes = [...m[2].matchAll(/\.([\w-]+)/g)].map((c) => c[1]);
            const id = /#([\w-]+)/.exec(m[2])?.[1] ?? null;
            return (e) => (!tag || e.localName === tag) && (id === null || e.id === id) && classes.every((c) => e.classList.contains(c));
        });
        return (e) => parts.some((p) => p(e));
    };
    const descendants = function* (node) {
        for (const child of childrenOf(node)) {
            if (child instanceof Element) { yield child; yield* descendants(child); }
        }
    };

    const reflected = (Class, names) => {
        for (const name of names) {
            Object.defineProperty(Class.prototype, name, {
                configurable: true, enumerable: true,
                get() { return this.getAttribute(name.toLowerCase()) ?? ''; },
                set(value) { this.setAttribute(name.toLowerCase(), value); }
            });
        }
    };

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
        get namespaceURI() { return this instanceof SVGElement ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml'; }
        get tagName() { return this.#localName.toUpperCase(); }
        get nodeName() { return this.tagName; }
        get id() { return this.getAttribute('id') ?? ''; }
        set id(v) { this.setAttribute('id', v); }
        get className() { return this.getAttribute('class') ?? ''; }
        set className(v) { this.setAttribute('class', v); }
        get classList() { return this.#classList ??= new DOMTokenList(this); }
        get style() { return this.#style ??= createStyle(); }
        set style(v) { this.style.cssText = v; }
        getAttribute(name) { return name === 'style' && this.#style ? this.#style.cssText : this.#attributes.get(String(name).toLowerCase()) ?? null; }
        setAttribute(name, value) {
            name = String(name).toLowerCase();
            if (name === 'style') this.style.cssText = value;
            else this.#attributes.set(name, String(value));
            changed();
        }
        setAttributeNS(namespace, name, value) { this.#attributes.set(String(name), String(value)); changed(); }
        getAttributeNS(namespace, name) { return this.#attributes.get(String(name)) ?? null; }
        removeAttribute(name) { this.#attributes.delete(String(name).toLowerCase()); changed(); }
        hasAttribute(name) { return this.#attributes.has(String(name).toLowerCase()); }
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
        set innerHTML(html) { for (const c of this.childNodes) this.removeChild(c); parseInto(this, html, this.ownerDocument); }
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
        get width() { return this.#width; }
        set width(v) { this.#width = Math.max(0, Math.trunc(Number(v)) || 0); this.#resized(); }
        get height() { return this.#height; }
        set height(v) { this.#height = Math.max(0, Math.trunc(Number(v)) || 0); this.#resized(); }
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
    const elementClasses = {div: HTMLDivElement, span: HTMLSpanElement, button: HTMLButtonElement, a: HTMLAnchorElement, img: HTMLImageElement,
        video: HTMLVideoElement, canvas: HTMLCanvasElement};

    // ---------------------------------------------------------- document
    class Document extends Node {
        #documentElement; #head; #body; #active;
        constructor() {
            super();
            this.#documentElement = this.appendChild(this.createElement('html'));
            this.#head = this.#documentElement.appendChild(this.createElement('head'));
            this.#body = this.#documentElement.appendChild(this.createElement('body'));
            this.#active = this.#body;
        }
        // Accessors of the prototype, as in a browser: a library may take them from there.
        get documentElement() { return this.#documentElement; }
        get head() { return this.#head; }
        get body() { return this.#body; }
        get activeElement() { return this.#active; }
        // Not in a browser, where focus moves it: the input layer and focus() set it.
        set activeElement(element) { this.#active = element; }
        get nodeType() { return 9; }
        get nodeName() { return '#document'; }
        get baseURI() { return internal.location?.href ?? 'about:blank'; }
        get URL() { return this.baseURI; }
        get location() { return internal.location; }
        get defaultView() { return this === internal.document ? globalThis : null; }
        get readyState() { return 'complete'; }
        get visibilityState() { return internal.visibilityState ?? 'visible'; }
        get hidden() { return this.visibilityState === 'hidden'; }
        get fullscreenElement() { return null; }
        get fullscreenEnabled() { return false; }
        get currentScript() { return null; }
        get children() { return [this.documentElement]; }
        createElement(name) {
            const localName = String(name).toLowerCase();
            if (!/^[a-z][\w-]*$/.test(localName)) throw new DOMException(`The tag name provided ('${name}') is not a valid name.`, 'InvalidCharacterError');
            return new (elementClasses[localName] ?? HTMLElement)(localName);
        }
        createElementNS(namespace, name) { return namespace === 'http://www.w3.org/2000/svg' ? new SVGElement(String(name)) : this.createElement(name); }
        createTextNode(data) { return new Text(data); }
        createDocumentFragment() { return new DocumentFragment(); }
        getElementById(id) { for (const e of descendants(this)) if (e.id === String(id)) return e; return null; }
        querySelectorAll(selector) { const test = compileSelector(selector); return [...descendants(this)].filter(test); }
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
        getElementsByClassName(name) { return this.documentElement.getElementsByClassName(name); }
        getElementsByTagName(name) { return this.querySelectorAll(name); }
        exitFullscreen() { return Promise.resolve(); }
    }
    // Present so that `'onfullscreenchange' in document` is true, as in current browsers.
    internal.handlerAttribute(Document.prototype, 'fullscreenchange');
    internal.handlerAttribute(Document.prototype, 'visibilitychange');

    class DocumentFragment extends Node {
        get nodeType() { return 11; }
        get nodeName() { return '#document-fragment'; }
        get children() { return childrenOf(this).filter((n) => n instanceof Element); }
        querySelectorAll(selector) { const test = compileSelector(selector); return [...descendants(this)].filter(test); }
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    }

    class DOMParser {
        parseFromString(text, type) {
            if (type !== 'text/html') throw new TypeError(`Failed to execute 'parseFromString' on 'DOMParser': '${type}' is not supported.`);
            const document = new Document();
            parseInto(document.body, text, document);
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
    internal.eventPath = (target) => {
        if (!(target instanceof Node)) return [target];
        const path = [];
        for (let n = target; n; n = n.parentNode) path.push(n);
        if (path.at(-1) === internal.document) path.push(globalThis);
        return path;
    };

    internal.document = new Document();
    Object.assign(globalThis, {Node, Text, Element, HTMLElement, SVGElement, HTMLDivElement, HTMLSpanElement, HTMLButtonElement, HTMLAnchorElement,
        HTMLImageElement, HTMLVideoElement, HTMLCanvasElement, Document, HTMLDocument: Document, DocumentFragment, DOMParser, DOMRect, DOMTokenList,
        UIEvent, MouseEvent, WheelEvent, PointerEvent, KeyboardEvent, FocusEvent, TouchEvent, Touch});
    Object.assign(internal, {Node, Element, HTMLCanvasElement, MouseEvent, PointerEvent, WheelEvent, KeyboardEvent, TouchEvent, Touch, UIEvent});
})
