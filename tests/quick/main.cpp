// mbrt-quick-check: what MapboxGLMap does in a Qt Quick scene, checked on the
// pixels of the window and on the values the item returns.
//
//   MAPBOX_ACCESS_TOKEN=... mbrt-quick-check
//
// Two maps in one window; filters, queries of drawn features, images, another
// style, another size of the item, and touch gestures (synthetic events).
//
// It needs an access token: without one Mapbox GL JS clears the map as soon
// as it has loaded.  Every run is two map loads on the account of the token,
// so it is not one of the tests ctest runs.  The styles have no URL in them;
// nothing but the two map loads goes to Mapbox.
//
// Prints one line per check and ends with the number of failed ones.
#include "../../examples/quick/mapenv.h"
#include "quick/mapboxglmap.h"

#include <QGuiApplication>
#include <QImage>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPointingDevice>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTemporaryDir>
#include <QTest>

#include <cmath>
#include <cstdio>
#include <functional>

namespace {

int failed = 0;

void check(bool ok, const char *what, const QString &detail = QString())
{
    if (!ok)
        failed++;
    std::printf("%s %s%s%s\n", ok ? "ok  " : "FAIL", what, detail.isEmpty() ? "" : ": ", qPrintable(detail));
    std::fflush(stdout);
}

// The condition first, then what it left behind for the message.
#define CHECK(condition, ...) do { const bool ok_ = (condition); check(ok_, __VA_ARGS__); } while (0)

bool waitFor(const std::function<bool()> &done, int ms = 10000)
{
    QElapsedTimer timer;
    timer.start();
    while (!done()) {
        if (timer.elapsed() > ms)
            return false;
        QTest::qWait(20);
    }
    return true;
}

QVariantMap square(const QString &kind)
{
    const QVariantList ring{QVariantList{-10, -10}, QVariantList{10, -10}, QVariantList{10, 10}, QVariantList{-10, 10}, QVariantList{-10, -10}};
    return {{"type", "Feature"}, {"properties", QVariantMap{{"kind", kind}}},
            {"geometry", QVariantMap{{"type", "Polygon"}, {"coordinates", QVariantList{QVariant(ring)}}}}};
}

QVariantMap point(double lng, double lat, const QString &kind = QString())
{
    return {{"type", "Feature"}, {"properties", QVariantMap{{"kind", kind}}},
            {"geometry", QVariantMap{{"type", "Point"}, {"coordinates", QVariantList{lng, lat}}}}};
}

// A style with a background, and a square around (0, 0) in the layer `layer`.
QString style(const QString &background, const QString &layer, const QString &color)
{
    const QVariantMap shapes{{"type", "geojson"},
                             {"data", QVariantMap{{"type", "FeatureCollection"}, {"features", QVariantList{square("square"), point(-30, 30, "dot")}}}}};
    const QVariantList layers{
        QVariantMap{{"id", "background"}, {"type", "background"}, {"paint", QVariantMap{{"background-color", background}}}},
        QVariantMap{{"id", layer}, {"type", "fill"}, {"source", "shapes"},
                    {"filter", QVariantList{"==", QVariantList{"get", "kind"}, "square"}},
                    {"paint", QVariantMap{{"fill-color", color}, {"fill-antialias", false}}}},
    };
    const QVariantMap json{{"version", 8}, {"sources", QVariantMap{{"shapes", shapes}}}, {"layers", layers}};
    return QStringLiteral("data:application/json,")
        + QString::fromLatin1(QUrl::toPercentEncoding(QString::fromUtf8(QJsonDocument(QJsonObject::fromVariantMap(json)).toJson(QJsonDocument::Compact))));
}

const char *scene = R"(
import QtQuick
import QtQuick.Window
import QtPositioning
import MapboxGL 1.0

Window {
    width: 800; height: 300; visible: true; color: "black"; title: "mbrt-quick-check"
    MapboxGLMap {
        objectName: "a"; width: 400; height: 300
        library: mapLibrary; styleSheet: mapStyleSheet; accessToken: mapAccessToken
        styleUrl: styleA; center: QtPositioning.coordinate(0, 0); zoomLevel: 1
    }
    MapboxGLMap {
        objectName: "b"; x: 400; width: 400; height: 300
        library: mapLibrary; styleSheet: mapStyleSheet; accessToken: mapAccessToken
        styleUrl: styleB; center: QtPositioning.coordinate(0, 0); zoomLevel: 1
    }
}
)";

struct Scene {
    QQuickWindow *window = nullptr;

