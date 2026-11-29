// The style of the example: Mapbox Streets v8 vector tiles with a few layers
// of its own (land, water, buildings, roads, names of roads and places).  It
// is given to the item as a data: URL with the JSON.
//
// The URLs of the tiles and glyphs carry the access token: never print the
// style or its URL.
.pragma library

function createStyle(accessToken) {
    const token = "?access_token=" + accessToken
    const font = ["DIN Pro Regular", "Arial Unicode MS Regular"]
    return {
        "version": 8,
        "glyphs": "https://api.mapbox.com/fonts/v1/mapbox/{fontstack}/{range}.pbf" + token,
        "sources": {
            "streets": {
                "type": "vector",
                "tiles": ["https://api.mapbox.com/v4/mapbox.mapbox-streets-v8/{z}/{x}/{y}.mvt" + token],
                "maxzoom": 16,
                "attribution": "© Mapbox © OpenStreetMap"
            }
        },
        "layers": [
            { "id": "land", "type": "background", "paint": { "background-color": "hsl(40, 30%, 95%)" } },
            { "id": "landuse", "type": "fill", "source": "streets", "source-layer": "landuse",
              "filter": ["match", ["get", "class"], ["park", "pitch", "grass", "wood", "cemetery"], true, false],
              "paint": { "fill-color": "hsl(98, 45%, 80%)" } },
            { "id": "water", "type": "fill", "source": "streets", "source-layer": "water", "paint": { "fill-color": "hsl(201, 80%, 78%)" } },
            { "id": "building", "type": "fill", "source": "streets", "source-layer": "building", "minzoom": 14,
              "paint": { "fill-color": "hsl(35, 12%, 86%)", "fill-outline-color": "hsl(35, 10%, 76%)" } },
            { "id": "road-minor", "type": "line", "source": "streets", "source-layer": "road",
              "filter": ["match", ["get", "class"], ["street", "street_limited", "service", "tertiary", "pedestrian", "path"], true, false],
              "layout": { "line-cap": "round", "line-join": "round" },
              "paint": { "line-color": "hsl(0, 0%, 100%)", "line-width": ["interpolate", ["exponential", 1.5], ["zoom"], 12, 0.5, 15, 4, 18, 18] } },
            { "id": "road-major", "type": "line", "source": "streets", "source-layer": "road",
              "filter": ["match", ["get", "class"], ["motorway", "trunk", "primary", "secondary", "motorway_link", "trunk_link"], true, false],
              "layout": { "line-cap": "round", "line-join": "round" },
              "paint": { "line-color": "hsl(45, 85%, 78%)", "line-width": ["interpolate", ["exponential", 1.5], ["zoom"], 8, 1, 15, 8, 18, 30] } },
            { "id": "rail", "type": "line", "source": "streets", "source-layer": "road",
              "filter": ["match", ["get", "class"], ["major_rail", "minor_rail"], true, false],
              "paint": { "line-color": "hsl(230, 8%, 62%)", "line-width": 1.5 } },
            { "id": "road-label", "type": "symbol", "source": "streets", "source-layer": "road", "minzoom": 13,
              "filter": ["has", "name"],
              "layout": { "symbol-placement": "line", "text-field": ["get", "name"], "text-font": font, "text-size": 12 },
              "paint": { "text-color": "hsl(218, 10%, 35%)", "text-halo-color": "hsl(0, 0%, 100%)", "text-halo-width": 1.5 } },
            { "id": "place-label", "type": "symbol", "source": "streets", "source-layer": "place_label",
              "layout": { "text-field": ["get", "name"], "text-font": font, "text-size": 15 },
              "paint": { "text-color": "hsl(218, 15%, 25%)", "text-halo-color": "hsl(0, 0%, 100%)", "text-halo-width": 1.5 } }
        ]
    }
}

function createStyleUrl(accessToken, btoa) {
    return "data:application/json;base64," + btoa(JSON.stringify(createStyle(accessToken)))
}
