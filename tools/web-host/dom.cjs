// A minimal DOM for the main thread: a node tree, attributes, class lists,
// inline style storage, fixed box sizes and event dispatch.  There is no CSS,
// no layout and no painting.
'use strict';

const {record, traced, outside} = require('./record.cjs');
const canvas = require('./canvas.cjs');

class Event {
    constructor(type, init = {}) {
        this.type = type;
        this.bubbles = !!init.bubbles;
        this.cancelable = !!init.cancelable;
        this.defaultPrevented = false;
        this.target = null;
        this.currentTarget = null;
        this.timeStamp = performance.now();
        this._stopped = false;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this._stopped = true; }
    stopImmediatePropagation() { this._stopped = this._stoppedNow = true; }
}
const eventClass = (name, defaults) => ({[name]: class extends Event {
    constructor(type, init = {}) {
        super(type, init);
        for (const key of Object.keys(defaults)) this[key] = init[key] ?? defaults[key];
    }
}})[name];
const modifiers = {ctrlKey: false, shiftKey: false, altKey: false, metaKey: false};
const pointer = {clientX: 0, clientY: 0, screenX: 0, screenY: 0, pageX: 0, pageY: 0, button: 0, buttons: 0, detail: 0, relatedTarget: null, ...modifiers};
const MouseEvent = eventClass('MouseEvent', pointer);
const WheelEvent = eventClass('WheelEvent', {...pointer, deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0});
const KeyboardEvent = eventClass('KeyboardEvent', {key: '', code: '', keyCode: 0, repeat: false, ...modifiers});
const TouchEvent = eventClass('TouchEvent', {touches: [], targetTouches: [], changedTouches: [], ...modifiers});

class EventTarget {
    constructor() { this._listeners = []; }
    addEventListener(type, fn, options) {
        const capture = typeof options === 'object' ? !!options?.capture : !!options;
        record(this._iface ?? 'EventTarget', `addEventListener(${type})`, 'call');
        if (typeof options === 'object' && options) for (const key of Object.keys(options)) record('AddEventListenerOptions', key, 'get');
        if (!this._listeners.some((l) => l.type === type && l.fn === fn && l.capture === capture)) {
            this._listeners.push({type, fn, capture, once: !!options?.once});
        }
    }
    removeEventListener(type, fn, options) {
        const capture = typeof options === 'object' ? !!options?.capture : !!options;
        record(this._iface ?? 'EventTarget', `removeEventListener(${type})`, 'call');
        this._listeners = this._listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === capture));
    }
    _path() { return [this]; }
    dispatchEvent(event) {
        const path = this._path();
        const seen = traced(event, event.constructor.name);
        event.target = this;
        const run = (node, capture) => {
            for (const l of [...node._listeners]) {
                if (l.type !== event.type || l.capture !== capture) continue;
                event.currentTarget = node;
                if (l.once) node.removeEventListener(l.type, l.fn, l.capture);
                outside(() => (typeof l.fn === 'function' ? l.fn.call(node, seen) : l.fn.handleEvent(seen)));
                if (event._stoppedNow) return;
            }
        };
        for (let i = path.length - 1; i > 0 && !event._stopped; i--) run(path[i], true);
        if (!event._stopped) { run(this, true); run(this, false); }
        if (event.bubbles) for (let i = 1; i < path.length && !event._stopped; i++) run(path[i], false);
        return !event.defaultPrevented;
    }
}

class ClassList {
    constructor(el) { this._el = el; }
    _get() { return this._el.className.split(/\s+/).filter(Boolean); }
    add(...names) { this._el.className = [...new Set([...this._get(), ...names])].join(' '); }
    remove(...names) { this._el.className = this._get().filter((n) => !names.includes(n)).join(' '); }
    contains(name) { return this._get().includes(name); }
    toggle(name, force) {
        const on = force ?? !this.contains(name);
        if (on) this.add(name); else this.remove(name);
        return on;
    }
}

// Inline style: stores whatever is assigned and answers with what was stored.
function styleObject() {
    const store = {};
    return new Proxy(store, {
        get(t, p) {
            if (typeof p === 'symbol') return undefined;
            if (p === 'setProperty') return (name, value) => { record('CSSStyleDeclaration', `setProperty(${name})`, 'call'); t[name] = value; };
            if (p === 'getPropertyValue') return (name) => { record('CSSStyleDeclaration', `getPropertyValue(${name})`, 'call'); return t[name] ?? ''; };
            if (p === 'removeProperty') return (name) => { record('CSSStyleDeclaration', `removeProperty(${name})`, 'call'); delete t[name]; };
            record('CSSStyleDeclaration', p, 'get');
            return t[p] ?? '';
        },
        set(t, p, v) {
            record('CSSStyleDeclaration', p, 'set');
            t[p] = String(v);
            return true;
        }
    });
}

