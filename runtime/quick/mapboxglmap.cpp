#include "quick/mapboxglmap.h"

#include "host.h"
#include "input.h"
#include "platform/allocator.h"
#ifdef EWGL_QT_AUDIO
#include "platform/qt/qtaudio.h"
#else
#include "platform/native/alsaaudio.h"
#endif
#include "platform/native/localdata.h"
#include "platform/qt/qtcodecache.h"
#include "platform/qt/qtenvironment.h"
#include "platform/qt/qteventloop.h"
#include "platform/qt/qtgraphics.h"
#ifdef EWGL_NO_NETWORK
#include "platform/native/offlinehttpclient.h"
#else
#include "platform/qt/qthttpclient.h"
#endif
#include "platform/qt/qtinput.h"
#include "platform/qt/qtmapoverlay.h"
#include "platform/qt/qtthreadfactory.h"
#include "quick/qtquicksurface.h"

#include <QDateTime>
#include <QEventLoop>
#include <QFile>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJSValue>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QPainter>
#include <QPointer>
#include <QQmlFile>
#include <QQuickWindow>
#include <QRegularExpression>
#include <QSGSimpleTextureNode>
#include <QScreen>
#include <QThread>
#include <QTimer>

#include <atomic>
#include <cmath>

#ifndef EWGL_DEFAULT_ICU_DATA
#define EWGL_DEFAULT_ICU_DATA ""
#endif

static void initResources()
{
    Q_INIT_RESOURCE(ewgl_quick);
}

namespace {

// With EWGL_LOG set: when a step of the start of a map was reached, as the
// time of day in milliseconds, for a script that knows when it started the
// process.
void startupMark(const char *what)
{
    static const bool wanted = qEnvironmentVariableIsSet("EWGL_LOG");
    if (wanted)
        qInfo("MapboxGLMap: startup %s at %lld", what, static_cast<long long>(QDateTime::currentMSecsSinceEpoch()));
}

// Mapbox GL JS puts the access token into URLs, and URLs get into messages.
QString redacted(QString text)
{
    static const QRegularExpression token(QStringLiteral("access_token=[^&\\s\"']+"));
    return text.replace(token, QStringLiteral("access_token=..."));
}

std::optional<QByteArray> read(const QString &name)
{
    QFile file(name);
    if (!file.open(QIODevice::ReadOnly))
        return std::nullopt;
    return file.readAll();
}

// A QML array or object may arrive wrapped.
QVariant plain(const QVariant &value)
{
    return value.canConvert<QJSValue>() ? value.value<QJSValue>().toVariant() : value;
}

// The same for what is inside a list or an object.
QVariant plainDeep(const QVariant &value)
{
    const QVariant unwrapped = plain(value);
    if (unwrapped.typeId() == QMetaType::QVariantList) {
        QVariantList list = unwrapped.toList();
        for (QVariant &item : list)
            item = plainDeep(item);
        return list;
    }
    if (unwrapped.typeId() == QMetaType::QVariantMap) {
        QVariantMap map = unwrapped.toMap();
        for (QVariant &item : map)
            item = plainDeep(item);
        return map;
    }
    return unwrapped;
}

QVariant point(const QVariant &pair)
{
    const QVariantList at = pair.toList();
    return at.size() == 2 ? QVariant(QPointF(at[0].toDouble(), at[1].toDouble())) : QVariant();
}

QVariant coordinate(const QVariant &pair)
{
    const QVariantList at = pair.toList();
    return at.size() == 2 ? QVariant::fromValue(QGeoCoordinate(at[1].toDouble(), at[0].toDouble())) : QVariant();
}

QByteArray json(const QVariantList &arguments)
{
    return QJsonDocument(QJsonArray::fromVariantList(arguments)).toJson(QJsonDocument::Compact);
}

// The node of the item: the texture of the frame, wrapped for the scene
// graph, and the overlay over it.
class FrameNode : public QSGSimpleTextureNode {
public:
    FrameNode()
    {
        setFiltering(QSGTexture::Linear);
        // The origin of the frame is at the bottom left.
        setTextureCoordinatesTransform(QSGSimpleTextureNode::MirrorVertically);
        setOwnsTexture(false);
    }

    void show(const ewgl::QtQuickSurface::Frame &frame, QQuickWindow *window)
    {
        // The surface draws the frames into a few textures in turn: each gets
        // a wrapper once.
        Wrapper *wrapper = nullptr;
        for (Wrapper &w : m_wrappers) {
            if (w.texture && w.id == frame.texture && w.size == frame.size)
                wrapper = &w;
        }
        if (!wrapper) {
            // Replaces one that is not shown, the least recently made.
            for (Wrapper &w : m_wrappers) {
                const bool shown = w.texture && w.texture.get() == texture();
                if (!shown && (!wrapper || w.made < wrapper->made))
                    wrapper = &w;
            }
            wrapper->texture.reset(QNativeInterface::QSGOpenGLTexture::fromNative(frame.texture, window, frame.size, QQuickWindow::TextureHasAlphaChannel));
            wrapper->id = frame.texture;
            wrapper->size = frame.size;
            wrapper->made = ++m_made;
        }
        if (texture() != wrapper->texture.get())
            setTexture(wrapper->texture.get());
        // The same texture may hold a new frame.
        markDirty(QSGNode::DirtyMaterial);

        if (frame.overlayVersion != m_overlayVersion) {
            m_overlayVersion = frame.overlayVersion;
            delete m_overlay;
            m_overlay = nullptr;
            m_overlayRect = frame.overlayRect;
            if (!frame.overlay.isNull()) {
                m_overlay = new QSGSimpleTextureNode;
                m_overlay->setOwnsTexture(true);
                m_overlay->setFiltering(QSGTexture::Linear);
                m_overlay->setTexture(window->createTextureFromImage(frame.overlay, QQuickWindow::TextureHasAlphaChannel));
                appendChildNode(m_overlay);
            }
        }
    }