    // The colour of the window at a point of an item.
    QColor at(const QQuickItem *item, const QPointF &point) const
    {
        const QImage image = window->grabWindow();
        const QPointF inWindow = item->mapToScene(point) * image.devicePixelRatio();
        return image.pixelColor(qBound(0, int(inWindow.x()), image.width() - 1), qBound(0, int(inWindow.y()), image.height() - 1));
    }

    static bool near(const QColor &a, const QColor &b)
    {
        return std::abs(a.red() - b.red()) <= 6 && std::abs(a.green() - b.green()) <= 6 && std::abs(a.blue() - b.blue()) <= 6;
    }

    // The window shows `color` there, within a few seconds.
    void shows(const QQuickItem *item, const QPointF &point, const QColor &color, const char *what) const
    {
        QColor seen;
        const bool ok = waitFor([&] { seen = at(item, point); return near(seen, color); }, 5000);
        check(ok, what, ok ? QString() : QStringLiteral("%1 at (%2, %3), expected %4").arg(seen.name()).arg(point.x()).arg(point.y()).arg(color.name()));
    }
};

} // namespace

int main(int argc, char **argv)
{
    QCoreApplication::setAttribute(Qt::AA_ShareOpenGLContexts);
    QGuiApplication app(argc, argv);
    if (!qEnvironmentVariableIsSet("MAPBOX_ACCESS_TOKEN")) {
        std::fprintf(stderr, "mbrt-quick-check: MAPBOX_ACCESS_TOKEN is not set\n");
        return 2;
    }
    qmlRegisterType<MapboxGLMap>("MapboxGL", 1, 0, "MapboxGLMap");

    const QColor backgroundA("#204060"), backgroundB("#406020"), backgroundC("#602040");
    const QColor red("#ff0000"), blue("#0000ff"), white("#ffffff"), magenta("#ff00ff");

    QQmlApplicationEngine engine;
    QQmlContext *context = engine.rootContext();
    context->setContextProperty(QStringLiteral("mapLibrary"), QUrl::fromLocalFile(mapenv::dist().absoluteFilePath(QStringLiteral("mapbox-gl.js"))));
    context->setContextProperty(QStringLiteral("mapStyleSheet"), QUrl::fromLocalFile(mapenv::dist().absoluteFilePath(QStringLiteral("mapbox-gl.css"))));
    context->setContextProperty(QStringLiteral("mapAccessToken"), qEnvironmentVariable("MAPBOX_ACCESS_TOKEN"));
    context->setContextProperty(QStringLiteral("styleA"), style(backgroundA.name(), QStringLiteral("square"), red.name()));
    context->setContextProperty(QStringLiteral("styleB"), style(backgroundB.name(), QStringLiteral("square"), blue.name()));
    engine.loadData(scene);
    if (engine.rootObjects().isEmpty())
        return 2;

    Scene s;
    s.window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
    auto *a = s.window->findChild<MapboxGLMap *>(QStringLiteral("a"));
    auto *b = s.window->findChild<MapboxGLMap *>(QStringLiteral("b"));
    QStringList errors;
    for (MapboxGLMap *map : {a, b})
        QObject::connect(map, &MapboxGLMap::errorOccurred, &app, [&errors](const QString &message) { errors.append(mapenv::redacted(message)); });
    const auto noErrors = [&errors](const char *what) {
        check(errors.isEmpty(), what, errors.join(QStringLiteral(" | ")));
        errors.clear();
    };

    // Two maps in one process.
    CHECK(waitFor([&] { return a->isMapReady() && b->isMapReady(); }, 60000), "two maps: both are ready");
    const QPointF centre(200, 150), side(60, 60);
    s.shows(a, centre, red, "two maps: the first shows its square");
    s.shows(a, side, backgroundA, "two maps: the first shows its background");
    s.shows(b, centre, blue, "two maps: the second shows its square");
    s.shows(b, side, backgroundB, "two maps: the second shows its background");
    const QPointF projected = a->fromCoordinate(QGeoCoordinate(0, 0));
    check(QLineF(projected, centre).length() < 1, "fromCoordinate: the centre of the map is the centre of the item",
          QStringLiteral("(%1, %2)").arg(projected.x()).arg(projected.y()));
    noErrors("two maps: no errors");

    // queryRenderedFeatures
    {
        // The square lies on four tiles at this zoom, and Mapbox GL JS finds
        // it once in each tile that the query touches.
        const auto squares = [](const QVariantList &found) {
            for (const QVariant &feature : found) {
                const QVariantMap map = feature.toMap();
                if (map.value("layer").toString() != "square" || map.value("properties").toMap().value("kind").toString() != "square"
                    || map.value("geometry").toMap().value("type").toString() != "Polygon")
                    return false;
            }
            return !found.isEmpty();
        };
        QVariantList found = a->queryRenderedFeatures(centre, {QStringLiteral("square")});
        check(squares(found), "queryRenderedFeatures: the square under a point", QStringLiteral("%1 found").arg(found.size()));
        found = a->queryRenderedFeatures(centre + QPointF(8, 8), {QStringLiteral("square")});
        check(squares(found) && found.size() == 1, "queryRenderedFeatures: once, away from the edges of the tiles", QStringLiteral("%1 found").arg(found.size()));
        check(a->queryRenderedFeatures(side, {QStringLiteral("square")}).isEmpty(), "queryRenderedFeatures: nothing beside the square");
        found = a->queryRenderedFeatures(QRectF(0, 0, 400, 300));
        check(squares(found), "queryRenderedFeatures: a rectangle, every layer", QStringLiteral("%1 found").arg(found.size()));
    }

    // setFilter
    a->setFilter(QStringLiteral("square"), QVariantList{"==", QVariantList{"get", "kind"}, "none"});
    s.shows(a, centre, backgroundA, "setFilter: a filter that matches nothing hides the square");
    check(a->queryRenderedFeatures(centre, {QStringLiteral("square")}).isEmpty(), "setFilter: and no feature is found there");
    s.shows(b, centre, blue, "setFilter: the other map keeps its square");
    a->setFilter(QStringLiteral("square"), QVariantList{"==", QVariantList{"get", "kind"}, "square"});
    s.shows(a, centre, red, "setFilter: the first filter shows it again");
    noErrors("setFilter: no errors");

    // addImage, removeImage
    {
        QTemporaryDir dir;
        const QString path = dir.filePath(QStringLiteral("mark.png"));
        QImage mark(16, 16, QImage::Format_RGBA8888);
        mark.fill(magenta);
        mark.save(path);
        const QGeoCoordinate where(30, 30);
        a->addImage(QStringLiteral("mark"), path);
        a->addSource(QStringLiteral("pin"), {{"type", "geojson"}, {"data", point(where.longitude(), where.latitude())}});
        a->addLayer(QStringLiteral("pin"), {{"type", "symbol"}, {"source", "pin"},
                                            {"layout", QVariantMap{{"icon-image", "mark"}, {"icon-allow-overlap", true}}}});
        const QPointF at = a->fromCoordinate(where);
        s.shows(a, at, magenta, "addImage: a symbol layer draws the image");
        check(a->layerExists(QStringLiteral("pin")) && a->sourceExists(QStringLiteral("pin")), "addLayer, addSource: both exist");
        a->removeLayer(QStringLiteral("pin"));
        a->removeImage(QStringLiteral("mark"));
        a->removeSource(QStringLiteral("pin"));
        s.shows(a, at, backgroundA, "removeImage: the image is gone with its layer");
        check(!a->layerExists(QStringLiteral("pin")) && !a->sourceExists(QStringLiteral("pin")), "removeLayer, removeSource: both are gone");
        noErrors("addImage: no errors");
    }

    // Another style.
    a->setStyleUrl(style(backgroundC.name(), QStringLiteral("other"), white.name()));
    CHECK(waitFor([&] { return !a->isMapReady(); }), "setStyleUrl: the map is not ready while the style loads");
    CHECK(waitFor([&] { return a->isMapReady(); }), "setStyleUrl: and is ready again");
    check(a->layerExists(QStringLiteral("other")), "setStyleUrl: the layer of the new style is there");
    check(!a->layerExists(QStringLiteral("square")), "setStyleUrl: the layer of the old style is gone");
    s.shows(a, centre, white, "setStyleUrl: the square of the new style");
    s.shows(a, side, backgroundC, "setStyleUrl: the background of the new style");
    s.shows(b, side, backgroundB, "setStyleUrl: the other map keeps its style");
    noErrors("setStyleUrl: no errors");

    // Another size of the item.
    {
        a->setSize(QSizeF(300, 200));
        const QPointF middle(150, 100);
        QPointF now;
        CHECK(waitFor([&] { now = a->fromCoordinate(QGeoCoordinate(0, 0)); return QLineF(now, middle).length() < 1; }),
              "resize: the centre of the map moves to the centre of the smaller item", QStringLiteral("(%1, %2)").arg(now.x()).arg(now.y()));
        s.shows(a, middle, white, "resize: the square is in the middle of the smaller item");
        s.shows(a, QPointF(290, 100), backgroundC, "resize: the map reaches the right edge of the smaller item");
        // The square is 57 wide at this zoom, whatever the size of the item:
        // a frame of the old size stretched over the item would not pass.
        s.shows(a, middle + QPointF(24, 0), white, "resize: the square keeps its width");
        s.shows(a, middle + QPointF(34, 0), backgroundC, "resize: and ends where it did");
        s.shows(a, middle + QPointF(0, 24), white, "resize: the square keeps its height");
        s.shows(a, middle + QPointF(0, 34), backgroundC, "resize: and ends where it did, below");
        QTemporaryDir dir;
        const QString path = dir.filePath(QStringLiteral("frame.png"));
        const QSize expected = (QSizeF(300, 200) * s.window->effectiveDevicePixelRatio()).toSize();
        QSize frame;
        CHECK(waitFor([&] { frame = a->saveFrame(path) ? QImage(path).size() : QSize(); return frame == expected; }, 5000),
              "resize: the frame has the size of the item", QStringLiteral("%1x%2").arg(frame.width()).arg(frame.height()));
        a->setSize(QSizeF(400, 300));
        CHECK(waitFor([&] { now = a->fromCoordinate(QGeoCoordinate(0, 0)); return QLineF(now, centre).length() < 1; }),
              "resize: and back to the centre of the larger item", QStringLiteral("(%1, %2)").arg(now.x()).arg(now.y()));
        s.shows(a, centre, white, "resize: the square is in the middle of the larger item");
        s.shows(a, QPointF(390, 150), backgroundC, "resize: the map reaches the right edge of the larger item");
        s.shows(b, centre, blue, "resize: the other map is as it was");
        noErrors("resize: no errors");
    }

    // Touch.  The events are made here; a touch panel is not part of this.
    {
        b->setInteractive(true);
        QPointingDevice *panel = QTest::createTouchDevice();
        const QPointF origin = b->mapToScene(QPointF(0, 0));
        const auto in = [&](double x, double y) { return (origin + QPointF(x, y)).toPoint(); };
        const int steps = 12;

        // One finger moves 80 to the right: the map follows it.
        double before = b->center().longitude();
        QTest::touchEvent(s.window, panel).press(0, in(200, 150));
        for (int i = 1; i <= steps; i++) {
            QTest::qWait(30);
            QTest::touchEvent(s.window, panel).move(0, in(200 + 80.0 * i / steps, 150));
        }
        QTest::qWait(300);
        QTest::touchEvent(s.window, panel).release(0, in(280, 150));
        CHECK(waitFor([&] { return b->center().longitude() < before - 10; }, 3000), "touch: one finger pans the map",
              QStringLiteral("longitude %1 to %2").arg(before).arg(b->center().longitude()));

        // Two fingers move apart, from 100 to 200: one zoom level.
        before = b->zoomLevel();
        QTest::touchEvent(s.window, panel).press(0, in(150, 150)).press(1, in(250, 150));
        for (int i = 1; i <= steps; i++) {
            QTest::qWait(30);
            const double d = 50.0 * i / steps;
            QTest::touchEvent(s.window, panel).move(0, in(150 - d, 150)).move(1, in(250 + d, 150));
        }
        QTest::qWait(300);
        QTest::touchEvent(s.window, panel).release(0, in(100, 150)).release(1, in(300, 150));
        CHECK(waitFor([&] { return b->zoomLevel() > before + 0.7; }, 3000), "touch: two fingers moving apart zoom in",
              QStringLiteral("zoom %1 to %2").arg(before).arg(b->zoomLevel()));

        // Two fingers turn by 60 degrees around the middle.
        before = b->bearing();
        const auto turned = [&](double degrees, int sign) {
            const double r = 80, t = degrees * M_PI / 180;
            return in(200 + sign * r * std::cos(t), 150 + sign * r * std::sin(t));
        };
        QTest::touchEvent(s.window, panel).press(0, turned(0, -1)).press(1, turned(0, 1));
        for (int i = 1; i <= steps; i++) {
            QTest::qWait(30);
            QTest::touchEvent(s.window, panel).move(0, turned(60.0 * i / steps, -1)).move(1, turned(60.0 * i / steps, 1));
        }
        QTest::qWait(300);
        QTest::touchEvent(s.window, panel).release(0, turned(60, -1)).release(1, turned(60, 1));
        CHECK(waitFor([&] { return std::abs(b->bearing() - before) > 20; }, 3000), "touch: two fingers turning rotate the map",
              QStringLiteral("bearing %1 to %2").arg(before).arg(b->bearing()));
        s.shows(a, centre, white, "touch: the other map did not move");
        noErrors("touch: no errors");
    }

    std::printf("%d failed\n", failed);
    return failed ? 1 : 0;
}
