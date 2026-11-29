// What the example does with the map item: a route
// and a car on the map (a GeoJSON source each), a drive along the route in
// which the camera and the car move together thirty times a second
// (jumpToWithSource, as the navigation application does it), and gestures
// that move the map through pan() and scale().
//
// The views are those of the navigation application: no tilt; zoom 18 with
// the direction of travel up while guiding, zoom 16 with north up for the
// overview.  The car drives at 60 km/h.
//
// `map` is a MapboxGLMap.
import QtQuick
import QtPositioning

Item {
    id: root

    required property var map
    property string title
    property color accent: "#1a73e8"
    property string note

    property bool driving: false
    property bool headingUp: false // the guiding view; otherwise the overview
    readonly property real guidingZoom: 18
    readonly property real overviewZoom: 16
    readonly property real driveSeconds: 276 // 4.6 km at 60 km/h
    property point hudPosition: Qt.point(12, 12)
    // The box with the title and the measurements.
    property bool hud: true
    property real progress: 0 // along the route, 0 to 1
    property string error
    property bool ready: false

    // Koenji to Shinjuku.  A hand-made line: it does not follow the roads.
    readonly property var route: [
        [139.650941, 35.7061748], [139.6562, 35.7049], [139.6628, 35.7018], [139.6701, 35.6987],
        [139.6779, 35.6968], [139.6858, 35.6941], [139.6923, 35.6917], [139.6985957, 35.6900898]
    ]

    // The point of the route at `t` and the direction of its segment.
    function along(t) {
        const lengths = []
        let total = 0
        for (let i = 1; i < route.length; i++) {
            const dx = (route[i][0] - route[i - 1][0]) * Math.cos(route[i][1] * Math.PI / 180)
            const dy = route[i][1] - route[i - 1][1]
            lengths.push(Math.hypot(dx, dy))
            total += lengths[i - 1]
        }
        let rest = Math.max(0, Math.min(1, t)) * total
        for (let i = 0; i < lengths.length; i++) {
            if (rest <= lengths[i] || i === lengths.length - 1) {
                const f = lengths[i] ? Math.min(1, rest / lengths[i]) : 0
                const a = route[i], b = route[i + 1]
                let bearing = Math.atan2((b[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), b[1] - a[1]) * 180 / Math.PI
                return { lon: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, bearing: (bearing + 360) % 360 }
            }
            rest -= lengths[i]
        }
    }
    function carData(at) {
        return { "data": { "type": "Feature", "geometry": { "type": "Point", "coordinates": [at.lon, at.lat] }, "properties": {} } }
    }

    // The map item may report that it is ready more than once (when the style
    // is replaced); the sources are added once.
    function setup() {
        if (root.ready)
            return
        const at = along(root.progress)
        // The map items' camera properties cannot be bound (the navigation
        // application's are read-only): the first view is set here.
        map.jumpTo(QtPositioning.coordinate(at.lat, at.lon), root.overviewZoom, 0)
        if (!map.sourceExists("route")) {
            map.addSource("route", { "type": "geojson",
                "data": { "type": "Feature", "properties": {}, "geometry": { "type": "LineString", "coordinates": root.route } } })
            map.addLayer("route-line", { "type": "line", "source": "route",
                "layout": { "line-cap": "round", "line-join": "round" },
                "paint": { "line-color": "#4285F4", "line-width": 8, "line-opacity": 0.75 } })
        }
        if (!map.sourceExists("car-marker")) {
            map.addSource("car-marker", { "type": "geojson", "data": carData(at).data })
            map.addLayer("car-marker-halo", { "type": "circle", "source": "car-marker",
                "paint": { "circle-radius": 16, "circle-color": "#ffffff" } })
            map.addLayer("car-marker-dot", { "type": "circle", "source": "car-marker",
                "paint": { "circle-radius": 11, "circle-color": String(root.accent) } })
        }
        root.ready = true
    }
    Connections {
        target: root.map
        function onMapReadyChanged() {
            if (root.map.mapReady)
                root.setup()
            else
                root.ready = false
        }
    }
    Component.onCompleted: if (map.mapReady) setup()

    function follow() {
        const at = along(root.progress)
        map.jumpToWithSource(QtPositioning.coordinate(at.lat, at.lon), root.headingUp ? at.bearing : map.bearing, "car-marker", carData(at))
    }
    FrameAnimation {
        // Once per frame of the display: the position moves as smoothly as
        // the display can show it.
        running: root.driving && root.ready
        onTriggered: {
            root.progress = Math.min(1, root.progress + frameTime / root.driveSeconds)
            root.follow()
            if (root.progress >= 1)
                root.driving = false
        }
    }

    // The commands of the system's buttons.
    function command(name) {
        if (!root.ready)
            return
        if (name === 'drive') {
            if (!root.driving && root.progress >= 1)
                root.progress = 0
            root.driving = !root.driving
        } else if (name === 'view') {
            root.headingUp = !root.headingUp
            map.setZoomLevel(root.headingUp ? root.guidingZoom : root.overviewZoom)
            if (!root.headingUp)
                map.setBearing(0)
            root.follow()
        } else if (name === 'reset') {
            root.driving = false
            root.headingUp = false
            root.progress = 0
            map.setZoomLevel(root.overviewZoom)
            map.setBearing(0)
            root.follow()
        }
    }

    // Gestures: the application moves the map, the map item does not.
    DragHandler {
        target: null
        property point last
        onActiveChanged: last = Qt.point(0, 0)
        onTranslationChanged: {
            if (!active)
                return
            root.map.pan(Qt.point(translation.x - last.x, translation.y - last.y))
            last = Qt.point(translation.x, translation.y)
        }
    }
    WheelHandler {
        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
        onWheel: (event) => root.map.scale(Math.pow(2, event.angleDelta.y / 120 * 0.5), point.position)
    }
    PinchHandler {
        target: null
        property real last: 1
        onActiveChanged: last = 1
        onScaleChanged: (delta) => {
            if (!active)
                return
            root.map.scale(activeScale / last, centroid.position)
            last = activeScale
        }
    }

    Rectangle {
        x: root.hudPosition.x; y: root.hudPosition.y
        visible: root.hud
        width: column.implicitWidth + 24
        height: column.implicitHeight + 16
        radius: 6
        color: "#d0000000"
        Column {
            id: column
            x: 12; y: 8
            spacing: 2
            Text { text: root.title; color: "white"; font.pixelSize: 20; font.bold: true }
            Text {
                color: "white"; font.pixelSize: 15; font.family: "monospace"
                text: {
                    if (root.error)
                        return "error: " + root.error
                    if (!root.ready)
                        return "loading"
                    const stats = root.map.stats
                    if (stats === undefined)
                        return "frames: not reported by this map item"
                    if (stats.fps === undefined)
                        return "idle"
                    let line = stats.fps.toFixed(1) + " fps   " + stats.frameMs.toFixed(1) + " ms/frame   worst " + stats.worstMs.toFixed(0) + " ms"
                    if (stats.scriptMs !== undefined)
                        line += "\nscript " + stats.scriptMs.toFixed(1) + " ms   show " + stats.presentMs.toFixed(1) + " ms"
                    if (root.driving)
                        console.log("stats " + JSON.stringify(stats))
                    return line
                }
            }
            Text {
                color: "#c0ffffff"; font.pixelSize: 13; font.family: "monospace"
                text: "zoom " + root.map.zoomLevel.toFixed(2) + "   bearing " + root.map.bearing.toFixed(0) + "   tilt " + root.map.tilt.toFixed(0)
                      + (root.note ? "\n" + root.note : "")
            }
        }
    }
}