    // `rect` is the item's; the overlay's place is in the map's CSS pixels,
    // which are the item's units.
    void place(const QRectF &rect)
    {
        setRect(rect);
        if (m_overlay)
            m_overlay->setRect(m_overlayRect.translated(rect.topLeft()));
    }

private:
    struct Wrapper {
        std::unique_ptr<QSGTexture> texture;
        unsigned id = 0;
        QSize size;
        quint64 made = 0;
    } m_wrappers[8];
    quint64 m_made = 0;
    QSGSimpleTextureNode *m_overlay = nullptr; // a child, owned by this node
    QRectF m_overlayRect;
    int m_overlayVersion = 0;
};

struct Setup {
    QByteArray library, styleSheet, driver, config;
    QString libraryName;
    ewgl::HostOptions options;
    QSizeF size;
    qreal devicePixelRatio = 1;
    int maximumFrameRate = 0;
    QRectF overlayArea;
    std::shared_ptr<ewgl::SceneClock> sceneClock;
};

} // namespace

// The map's thread: the runtime with Mapbox GL JS, its surface and its input.
//
// Built with EWGL_SINGLE_THREAD, the thread is not started: the map runs on
// the GUI thread (startHere()), and so do its OpenGL ES calls (glqueue.h).
// That is for a GL driver that takes the calls of the process on one thread
// only (YakoGL on Zephyr); the scene has to render on that thread as well
// (QSG_RENDER_LOOP=basic).  What the page does holds the GUI up meanwhile.
class MapboxGLMap::Thread : public QThread {
public:
    Thread(MapboxGLMap *item, QOpenGLContext *scene, Setup setup) : m_item(item), m_scene(scene), m_setup(std::move(setup))
    {
        // An offscreen surface must be made on the GUI thread.
        // The contexts that use it are OpenGL ES 3.0 (WebGL 2), whatever the scene's is.
        QSurfaceFormat format;
        format.setRenderableType(QSurfaceFormat::OpenGLES);
        format.setVersion(3, 0);
        m_offscreen.setFormat(format);
        m_offscreen.create();
#ifndef EWGL_SINGLE_THREAD
        m_poster.moveToThread(this);
#endif
    }

    ~Thread() override
    {
#ifdef EWGL_SINGLE_THREAD
        m_sink = nullptr;
        m_surface = nullptr;
        m_live = nullptr;
        m_here.reset();
#else
        quit();
        wait();
#endif
    }

    // Runs `task` on the map's thread, after the map exists.
    void post(std::function<void()> task) { QMetaObject::invokeMethod(&m_poster, std::move(task), Qt::QueuedConnection); }
    // The same, and waits for it.  Not after the thread was told to end.
#ifdef EWGL_SINGLE_THREAD
    void postAndWait(std::function<void()> task) { task(); }

    // Instead of start(): the map on the calling thread, the GUI thread.
    void startHere()
    {
        startupMark("thread");
        auto live = std::make_unique<Live>(m_item, m_scene, &m_offscreen, m_setup);
        startupMark("engine");
        if (begin(*live)) {
            startupMark("scripts");
            m_live = live.get();
            m_surface = &live->surface;
            m_sink = &live->sink;
            m_here = std::move(live);
        }
        m_setup = Setup();
    }
#else
    void postAndWait(std::function<void()> task) { QMetaObject::invokeMethod(&m_poster, std::move(task), Qt::BlockingQueuedConnection); }
#endif

    // On the map's thread: calls a method of the driver (mapdriver.js) and
    // returns its JSON text.
    QByteArray call(const QByteArray &method, const QByteArray &arguments)
    {
        if (!m_live)
            return {};
        std::string result;
        m_live->host.runTask([&] {
            ewgl::Engine &engine = m_live->host.engine();
            const ewgl::Value values[] = {engine.string(method.toStdString()), engine.string(arguments.toStdString())};
            if (const auto returned = m_live->call.call({}, values); returned && returned->isString())
                result = returned->toString();
        });
        // A camera that is moved at about the rate of the frames: the frame
        // follows the move, so that every frame shows one step.
        if (method == "jumpToWithSource" || method == "setCamera")
            m_live->surface.followChange();
        return QByteArray::fromStdString(result);
    }

    void setOverlayArea(const QRectF &area)
    {
        if (!m_live)
            return;
        m_live->surface.setOverlayArea(area);
        m_live->surface.overlayChanged();
    }

    void resize(const QSizeF &size, qreal devicePixelRatio)
    {
        if (!m_live)
            return;
        m_live->surface.setSize(size);
        m_live->input.setDevicePixelRatio(devicePixelRatio);
        QResizeEvent event(size.toSize(), QSize());
        QCoreApplication::sendEvent(&m_live->sink, &event);
    }

    void setVisible(bool visible)
    {
        if (m_live)
            ewgl::input::setVisible(m_live->host, visible);
    }

    QImage grab() { return m_live ? m_live->surface.grab() : QImage(); }

    // For the GUI thread and the scene graph's thread; null until the map runs.
    ewgl::QtQuickSurface *surface() const { return m_surface; }
    // Where the events of the item go; null until the map runs.
    QObject *sink() const { return m_sink; }

protected:
    void run() override
    {
        {
            startupMark("thread");
            Live live(m_item, m_scene, &m_offscreen, m_setup);
            startupMark("engine");
            if (begin(live)) {
                startupMark("scripts");
                m_live = &live;
                m_surface = &live.surface;
                m_sink = &live.sink;
                exec();
                m_sink = nullptr;
                m_surface = nullptr;
                m_live = nullptr;
            }
        }
        m_setup = Setup();
    }

private:
    // What lives on the map's thread, in the order it is made.
    struct Live {
        Live(MapboxGLMap *item, QOpenGLContext *scene, QOffscreenSurface *offscreen, const Setup &setup)
            :
#ifdef EWGL_NO_NETWORK
              http(loop),
#endif
              local(loop, http), surface(item, scene, offscreen), host(ewgl::Platform{loop, &local, &threads, &surface, &graphics, &audio}, setup.options), input(host, &sink, &overlay)
        {
        }
        ewgl::QtEventLoop loop;
#ifdef EWGL_NO_NETWORK
        ewgl::OfflineHttpClient http; // a device without a network (Zephyr)
#else
        ewgl::QtHttpClient http;
#endif
        ewgl::LocalDataHttpClient local; // the data that came with the device, if any (LocalData::installed)
        ewgl::QtThreadFactory threads;
        ewgl::QtGraphics graphics;
        ewgl::QtQuickSurface surface;
        ewgl::QtMapOverlay overlay;
        QObject sink;
        // Where an AudioContext of the page plays.
#ifdef EWGL_QT_AUDIO
        ewgl::QtAudioOutput audio;
#else
        ewgl::AlsaAudioOutput audio;
#endif
        ewgl::Host host;
        ewgl::QtInput input;
        ewgl::Value call; // __map.call
        double scriptMs = 0, presentMs = 0;
    };