class Node extends EventTarget {
    constructor() {
        super();
        this.parentNode = null;
        this.childNodes = [];
    }
    get parentElement() { return this.parentNode instanceof Element ? this.parentNode : null; }
    get children() { return this.childNodes; }
    get firstChild() { return this.childNodes[0] ?? null; }
    appendChild(child) {
        child.remove();
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }
    insertBefore(child, before) {
        child.remove();
        child.parentNode = this;
        const i = before ? this.childNodes.indexOf(before) : -1;
        if (i < 0) this.childNodes.push(child); else this.childNodes.splice(i, 0, child);
        return child;
    }
    removeChild(child) {
        const i = this.childNodes.indexOf(child);
        if (i >= 0) this.childNodes.splice(i, 1);
        child.parentNode = null;
        return child;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    replaceWith(...nodes) {
        const parent = this.parentNode;
        if (!parent) return;
        const i = parent.childNodes.indexOf(this);
        for (const n of nodes) { if (typeof n !== 'string') n.remove(); }
        const at = parent.childNodes.indexOf(this);
        const fresh = nodes.map((n) => (typeof n === 'string' ? new Text(n) : n));
        for (const n of fresh) n.parentNode = parent;
        parent.childNodes.splice(at < 0 ? i : at, 1, ...fresh);
        this.parentNode = null;
    }
    get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
    set textContent(v) {
        for (const n of this.childNodes) n.parentNode = null;
        this.childNodes = [];
        if (v !== '' && v != null) this.appendChild(new Text(String(v)));
    }
    contains(other) {
        for (let n = other; n; n = n.parentNode) if (n === this || n._self === this._self) return true;
        return false;
    }
    _path() {
        const path = [];
        for (let n = this; n; n = n.parentNode) path.push(n);
        return path;
    }
}

class Text extends Node {
    constructor(data) { super(); this.data = data; this.nodeType = 3; }
    get textContent() { return this.data; }
    set textContent(v) { this.data = String(v); }
}
const escapeText = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescapeText = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, '\u00a0').replace(/&copy;/g, '\u00a9').replace(/&amp;/g, '&');

// A small HTML fragment parser: elements, attributes and text.  Enough for
// attribution strings such as '<a href="...">© Mapbox</a>'.
function parseInto(parent, html, document) {
    let current = parent;
    for (const m of html.matchAll(/<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g)) {
        if (m[1]) {
            for (let n = current; n !== parent; n = n.parentNode) {
                if (n.tagName === m[1].toUpperCase()) { current = n.parentNode; break; }
            }
        } else if (m[2]) {
            const el = document.createElement(m[2].toLowerCase());
            for (const a of m[3].matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
                const value = unescapeText(a[2] ?? a[3] ?? a[4] ?? '');
                if (a[1] === 'class') el.className = value; else el.setAttribute(a[1], value);
            }
            current.appendChild(el);
            if (!m[4] && !['br', 'img', 'hr', 'input'].includes(m[2].toLowerCase())) current = el;
        } else {
            current.appendChild(new Text(unescapeText(m[5])));
        }
    }
}

