// The display of the navigation application this example is for: a round
// area 1080 pixels across.  The map is taller than the display (1.6 times,
// 1080 x 1728) and aligned with its top, so that the centre of the map, where
// the car is, lies in the lower part of the display.
//
// Children are placed in the display; give the map `mapWidth` x `mapHeight`.
import QtQuick
import QtQuick.Shapes

Item {
    id: root
    default property alias content: holder.data
    readonly property real mapWidth: width
    readonly property real mapHeight: height * 1.6
    property color bezel: "#171a27"
    // A rectangle inside the circle, near its lower edge, for what a map
    // shows in its corners (the logo and the attribution).
    readonly property rect cornerArea: {
        const r = Math.min(width, height) / 2, bottom = height / 2 + r * 0.82
        const half = Math.sqrt(r * r - (r * 0.82) * (r * 0.82)) - 8
        return Qt.rect(width / 2 - half, bottom - 120, 2 * half, 120)
    }

    Item {
        id: holder
        anchors.fill: parent
        clip: true
    }

    // What lies outside the circle.
    Shape {
        anchors.fill: parent
        ShapePath {
            strokeColor: "transparent"
            fillColor: root.bezel
            fillRule: ShapePath.OddEvenFill
            PathSvg {
                readonly property real r: Math.min(root.width, root.height) / 2
                path: "M0,0 h" + root.width + " v" + root.height + " h" + (-root.width) + " z "
                      + "M" + (root.width / 2 - r) + "," + (root.height / 2) + " a" + r + "," + r + " 0 1,0 " + (2 * r) + ",0 a" + r + "," + r + " 0 1,0 " + (-2 * r) + ",0 z"
            }
        }
    }
}