    // Runs `task` on the GUI thread with the item, if it still exists.
    void notify(std::function<void(MapboxGLMap *)> task)
    {
        QMetaObject::invokeMethod(m_item, [item = m_item, task = std::move(task)] {
            if (item)
                task(item);
        }, Qt::QueuedConnection);
    }
    void fail(const QString &message)
    {
        notify([message](MapboxGLMap *item) {
            qWarning().noquote() << "MapboxGLMap:" << message;
            emit item->errorOccurred(message);
        });
    }

    bool begin(Live &live)
    {
        if (!live.surface.createGlContext()) {
            fail(live.surface.error());
            return false;
        }
        // Which driver draws the map: a software renderer changes every measurement.
        using GetString = const unsigned char *(*)(unsigned);
        if (const auto getString = reinterpret_cast<GetString>(live.surface.glFunction("glGetString")))
            qInfo("MapboxGLMap: OpenGL renderer: %s", reinterpret_cast<const char *>(getString(0x1F01 /* GL_RENDERER */)));
        live.surface.destroyGlContext();
        startupMark("context");
        live.surface.setSize(m_setup.size);
        live.surface.setMaximumFrameRate(m_setup.maximumFrameRate);
        live.surface.setOverlayArea(m_setup.overlayArea);
        live.surface.setSceneClock(m_setup.sceneClock);

        ewgl::Host &host = live.host;
        host.onConsole = [](ewgl::LogLevel level, const std::string &text) {
            const QString line = redacted(QString::fromStdString(text));
            if (level >= ewgl::LogLevel::Warn)
                qWarning().noquote() << "[js]" << line;
            else
                qInfo().noquote() << "[js]" << line;
        };
        host.onUncaught = [this](const ewgl::JsError &error) {
            fail(redacted(QString::fromStdString(error.message)) + QLatin1Char('\n') + redacted(QString::fromStdString(error.stack)));
        };
        if (qEnvironmentVariableIsSet("EWGL_LOG")) {
            host.onLog = [](std::string_view category, const std::string &message) {
                if (category == "net") // one line per request; EWGL_LOG=net shows them
                    if (qEnvironmentVariable("EWGL_LOG") != QLatin1String("net"))
                        return;
                qInfo().noquote() << "MapboxGLMap:" << QString::fromUtf8(category.data(), qsizetype(category.size())) << redacted(QString::fromStdString(message));
            };
            host.logMemory("at the start", 10000);
        }
        host.onFrame = [&live, first = true](double, double script, double present) mutable {
            if (std::exchange(first, false))
                startupMark("frame");
            live.scriptMs = script;
            live.presentMs = present;
        };

        // The logo and the attribution, shown over the frames.
        if (m_setup.styleSheet.isEmpty() || !live.overlay.setStyleSheet(m_setup.styleSheet))
            qWarning("MapboxGLMap: no Mapbox logo in the style sheet; its name is written as text");
        live.surface.setOverlay([&live](QPainter &painter, const QSizeF &size) { live.overlay.paint(painter, size); });
        host.onOverlayChanged = [&live](const ewgl::MapOverlay &model) {
            if (live.overlay.setModel(model))
                live.surface.overlayChanged();
        };
        live.input.setDevicePixelRatio(m_setup.devicePixelRatio);
        live.input.openUrl = [this](const QUrl &url) { notify([url](MapboxGLMap *item) { emit item->linkActivated(url); }); };
        // A page that locks the pointer: the item hides its cursor.  The motion is counted from the positions the item gets.
        live.input.pointerLockChanged = [this](bool locked) {
            notify([locked](MapboxGLMap *item) {
                if (locked)
                    item->setCursor(Qt::BlankCursor);
                else
                    item->unsetCursor();
            });
        };

        // __config and __bridge.post(data) for the driver.
        ewgl::Engine &engine = host.engine();
        const ewgl::Value post = engine.function("post", [this, &live](ewgl::CallInfo &call) {
            QVariantMap data = QJsonDocument::fromJson(QByteArray::fromStdString(call.arg(0).toString())).object().toVariantMap();
            if (data.value(QStringLiteral("type")) == QLatin1String("stats")) {
                data.insert(QStringLiteral("scriptMs"), live.scriptMs);
                data.insert(QStringLiteral("presentMs"), live.presentMs);
            }
            notify([data](MapboxGLMap *item) { item->handleMessage(data); });
            return ewgl::Value();
        });
        static const char prepare[] = "(function (post, config) {\n"
                                      "    globalThis.__config = JSON.parse(config);\n"
                                      "    globalThis.__bridge = {post(data) { post(JSON.stringify(data === undefined ? null : data)); }};\n"
                                      "})";
        const auto install = host.evaluate(prepare, "MapboxGLMap");
        const ewgl::Value arguments[] = {post, engine.string(m_setup.config.toStdString())};
        if (!install || !install->call({}, arguments)) {
            fail(QStringLiteral("cannot prepare the page"));
            return false;
        }
        // The library: a classic script that defines its global, or an ES
        // module (the builds in dist/esm of Mapbox GL JS, MapLibre GL JS from
        // 6.0 on).  What has import or export statements does not compile as
        // a classic script; a .mjs file is not tried as one.
        const QUrl libraryUrl(m_setup.libraryName);
        bool asModule = libraryUrl.path().endsWith(QLatin1String(".mjs"));
        if (!asModule) {
            const auto result = host.evaluate(std::string_view(m_setup.library.constData(), size_t(m_setup.library.size())), m_setup.libraryName.toStdString());
            if (!result && !QString::fromStdString(result.error().message).startsWith(QLatin1String("SyntaxError"))) {
                fail(m_setup.libraryName + QStringLiteral(": ") + redacted(QString::fromStdString(result.error().message)));
                return false;
            }
            asModule = !result;
        }
        if (asModule) {
            if (!libraryUrl.isLocalFile()) {
                fail(QStringLiteral("%1 is an ES module: it has to be a file, so that what it imports can be found beside it").arg(m_setup.libraryName));
                return false;
            }
            // The other modules it imports are read as it goes; this thread waits here for them.
            bool finished = false;
            QString error;
            QEventLoop waiting;
            host.importModule(libraryUrl.toString().toStdString(), [&](std::expected<ewgl::Value, ewgl::JsError> result) {
                finished = true;
                if (!result) {
                    error = redacted(QString::fromStdString(result.error().message));
                } else {
                    // The global the classic build of the same library defines.
                    static const char define[] = "(function (ns, address) {\n"
                                                 "    const library = ns.default && ns.default.Map ? ns.default : ns;\n"
                                                 "    globalThis[typeof library.setAccessToken === 'function' ? 'mapboxgl' : 'maplibregl'] = library;\n"
                                                 "    globalThis.__libraryUrl = address;\n"
                                                 "})";
                    const auto function = host.evaluate(define, "MapboxGLMap");
                    const ewgl::Value arguments[] = {*result, engine.string(libraryUrl.toString().toStdString())};
                    if (!function || !function->call({}, arguments))
                        error = QStringLiteral("cannot define the library");
                }
                waiting.quit();
            });
            if (!finished)
                waiting.exec();
            if (!finished || !error.isEmpty()) {
                // Not finished: the thread was told to end.
                if (finished)
                    fail(m_setup.libraryName + QStringLiteral(": ") + error);
                return false;
            }
        }
        startupMark("script");
        {
            const auto result = host.evaluate(std::string_view(m_setup.driver.constData(), size_t(m_setup.driver.size())), "mapdriver.js");
            if (!result) {
                fail(QStringLiteral("mapdriver.js: ") + redacted(QString::fromStdString(result.error().message)));
                return false;
            }
            startupMark("script");
        }
        live.call = engine.global().get("__map").get("call");
        if (!live.call.isFunction()) {
            fail(QStringLiteral("the map was not created"));
            return false;
        }
        return true;
    }

