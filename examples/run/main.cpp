// ewgl-run: evaluates JavaScript files in the runtime and runs its event loop.
//
// Usage: ewgl-run [--icu FILE] [--timeout MS] [--verbose] [--wait] [--worker] [--url PAGE_URL] [--arg VALUE]...
//                 [--gl WIDTHxHEIGHT | --window WIDTHxHEIGHT] [--css FILE] [--log LIST] [--open-links]
//                 [--audio null] [--audio-capture SECONDS]
//                 [--import-map FILE] (FILE | --import NAME=MODULE | --page ADDRESS)... [-e EXPRESSION]...
//
// --page ADDRESS, among the files and in their order, loads the HTML document
// at ADDRESS (http:, https:, file:, data:, or the path of a file) as a
// browser does: the document becomes the window's document, `location` its
// address, and its scripts run.  The files before --page run before the
// document is read; the files after it run after the `load` event of the
// window.  A window loads one page.  With --page:
//  - --url is the address of the window until the page is loaded;
//  - --import-map is the import map the page starts with: the import maps of
//    the document are added to it, and what it defines stays as it is;
//  - --import works as without --page.
//
// --import-map names a JSON file with the page's import map, which gives
// addresses to bare module names ("three"); relative addresses in it are
// relative to that file.
//
// --import NAME=MODULE, among the files and in their order, loads an ES
// module (a file or an address) with all it imports, runs it, and makes its
// default export, or else its namespace, the global NAME; its address is
// __runner.imports.NAME.
//
// --css names mapbox-gl.css, from which the Mapbox logo is taken; by default
// it is looked for beside the script files.  --log prints the runtime's own
// log for the named stages (startup, worker, module, webgl, net, frame, or all).
// --profile DIR writes a CPU profile of the window and of every worker there
// (<name>.cpuprofile, for Chrome DevTools).  --frame-csv FILE writes one row
// per animation frame: its start, the time in the page's callbacks, the time
// to show it, and the number of WebGL calls with the time spent in them
// (binding and driver), in milliseconds; __runner.mark(label) adds a row that
// names what follows.  __runner.memory() reports the memory and the CPU time of the
// process, and __runner.uptime() the time since it started.
// With --open-links a click on a link of the attribution or on the logo
// opens the system's browser; without it the link is only recorded.
//
// --gl gives the scripts a surface of that size (in CSS pixels) to draw on
// with WebGL, without showing it; --window shows it.  The process exits with
// 77 when no OpenGL ES 3 context can be made.  __runner.screenshot(path)
// saves the frame shown last as an image.
//
// --audio null: no AudioContext is heard.  Each plays into a sink without a
// device, in real time.  Without the option the sound goes to the default
// device of Qt Multimedia (to ALSA in a build without Qt Multimedia).
// --audio-capture keeps the first SECONDS of what each AudioContext plays,
// for __runner.audioCapture().
//
// The process ends when a script calls __runner.quit(code), when no timer is
// pending (unless --wait is given), or at the timeout (exit code 124).  A
// script that waits for anything other than a timer needs --wait.

#include "host.h"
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
#include "platform/qt/qtglsurface.h"
#include "platform/qt/qtgraphics.h"
#include "platform/qt/qtinput.h"
#include "platform/qt/qtmapoverlay.h"
#include "platform/qt/qthttpclient.h"
#include "platform/qt/qtthreadfactory.h"

#include <QCoreApplication>
#include <QDesktopServices>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QPainter>
#include <QPointingDevice>
#include <QScreen>
#include <QTimer>
#include <QTouchEvent>
#include <QUrl>
#include <QtGui/qtestsupport_gui.h>
#include <QWheelEvent>
#include <QWindow>

#include <sys/resource.h>

#include <cstring>
#include <memory>

#include <cstdio>

#ifndef EWGL_DEFAULT_ICU_DATA
#define EWGL_DEFAULT_ICU_DATA ""
#endif

