// The ES module build of Mapbox GL JS as the global `mapboxgl` that its
// single-file build defines, for scripts written for that one:
//   ewgl-run --import mapboxglModule=.../dist/esm/mapbox-gl.js mapbox-module.js test.js
// The module has functions (setAccessToken) where the global has properties
// that can be assigned to (accessToken), and a module namespace cannot be
// assigned to at all.
'use strict';
(function () {
    const module = globalThis.mapboxglModule, mapboxgl = {};
    for (const key of Object.keys(module)) mapboxgl[key] = module[key];
    const kept = {};
    for (const [property, name] of [['accessToken', 'AccessToken'], ['baseApiUrl', 'BaseApiUrl'], ['workerCount', 'WorkerCount'],
        ['maxParallelImageRequests', 'MaxParallelImageRequests'], ['workerUrl', 'WorkerUrl'], ['dracoUrl', 'DracoUrl'],
        ['meshoptUrl', 'MeshoptUrl'], ['buildingGenUrl', 'BuildingGenUrl']]) {
        const get = module[`get${name}`], set = module[`set${name}`];
        if (typeof set !== 'function') continue;
        Object.defineProperty(mapboxgl, property, {
            enumerable: true,
            get() { return typeof get === 'function' ? get() : kept[property] ?? ''; },
            set(value) { kept[property] = value; set(value); },
        });
    }
    globalThis.mapboxgl = mapboxgl;
})();