    QPointer<MapboxGLMap> m_item;
    QOpenGLContext *m_scene;
    Setup m_setup;
    QOffscreenSurface m_offscreen;
    QObject m_poster;
    Live *m_live = nullptr; // on the map's thread only
#ifdef EWGL_SINGLE_THREAD
    std::unique_ptr<Live> m_here; // before the offscreen surface goes
#endif
    std::atomic<ewgl::QtQuickSurface *> m_surface{nullptr};
    std::atomic<QObject *> m_sink{nullptr};
};

MapboxGLMap::MapboxGLMap(QQuickItem *parent) : QQuickItem(parent)
{
    initResources();
    startupMark("item");
    m_sceneClock = std::make_shared<ewgl::SceneClock>();
    // Before the map's thread and the workers start.  An application that
    // wants it to cover its own threads as well calls it first thing.
    ewgl::tuneAllocator();
    setFlag(ItemHasContents);
    m_icuData = qEnvironmentVariable("EWGL_ICU_DATA", QStringLiteral(EWGL_DEFAULT_ICU_DATA));
}

MapboxGLMap::~MapboxGLMap()
{
    stop();
}

void MapboxGLMap::setLibrary(const QUrl &url)
{
    if (m_library == url)
        return;
    m_library = url;
    emit libraryChanged();
    scheduleStart();
}

void MapboxGLMap::setStyleSheet(const QUrl &url)
{
    if (m_styleSheet == url)
        return;
    m_styleSheet = url;
    emit styleSheetChanged();
}

void MapboxGLMap::setAccessToken(const QString &token)
{
    if (m_accessToken == token)
        return;
    m_accessToken = token;
    emit accessTokenChanged();
}

void MapboxGLMap::setOverlayArea(const QRectF &area)
{
    if (m_overlayArea == area)
        return;
    m_overlayArea = area;
    if (d)
        d->post([thread = d.get(), area] { thread->setOverlayArea(area); });
    emit overlayAreaChanged();
}

// The frames of the map are paced at the display's rate, or at the lower one
// the application asked for.  They are not run by the frames of the scene:
// a map frame that was not ready at one synchronization of the scene would
// only be asked for at the next, and the map would draw every second frame
// whenever something held the scene up for a moment.
int MapboxGLMap::frameRate() const
{
    const QScreen *screen = window() ? window()->screen() : nullptr;
    const int display = screen ? qRound(screen->refreshRate()) : 0;
    const int rate = display > 0 ? display : 60;
    return m_maximumFrameRate > 0 ? qMin(m_maximumFrameRate, rate) : rate;
}

void MapboxGLMap::setMaximumFrameRate(int framesPerSecond)
{
    framesPerSecond = qMax(0, framesPerSecond);
    if (m_maximumFrameRate == framesPerSecond)
        return;
    m_maximumFrameRate = framesPerSecond;
    if (d && d->surface())
        d->surface()->setMaximumFrameRate(frameRate());
    emit maximumFrameRateChanged();
}

void MapboxGLMap::setInteractive(bool interactive)
{
    if (m_interactive == interactive)
        return;
    m_interactive = interactive;
    setAcceptedMouseButtons(interactive ? Qt::AllButtons : Qt::NoButton);
    setAcceptHoverEvents(interactive);
    setAcceptTouchEvents(interactive);
    // A map that runs was made with the other value.
    send("setInteractive", {interactive});
    emit interactiveChanged();
}

void MapboxGLMap::setPageUrl(const QUrl &url)
{
    if (m_pageUrl == url)
        return;
    m_pageUrl = url;
    emit pageUrlChanged();
}

void MapboxGLMap::setIcuData(const QString &path)
{
    if (m_icuData == path)
        return;
    m_icuData = path;
    emit icuDataChanged();
}

void MapboxGLMap::setLocalIdeographFontFamily(const QString &family)
{
    if (m_localIdeographFontFamily == family)
        return;
    m_localIdeographFontFamily = family;
    emit localIdeographFontFamilyChanged();
}

void MapboxGLMap::setCenter(const QGeoCoordinate &center)
{
    if (m_center == center)
        return;
    m_center = center;
    emit centerChanged(m_center);
    scheduleCameraSync();
}

void MapboxGLMap::setZoomLevel(double zoom)
{
    zoom = qBound(0.0, zoom, 22.0);
    if (qFuzzyCompare(m_zoomLevel + 1, zoom + 1))
        return;
    m_zoomLevel = zoom;
    emit zoomLevelChanged(m_zoomLevel);
    scheduleCameraSync();
}