class Element extends Node {
    constructor(tagName, iface, document) {
        super();
        this._iface = iface;
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.className = '';
        this.classList = traced(new ClassList(this), 'DOMTokenList');
        this.style = styleObject();
        this._attributes = new Map();
        this._box = {width: 0, height: 0};
        this._self = this;
    }
    setAttribute(name, value) { this._attributes.set(name, String(value)); }
    setAttributeNS(ns, name, value) { this._attributes.set(name, String(value)); }
    getAttribute(name) { return this._attributes.get(name) ?? null; }
    removeAttribute(name) { this._attributes.delete(name); }
    hasAttribute(name) { return this._attributes.has(name); }
    getBoundingClientRect() {
        const {width, height} = this._box;
        return traced({x: 0, y: 0, left: 0, top: 0, right: width, bottom: height, width, height}, 'DOMRect');
    }
    get clientWidth() { return this._box.width; }
    get clientHeight() { return this._box.height; }
    get offsetWidth() { return this._box.width; }
    get offsetHeight() { return this._box.height; }
    focus() {}
    blur() {}
    get innerHTML() {
        return this.childNodes.map((n) => {
            if (n instanceof Text) return escapeText(n.data);
            const attributes = [...n._attributes].map(([k, v]) => ` ${k}="${v.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`).join('');
            const klass = n.className ? ` class="${n.className}"` : '';
            return `<${n.tagName.toLowerCase()}${klass}${attributes}>${n.innerHTML}</${n.tagName.toLowerCase()}>`;
        }).join('');
    }
    set innerHTML(html) {
        this.textContent = '';
        parseInto(this, String(html), this.ownerDocument);
    }
    // Only '*' and a single class selector.
    querySelectorAll(selector) {
        record(this._iface, `querySelectorAll(${selector})`, 'call');
        const name = /^\.([\w-]+)$/.exec(selector)?.[1];
        const out = [];
        const visit = (node) => {
            for (const child of node.childNodes) {
                if (child instanceof Text) continue;
                if (selector === '*' || (name && String(child.className).split(' ').includes(name))) out.push(child);
                visit(child);
            }
        };
        visit(this);
        return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}
class HTMLElement extends Element {}
class HTMLCanvasElement extends HTMLElement {
    constructor(tag, iface, document) {
        super(tag, iface, document);
        this.width = 300;
        this.height = 150;
        this._context = null;
    }
    getContext(type, attributes) {
        record('HTMLCanvasElement', `getContext(${type})`, 'call');
        if (this._context) return this._context.type === type ? this._context.value : null;
        const value = type === '2d' ? canvas.context2d(this) : this.ownerDocument._createGL?.(this, type, attributes) ?? null;
        if (value) this._context = {type, value};
        return value;
    }
}
class HTMLAnchorElement extends HTMLElement {
    set href(v) { this._href = new URL(v, this.ownerDocument.location.href); this._attributes.set('href', String(v)); }
    set rel(v) { this._attributes.set('rel', String(v)); }
    get rel() { return this._attributes.get('rel') ?? ''; }
    get href() { return this._href?.href ?? ''; }
    get protocol() { return this._href?.protocol ?? ''; }
    get host() { return this._href?.host ?? ''; }
}
class HTMLImageElement extends HTMLElement {}
class HTMLVideoElement extends HTMLElement {}
class HTMLButtonElement extends HTMLElement {}
class HTMLDivElement extends HTMLElement {}
class HTMLSpanElement extends HTMLElement {}

const elementClasses = {canvas: HTMLCanvasElement, a: HTMLAnchorElement, img: HTMLImageElement, video: HTMLVideoElement,
    button: HTMLButtonElement, div: HTMLDivElement, span: HTMLSpanElement};

class Document extends Node {
    constructor(location) {
        super();
        this._iface = 'Document';
        this.location = location;
        this.visibilityState = 'visible';
        this.hidden = false;
        this.fullscreenElement = null;
        this.onfullscreenchange = null;
        this.documentElement = this.appendChild(this.createElement('html'));
        this.body = this.documentElement.appendChild(this.createElement('body'));
    }
    createElement(tagName) {
        record('Document', `createElement(${tagName})`, 'call');
        const Class = elementClasses[tagName] ?? HTMLElement;
        return traced(new Class(tagName, Class.name, this), Class.name);
    }
    createTextNode(data) { return new Text(String(data)); }
    createElementNS(ns, tagName) {
        record('Document', `createElementNS(${tagName})`, 'call');
        return traced(new Element(tagName, 'SVGElement', this), 'SVGElement');
    }
    getElementById(id) {
        const find = (node) => {
            if (node.id === id) return node;
            for (const child of node.childNodes) { const hit = find(child); if (hit) return hit; }
            return null;
        };
        return find(this);
    }
}

class DOMParser {
    parseFromString(html, type) {
        record('DOMParser', `parseFromString(${type})`, 'call');
        const doc = traced(new Document({href: 'http://localhost/'}), 'Document(parsed)');
        doc.body.innerHTML = html;
        return doc;
    }
}

module.exports = {DOMParser, Text, Event, MouseEvent, WheelEvent, KeyboardEvent, TouchEvent, EventTarget, Node, Element, HTMLElement,
    HTMLCanvasElement, HTMLAnchorElement, HTMLImageElement, HTMLVideoElement, Document};
