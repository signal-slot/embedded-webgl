// The logo and the attribution of a map, read from the elements Mapbox GL JS
// or MapLibre GL JS builds for them, for the embedder to draw
// (runtime/overlay.h).  The two libraries build the same elements and name
// their classes alike: mapboxgl-... and maplibregl-...
//
// The model is looked at after every animation frame, after input, and in a
// task of its own after the tree of the document changed; it is rebuilt when
// the document changed since the last time, and reported when it differs
// from the last one.
// Installed in windows.
(function (native, internal) {
    'use strict';
    const {document} = internal;
    const corners = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
    // A selector, or a class, of either library.
    const either = (selector) => `${selector}, ${selector.replace('mapboxgl-', 'maplibregl-')}`;
    const marked = (element, name) => element.classList.contains(`mapboxgl-${name}`) || element.classList.contains(`maplibregl-${name}`);
    const cornerOf = (element, fallback) => {
        for (const corner of corners) if (element.closest(either(`.mapboxgl-ctrl-${corner}`))) return corner;
        return fallback;
    };
    // Not hidden by the inline style of the element or of an ancestor.  (What
    // mapbox-gl.css hides is handled where it is known: see `empty` below.)
    const shown = (element) => {
        if (!element.isConnected) return false;
        for (let e = element; e && e.style; e = e.parentElement) if (e.style.display === 'none' || e.style.visibility === 'hidden') return false;
        return true;
    };
    // Where a link leads.  Mapbox GL JS writes the address of "Improve this
    // map" again whenever the map moved, so this runs every frame of a moving
    // map; an address that is absolute already needs no parsing.
    const hrefOf = (element) => {
        const raw = element.getAttribute('href') ?? '';
        return /^https?:\/\/[^\s]+$/.test(raw) ? raw : element.href;
    };
    // The text of a node, with links: [{text, href, strong}].
    const itemsOf = (node, href, strong, out) => {
        for (const child of node.childNodes) {
            if (child.nodeType === 3) {
                const text = child.textContent.replace(/\s+/g, ' ');
                if (text) out.push({text, href, strong});
            } else if (child.nodeType === 1) {
                const link = child.localName === 'a' && child.getAttribute('href') ? hrefOf(child) : href;
                itemsOf(child, link, strong || child.classList.contains('mapbox-improve-map') || child.localName === 'strong' || child.localName === 'b', out);
            }
        }
        return out;
    };
    // The elements and their corners, found again when the tree changed.
    let found = null, foundAt = -1;
    const find = () => {
        if (foundAt === internal.treeVersion) return found;
        foundAt = internal.treeVersion;
        const logo = document.querySelector(either('a.mapboxgl-ctrl-logo'));
        const attribution = document.querySelector(either('.mapboxgl-ctrl-attrib'));
        found = {
            logo, attribution, inner: attribution?.querySelector(either('.mapboxgl-ctrl-attrib-inner')),
            logoCorner: logo ? cornerOf(logo, 'bottom-left') : 'bottom-left',
            attributionCorner: attribution ? cornerOf(attribution, 'bottom-right') : 'bottom-right'
        };
        return found;
    };
    const model = () => {
        const {logo, attribution, inner, logoCorner, attributionCorner} = find();
        const items = inner ? itemsOf(inner, '', false, []) : [];
        while (items.length && !items[0].text.trim()) items.shift();
        while (items.length && !items.at(-1).text.trim()) items.pop();
        return {
            logo: {
                visible: !!logo && shown(logo), corner: logoCorner,
                compact: !!logo && marked(logo, 'compact'), href: logo ? hrefOf(logo) : ''
            },
            attribution: {
                // The style sheet hides a control marked as empty.
                visible: !!attribution && shown(attribution) && !marked(attribution, 'attrib-empty') && items.length > 0,
                corner: attributionCorner,
                compact: !!attribution && marked(attribution, 'compact'),
                open: !!attribution && marked(attribution, 'compact-show'),
                items
            }
        };
    };
    let last = JSON.stringify(model()), seen = internal.domVersion;
    internal.overlayUpdate = () => {
        // Called after every animation frame: the document is read again only
        // when it changed (internal.domVersion, js/30-dom.js).
        if (internal.domVersion === seen) return;
        seen = internal.domVersion;
        const next = model(), text = JSON.stringify(next);
        if (text === last) return;
        last = text;
        internal.overlayChanged(next);
    };
    let scheduled = false;
    internal.treeChanged = () => {
        if (scheduled) return;
        scheduled = true;
        setTimeout(() => { scheduled = false; internal.overlayUpdate(); }, 0);
    };
    internal.overlayToggleAttribution = () => {
        document.querySelector(either('.mapboxgl-ctrl-attrib-button'))?.click();
        internal.overlayUpdate();
    };
})