void MapboxGLMap::setBearing(double bearing)
{
    bearing = std::fmod(bearing, 360.0);
    if (bearing < 0)
        bearing += 360.0;
    if (qFuzzyCompare(m_bearing + 1, bearing + 1))
        return;
    m_bearing = bearing;
    emit bearingChanged(m_bearing);
    scheduleCameraSync();
}

void MapboxGLMap::setTilt(double tilt)
{
    tilt = qBound(0.0, tilt, 85.0);
    if (qFuzzyCompare(m_tilt + 1, tilt + 1))
        return;
    m_tilt = tilt;
    emit tiltChanged(m_tilt);
    scheduleCameraSync();
}

void MapboxGLMap::jumpTo(const QGeoCoordinate &center, double zoom, double bearing)
{
    // One change of the camera: the three are sent together.
    setCenter(center);
    setZoomLevel(zoom);
    setBearing(bearing);
}

void MapboxGLMap::setStyleUrl(const QString &url)
{
    if (m_styleUrl == url)
        return;
    m_styleUrl = url;
    emit styleUrlChanged(m_styleUrl);
    if (d)
        send("setStyleUrl", {url});
    else
        scheduleStart();
}

// The properties of the camera that changed in this turn of the event loop go
// to the map together.
void MapboxGLMap::scheduleCameraSync()
{
    if (!d || m_cameraSyncScheduled)
        return;
    m_cameraSyncScheduled = true;
    QMetaObject::invokeMethod(this, [this] {
        m_cameraSyncScheduled = false;
        send("setCamera", {QVariantMap{{QStringLiteral("center"), QVariantList{m_center.longitude(), m_center.latitude()}},
                                       {QStringLiteral("zoom"), m_zoomLevel},
                                       {QStringLiteral("bearing"), m_bearing},
                                       {QStringLiteral("pitch"), m_tilt}}});
    }, Qt::QueuedConnection);
}

void MapboxGLMap::send(const char *method, const QVariantList &arguments)
{
    if (!d)
        return;
    d->post([thread = d.get(), method = QByteArray(method), text = json(arguments)] { thread->call(method, text); });
}

QVariant MapboxGLMap::ask(const char *method, const QVariantList &arguments) const
{
    if (!d || !m_mapReady)
        return {};
    QByteArray result;
    d->postAndWait([&, thread = d.get(), text = json(arguments)] { result = thread->call(method, text); });
    return QJsonDocument::fromJson("[" + result + "]").array().at(0).toVariant();
}

QGeoCoordinate MapboxGLMap::toCoordinate(const QPointF &screenPos) const
{
    const QVariantList at = ask("toCoordinate", {screenPos.x(), screenPos.y()}).toList();
    return at.size() == 2 ? QGeoCoordinate(at[1].toDouble(), at[0].toDouble()) : QGeoCoordinate();
}

QPointF MapboxGLMap::fromCoordinate(const QGeoCoordinate &coordinate) const
{
    const QVariantList at = ask("fromCoordinate", {coordinate.longitude(), coordinate.latitude()}).toList();
    return at.size() == 2 ? QPointF(at[0].toDouble(), at[1].toDouble()) : QPointF();
}

void MapboxGLMap::pan(const QPointF &offset)
{
    send("pan", {offset.x(), offset.y()});
}

void MapboxGLMap::scale(double scaleFactor, const QPointF &center)
{
    if (scaleFactor > 0)
        send("scale", {scaleFactor, center.x(), center.y()});
}

void MapboxGLMap::rotate(double degrees, const QPointF &center)
{
    send("rotate", {degrees, center.x(), center.y()});
}

void MapboxGLMap::jumpToWithSource(const QGeoCoordinate &center, double bearing, const QString &sourceId, const QVariantMap &sourceData)
{
    if (!d || !m_mapReady)
        return;
    // The properties change now; the map hears of them with the source, not twice.
    const bool scheduled = std::exchange(m_cameraSyncScheduled, true);
    setCenter(center);
    setBearing(bearing);
    m_cameraSyncScheduled = scheduled;
    send("jumpToWithSource", {QVariantMap{{QStringLiteral("center"), QVariantList{m_center.longitude(), m_center.latitude()}}, {QStringLiteral("bearing"), m_bearing}},
                              sourceId, sourceData});
}

void MapboxGLMap::addSource(const QString &id, const QVariantMap &params)
{
    if (m_mapReady)
        send("addSource", {id, params});
}

void MapboxGLMap::updateSource(const QString &id, const QVariantMap &params)
{
    if (m_mapReady)
        send("updateSource", {id, params});
}

void MapboxGLMap::removeSource(const QString &id)
{
    if (m_mapReady)
        send("removeSource", {id});
}

bool MapboxGLMap::sourceExists(const QString &id) const
{
    return ask("sourceExists", {id}).toBool();
}

void MapboxGLMap::addLayer(const QString &id, const QVariantMap &params, const QString &before)
{
    if (m_mapReady)
        send("addLayer", {id, params, before});
}

void MapboxGLMap::removeLayer(const QString &id)
{
    if (m_mapReady)
        send("removeLayer", {id});
}

bool MapboxGLMap::layerExists(const QString &id) const
{
    return ask("layerExists", {id}).toBool();
}

bool MapboxGLMap::setLayoutProperty(const QString &layerId, const QString &property, const QVariant &value)
{
    if (!m_mapReady)
        return false;
    send("setLayoutProperty", {layerId, property, plain(value)});
    return true;
}

bool MapboxGLMap::setPaintProperty(const QString &layerId, const QString &property, const QVariant &value)
{
    if (!m_mapReady)
        return false;
    send("setPaintProperty", {layerId, property, plain(value)});
    return true;
}

void MapboxGLMap::setFilter(const QString &layerId, const QVariant &filter)
{
    if (m_mapReady)
        send("setFilter", {layerId, plain(filter)});
}

QVariantList MapboxGLMap::queryRenderedFeatures(const QPointF &point, const QVariantList &layerIds)
{
    return ask("queryRenderedFeatures", {QVariantList{point.x(), point.y()}, layerIds}).toList();
}

QVariantList MapboxGLMap::queryRenderedFeatures(const QRectF &rect, const QVariantList &layerIds)
{
    return ask("queryRenderedFeatures", {QVariantList{QVariantList{rect.left(), rect.top()}, QVariantList{rect.right(), rect.bottom()}}, layerIds}).toList();
}

