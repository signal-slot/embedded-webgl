// mbrt-quick-check: what MapboxGLMap does in a Qt Quick scene, checked on the
// pixels of the window and on the values the item returns.
//
//   MAPBOX_ACCESS_TOKEN=... mbrt-quick-check
//
// Two maps in one window; filters, queries of drawn features, any method and
// event of the map from QML (call, invoke, on), images, another
// style, another size of the item, and touch gestures (synthetic events).
//
// It needs an access token: without one Mapbox GL JS clears the map as soon
// as it has loaded.  Every run is two map loads on the account of the token,
// so it is not one of the tests ctest runs.  The styles have no URL in them;
// nothing but the two map loads goes to Mapbox.
//
// Prints one line per check and ends with the number of failed ones.
//
//   MAPBOX_ACCESS_TOKEN=... mbrt-quick-check life [CYCLES] [--own-context]
//
// The life of the items instead: three maps at once, an item and the window
// hidden and shown, maps made and destroyed while others run (CYCLES times,
// 8 unless given, with the memory, the threads and the open files of the
// process after each), maps destroyed before they are ready, and the end of
// the process with maps alive and loading.  2 * CYCLES + 7 map loads: the
// maps are made and destroyed with small local styles and with Streets.
// --own-context leaves Qt::AA_ShareOpenGLContexts unset: the maps share
// their textures with the context of the window's scene graph.
//
//   mbrt-quick-check --maplibre DIR [life [CYCLES]]
//
// --module, with either: the ES module build of the library (dist/esm of
// Mapbox GL JS, maplibre-gl.mjs) instead of the single file.
//
// The same with MapLibre GL JS from DIR (maplibre-gl.js and maplibre-gl.css)
// in place of Mapbox GL JS: no access token, no map loads and nothing asked
// of a network.  `life` then leaves out the maps of Mapbox Streets.
#include "../../examples/quick/mapenv.h"
#include "quick/mapboxglmap.h"

#include <QGuiApplication>
#include <QImage>
#include <QJsonDocument>
#include <QJsonObject>
#include <QDir>
#include <QFile>
#include <QPointer>
#include <QPointingDevice>
#include <QQmlComponent>
#include <QQmlExpression>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTemporaryDir>
#include <QTest>

#include <malloc.h>

#include <cmath>
#include <cstdio>
#include <functional>

namespace {

int failed = 0;
QString maplibre; // the directory given with --maplibre
bool moduleBuild = false; // --module: the ES module build of the library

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
        property int eventCount: 0
        property string lastType
        property string lastLayer
        property var lastEvent
        onMapEvent: (type, layerId, event) => { eventCount++; lastType = type; lastLayer = layerId; lastEvent = event }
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


// What the process holds: /proc, and the allocator's own count.
struct Held {
    double pssMb = 0;      // everything
    double anonymousMb = 0; // of it, memory without a file: the heaps
    double deviceMb = 0;   // of it, mappings of a device: what the GPU's driver shares with the process
    double inUseMb = 0;    // what malloc has given out
    double mallocMb = 0;   // what malloc has taken from the system
    int threads = 0, files = 0;

    static Held now()
    {
        Held held;
        QFile smaps(QStringLiteral("/proc/self/smaps"));
        if (smaps.open(QIODevice::ReadOnly)) {
            bool anonymous = false, device = false;
            for (const QByteArray &line : smaps.readAll().split('\n')) {
                const QList<QByteArray> words = line.simplified().split(' ');
                if (words.size() >= 5 && words.at(0).contains('-') && !words.at(0).endsWith(':')) {
                    const QByteArray name = words.size() > 5 ? words.at(5) : QByteArray();
                    anonymous = name.isEmpty() || name.startsWith('[');
                    device = name.startsWith("/dev/") || name.startsWith("anon_inode:") || name.startsWith("/memfd:");
                } else if (line.startsWith("Pss:")) {
                    const double mb = words.value(1).toDouble() / 1024;
                    held.pssMb += mb;
                    if (anonymous)
                        held.anonymousMb += mb;
                    if (device)
                        held.deviceMb += mb;
                }
            }
        }
        const struct mallinfo2 info = mallinfo2();
        held.inUseMb = double(info.uordblks + info.hblkhd) / (1024 * 1024);
        held.mallocMb = double(info.arena + info.hblkhd) / (1024 * 1024);
        held.threads = int(QDir(QStringLiteral("/proc/self/task")).entryList(QDir::Dirs | QDir::NoDotAndDotDot).size());
        held.files = int(QDir(QStringLiteral("/proc/self/fd")).entryList(QDir::AllEntries | QDir::NoDotAndDotDot | QDir::System).size());
        return held;
    }
    QString text() const
    {
        return QStringLiteral("%1 MB (%2 without a file, %3 of a device; malloc has %4, %5 in use), %6 threads, %7 files")
            .arg(pssMb, 0, 'f', 1).arg(anonymousMb, 0, 'f', 1).arg(deviceMb, 0, 'f', 1).arg(mallocMb, 0, 'f', 1).arg(inUseMb, 0, 'f', 1).arg(threads).arg(files);
    }
};

const char *lifeScene = R"(
import QtQuick
import QtQuick.Window

Window {
    width: 900; height: 300; visible: true; color: "black"; title: "mbrt-quick-check life"
    Item { objectName: "box"; anchors.fill: parent }
}
)";

