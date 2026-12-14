// The page behind a map item: creates the map of Mapbox GL JS, or of MapLibre
// GL JS when that is the library the item was given, and carries out what
// the item asks for.  It runs in the runtime (MapboxGLMap); nothing in
// it depends on the runtime, so it also runs in a web page.
//
// From the host:  __config = {accessToken, styleUrl, center: [lng, lat], zoom, bearing, pitch, interactive}
//                 __bridge.post(data)           messages to the item
// To the host:    __map.call(method, json)      returns JSON text, or "" for undefined
//
// Messages:
//   {type: 'ready', ready}                                the style is loaded (or is being replaced)
//   {type: 'camera', center: [lng, lat], zoom, bearing, pitch}   the map moved without being told to
//   {type: 'stats', fps, frameMs, worstMs, medianMs, late, stepJitter}   once a second while frames are drawn
//   {type: 'error', message}
//   {type: 'event', name, layer, event}                   an event the item listens to (methods.on)
//
// The methods are those of the item (runtime/quick/mapboxglmap.h).
'use strict';
(function () {
    const config = globalThis.__config || {};
    const post = (data) => globalThis.__bridge.post(data);

    // A style may arrive as a data: URL holding its JSON; Mapbox GL JS wants the object then.
    const decodeBase64 = (text) => {
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        const clean = text.replace(/[^A-Za-z0-9+/]/g, '');
        const bytes = new Uint8Array(Math.floor(clean.length * 3 / 4));
        let length = 0;
        for (let i = 0; i < clean.length; i += 4) {
            const a = alphabet.indexOf(clean[i]), b = alphabet.indexOf(clean[i + 1]);
            const c = i + 2 < clean.length ? alphabet.indexOf(clean[i + 2]) : -1, d = i + 3 < clean.length ? alphabet.indexOf(clean[i + 3]) : -1;
            bytes[length++] = (a << 2) | (b >> 4);
            if (c >= 0) bytes[length++] = ((b & 15) << 4) | (c >> 2);
            if (d >= 0) bytes[length++] = ((c & 3) << 6) | d;
        }
        return bytes.subarray(0, length);
    };
    const styleOf = (url) => {
        const match = /^data:application\/json(;charset=[^;,]*)?(;base64)?,/.exec(url || '');
        if (!match)
            return url;
        const body = url.slice(match[0].length);
        return JSON.parse(match[2] ? new TextDecoder().decode(decodeBase64(body)) : decodeURIComponent(body));
    };

    // The library that was loaded before this script.  MapLibre GL JS has no access token.
    const library = globalThis.mapboxgl || globalThis.maplibregl;
    if (!library)
        throw new Error('neither mapboxgl nor maplibregl is defined: the library is not Mapbox GL JS or MapLibre GL JS');
    const prefix = globalThis.mapboxgl ? 'mapboxgl' : 'maplibregl';
    if (config.accessToken && globalThis.mapboxgl) {
        // The module build has a function for it; its namespace cannot be assigned to.
        if (typeof mapboxgl.setAccessToken === 'function') mapboxgl.setAccessToken(config.accessToken);
        else mapboxgl.accessToken = config.accessToken;
    }
    // MapLibre GL JS as a module finds its worker beside itself only when it
    // came over HTTP.  From a file it is told: the name is the one it would use.
    if (globalThis.maplibregl && typeof globalThis.__libraryUrl === 'string' && typeof library.setWorkerUrl === 'function'
        && typeof library.getWorkerUrl === 'function' && !library.getWorkerUrl()) {
        const dev = globalThis.__libraryUrl.endsWith('-dev.mjs');
        library.setWorkerUrl(new URL(dev ? 'maplibre-gl-worker-dev.mjs' : 'maplibre-gl-worker.mjs', globalThis.__libraryUrl).href);
    }
    // Without a size of its own the container is as large as the window (the
    // runtime), or the page's style sheet gives it that size (a web page).
    const container = document.createElement('div');
    document.body.appendChild(container);
    const map = new library.Map({
        container,
        style: styleOf(config.styleUrl),
        center: config.center || [0, 0],
        zoom: config.zoom || 0,
        bearing: config.bearing || 0,
        pitch: config.pitch || 0,
        // The application moves the map with pan(), scale() and rotate() unless it asks for this.
        interactive: !!config.interactive,
        // An empty family: CJK characters come from the style's glyphs too.
        ...(typeof config.localIdeographFontFamily === 'string'
            ? {localIdeographFontFamily: config.localIdeographFontFamily || false} : {}),
    });
    globalThis.map = map;

    map.on('error', (event) => post({type: 'error', message: String(event.error && event.error.message || event.error)}));
    map.on('load', () => post({type: 'ready', ready: true}));

    // Moves the host asked for are not reported back to it.
    let told = 0;
    const quietly = (action) => {
        told++;
        try {
            return action();
        } finally {
            told--;
        }
    };
    map.on('move', () => {
        if (told)
            return;
        const center = map.getCenter();
        post({type: 'camera', center: [center.lng, center.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch()});
    });

    // Frames per second and the time between frames, while the map draws.
    // Also how even the frames are: `late` counts the frames that came more
    // than half a frame after their time, and `stepJitter` is the spread of
    // the distance the map moved from one frame to the next, relative to its
    // mean (0 for a steady motion drawn steadily; a moving map only).
    let frames = 0, worst = 0, last = 0, windowStart = performance.now(), busy = 0;
    let intervals = [], steps = [], lastCenter = null;
    map.on('render', () => {
        const now = performance.now();
        if (last && now - last < 500) {
            frames++;
            busy += now - last;
            worst = Math.max(worst, now - last);
            intervals.push(now - last);
            const center = map.getCenter();
            if (lastCenter)
                steps.push(Math.hypot((center.lng - lastCenter.lng) * Math.cos(center.lat * Math.PI / 180), center.lat - lastCenter.lat));
            lastCenter = center;
        } else {
            lastCenter = null;
        }
        last = now;
        if (now - windowStart >= 1000) {
            if (frames) {
                const sorted = intervals.slice().sort((x, y) => x - y), median = sorted[sorted.length >> 1] || 0;
                const late = intervals.filter((x) => x > median * 1.5).length;
                const mean = steps.reduce((x, y) => x + y, 0) / (steps.length || 1);
                const spread = Math.sqrt(steps.reduce((x, y) => x + (y - mean) * (y - mean), 0) / (steps.length || 1));
                post({type: 'stats', fps: frames * 1000 / (now - windowStart), frameMs: busy / frames, worstMs: worst,
                      medianMs: median, late, stepJitter: mean > 1e-9 ? spread / mean : 0});
            }
            frames = 0; worst = 0; busy = 0; windowStart = now; intervals = []; steps = [];
        }
    });

    const setData = (id, params) => {
        const source = map.getSource(id);
        if (source && source.setData && params && params.data !== undefined)
            source.setData(typeof params.data === 'string' ? JSON.parse(params.data) : params.data);
    };
    const isPoint = (data) => !!data && typeof data === 'object' &&
        (data.type === 'Point' || (data.type === 'Feature' && !!data.geometry && data.geometry.type === 'Point'));
    // A value of Mapbox GL JS as data for the item: what JSON can carry.  An
    // object of a class is what its toJSON() or toArray() gives (a feature, a
    // position, bounds), else its own values without the private ones.  The
    // map itself (a method that returns it to be called again), a function,
    // a promise, a DOM node and an object inside itself are nothing.
    const plain = (value, path = []) => {
        if (value === null || typeof value === 'string' || typeof value === 'boolean')
            return value;
        if (typeof value === 'number')
            return Number.isFinite(value) ? value : null;
        if (typeof value !== 'object' || value === map || path.includes(value) || path.length > 32)
            return undefined;
        if (typeof value.then === 'function' || typeof value.nodeType === 'number')
            return undefined;
        const inside = path.concat([value]);
        if (typeof value.toJSON === 'function')
            return plain(value.toJSON(), inside);
        if (typeof value.toArray === 'function')
            return plain(value.toArray(), inside);
        if (ArrayBuffer.isView(value))
            return Array.from(value);
        if (Array.isArray(value))
            return value.map((item) => {
                const data = plain(item, inside);
                return data === undefined ? null : data;
            });
        const prototype = Object.getPrototypeOf(value), ofClass = prototype !== null && prototype !== Object.prototype;
        const result = {};
        for (const key of Object.keys(value)) {
            if (ofClass && key[0] === '_')
                continue;
            const data = plain(value[key], inside);
            if (data !== undefined)
                result[key] = data;
        }
        return result;
    };
    const featureData = (feature) => ({type: 'Feature', id: feature.id, geometry: feature.geometry, properties: feature.properties,
        layer: feature.layer && feature.layer.id, source: feature.source, sourceLayer: feature.sourceLayer});
    // An event of the map for the item: where it happened, the features
    // under it (an event of a layer), and its plain values (the `sourceId`
    // of a `sourcedata`, the `id` of a `styleimagemissing`).
    const eventData = (event) => {
        const result = {};
        for (const key of Object.keys(event)) {
            const value = event[key];
            if (key[0] !== '_' && key !== 'type' && (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))))
                result[key] = value;
        }
        if (event.point)
            result.point = [event.point.x, event.point.y];
        if (event.lngLat)
            result.lngLat = [event.lngLat.lng, event.lngLat.lat];
        if (Array.isArray(event.points))
            result.points = event.points.map((point) => [point.x, point.y]);
        if (Array.isArray(event.lngLats))
            result.lngLats = event.lngLats.map((at) => [at.lng, at.lat]);
        if (Array.isArray(event.features))
            result.features = event.features.map(featureData);
        if (event.error)
            result.message = String(event.error.message || event.error);
        return result;
    };
    const listeners = new Map();
    const methods = {
        // Any method of the map (mapboxgl.Map), with arguments that are data.
        callMap(method, parameters) {
            if (typeof method !== 'string' || method[0] === '_' || typeof map[method] !== 'function')
                throw new Error(`the map has no method "${method}"`);
            try {
                return plain(map[method](...parameters));
            } catch (error) {
                throw new Error(`${method}: ${error && error.message || error}`);
            }
        },
        // The item hears of the events of this type, of the map or of a layer of it.
        on(type, layer) {
            const key = JSON.stringify([type, layer || '']);
            if (listeners.has(key))
                return;
            const listener = (event) => post({type: 'event', name: type, layer: layer || '', event: eventData(event)});
            listeners.set(key, listener);
            if (layer)
                map.on(type, layer, listener);
            else
                map.on(type, listener);
        },
        off(type, layer) {
            const key = JSON.stringify([type, layer || '']), listener = listeners.get(key);
            if (!listener)
                return;
            listeners.delete(key);
            if (layer)
                map.off(type, layer, listener);
            else
                map.off(type, listener);
        },
        setCamera(camera) {
            quietly(() => map.jumpTo(camera));
        },
        // The camera and a source change in one task, so one frame shows both.
        jumpToWithSource(camera, id, params) {
            setData(id, params);
            quietly(() => map.jumpTo(camera));
        },
        // The map follows a finger that moved by this much.
        pan(x, y) {
            map.panBy([-x, -y], {animate: false});
        },
        scale(factor, x, y) {
            map.zoomTo(map.getZoom() + Math.log2(factor), {around: map.unproject([x, y]), animate: false});
        },
        rotate(degrees, x, y) {
            map.rotateTo(degrees, {around: map.unproject([x, y]), animate: false});
        },
        addSource(id, params) {
            const source = Object.assign({}, params);
            if (typeof source.data === 'string' && source.type === 'geojson' && /^\s*[{[]/.test(source.data))
                source.data = JSON.parse(source.data);
            // A marker that follows a position: a source of one point, given
            // new data many times per second.  Mapbox GL JS makes every tile
            // of a GeoJSON source again when its data changes, a round trip to
            // a worker for each; up to zoom 18, the default, a tall map at
            // zoom 18 has a dozen of them, and that alone is half of the work
            // of a moving map.  With tiles up to zoom 15 it is one, rarely
            // four, and the point is still placed within half a pixel at zoom
            // 18.  A source that says its maxzoom keeps it.
            if (source.type === 'geojson' && source.maxzoom === undefined && isPoint(source.data))
                source.maxzoom = 15;
            map.addSource(id, source);
        },
        updateSource: setData,
        removeSource(id) {
            map.removeSource(id);
        },
        sourceExists(id) {
            return !!map.getSource(id);
        },
        addLayer(id, params, before) {
            map.addLayer(Object.assign({id}, params), before || undefined);
        },
        removeLayer(id) {
            map.removeLayer(id);
        },
        layerExists(id) {
            return !!map.getLayer(id);
        },
        setLayoutProperty(layer, name, value) {
            map.setLayoutProperty(layer, name, value);
            return true;
        },
        setPaintProperty(layer, name, value) {
            map.setPaintProperty(layer, name, value);
            return true;
        },
        // What the `interactive` option of the map does, after the map was made.
        setInteractive(on) {
            for (const name of ['boxZoom', 'doubleClickZoom', 'touchPitch', 'dragRotate', 'dragPan', 'touchZoomRotate', 'scrollZoom', 'keyboard']) {
                if (on)
                    map[name].enable();
                else
                    map[name].disable();
            }
            map.getCanvasContainer().classList.toggle(`${prefix}-interactive`, on);
            if (on)
                map.getCanvas().setAttribute('tabindex', '0');
            else
                map.getCanvas().removeAttribute('tabindex');
        },
        setFilter(layer, filter) {
            map.setFilter(layer, filter);
        },
        // The pixels arrive as base64 text of RGBA bytes, not premultiplied.
        addImage(id, width, height, base64) {
            if (map.hasImage(id))
                map.removeImage(id);
            map.addImage(id, {width, height, data: decodeBase64(base64)});
        },
        removeImage(id) {
            if (map.hasImage(id))
                map.removeImage(id);
        },
        // The style is built again from nothing.  Mapbox GL JS can instead
        // change the style it has into the new one, but then it tells nobody
        // when it is done (no `style.load`), and when nothing differs it
        // fires no event at all: the item would wait for ever.
        setStyleUrl(url) {
            post({type: 'ready', ready: false});
            map.once('style.load', () => post({type: 'ready', ready: true}));
            map.setStyle(styleOf(url), {diff: false});
        },
        toCoordinate(x, y) {
            const at = map.unproject([x, y]);
            return [at.lng, at.lat];
        },
        fromCoordinate(lng, lat) {
            const at = map.project([lng, lat]);
            return [at.x, at.y];
        },
        // geometry: [x, y] or [[x1, y1], [x2, y2]]
        queryRenderedFeatures(geometry, layers) {
            const found = map.queryRenderedFeatures(geometry, layers && layers.length ? {layers} : undefined);
            return found.map(featureData);
        },
    };
    globalThis.__map = {
        call(method, json) {
            try {
                const result = methods[method](...JSON.parse(json));
                return result === undefined ? '' : JSON.stringify(result);
            } catch (error) {
                post({type: 'error', message: `${method}: ${error && error.message || error}`});
                return '';
            }
        },
    };
})();