void MapboxGLMap::addImage(const QString &id, const QString &imagePath)
{
    if (!m_mapReady)
        return;
    const QString path = imagePath.contains(QLatin1Char(':')) && !imagePath.startsWith(QLatin1Char(':')) ? QQmlFile::urlToLocalFileOrQrc(QUrl(imagePath)) : imagePath;
    const QImage image = QImage(path).convertToFormat(QImage::Format_RGBA8888);
    if (image.isNull()) {
        qWarning().noquote() << "MapboxGLMap: cannot load the image" << imagePath;
        return;
    }
    QByteArray pixels;
    pixels.reserve(image.width() * image.height() * 4);
    for (int y = 0; y < image.height(); ++y)
        pixels.append(reinterpret_cast<const char *>(image.constScanLine(y)), image.width() * 4);
    send("addImage", {id, image.width(), image.height(), QString::fromLatin1(pixels.toBase64())});
}

void MapboxGLMap::removeImage(const QString &id)
{
    if (m_mapReady)
        send("removeImage", {id});
}

QVariant MapboxGLMap::call(const QString &method, const QVariantList &arguments)
{
    return ask("callMap", {method, plainDeep(arguments)});
}

void MapboxGLMap::invoke(const QString &method, const QVariantList &arguments)
{
    send("callMap", {method, plainDeep(arguments)});
}

void MapboxGLMap::on(const QString &type, const QString &layerId)
{
    const std::pair<QString, QString> key(type, layerId);
    if (type.isEmpty() || m_listened.contains(key))
        return;
    m_listened.append(key);
    send("on", {type, layerId});
}

void MapboxGLMap::off(const QString &type, const QString &layerId)
{
    if (m_listened.removeAll(std::pair<QString, QString>(type, layerId)))
        send("off", {type, layerId});
}

bool MapboxGLMap::saveFrame(const QString &path)
{
    if (!d || !d->surface())
        return false;
    QImage image;
    d->postAndWait([&, thread = d.get()] { image = thread->grab(); });
    return !image.isNull() && image.save(path);
}

void MapboxGLMap::handleMessage(const QVariantMap &data)
{
    const QString type = data.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("ready")) {
        const bool ready = data.value(QStringLiteral("ready")).toBool();
        if (m_mapReady != ready) {
            if (ready)
                startupMark("ready");
            m_mapReady = ready;
            emit mapReadyChanged(m_mapReady);
        }
    } else if (type == QLatin1String("camera")) {
        // The map moved by itself (a gesture, an animation): the properties follow, and nothing goes back.
        const bool scheduled = std::exchange(m_cameraSyncScheduled, true);
        const QVariantList center = data.value(QStringLiteral("center")).toList();
        if (center.size() == 2)
            setCenter(QGeoCoordinate(center[1].toDouble(), center[0].toDouble()));
        setZoomLevel(data.value(QStringLiteral("zoom")).toDouble());
        setBearing(data.value(QStringLiteral("bearing")).toDouble());
        setTilt(data.value(QStringLiteral("pitch")).toDouble());
        m_cameraSyncScheduled = scheduled;
    } else if (type == QLatin1String("stats")) {
        m_stats = data;
        m_stats.remove(QStringLiteral("type"));
        m_stats.insert(QStringLiteral("shownFrames"), m_shownFrames.exchange(0));
        m_stats.insert(QStringLiteral("shownLate"), m_shownLate.exchange(0));
        m_stats.insert(QStringLiteral("shownWorstMs"), m_shownWorstUs.exchange(0) / 1000.0);
        if (m_guiTimer.isValid()) {
            m_stats.insert(QStringLiteral("guiLagMs"), m_guiLagUs.exchange(0) / 1000.0);
            m_stats.insert(QStringLiteral("renderMs"), m_renderUs.exchange(0) / 1000.0);
            m_stats.insert(QStringLiteral("swapMs"), m_swapUs.exchange(0) / 1000.0);
        }
        emit statsChanged();
    } else if (type == QLatin1String("event")) {
        const QString name = data.value(QStringLiteral("name")).toString(), layer = data.value(QStringLiteral("layer")).toString();
        if (!m_listened.contains(std::pair<QString, QString>(name, layer)))
            return; // off() since
        QVariantMap event = data.value(QStringLiteral("event")).toMap();
        for (QVariant &value : event) {
            if (value.typeId() == QMetaType::QString)
                value = redacted(value.toString());
        }
        if (event.contains(QStringLiteral("point")))
            event.insert(QStringLiteral("point"), point(event.value(QStringLiteral("point"))));
        if (event.contains(QStringLiteral("lngLat")))
            event.insert(QStringLiteral("coordinate"), coordinate(event.take(QStringLiteral("lngLat"))));
        if (event.contains(QStringLiteral("points"))) {
            QVariantList points = event.value(QStringLiteral("points")).toList();
            for (QVariant &at : points)
                at = point(at);
            event.insert(QStringLiteral("points"), points);
        }
        if (event.contains(QStringLiteral("lngLats"))) {
            QVariantList coordinates = event.take(QStringLiteral("lngLats")).toList();
            for (QVariant &at : coordinates)
                at = coordinate(at);
            event.insert(QStringLiteral("coordinates"), coordinates);
        }
        emit mapEvent(name, layer, event);
    } else if (type == QLatin1String("error")) {
        const QString message = redacted(data.value(QStringLiteral("message")).toString());
        qWarning().noquote() << "MapboxGLMap:" << message;
        emit errorOccurred(message);
    }
}

void MapboxGLMap::componentComplete()
{
    QQuickItem::componentComplete();
    m_complete = true;
    scheduleStart();
}

void MapboxGLMap::updateSceneVisible()
{
    if (!d || !d->surface())
        return;
    const bool visible = isVisible() && window() && window()->isExposed();
    d->surface()->setSceneVisible(visible);
    d->post([thread = d.get(), visible] { thread->setVisible(visible); });
}