const char *lifeMap = R"(
import QtQuick
import QtPositioning
import MapboxGL 1.0

MapboxGLMap {
    width: 300; height: 300
    library: mapLibrary; styleSheet: mapStyleSheet; accessToken: mapAccessToken
    center: QtPositioning.coordinate(0, 0); zoomLevel: 1
}
)";

void provide(QQmlContext *context)
{
    const QDir dist = maplibre.isEmpty() ? mapenv::dist() : QDir(maplibre);
    const QString name = maplibre.isEmpty() ? QStringLiteral("mapbox-gl") : QStringLiteral("maplibre-gl");
    // The ES module build: dist/esm of Mapbox GL JS; of MapLibre GL JS the .mjs file, which from 6.0 on is all there is.
    const QString library = !maplibre.isEmpty() ? (moduleBuild || !dist.exists(name + QStringLiteral(".js")) ? name + QStringLiteral(".mjs") : name + QStringLiteral(".js"))
        : moduleBuild ? QStringLiteral("esm/") + name + QStringLiteral(".js") : name + QStringLiteral(".js");
    context->setContextProperty(QStringLiteral("mapLibrary"), QUrl::fromLocalFile(dist.absoluteFilePath(library)));
    context->setContextProperty(QStringLiteral("mapStyleSheet"), QUrl::fromLocalFile(dist.absoluteFilePath(name + QStringLiteral(".css"))));
    context->setContextProperty(QStringLiteral("mapAccessToken"), maplibre.isEmpty() ? qEnvironmentVariable("MAPBOX_ACCESS_TOKEN") : QString());
}