int main(int argc, char **argv)
{
    QElapsedTimer processClock;
    processClock.start();
    // As the map item does: before any thread starts (platform/allocator.h).
    ewgl::tuneAllocator();
    // Canvas 2D needs the GUI part of Qt for its fonts.  Without a surface
    // nothing is shown, so no display is needed either.
    bool gui = false;
    for (int i = 1; i < argc; ++i)
        gui = gui || !strcmp(argv[i], "--gl") || !strcmp(argv[i], "--window");
    if (!gui)
        qputenv("QT_QPA_PLATFORM", "offscreen");
    const std::unique_ptr<QCoreApplication> application(new QGuiApplication(argc, argv));
    QCoreApplication &app = *application;
    QStringList files, expressions, scriptArgs;
    QString pageUrl, surfaceSize, cssFile, logList, profileDirectory, frameCsv, importMapFile, audioMode, localDataFile;
    double audioCaptureSeconds = 0;
    bool visible = false;
    QString icu = QStringLiteral(EWGL_DEFAULT_ICU_DATA);
    int timeout = 10000;
    bool verbose = false, wait = false, worker = false, openLinks = false;
    const QStringList args = app.arguments();
    for (int i = 1; i < args.size(); ++i) {
        if (args[i] == "--icu" && i + 1 < args.size()) icu = args[++i];
        else if (args[i] == "--timeout" && i + 1 < args.size()) timeout = args[++i].toInt();
        else if (args[i] == "--verbose") verbose = true;
        else if (args[i] == "--wait") wait = true;
        else if (args[i] == "--worker") worker = true;
        else if (args[i] == "--open-links") openLinks = true;
        else if (args[i] == "--url" && i + 1 < args.size()) pageUrl = args[++i];
        else if ((args[i] == "--gl" || args[i] == "--window") && i + 1 < args.size()) { visible = args[i] == "--window"; surfaceSize = args[++i]; }
        else if (args[i] == "--arg" && i + 1 < args.size()) scriptArgs << args[++i];
        else if (args[i] == "--css" && i + 1 < args.size()) cssFile = args[++i];
        else if (args[i] == "--log" && i + 1 < args.size()) logList = args[++i];
        else if (args[i] == "--profile" && i + 1 < args.size()) profileDirectory = args[++i];
        else if (args[i] == "--frame-csv" && i + 1 < args.size()) frameCsv = args[++i];
        else if (args[i] == "--local-data" && i + 1 < args.size()) localDataFile = args[++i];
        else if (args[i] == "-e" && i + 1 < args.size()) expressions << args[++i];
        else if (args[i] == "--import-map" && i + 1 < args.size()) importMapFile = args[++i];
        else if (args[i] == "--audio" && i + 1 < args.size()) audioMode = args[++i];
        else if (args[i] == "--audio-capture" && i + 1 < args.size()) audioCaptureSeconds = args[++i].toDouble();
        else if (args[i] == "--import" && i + 1 < args.size()) files << QLatin1Char('\x01') + args[++i];
        else if (args[i] == "--page" && i + 1 < args.size()) files << QLatin1Char('\x02') + args[++i];
        else files << args[i];
    }
    if (files.isEmpty() && expressions.isEmpty()) {
        fprintf(stderr, "usage: ewgl-run [--icu FILE] [--timeout MS] [--verbose] [--wait] [--worker] [--url PAGE_URL] [--arg VALUE]...\n"
                        "                [--gl WIDTHxHEIGHT | --window WIDTHxHEIGHT] [--css FILE] [--log LIST] [--audio null] [--audio-capture SECONDS]\n"
                        "                [--local-data FILE]\n"
                        "                [--import-map FILE] (FILE | --import NAME=MODULE | --page ADDRESS)... [-e EXPRESSION]...\n");
        return 2;
    }
    if (!audioMode.isEmpty() && audioMode != "null") {
        fprintf(stderr, "ewgl-run: --audio takes only 'null'\n");
        return 2;
    }

    ewgl::QtEventLoop loop;
    ewgl::HostOptions options;
    options.engine.icuDataFile = icu.toStdString();
    // EWGL_V8_FLAGS are flags for V8, as for the Qt Quick item.
    options.engine.flags = qEnvironmentVariable("EWGL_V8_FLAGS").toStdString();
    options.engine.codeCacheDirectory = ewgl::qtCodeCacheDirectory();
    ewgl::qtSystemEnvironment(options.environment);
    // --worker gives the scripts the global scope of a worker instead of a window.
    if (!pageUrl.isEmpty())
        options.environment.url = pageUrl.toStdString();
    // The files are named as they were given: import() in one of them is relative to it.
    options.environment.scriptBase = QUrl::fromLocalFile(QDir::currentPath() + QLatin1Char('/')).toString().toStdString();
    if (!importMapFile.isEmpty()) {
        QFile file(importMapFile);
        if (!file.open(QIODevice::ReadOnly)) {
            fprintf(stderr, "ewgl-run: cannot read the import map %s: %s\n", qPrintable(importMapFile), qPrintable(file.errorString()));
            return 2;
        }
        options.environment.importMap = file.readAll().toStdString();
        options.environment.importMapBase = QUrl::fromLocalFile(QFileInfo(importMapFile).absoluteFilePath()).toString().toStdString();
    }
    options.kind = worker ? ewgl::HostOptions::Kind::Worker : ewgl::HostOptions::Kind::Window;
    options.profileDirectory = profileDirectory.toStdString();
    options.measureWebGL = !frameCsv.isEmpty();
    // --local-data: a block from zephyr/map-quick/tools/mkpack.py whose files
    // are answered under ewgl::LocalData::urlPrefix, as on a device that
    // carries its map data.
    QByteArray localDataBytes;
    ewgl::LocalData localData;
    if (!localDataFile.isEmpty()) {
        QFile file(localDataFile);
        if (!file.open(QIODevice::ReadOnly)) {
            fprintf(stderr, "ewgl-run: cannot read %s\n", qPrintable(localDataFile));
            return 2;
        }
        localDataBytes = file.readAll();
        const std::string problem = localData.open(reinterpret_cast<const uint8_t *>(localDataBytes.constData()), uint64_t(localDataBytes.size()));
        if (!problem.empty()) {
            fprintf(stderr, "ewgl-run: %s: %s\n", qPrintable(localDataFile), problem.c_str());
            return 2;
        }
        ewgl::LocalData::installed() = &localData;
    }
    ewgl::QtHttpClient network;
    ewgl::LocalDataHttpClient http(loop, network);
    ewgl::QtThreadFactory threads;

    std::unique_ptr<QWindow> window;
    std::unique_ptr<ewgl::QtGlSurface> surface;
    if (gui) {
        const QStringList size = surfaceSize.split(QLatin1Char('x'));
        const int width = size.value(0).toInt(), height = size.value(1).toInt();
        if (width <= 0 || height <= 0) {
            fprintf(stderr, "ewgl-run: the size must be WIDTHxHEIGHT\n");
            return 2;
        }
        if (visible)
            window = std::make_unique<QWindow>();
        surface = std::make_unique<ewgl::QtGlSurface>(window.get());
        if (!surface->createGlContext()) {
            fprintf(stderr, "ewgl-run: no OpenGL ES 3 context on platform %s\n", qPrintable(QGuiApplication::platformName()));
            return 77;
        }
        surface->destroyGlContext();
        options.environment.width = width;
        options.environment.height = height;
        if (window) {
            window->setTitle(QStringLiteral("ewgl-run"));
            window->resize(width, height);
            window->show();
            options.environment.devicePixelRatio = window->devicePixelRatio();
            // Closing the window ends the run.
            QObject::connect(qGuiApp, &QGuiApplication::lastWindowClosed, &app, [] { QCoreApplication::exit(0); });
        }
        if (const QScreen *screen = QGuiApplication::primaryScreen()) {
            options.environment.screenWidth = screen->size().width();
            options.environment.screenHeight = screen->size().height();
        }
    }
    ewgl::QtGraphics graphics;
    options.audioOutput = audioMode != "null";
    options.audioCaptureSeconds = audioCaptureSeconds;
#ifdef EWGL_QT_AUDIO
    ewgl::QtAudioOutput audio;
#else
    ewgl::AlsaAudioOutput audio;
#endif
    QElapsedTimer clock;
    clock.start();
    ewgl::Host host(ewgl::Platform{loop, &http, &threads, surface.get(), &graphics, &audio}, options);
    FILE *frames = frameCsv.isEmpty() ? nullptr : fopen(qPrintable(frameCsv), "w");
    if (frames) {
        fprintf(frames, "start_ms,script_ms,present_ms,mark,gl_calls,gl_ms\n");
        host.onFrame = [frames, &host](double start, double script, double present) {
            fprintf(frames, "%.3f,%.3f,%.3f,,%llu,%.3f\n", start, script, present, static_cast<unsigned long long>(host.webgl.count), host.webgl.nanoseconds / 1e6);
        };
    }
    if (!logList.isEmpty()) {
        const QStringList wanted = logList.split(QLatin1Char(','));
        host.onLog = [wanted, &clock](std::string_view category, const std::string &message) {
            const QString name = QString::fromUtf8(category.data(), qsizetype(category.size()));
            if (wanted.contains(QStringLiteral("all")) || wanted.contains(name))
                fprintf(stderr, "[%8.1f ms] %-7s %s\n", clock.nsecsElapsed() / 1e6, qPrintable(name), message.c_str());
        };
        char text[96];
        snprintf(text, sizeof text, "engine %.1f ms, Web APIs %.1f ms", host.engineStartMs, host.webApiStartMs);
        host.log("startup", std::string(text) + " (scripts: " + host.webApiScripts + ")");
        // The window's memory every ten seconds, as its workers report theirs.
        if (wanted.contains(QStringLiteral("all")) || wanted.contains(QStringLiteral("memory")))
            host.logMemory("at the start", 10000);
    }

    // The logo and the attribution are painted over the map; input goes
    // through the same translation whether a window or a test sends it.
    ewgl::QtMapOverlay overlay;
    if (cssFile.isEmpty()) {
        for (const QString &name : files) {
            const QString beside = QFileInfo(name).absolutePath() + QStringLiteral("/mapbox-gl.css");
            if (QFileInfo::exists(beside))
                cssFile = beside;
        }
    }
    if (QFile css(cssFile); !cssFile.isEmpty() && (!css.open(QIODevice::ReadOnly) || !overlay.setStyleSheet(css.readAll())))
        fprintf(stderr, "ewgl-run: no Mapbox logo in %s\n", qPrintable(cssFile));
    QObject sink; // receives the events of a test when there is no window
    QObject *inputSource = window ? static_cast<QObject *>(window.get()) : &sink;
    ewgl::QtInput input(host, inputSource, &overlay);
    // A link of the overlay opens the system's browser only when asked for:
    // a test presses links too.
    QStringList opened;
    input.openUrl = [&opened, openLinks](const QUrl &url) {
        opened << url.toString();
        if (openLinks)
            QDesktopServices::openUrl(url);
    };
    host.onOverlayChanged = [&](const ewgl::MapOverlay &model) {
        if (overlay.setModel(model) && surface)
            surface->overlayChanged();
    };
    if (surface)
        surface->setOverlay([&overlay](QPainter &painter, const QSizeF &size) { overlay.paint(painter, size); });
    const QPointingDevice touchScreen(QStringLiteral("test touch screen"), 1, QInputDevice::DeviceType::TouchScreen, QPointingDevice::PointerType::Finger,
                                      QInputDevice::Capability::Position, 10, 0);
    int uncaught = 0;
    host.onUncaught = [&](const ewgl::JsError &error) {
        ++uncaught;
        fprintf(stderr, "%s\n%s\n", error.message.c_str(), error.stack.c_str());
    };

    ewgl::Engine &engine = host.engine();
    ewgl::Value runner = engine.object();
    runner.set("quit", engine.function("quit", [&](ewgl::CallInfo &call) {
        const int code = call.arg(0).isUndefined() ? 0 : int(call.arg(0).toNumber());
        QTimer::singleShot(0, &app, [code] { QCoreApplication::exit(code); });
        return ewgl::Value();
    }));
    runner.set("engine", engine.string(engine.version()));
    // __runner.env(name): an environment variable, or undefined.  For what must not appear on a command line.
    runner.set("env", engine.function("env", [](ewgl::CallInfo &call) {
        const QByteArray name = QByteArray::fromStdString(call.arg(0).toString());
        return qEnvironmentVariableIsSet(name.constData()) ? call.engine.string(qgetenv(name.constData()).toStdString()) : ewgl::Value();
    }));
    // __runner.audioCapture(): what each AudioContext has played so far (--audio-capture), as a
    // list of {sampleRate, channels, data}.  `data` is an ArrayBuffer of floats, frame after
    // frame with the channels side by side.
    runner.set("audioCapture", engine.function("audioCapture", [&](ewgl::CallInfo &call) {
        const ewgl::Value list = call.engine.object();
        double count = 0;
        if (host.audioCapture) {
            for (ewgl::Host::AudioCapture &capture : host.audioCapture()) {
                auto samples = std::make_shared<std::vector<float>>(std::move(capture.samples));
                const ewgl::Value entry = call.engine.object();
                entry.set("sampleRate", call.engine.number(capture.sampleRate));
                entry.set("channels", call.engine.number(capture.channels));
                entry.set("data", call.engine.arrayBuffer(samples->data(), samples->size() * sizeof(float), [samples] {}));
                list.set(std::to_string(int(count++)), entry);
            }
        }
        list.set("length", call.engine.number(count));
        return list;
    }));
    // __runner.screenshot(path): the frame shown last, as an image file.  False when there is none.
    runner.set("screenshot", engine.function("screenshot", [&](ewgl::CallInfo &call) {
        const QImage image = surface ? surface->grab() : QImage();
        return call.engine.boolean(!image.isNull() && image.save(QString::fromStdString(call.arg(0).toString())));
    }));
    // __runner.frame(): the frame shown last as {width, height, data}, or null when there is none.
    // `data` is an ArrayBuffer of RGBA pixels, premultiplied, top row first.
    runner.set("frame", engine.function("frame", [&](ewgl::CallInfo &call) {
        if (!surface)
            return call.engine.null();
        auto image = std::make_shared<QImage>(surface->grab().convertToFormat(QImage::Format_RGBA8888_Premultiplied));
        if (image->isNull())
            return call.engine.null();
        // The rows of this format have no padding: 4 bytes a pixel.
        const ewgl::Value frame = call.engine.object();
        frame.set("width", call.engine.number(image->width()));
        frame.set("height", call.engine.number(image->height()));
        frame.set("data", call.engine.arrayBuffer(image->bits(), size_t(image->sizeInBytes()), [image] {}));
        return frame;
    }));
    // __runner.input(kind, ...): posts a Qt event to the window, as a user's action would.
    //   ('mouse', 'press' | 'release' | 'move' | 'dblclick', x, y, button, buttons, modifiers)
    //       button: 0 left, 1 middle, 2 right; buttons: 1 left, 2 right, 4 middle; modifiers: 1 shift, 2 control, 4 alt, 8 meta
    //   ('wheel', x, y, angleDeltaY, modifiers)
    //   ('key', 'press' | 'release', Qt key code, text, modifiers)
    //   ('touch', 'begin' | 'update' | 'end' | 'cancel', "id:state:x:y,...") with state p(ressed), u(pdated), s(tationary), r(eleased)
    //   ('resize', width, height)
    //   ('leave')
    //   ('motion', dx, dy, buttons, modifiers): the mouse moved while the page has the pointer locked
    //   ('focus', true | false): the window gained or lost the keyboard focus
    //   ('unlock'): the embedder took the locked pointer back
    runner.set("input", engine.function("input", [&, inputSource](ewgl::CallInfo &call) {
        const std::string kind = call.arg(0).toString();
        const auto number = [&](size_t index) { return call.arg(index).isUndefined() ? 0.0 : call.arg(index).toNumber(); };
        const auto modifiers = [&](size_t index) {
            const int bits = int(number(index));
            Qt::KeyboardModifiers out;
            if (bits & 1) out |= Qt::ShiftModifier;
            if (bits & 2) out |= Qt::ControlModifier;
            if (bits & 4) out |= Qt::AltModifier;
            if (bits & 8) out |= Qt::MetaModifier;
            return out;
        };
        QEvent *event = nullptr;
        if (kind == "mouse") {
            const std::string type = call.arg(1).toString();
            const QPointF at(number(2), number(3));
            const int button = int(number(4)), held = int(number(5));
            const Qt::MouseButton qtButton = type == "move" ? Qt::NoButton : button == 1 ? Qt::MiddleButton : button == 2 ? Qt::RightButton : Qt::LeftButton;
            Qt::MouseButtons qtButtons;
            if (held & 1) qtButtons |= Qt::LeftButton;
            if (held & 2) qtButtons |= Qt::RightButton;
            if (held & 4) qtButtons |= Qt::MiddleButton;
            const QEvent::Type qtType = type == "press" ? QEvent::MouseButtonPress : type == "release" ? QEvent::MouseButtonRelease
                : type == "dblclick" ? QEvent::MouseButtonDblClick : QEvent::MouseMove;
            event = new QMouseEvent(qtType, at, at, qtButton, qtButtons, modifiers(6));
        } else if (kind == "wheel") {
            const QPointF at(number(1), number(2));
            event = new QWheelEvent(at, at, QPoint(), QPoint(0, int(number(3))), Qt::NoButton, modifiers(4), Qt::NoScrollPhase, false);
        } else if (kind == "key") {
            event = new QKeyEvent(call.arg(1).toString() == "release" ? QEvent::KeyRelease : QEvent::KeyPress, int(number(2)), modifiers(4),
                                  call.arg(3).isUndefined() ? QString() : QString::fromStdString(call.arg(3).toString()));
        } else if (kind == "touch") {
            const std::string type = call.arg(1).toString();
            QList<QEventPoint> points;
            for (const QString &entry : QString::fromStdString(call.arg(2).toString()).split(QLatin1Char(','), Qt::SkipEmptyParts)) {
                const QStringList f = entry.split(QLatin1Char(':'));
                if (f.size() != 4)
                    continue;
                const QEventPoint::State state = f[1] == QLatin1String("p") ? QEventPoint::Pressed : f[1] == QLatin1String("r") ? QEventPoint::Released
                    : f[1] == QLatin1String("s") ? QEventPoint::Stationary : QEventPoint::Updated;
                const QPointF at(f[2].toDouble(), f[3].toDouble());
                points << QEventPoint(f[0].toInt(), state, at, window ? window->mapToGlobal(at) : at);
            }
            const QEvent::Type qtType = type == "begin" ? QEvent::TouchBegin : type == "end" ? QEvent::TouchEnd
                : type == "cancel" ? QEvent::TouchCancel : QEvent::TouchUpdate;
            // To a window the way Qt delivers the touches of a panel, so that
            // the points have the position in the window that Qt gives them.
            // (An event made here has no such position.)
            if (qtType != QEvent::TouchCancel) {
                // Without a window of the map, a window that is never shown
                // takes them and passes them on, as a Qt Quick item does.
                static QWindow *const hidden = [inputSource] {
                    struct PassOn : QObject {
                        QObject *to;
                        bool eventFilter(QObject *, QEvent *event) override
                        {
                            if (event->type() < QEvent::TouchBegin || event->type() > QEvent::TouchEnd)
                                return false;
                            QCoreApplication::postEvent(to, event->clone());
                            return true;
                        }
                    };
                    auto *taker = new QWindow;
                    auto *passOn = new PassOn;
                    passOn->to = inputSource;
                    passOn->setParent(taker);
                    taker->installEventFilter(passOn);
                    return taker;
                }();
                QWindow *target = window ? window.get() : hidden;
                // Qt drops the touches of a device that it does not know; this one it knows.
                static QPointingDevice *const panel = QTest::createTouchDevice();
                QMetaObject::invokeMethod(target, [target, points] { qt_handleTouchEventv2(target, panel, points, Qt::NoModifier); }, Qt::QueuedConnection);
            } else {
                event = new QTouchEvent(qtType, &touchScreen, Qt::NoModifier, points);
            }
        } else if (kind == "resize") {
            const QSize size(int(number(1)), int(number(2)));
            if (window)
                window->resize(size);
            else
                event = new QResizeEvent(size, QSize());
        } else if (kind == "leave") {
            event = new QEvent(QEvent::Leave);
        } else if (kind == "motion") {
            // What a window that keeps the pointer sends; no Qt event says it.  In a later task, as the events.
            ewgl::input::Mouse motion;
            motion.relative = true;
            motion.movementX = number(1);
            motion.movementY = number(2);
            motion.buttons = unsigned(number(3));
            motion.modifiers = unsigned(number(4));
            QMetaObject::invokeMethod(inputSource, [&host, motion] { ewgl::input::mouse(host, motion); }, Qt::QueuedConnection);
        } else if (kind == "focus") {
            event = new QFocusEvent(call.arg(1).toBoolean() ? QEvent::FocusIn : QEvent::FocusOut);
        } else if (kind == "unlock") {
            QMetaObject::invokeMethod(inputSource, [&host] { ewgl::input::pointerLockLost(host); }, Qt::QueuedConnection);
        }
        if (event)
            QCoreApplication::postEvent(inputSource, event);
        return ewgl::Value();
    }));
    // __runner.pointerLock(): whether the page has the pointer, as the window was last told.
    static bool pointerLocked = false;
    input.pointerLockChanged = [](bool locked) { pointerLocked = locked; };
    runner.set("pointerLock", engine.function("pointerLock", [](ewgl::CallInfo &call) { return call.engine.boolean(pointerLocked); }));
    // __runner.mark(label): a row in the --frame-csv file that names the frames after it.
    runner.set("mark", engine.function("mark", [&, frames](ewgl::CallInfo &call) {
        if (frames)
            fprintf(frames, "%.3f,,,%s\n", loop.now(), QString::fromStdString(call.arg(0).toString()).remove(QLatin1Char(',')).toUtf8().constData());
        return ewgl::Value();
    }));
    // __runner.memory(): {rssKb, pssKb} of the process and {heapUsed, heapTotal, external} of the window's engine in bytes, as JSON text.
    runner.set("memory", engine.function("memory", [&](ewgl::CallInfo &call) {
        long rss = 0, pss = 0;
        QFile rollup(QStringLiteral("/proc/self/smaps_rollup"));
        if (rollup.open(QIODevice::ReadOnly)) {
            for (const QByteArray &line : rollup.readAll().split('\n')) {
                if (line.startsWith("Rss:")) rss = line.mid(4).trimmed().split(' ').value(0).toLong();
                if (line.startsWith("Pss:")) pss = line.mid(4).trimmed().split(' ').value(0).toLong();
            }
        }
        // Where the PSS is: memory shared with the graphics driver, files (code and
        // data of libraries), and the rest (heaps, stacks).
        long gpuKb = 0, fileKb = 0, anonymousKb = 0;
        QFile smaps(QStringLiteral("/proc/self/smaps"));
        if (smaps.open(QIODevice::ReadOnly)) {
            long *bucket = &anonymousKb;
            for (const QByteArray &line : smaps.readAll().split('\n')) {
                if (line.startsWith("Pss:")) {
                    *bucket += line.mid(4).trimmed().split(' ').value(0).toLong();
                } else if (!line.isEmpty() && (line[0] < 'A' || line[0] > 'Z')) {
                    // The header of a mapping: address perms offset dev inode [path]
                    const QByteArray path = line.simplified().split(' ').mid(5).join(' ');
                    bucket = path.contains("/dev/dri") || path.contains("i915") || path.contains("drm") || path.contains("memfd:") || path.contains("/dev/nvidia") ? &gpuKb
                        : path.startsWith('/') ? &fileKb : &anonymousKb;
                }
            }
        }
        const ewgl::MemoryUsage memory = call.engine.memoryUsage();
        // The CPU time of the process so far, all threads.
        rusage usage{};
        getrusage(RUSAGE_SELF, &usage);
        const double cpuMs = (usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1000.0 + (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1000.0;
        char text[360];
        snprintf(text, sizeof text, "{\"processes\":1,\"rssKb\":%ld,\"pssKb\":%ld,\"cpuMs\":%.0f,\"heapUsed\":%zu,\"heapTotal\":%zu,\"external\":%zu,"
                                    "\"pssGpuKb\":%ld,\"pssFileKb\":%ld,\"pssAnonymousKb\":%ld}", rss, pss, cpuMs, memory.heapUsed, memory.heapTotal,
                 memory.external, gpuKb, fileKb, anonymousKb);
        return call.engine.string(text);
    }));
    // __runner.uptime(): milliseconds since the process started.
    runner.set("uptime", engine.function("uptime", [&processClock](ewgl::CallInfo &call) { return call.engine.number(processClock.nsecsElapsed() / 1e6); }));
    // __runner.overlay(): what is painted over the map, as JSON text.
    runner.set("overlay", engine.function("overlay", [&](ewgl::CallInfo &call) {
        static const char *const corners[] = {"top-left", "top-right", "bottom-left", "bottom-right"};
        const ewgl::MapOverlay &model = overlay.model();
        const auto quoted = [](const std::string &text) {
            QString out = QString::fromStdString(text);
            out.replace(QLatin1Char('\\'), QStringLiteral("\\\\")).replace(QLatin1Char('"'), QStringLiteral("\\\""));
            return QString(QLatin1Char('"') + out + QLatin1Char('"'));
        };
        QStringList items;
        for (const auto &item : model.attribution.items)
            items << QStringLiteral("{\"text\":%1,\"href\":%2,\"strong\":%3}").arg(quoted(item.text), quoted(item.href), item.strong ? "true" : "false");
        const QString json = QStringLiteral("{\"logo\":{\"visible\":%1,\"corner\":\"%2\",\"compact\":%3,\"href\":%4},"
                                            "\"attribution\":{\"visible\":%5,\"corner\":\"%6\",\"compact\":%7,\"open\":%8,\"items\":[%9]}}")
            .arg(model.logo.visible ? "true" : "false", corners[int(model.logo.corner)], model.logo.compact ? "true" : "false", quoted(model.logo.href),
                 model.attribution.visible ? "true" : "false", corners[int(model.attribution.corner)], model.attribution.compact ? "true" : "false",
                 model.attribution.open ? "true" : "false", items.join(QLatin1Char(',')));
        return call.engine.string(json.toStdString());
    }));
    // __runner.overlayHit(x, y): what a click there means: "", "toggle", or "link <url>".
    runner.set("overlayHit", engine.function("overlayHit", [&](ewgl::CallInfo &call) {
        const QSizeF size = window ? QSizeF(window->size()) : QSizeF(host.engine().global().get("innerWidth").toNumber(), host.engine().global().get("innerHeight").toNumber());
        const ewgl::QtMapOverlay::Hit hit = overlay.hitTest(QPointF(call.arg(0).toNumber(), call.arg(1).toNumber()), size);
        if (hit.kind == ewgl::QtMapOverlay::Hit::Kind::Link)
            return call.engine.string("link " + hit.url.toStdString());
        return call.engine.string(hit.kind == ewgl::QtMapOverlay::Hit::Kind::ToggleAttribution ? "toggle" : "");
    }));
    // __runner.opened(): the links followed so far, one per line.
    runner.set("opened", engine.function("opened", [&](ewgl::CallInfo &call) { return call.engine.string(opened.join(QLatin1Char('\n')).toStdString()); }));
    // --arg VALUE, any number of times: __runner.args is their newline-joined list.
    runner.set("args", engine.string(scriptArgs.join(QLatin1Char('\n')).toStdString()));
    // __runner.imports: the address of each module given with --import, by its global name.
    const ewgl::Value imports = engine.object();
    runner.set("imports", imports);
    engine.global().set("__runner", runner);

    for (const QString &name : files) {
        if (name.startsWith(QLatin1Char('\x01'))) {
            // --import NAME=MODULE: the module runs before the next file is read.
            const int equals = int(name.indexOf(QLatin1Char('=')));
            const QString global = equals > 0 ? name.mid(1, equals - 1) : QString(), module = name.mid(equals + 1);
            const QString address = module.contains(QLatin1String("://")) ? module : QUrl::fromLocalFile(QFileInfo(module).absoluteFilePath()).toString();
            const double start = loop.now();
            bool finished = false, failed = false;
            QEventLoop waiting;
            host.importModule(address.toStdString(), [&](std::expected<ewgl::Value, ewgl::JsError> result) {
                finished = true;
                if (!result) {
                    failed = true;
                    fprintf(stderr, "%s: %s\n%s\n", qPrintable(module), result.error().message.c_str(), result.error().stack.c_str());
                } else if (!global.isEmpty()) {
                    imports.set(global.toStdString(), host.engine().string(address.toStdString()));
                    // The default export when there is one, as `import NAME from` gives it.
                    const ewgl::Value byDefault = result->get("default");
                    host.engine().global().set(global.toStdString(), byDefault.isUndefined() ? *result : byDefault);
                }
                waiting.quit();
            });
            if (!finished) {
                QTimer::singleShot(timeout > 0 ? timeout : 60000, &waiting, [&] { waiting.exit(1); });
                if (waiting.exec() != 0) {
                    fprintf(stderr, "ewgl-run: %s did not load in time\n", qPrintable(module));
                    return 124;
                }
            }
            if (failed)
                return 1;
            if (verbose)
                fprintf(stderr, "ewgl-run: %s imported in %.1f ms\n", qPrintable(module), loop.now() - start);
            continue;
        }
        if (name.startsWith(QLatin1Char('\x02'))) {
            // --page ADDRESS: the next file runs after the `load` event of the page.
            const QString page = name.mid(1);
            const bool isAddress = page.contains(QLatin1String("://")) || page.startsWith(QLatin1String("data:"));
            const QString address = isAddress ? page : QUrl::fromLocalFile(QFileInfo(page).absoluteFilePath()).toString(QUrl::FullyEncoded);
            const double start = loop.now();
            bool finished = false, failed = false;
            QEventLoop waiting;
            host.loadPage(address.toStdString(), [&](std::expected<void, ewgl::JsError> result) {
                finished = true;
                if (!result) {
                    failed = true;
                    fprintf(stderr, "%s: %s\n", qPrintable(page), result.error().message.c_str());
                }
                waiting.quit();
            });
            if (!finished) {
                QTimer::singleShot(timeout > 0 ? timeout : 60000, &waiting, [&] { waiting.exit(1); });
                if (waiting.exec() != 0) {
                    fprintf(stderr, "ewgl-run: %s did not load in time\n", qPrintable(page));
                    return 124;
                }
            }
            if (failed)
                return 1;
            if (verbose)
                fprintf(stderr, "ewgl-run: %s loaded in %.1f ms\n", qPrintable(page), loop.now() - start);
            continue;
        }
        QFile file(name);
        if (!file.open(QIODevice::ReadOnly)) {
            fprintf(stderr, "ewgl-run: cannot read %s\n", qPrintable(name));
            return 2;
        }
        const QByteArray source = file.readAll();
        const double start = loop.now();
        const auto result = host.evaluate(std::string_view(source.constData(), size_t(source.size())), name.toStdString());
        if (!result) {
            fprintf(stderr, "%s: %s\n%s\n", qPrintable(name), result.error().message.c_str(), result.error().stack.c_str());
            return 1;
        }
        if (verbose)
            fprintf(stderr, "ewgl-run: %s evaluated in %.1f ms\n", qPrintable(name), loop.now() - start);
    }
    for (const QString &expression : expressions) {
        const QByteArray source = expression.toUtf8();
        const auto result = host.evaluate(std::string_view(source.constData(), size_t(source.size())), "-e");
        if (!result) {
            fprintf(stderr, "-e: %s\n", result.error().message.c_str());
            return 1;
        }
        printf("%s\n", result->toString().c_str());
    }

    // Leave when no timer is pending; a script that waits for something else calls __runner.quit().
    QTimer idle;
    QObject::connect(&idle, &QTimer::timeout, &app, [&] {
        if (loop.pendingCount() == 0)
            QCoreApplication::exit(uncaught ? 1 : 0);
    });
    if (!wait)
        idle.start(5);
    // --timeout 0 waits for ever, for a window someone looks at.
    if (timeout > 0) {
        QTimer::singleShot(timeout, &app, [] {
            fprintf(stderr, "ewgl-run: timed out\n");
            QCoreApplication::exit(124);
        });
    }
    const int code = app.exec();
    if (frames) {
        host.onFrame = nullptr;
        fclose(frames);
    }
    return code ? code : (uncaught ? 1 : 0);
}