void MapboxGLMap::watchWindow(QQuickWindow *window)
{
    for (const QMetaObject::Connection &connection : std::as_const(m_windowConnections))
        disconnect(connection);
    m_windowConnections.clear();
    if (!window)
        return;
    // Once per frame of the scene: the animation frame of the page, if one is
    // waiting, runs on the map's thread.  What it draws reaches the scene with
    // the frame after it is complete.
    m_windowConnections << connect(window, &QQuickWindow::afterAnimating, this, [this, window] {
        if (const QScreen *screen = window->screen(); screen && screen->refreshRate() > 0)
            m_sceneClock->periodNs = qint64(1e9 / screen->refreshRate());
        ewgl::QtQuickSurface *surface = d ? d->surface() : nullptr;
        if (surface && surface->claimFrame())
            d->post([surface] { surface->runFrame(); });
    });
    // On the scene graph's thread, just before the scene's frame goes to the
    // GPU: the map's frames keep out of its way (QtQuickSurface::yieldToScene()).
    m_windowConnections << connect(window, &QQuickWindow::afterRendering, this, [clock = m_sceneClock] {
        clock->renderedNs = clock->clock.nsecsElapsed();
        ++clock->frames;
    }, Qt::DirectConnection);
    m_windowConnections << connect(window, &QWindow::visibilityChanged, this, &MapboxGLMap::updateSceneVisible);
    if (qEnvironmentVariableIsSet("EWGL_FRAME_TRACE")) {
        const auto trace = [this](const char *what) {
            return [this, what] {
                if (ewgl::QtQuickSurface *surface = d ? d->surface() : nullptr)
                    surface->traceScene(what);
            };
        };
        m_windowConnections << connect(window, &QQuickWindow::afterAnimating, this, trace("animate"), Qt::DirectConnection);
        m_windowConnections << connect(window, &QQuickWindow::afterRendering, this, trace("rendered"), Qt::DirectConnection);
        m_windowConnections << connect(window, &QQuickWindow::frameSwapped, this, trace("swapped"), Qt::DirectConnection);
    }
    if (qEnvironmentVariableIsSet("EWGL_LOG")) {
        const auto raise = [](std::atomic<int> &worst, qint64 us) {
            if (us < 2000000 && us > worst)
                worst = int(us);
        };
        auto *lag = new QTimer(this);
        lag->setTimerType(Qt::PreciseTimer);
        lag->setInterval(5);
        connect(lag, &QTimer::timeout, this, [this, raise] {
            if (m_guiTimer.isValid())
                raise(m_guiLagUs, m_guiTimer.nsecsElapsed() / 1000 - 5000);
            m_guiTimer.start();
        });
        lag->start();
        m_windowConnections << connect(window, &QObject::destroyed, lag, &QObject::deleteLater);
        m_windowConnections << connect(window, &QQuickWindow::beforeRendering, this, [this] { m_renderTimer.start(); }, Qt::DirectConnection);
        m_windowConnections << connect(window, &QQuickWindow::afterRendering, this, [this, raise] {
            if (m_renderTimer.isValid())
                raise(m_renderUs, m_renderTimer.nsecsElapsed() / 1000);
        }, Qt::DirectConnection);
        m_windowConnections << connect(window, &QQuickWindow::frameSwapped, this, [this, raise] {
            if (m_swapTimer.isValid())
                raise(m_swapUs, m_swapTimer.nsecsElapsed() / 1000);
            m_swapTimer.start();
        }, Qt::DirectConnection);
    }
    // The scene graph's context exists from here on (emitted on its thread).
    m_windowConnections << connect(window, &QQuickWindow::sceneGraphInitialized, this, &MapboxGLMap::scheduleStart, Qt::QueuedConnection);
}

void MapboxGLMap::itemChange(ItemChange change, const ItemChangeData &value)
{
    if (change == ItemSceneChange) {
        watchWindow(value.window);
        scheduleStart();
    } else if (change == ItemVisibleHasChanged) {
        updateSceneVisible();
    } else if (change == ItemDevicePixelRatioHasChanged && d) {
        d->post([thread = d.get(), size = this->size(), ratio = value.realValue] { thread->resize(size, ratio); });
    }
    QQuickItem::itemChange(change, value);
}

void MapboxGLMap::geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry)
{
    QQuickItem::geometryChange(newGeometry, oldGeometry);
    if (newGeometry.size() == oldGeometry.size())
        return;
    if (!d) {
        scheduleStart();
    } else if (newGeometry.width() > 0 && newGeometry.height() > 0 && window()) {
        d->post([thread = d.get(), size = newGeometry.size(), ratio = window()->effectiveDevicePixelRatio()] { thread->resize(size, ratio); });
    }
}

void MapboxGLMap::scheduleStart()
{
    if (m_startScheduled || d || m_failed || !m_complete)
        return;
    m_startScheduled = true;
    QTimer::singleShot(0, this, [this] {
        m_startScheduled = false;
        start();
    });
}