int life(QGuiApplication &app, int cycles)
{
    const QColor black("#000000"), red("#ff0000"), green("#00ff00"), blue("#0000ff"), white("#ffffff");
    const QColor grounds[] = {QColor("#204060"), QColor("#406020"), QColor("#602040")};
    const QColor squares[] = {red, green, blue};
    const QPointF centre(150, 150), side(40, 40);

    QQmlApplicationEngine engine;
    provide(engine.rootContext());
    engine.loadData(lifeScene);
    if (engine.rootObjects().isEmpty())
        return 2;
    Scene s;
    s.window = qobject_cast<QQuickWindow *>(engine.rootObjects().first());
    auto *box = s.window->findChild<QQuickItem *>(QStringLiteral("box"));
    QQmlComponent component(&engine);
    component.setData(lifeMap, QUrl());

    QStringList errors;
    const auto noErrors = [&errors](const char *what) {
        check(errors.isEmpty(), what, errors.join(QStringLiteral(" | ")));
        errors.clear();
    };
    // A map in the place `at` (0 to 2), with the colours `look`.
    const auto make = [&](int at, int look) -> MapboxGLMap * {
        QObject *object = component.createWithInitialProperties(
            {{QStringLiteral("x"), at * 300}, {QStringLiteral("styleUrl"), style(grounds[look].name(), QStringLiteral("square"), squares[look].name())}},
            engine.rootContext());
        auto *map = qobject_cast<MapboxGLMap *>(object);
        if (!map) {
            std::fprintf(stderr, "mbrt-quick-check: %s\n", qPrintable(component.errorString()));
            std::exit(2);
        }
        QObject::connect(map, &MapboxGLMap::errorOccurred, &app, [&errors](const QString &message) { errors.append(mapenv::redacted(message)); });
        map->setParent(box);
        map->setParentItem(box);
        return map;
    };
    const auto ready = [](MapboxGLMap *map) { return waitFor([&] { return map->isMapReady(); }, 60000); };

    // Three maps at once.
    MapboxGLMap *maps[3] = {make(0, 0), make(1, 1), make(2, 2)};
    CHECK(ready(maps[0]) && ready(maps[1]) && ready(maps[2]), "three maps: all are ready");
    const auto allShown = [&](const char *what) {
        for (int i = 0; i < 3; i++) {
            if (!maps[i])
                continue;
            s.shows(maps[i], centre, squares[i], what);
            s.shows(maps[i], side, grounds[i], what);
        }
    };
    allShown("three maps: each shows its style");
    noErrors("three maps: no errors");

    // An item hidden and shown.
    {
        const QPointF inBox = maps[0]->mapToItem(box, centre);
        maps[0]->setVisible(false);
        s.shows(box, inBox, black, "hidden item: the window shows what is behind it");
        // What changes while it is hidden is there when it shows again.
        maps[0]->setFilter(QStringLiteral("square"), QVariantList{"==", QVariantList{"get", "kind"}, "none"});
        QTest::qWait(500);
        maps[0]->setVisible(true);
        s.shows(maps[0], centre, grounds[0], "shown item: with the filter set while it was hidden");
        maps[0]->setFilter(QStringLiteral("square"), QVariantList{"==", QVariantList{"get", "kind"}, "square"});
        s.shows(maps[0], centre, squares[0], "shown item: and it follows changes again");
        for (int i = 0; i < 10; i++) {
            maps[0]->setVisible(i % 2);
            QTest::qWait(i * 7);
        }
        maps[0]->setVisible(true);
        s.shows(maps[0], centre, squares[0], "shown item: after ten quick changes");
        s.shows(maps[1], centre, squares[1], "shown item: the map beside it is as it was");
        noErrors("hidden item: no errors");
    }

    // The window hidden and shown.
    for (int i = 0; i < 3; i++) {
        s.window->hide();
        QTest::qWait(400);
        if (i == 1) // a change while nothing is on the screen
            maps[2]->setFilter(QStringLiteral("square"), QVariantList{"==", QVariantList{"get", "kind"}, "none"});
        s.window->show();
        CHECK(QTest::qWaitForWindowExposed(s.window, 10000), "hidden window: exposed again");
        if (i == 1) {
            s.shows(maps[2], centre, grounds[2], "hidden window: a filter set while it was hidden shows");
            maps[2]->setFilter(QStringLiteral("square"), QVariantList{"==", QVariantList{"get", "kind"}, "square"});
        }
        allShown("hidden window: each map shows its style again");
    }
    noErrors("hidden window: no errors");

    // A map destroyed between two that run.
    {
        delete maps[1];
        maps[1] = nullptr;
        s.shows(box, QPointF(300, 0) + centre, black, "destroyed map: its place is empty");
        allShown("destroyed map: the others are as they were");
        noErrors("destroyed map: no errors");
    }

    // Maps made and destroyed in that place: first with the small styles,
    // then with Mapbox Streets, whose tiles, glyphs and images come from the
    // network and are still coming when the map ends.  What malloc has given
    // out tells a leak: the memory of the whole process also moves with what
    // the allocator and V8 keep for later, by more than a map takes.
    const auto madeAndDestroyed = [&](const QString &name, double allowedMb, const std::function<bool(int)> &cycle) {
        const auto say = [&name](const char *what) { return (name + QStringLiteral(": ") + QLatin1String(what)).toUtf8(); };
        QList<Held> held;
        bool shown = true;
        for (int i = 0; i < cycles; i++) {
            shown = cycle(i) && shown;
            QTest::qWait(300);
            held.append(Held::now());
            std::printf("     cycle %d: %s\n", i + 1, qPrintable(held.last().text()));
            std::fflush(stdout);
        }
        check(shown, say("every map showed its style").constData());
        if (cycles >= 4) {
            const Held &first = held.at(cycles / 2 - 1), &last = held.last();
            const double perCycle = (last.inUseMb - first.inUseMb) / (cycles - cycles / 2);
            check(perCycle < allowedMb, say("what malloc has given out does not grow with the cycles").constData(),
                  QStringLiteral("%1 MB a cycle over the second half").arg(perCycle, 0, 'f', 2));
            check(last.threads <= first.threads, say("no threads are left behind").constData(),
                  QStringLiteral("%1 to %2").arg(first.threads).arg(last.threads));
            check(last.files <= first.files, say("no open files are left behind").constData(),
                  QStringLiteral("%1 to %2").arg(first.files).arg(last.files));
        }
        allShown(say("the others are as they were").constData());
        noErrors(say("no errors").constData());
    };
    madeAndDestroyed(QStringLiteral("made and destroyed"), 0.3, [&](int i) {
        MapboxGLMap *map = make(1, i % 3);
        bool shown = ready(map);
        QColor seen;
        shown = waitFor([&] { seen = s.at(map, centre); return Scene::near(seen, squares[i % 3]); }, 5000) && shown;
        delete map;
        return shown;
    });
    if (maplibre.isEmpty()) madeAndDestroyed(QStringLiteral("made and destroyed, Streets"), 1.0, [&](int i) {
        QObject *object = component.createWithInitialProperties(
            {{QStringLiteral("x"), 300}, {QStringLiteral("styleUrl"), QStringLiteral("mapbox://styles/mapbox/streets-v12")},
             {QStringLiteral("center"), QVariant::fromValue(QGeoCoordinate(35.681, 139.767 + 0.01 * (i % 4)))}, {QStringLiteral("zoomLevel"), 14}},
            engine.rootContext());
        auto *map = qobject_cast<MapboxGLMap *>(object);
        QObject::connect(map, &MapboxGLMap::errorOccurred, &app, [&errors](const QString &message) { errors.append(mapenv::redacted(message)); });
        map->setParent(box);
        map->setParentItem(box);
        // Something of the map is drawn; then, every other time, most of it.
        const bool shown = ready(map) && waitFor([&] { return s.at(map, centre) != black; }, 30000);
        QTest::qWait(i % 2 ? 4000 : 500);
        delete map;
        return shown;
    });

    // Maps destroyed before they are ready.
    {
        const Held before = Held::now();
        for (int wait : {0, 60, 400}) {
            MapboxGLMap *map = make(1, 0);
            QTest::qWait(wait);
            delete map;
        }
        QTest::qWait(500);
        const Held after = Held::now();
        check(after.threads <= before.threads, "destroyed while loading: no threads are left behind",
              QStringLiteral("%1 to %2").arg(before.threads).arg(after.threads));
        allShown("destroyed while loading: the others are as they were");
        errors.clear(); // a map that ends while it loads may say so
    }

    // The process ends with two maps running and one loading.
    make(1, 1);
    QTest::qWait(100);
    std::printf("%d failed\n", failed);
    std::fflush(stdout);
    return failed ? 1 : 0;
}

} // namespace

