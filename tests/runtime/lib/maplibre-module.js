// MapLibre GL JS from 6.0 on, loaded from a file (--import maplibregl=...).
// It looks for its worker beside itself only when it came over HTTP; from a
// file it has to be told where the worker is.
'use strict';
(function () {
    if (!maplibregl.getWorkerUrl())
        maplibregl.setWorkerUrl(new URL('maplibre-gl-worker.mjs', __runner.imports.maplibregl).href);
})();