void MapboxGLMap::start()
{
    if (d || m_failed || !m_complete || !window() || width() <= 0 || height() <= 0 || m_library.isEmpty() || m_styleUrl.isEmpty())
        return;
    const auto fail = [this](const QString &message) {
        m_failed = true;
        qWarning().noquote() << "MapboxGLMap:" << message;
        emit errorOccurred(message);
    };
    if (window()->rendererInterface()->graphicsApi() != QSGRendererInterface::OpenGL) {
        fail(QStringLiteral("the scene is not rendered with OpenGL"));
        return;
    }
    // The context whose textures the scene graph can use: the global one when
    // the application set Qt::AA_ShareOpenGLContexts, else the scene graph's own.
    QOpenGLContext *scene = QOpenGLContext::globalShareContext();
    if (!scene) {
        if (!window()->isSceneGraphInitialized())
            return; // sceneGraphInitialized starts it
        scene = static_cast<QOpenGLContext *>(window()->rendererInterface()->getResource(window(), QSGRendererInterface::OpenGLContextResource));
    }
    if (!scene) {
        fail(QStringLiteral("the scene has no OpenGL context to share textures with"));
        return;
    }

    Setup setup;
    const auto library = read(QQmlFile::urlToLocalFileOrQrc(m_library));
    const auto driver = read(QStringLiteral(":/ewgl/quick/mapdriver.js"));
    if (!library || !driver) {
        fail(QStringLiteral("cannot read %1").arg(library ? QStringLiteral("the map driver") : m_library.toString()));
        return;
    }
    setup.library = *library;
    setup.libraryName = m_library.toString();
    setup.driver = *driver;
    if (!m_styleSheet.isEmpty())
        setup.styleSheet = read(QQmlFile::urlToLocalFileOrQrc(m_styleSheet)).value_or(QByteArray());
    setup.config = QJsonDocument(QJsonObject{{QStringLiteral("accessToken"), m_accessToken},
                                             {QStringLiteral("styleUrl"), m_styleUrl},
                                             {QStringLiteral("center"), QJsonArray{m_center.longitude(), m_center.latitude()}},
                                             {QStringLiteral("zoom"), m_zoomLevel},
                                             {QStringLiteral("bearing"), m_bearing},
                                             {QStringLiteral("pitch"), m_tilt},
                                             {QStringLiteral("interactive"), m_interactive},
                                             {QStringLiteral("localIdeographFontFamily"), m_localIdeographFontFamily}})
                       .toJson(QJsonDocument::Compact);
    setup.size = size();
    setup.sceneClock = m_sceneClock;
    setup.devicePixelRatio = window()->effectiveDevicePixelRatio();
    setup.options.engine.icuDataFile = m_icuData.toStdString();
    // For measurements: EWGL_PROFILE_DIR is a directory that gets a V8 CPU
    // profile of the page and of each of its workers when the map ends, and
    // EWGL_LOG prints the runtime's own log (frame times, the heap at the end).
    // EWGL_V8_FLAGS are flags for V8, as in "--perf-basic-prof".
    setup.options.engine.flags = qEnvironmentVariable("EWGL_V8_FLAGS").toStdString();
    setup.options.engine.codeCacheDirectory = ewgl::qtCodeCacheDirectory();
    ewgl::qtSystemEnvironment(setup.options.environment);
    setup.options.profileDirectory = qEnvironmentVariable("EWGL_PROFILE_DIR").toStdString();
    setup.options.measureWebGL = qEnvironmentVariableIsSet("EWGL_LOG");
    setup.options.environment.url = m_pageUrl.toString().toStdString();
    setup.maximumFrameRate = frameRate();
    setup.overlayArea = m_overlayArea;
    setup.options.environment.width = width();
    setup.options.environment.height = height();
    setup.options.environment.devicePixelRatio = setup.devicePixelRatio;
    if (const QScreen *screen = window()->screen()) {
        setup.options.environment.screenWidth = screen->size().width();
        setup.options.environment.screenHeight = screen->size().height();
    }
#ifdef EWGL_SINGLE_THREAD
    if (scene->thread() != thread()) {
        fail(QStringLiteral("the scene renders on a thread of its own; this build runs the map on the GUI thread, and needs QSG_RENDER_LOOP=basic"));
        return;
    }
#endif
    d = std::make_unique<Thread>(this, scene, std::move(setup));
    d->setObjectName(QStringLiteral("map"));
#ifdef EWGL_SINGLE_THREAD
    d->startHere();
#else
    d->start();
#endif
    for (const auto &[type, layer] : std::as_const(m_listened))
        send("on", {type, layer});
    // The size and the visibility as they are once the map runs.
    d->post([this, thread = d.get()] {
        QMetaObject::invokeMethod(this, [this, thread] {
            if (d.get() != thread || !window())
                return;
            d->post([thread, size = size(), ratio = window()->effectiveDevicePixelRatio()] { thread->resize(size, ratio); });
            updateSceneVisible();
        }, Qt::QueuedConnection);
    });
}

void MapboxGLMap::stop()
{
    d.reset();
    if (m_mapReady) {
        m_mapReady = false;
        emit mapReadyChanged(false);
    }
}

QSGNode *MapboxGLMap::updatePaintNode(QSGNode *old, UpdatePaintNodeData *)
{
    auto *node = static_cast<FrameNode *>(old);
    ewgl::QtQuickSurface *surface = d ? d->surface() : nullptr;
    const ewgl::QtQuickSurface::Frame frame = surface ? surface->take() : ewgl::QtQuickSurface::Frame();
    if (!frame.texture) {
        delete node;
        return nullptr;
    }
    if (!node)
        node = new FrameNode;
    if (frame.texture != m_shownTexture) {
        // Another frame of the map reaches the scene.
        m_shownTexture = frame.texture;
        if (m_shownTimer.isValid()) {
            const qint64 us = m_shownTimer.nsecsElapsed() / 1000;
            if (us < 500000) {
                const double expected = 1e6 / frameRate();
                m_shownFrames++;
                if (us > expected * 1.5)
                    m_shownLate++;
                if (us > m_shownWorstUs)
                    m_shownWorstUs = int(us);
            }
        }
        m_shownTimer.start();
    }
    node->show(frame, window());
    node->place(boundingRect());
    return node;
}

// With `interactive`, the events of the item go to the map's thread, where
// they become DOM events for Mapbox GL JS.
bool MapboxGLMap::event(QEvent *event)
{
    QObject *sink = m_interactive && d ? d->sink() : nullptr;
    if (!sink)
        return QQuickItem::event(event);
    switch (event->type()) {
    case QEvent::MouseButtonPress:
    case QEvent::TouchBegin:
        forceActiveFocus(Qt::MouseFocusReason);
        [[fallthrough]];
    case QEvent::MouseButtonRelease:
    case QEvent::MouseButtonDblClick:
    case QEvent::MouseMove:
    case QEvent::Wheel:
    case QEvent::KeyPress:
    case QEvent::KeyRelease:
    case QEvent::TouchUpdate:
    case QEvent::TouchEnd:
    case QEvent::TouchCancel:
        QCoreApplication::postEvent(sink, event->clone());
        event->accept();
        return true;
    case QEvent::HoverMove: {
        // The page hears of a pointer that moves with no button held as a mouse move.
        const auto *hover = static_cast<QHoverEvent *>(event);
        QCoreApplication::postEvent(sink, new QMouseEvent(QEvent::MouseMove, hover->position(), hover->globalPosition(), Qt::NoButton, Qt::NoButton, hover->modifiers()));
        return QQuickItem::event(event);
    }
    case QEvent::HoverLeave:
        QCoreApplication::postEvent(sink, new QEvent(QEvent::Leave));
        return QQuickItem::event(event);
    case QEvent::FocusIn:
    case QEvent::FocusOut:
        QCoreApplication::postEvent(sink, new QEvent(event->type()));
        return QQuickItem::event(event);
    default:
        return QQuickItem::event(event);
    }
}