int main(int argc, char **argv)
{
    bool ownContext = false;
    for (int i = 1; i < argc; i++)
        ownContext = ownContext || qstrcmp(argv[i], "--own-context") == 0;
    if (!ownContext)
        QCoreApplication::setAttribute(Qt::AA_ShareOpenGLContexts);
    QGuiApplication app(argc, argv);
    QStringList arguments = app.arguments().mid(1);
    arguments.removeAll(QStringLiteral("--own-context"));
    moduleBuild = arguments.removeAll(QStringLiteral("--module")) > 0;
    if (const qsizetype at = arguments.indexOf(QStringLiteral("--maplibre")); at >= 0 && at + 1 < arguments.size()) {
        maplibre = arguments.at(at + 1);
        arguments.remove(at, 2);
    }
    if (maplibre.isEmpty() && !qEnvironmentVariableIsSet("MAPBOX_ACCESS_TOKEN")) {
        std::fprintf(stderr, "mbrt-quick-check: MAPBOX_ACCESS_TOKEN is not set\n");
        return 2;
    }
    qmlRegisterType<MapboxGLMap>("MapboxGL", 1, 0, "MapboxGLMap");
    if (arguments.value(0) == QLatin1String("life")) {
        const int cycles = arguments.size() > 1 ? arguments.at(1).toInt() : 8;
        return life(app, qMax(cycles, 0));
    }

    const QColor backgroundA("#204060"), backgroundB("#406020"), backgroundC("#602040");
    const QColor red("#ff0000"), blue("#0000ff"), white("#ffffff"), magenta("#ff00ff");

    QQmlApplicationEngine engine;
    QQmlContext *context = engine.rootContext();
    provide(context);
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

    // What the library built in its document is drawn over the map in its
    // corners.  MapLibre GL JS always has an attribution (a button at this
    // width), bottom right.  Mapbox GL JS has none for a style without
    // sources that name one, as here, and always has its logo, bottom left.
    {
        const bool logo = maplibre.isEmpty();
        QTemporaryDir dir;
        const QString path = dir.filePath(QStringLiteral("frame.png"));
        int marked = 0;
        CHECK(waitFor([&] {
            if (!b->saveFrame(path))
                return false;
            const QImage frame = QImage(path).convertToFormat(QImage::Format_ARGB32);
            const double ratio = frame.width() / 400.0;
            marked = 0;
            const int from = logo ? 0 : int(340 * ratio), to = logo ? int(110 * ratio) : frame.width();
            for (int y = int(260 * ratio); y < frame.height(); y++) {
                for (int x = from; x < to; x++)
                    marked += Scene::near(frame.pixelColor(x, y), backgroundB) ? 0 : 1;
            }
            return marked > 50;
        }, 5000), logo ? "overlay: the logo is drawn in the bottom left corner" : "overlay: the attribution is drawn in the bottom right corner",
              QStringLiteral("%1 pixels").arg(marked));
        const QImage frame = QImage(path);
        check(Scene::near(frame.pixelColor(frame.width() / 2, frame.height() * 5 / 6), backgroundB), "overlay: and nothing in the middle below the square");
    }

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

    // call, invoke, on: any method and event of the map of Mapbox GL JS, from QML.
    {
        const QColor green("#00ff00");
        const auto qml = [&](const char *expression) {
            QQmlExpression script(qmlContext(a), a, QString::fromLatin1(expression));
            const QVariant value = script.evaluate();
            if (script.hasError())
                errors.append(script.error().toString());
            return value;
        };
        check(qml("call('getZoom')").toDouble() == 1, "call: a number comes back (getZoom)", qml("call('getZoom')").toString());
        check(qml("{ const b = call('getBounds'); b.length === 2 && b[0][0] < -50 && b[1][0] > 50 && b[0][1] < 0 && b[1][1] > 0 }").toBool(),
              "call: bounds are [[west, south], [east, north]]", qml("JSON.stringify(call('getBounds'))").toString());
        check(qml("{ const p = call('project', [[0, 0]]); Math.abs(p.x - 200) < 1 && Math.abs(p.y - 150) < 1 }").toBool(),
              "call: an argument that is a list, and a point as {x, y} (project)", qml("JSON.stringify(call('project', [[0, 0]]))").toString());
        check(qml("{ const style = call('getStyle'); style.layers.length === 2 && style.layers[1].id === 'square' && style.sources.shapes.type === 'geojson' }").toBool(),
              "call: an object comes back (getStyle)");
        check(qml("call('setMinZoom', [0]) === undefined").toBool(), "call: a method that returns the map returns undefined");
        qml("invoke('setPaintProperty', ['square', 'fill-color', '#00ff00'])");
        s.shows(a, centre, green, "invoke: setPaintProperty changes the colour of the square");
        check(qml("call('getPaintProperty', ['square', 'fill-color'])").toString() == QLatin1String("#00ff00"), "call: and reads it back");
        qml("invoke('setPaintProperty', ['square', 'fill-color', '#ff0000'])");
        s.shows(a, centre, red, "invoke: and back");
        s.shows(b, centre, blue, "invoke: the other map keeps its colour");
        noErrors("call, invoke: no errors");

        qml("invoke('noSuchMethod', [1])");
        CHECK(waitFor([&] { return !errors.isEmpty(); }, 3000) && errors.first().contains(QLatin1String("noSuchMethod")),
              "invoke: a method the map does not have is an error", errors.join(QStringLiteral(" | ")));
        errors.clear();
        qml("invoke('setFilter', ['no-such-layer', null])");
        CHECK(waitFor([&] { return !errors.isEmpty(); }, 3000), "invoke: what Mapbox GL JS refuses is an error", errors.join(QStringLiteral(" | ")));
        errors.clear();
        const bool nothing = qml("call('_render') === undefined").toBool();
        CHECK(waitFor([&] { return !errors.isEmpty(); }, 3000) && nothing && errors.first().contains(QLatin1String("_render")),
              "call: no private methods", errors.join(QStringLiteral(" | ")));
        errors.clear();

        // An event of the map, and the properties of the item after an animation.
        qml("on('moveend')");
        qml("invoke('easeTo', [{center: [20, 5], duration: 300}])");
        CHECK(waitFor([&] { return a->property("lastType").toString() == QLatin1String("moveend"); }, 5000), "on: moveend arrives after easeTo");
        check(std::abs(a->center().longitude() - 20) < 0.01 && std::abs(a->center().latitude() - 5) < 0.01, "invoke: the centre of the item follows the animation",
              QStringLiteral("%1, %2").arg(a->center().longitude()).arg(a->center().latitude()));
        qml("off('moveend')");
        int count = a->property("eventCount").toInt();
        qml("invoke('jumpTo', [{center: [0, 0]}])");
        CHECK(waitFor([&] { return std::abs(a->center().longitude()) < 0.01 && std::abs(a->center().latitude()) < 0.01; }, 5000), "invoke: jumpTo brings it back");
        s.shows(a, centre, red, "invoke: the square is in the middle again");
        check(a->property("eventCount").toInt() == count, "off: no moveend any more");

        // An event of a layer, with the features under the pointer.
        a->setInteractive(true);
        qml("on('click', 'square')");
        const QPointF inside = centre + QPointF(8, 8);
        QTest::qWait(200);
        QTest::mouseClick(s.window, Qt::LeftButton, {}, a->mapToScene(inside).toPoint());
        CHECK(waitFor([&] { return a->property("lastType").toString() == QLatin1String("click"); }, 5000), "on: a click on the layer arrives");
        check(qml("lastLayer === 'square' && lastEvent.features.length >= 1 && lastEvent.features[0].properties.kind === 'square' && lastEvent.features[0].layer === 'square'").toBool(),
              "on: with the feature under the pointer");
        check(qml("Math.abs(lastEvent.point.x - 208) < 1.5 && Math.abs(lastEvent.point.y - 158) < 1.5").toBool(), "on: with the point of the item",
              qml("lastEvent.point.x + ', ' + lastEvent.point.y").toString());
        const QGeoCoordinate where = a->toCoordinate(inside);
        check(qml("lastEvent.coordinate.latitude").toDouble() != 0 && std::abs(qml("lastEvent.coordinate.latitude").toDouble() - where.latitude()) < 1
                  && std::abs(qml("lastEvent.coordinate.longitude").toDouble() - where.longitude()) < 1,
              "on: and with its coordinate", qml("lastEvent.coordinate.latitude + ', ' + lastEvent.coordinate.longitude").toString());
        count = a->property("eventCount").toInt();
        QTest::mouseClick(s.window, Qt::LeftButton, {}, a->mapToScene(side).toPoint());
        QTest::qWait(500);
        check(a->property("eventCount").toInt() == count, "on: no event for a click beside the layer");
        qml("off('click', 'square')");
        QTest::mouseClick(s.window, Qt::LeftButton, {}, a->mapToScene(inside).toPoint());
        QTest::qWait(500);
        check(a->property("eventCount").toInt() == count, "off: no event after off");
        a->setInteractive(false);
        noErrors("on, off: no errors");
    }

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
    // The style may be loaded before this thread looks again: the signal tells.
    bool wasNotReady = false;
    const auto watching = QObject::connect(a, &MapboxGLMap::mapReadyChanged, &app, [&wasNotReady](bool ready) { wasNotReady = wasNotReady || !ready; });
    a->setStyleUrl(style(backgroundC.name(), QStringLiteral("other"), white.name()));
    CHECK(waitFor([&] { return wasNotReady; }), "setStyleUrl: the map is not ready while the style loads");
    QObject::disconnect(watching);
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

        // Two fingers move apart, from 100 to 200: one zoom level.  They are
        // around the middle of the item, which is not at the corner of the
        // window, so the centre of the map stays where it is.
        QTest::qWait(1500); // the pan has come to rest
        before = b->zoomLevel();
        const QGeoCoordinate held = b->center();
        const double pixel = 360.0 / (512 * std::pow(2.0, before));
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
        QTest::qWait(500);
        CHECK(std::abs(b->center().longitude() - held.longitude()) < 3 * pixel && std::abs(b->center().latitude() - held.latitude()) < 3 * pixel,
              "touch: the zoom is around the point between the fingers",
              QStringLiteral("origin of the item (%1, %2), centre moved by (%3, %4) pixels").arg(origin.x()).arg(origin.y())
                  .arg((b->center().longitude() - held.longitude()) / pixel).arg((b->center().latitude() - held.latitude()) / pixel));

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
