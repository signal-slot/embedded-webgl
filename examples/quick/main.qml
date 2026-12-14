import QtQuick
import QtQuick.Window
import QtPositioning
import MapboxGL 1.0
import "../mapcommon/"
import "../mapcommon/DemoStyle.js" as DemoStyle

Window {
    id: root
    width: 1080
    height: 1080
    visible: true
    title: "ewgl-quick-demo"

    RoundDisplay {
        id: display
        anchors.fill: parent

        MapboxGLMap {
            id: map
            width: display.mapWidth
            height: display.mapHeight
            library: mapLibrary
            styleSheet: mapStyleSheet
            accessToken: mapAccessToken
            styleUrl: DemoStyle.createStyleUrl(mapAccessToken, Qt.btoa)
            center: QtPositioning.coordinate(35.7061748, 139.650941)
            zoomLevel: demo.overviewZoom
            onErrorOccurred: (message) => demo.error = message
        }

        NaviDemo {
            id: demo
            anchors.fill: map
            map: map
            title: "ewgl-quick-demo"
            hudPosition: Qt.point(display.width * 0.27, display.height * 0.1)
            onReadyChanged: {
                if (!ready)
                    return
                if (driveAtStart) {
                    command('view')
                    command('drive')
                }
                if (grabFile)
                    grabTimer.start()
            }
        }
    }

    Timer {
        id: grabTimer
        interval: 5000
        onTriggered: root.contentItem.grabToImage((result) => {
            const saved = result.saveToFile(grabFile)
            console.log(saved ? "saved " + grabFile : "could not save " + grabFile)
            console.log("stats " + JSON.stringify(map.stats) + " center " + map.center + " at " + map.fromCoordinate(map.center)
                        + " route layer " + map.layerExists("route-line"))
            Qt.exit(saved ? 0 : 1)
        })
    }
}
