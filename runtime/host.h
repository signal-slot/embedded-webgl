// One JavaScript realm with its Web APIs: the main thread of a map, or one
// worker.  A Host belongs to the thread of its EventLoop.

#pragma once

#include "engine/engine.h"
#include "platform/platform.h"

#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace ewgl {

enum class LogLevel { Debug, Log, Info, Warn, Error };

// What the page would learn from the browser.  The embedder supplies real
// values: Mapbox GL JS reports some of them to Mapbox, and they must not be
// made up (docs/research/licenses.md, 3.3).
struct Environment {
    std::string url = "http://localhost/";     // the page's address; requests carry it as the referrer
    std::string userAgent = "embedded-webgl";
    std::vector<std::string> languages = {"en-US"};
    std::string platform = "Linux";
    int hardwareConcurrency = 1;
    double width = 800, height = 600;          // the surface, in CSS pixels
    double devicePixelRatio = 1;
    double screenWidth = 800, screenHeight = 600;
    double frameInterval = 16;                 // milliseconds between animation frames, until a surface drives them

    // What the names of the scripts given to Host::evaluate are relative to,
    // when they are paths of files and not addresses: a file: address of a
    // directory, with the slash at its end.  import() in such a script finds
    // modules relative to the script.  Empty: relative to `url`.
    std::string scriptBase;
    // The import map of the page, as JSON: what a page has in
    // <script type="importmap"> (https://html.spec.whatwg.org/#import-maps).
    // It gives addresses to module specifiers that are bare names, such as
    // "three".  Relative addresses in it are relative to `importMapBase`, an
    // address; when that is empty, to `scriptBase`, or else to `url`.
    // Workers have no import map, as in a browser.
    std::string importMap, importMapBase;
    // For a worker: the name and the script URL it was created with.  `url`
    // stays the address of the page that owns the worker.
    std::string workerName, workerScriptUrl;
};

// The blob: URLs that URL.createObjectURL made, with the bytes of their
// blobs.  A window and its workers share one: an address one of them made
// can be read in all of them, as in a browser.
class ObjectUrls {
public:
    struct Entry {
        std::shared_ptr<const std::vector<uint8_t>> bytes;
        std::string type;
        const void *owner = nullptr; // the Host that made it
    };
    void add(const std::string &url, Entry entry);
    void remove(const std::string &url);
    std::optional<Entry> find(const std::string &url) const;
    // Removes what `owner` made: a worker's addresses end with the worker.
    void forget(const void *owner);

private:
    mutable std::mutex m_mutex;
    std::unordered_map<std::string, Entry> m_entries;
};

struct HostOptions {
    // A window has a document; a worker does not.
    enum class Kind { Window, Worker };
    Kind kind = Kind::Window;
    EngineOptions engine;
    Environment environment;

    // When set, every Host (the window and each of its workers) samples its
    // thread from start to end and writes <directory>/<name>.cpuprofile when it
    // is destroyed.  The directory must exist.
    std::string profileDirectory;
    // With profileDirectory: the sampling begins this many seconds after the
    // Host was made, not at once (a profile of the frames of a page, without
    // its load, which the sampling slows and which needs more memory with it).
    double profileAfterSeconds = 0;

    // Counts the WebGL calls of the page and the time they take, binding and
    // driver together (Host::webgl).  Reading the clock twice per call adds
    // some tens of nanoseconds to each, so the time is an upper bound.
    bool measureWebGL = false;

    // Shared by a window and its workers.  A window makes its own when this is null.
    std::shared_ptr<ObjectUrls> objectUrls;

    // Web Audio.  False: no AudioContext is heard.  Each plays into a sink
    // without a device, and its time runs as with one (platform/audio.h).
    bool audioOutput = true;
    // More than 0: the first so many seconds of what each AudioContext
    // plays are kept for Host::audioCapture.  For tests.
    double audioCaptureSeconds = 0;
};

class Host {
public:
    Host(const Platform &platform, const HostOptions &options);
    ~Host();

    Engine &engine() { return *m_engine; }
    EventLoop &loop() { return m_platform.loop; }
    const Platform &platform() const { return m_platform; }

    // Evaluates a classic script as one task: microtasks run before this returns.
    std::expected<Value, JsError> evaluate(std::string_view source, std::string_view name);

    // Loads the ES module at `address` (http:, https: or file:) with all it
    // imports and runs it.  `done` gets its namespace object, or the error,
    // in a later task.  import() in a script does the same for the script.
    void importModule(std::string_view address, std::function<void(std::expected<Value, JsError>)> done);

    // Loads the HTML document at `address` (http:, https:, file: or data:)
    // into the window, as a browser does when it navigates to it: the
    // document becomes the window's document, `location` its address, and
    // its scripts run in the order of the HTML standard
    // (js/43-page.js; docs/compatibility.md says what is left out).  `done`
    // runs in a later task: after the `load` event of the window, or with the
    // reason why the document could not be read.  The error of a script does
    // not fail the load; it is reported as uncaught.  A Host loads one page:
    // another page needs another Host, as it needs another window in a browser.
    void loadPage(std::string_view address, std::function<void(std::expected<void, JsError>)> done);

    // Runs host code as one task and then the microtask queue.  Everything
    // that calls into JavaScript from the event loop goes through here.
    void runTask(const std::function<void()> &task);

    // Calls a JavaScript function from a task; an exception is reported as uncaught.
    void callback(const Value &function, const Value &thisValue = {}, std::span<const Value> args = {});

    // Reports an exception that no JavaScript code caught.  When the error
    // carries the exception, the global scope gets its `error` event first,
    // and a listener may cancel the report.
    void reportUncaught(const JsError &error);

    // A line of the runtime's own log: what happened at which stage.
    // Categories: "startup", "worker", "module", "webgl", "net", "frame", "audio".  Null (the
    // default) turns the log off.  Lines of a worker arrive on the thread of
    // the window that owns it.
    std::function<void(std::string_view category, const std::string &message)> onLog;
    void log(std::string_view category, const std::string &message) const
    {
        if (onLog)
            onLog(category, message);
    }

    // Called after every animation frame with the time it began (the clock of
    // the event loop) and the milliseconds spent in the page's callbacks
    // (script and WebGL calls) and in showing the frame.
    std::function<void(double start, double scriptMs, double presentMs)> onFrame;

    // With HostOptions::measureWebGL: the WebGL calls since the animation
    // frame began, and the nanoseconds spent in them.  Reset at every frame.
    struct WebGLCalls {
        uint64_t count = 0, nanoseconds = 0;
    } webgl;

    // The programs the page linked that the OpenGL ES context refused, each
    // counted when the page first asks for its LINK_STATUS or draws with it.
    // A page goes on without such a program (a map without its lines), so an
    // application that checks a run looks here.
    unsigned webglProgramsNotLinked = 0;

    // How long the construction took, in milliseconds: the engine, and the Web APIs.
    // Writes the memory of the engine to the log, now and then every
    // `intervalMs` milliseconds (not again when that is 0).
    void logMemory(const char *when, double intervalMs = 0);
    // What else holds memory for this host, each in a few words for that log.
    std::vector<std::function<std::string()>> memoryReports;

    double engineStartMs = 0, webApiStartMs = 0;
    // Of the Web APIs: the scripts of the runtime that took longest to evaluate, "name ms, ...".
    std::string webApiScripts;

    // What an AudioContext of the page has played so far, frame after frame
    // with the channels side by side (HostOptions::audioCaptureSeconds).
    struct AudioCapture {
        double sampleRate = 0;
        int channels = 0;
        std::vector<float> samples;
    };
    // One entry for each AudioContext that exists, in the order they were made.
    std::function<std::vector<AudioCapture>()> audioCapture;

    // The logo and attribution the map asks to be shown changed (overlay.h).
    std::function<void(const struct MapOverlay &)> onOverlayChanged;

    // Where console output goes.  Defaults to stderr.
    std::function<void(LogLevel, const std::string &)> onConsole;

    // Called for uncaught exceptions and unhandled rejections.  Defaults to
    // printing through onConsole at Error level.
    std::function<void(const JsError &)> onUncaught;
    // The page locked the pointer (Element.requestPointerLock), or the lock
    // ended.  While it is locked the embedder hides the pointer, keeps it on
    // its surface if it can, and sends the motion of the mouse as
    // input::Mouse with `relative` set.  The lock is granted before this is
    // called: an embedder that cannot do any of this does nothing, and the
    // page still gets movementX/movementY from the positions it is sent.
    // Called on the thread of the Host, from inside a task.
    std::function<void(bool locked)> onPointerLock;

    // Runs `cleanup` when the Host is destroyed, before its engine goes away.
    // Cleanups run in reverse order of registration.
    void addCleanup(std::function<void()> cleanup) { m_cleanups.push_back(std::move(cleanup)); }

    // Run after the animation frame callbacks of a frame and their
    // microtasks: the moment at which what was drawn is shown.
    std::vector<std::function<void()>> frameEndHooks;

    // The object the runtime's own scripts share.  Not reachable from page scripts.
    const Value &internal() const { return m_internal; }
    const HostOptions &options() const { return m_options; }

private:
    Platform m_platform;
    HostOptions m_options;
    std::unique_ptr<Engine> m_engine;
    Value m_internal;
    std::vector<std::function<void()>> m_cleanups;
};

// Each function defines one group of globals on the host's global object.
void installGlobalScope(Host &host);
void installConsole(Host &host);
void installTimers(Host &host);
void installPerformance(Host &host);
void installTextDecoder(Host &host);
void installFetch(Host &host);
void installMessaging(Host &host);
// The blob: URLs of URL.createObjectURL (HostOptions::objectUrls).
void installObjectUrls(Host &host);
// ES modules: what the loader written in JavaScript needs of the engine.
void installModules(Host &host);
void installWorkers(Host &host);
// Loading a page from its HTML document (Host::loadPage); windows only.
void installPage(Host &host);
// What the input of a window asks of the embedder (Host::onPointerLock); windows only.
void installInput(Host &host);
// Animation frames driven by the surface; without a surface they come from a timer.
void installFrames(Host &host);
// WebGL 2; only with a surface.
void installWebGL(Host &host);
// WebGPU (runtime/webgpu); windows only.  A surface is needed only to show frames.
void installWebGPU(Host &host);
// Web Audio (runtime/webaudio); windows only.  Without Platform::audio no context is heard.
void installWebAudio(Host &host);
// The model of the logo and attribution for the embedder (overlay.h); windows only.
void installOverlay(Host &host);
// The Web APIs written in JavaScript: events, URL, and for a window the DOM.
void installScripts(Host &host);

// Evaluates JavaScript that is part of the runtime itself and calls the
// function it yields with `native` and the host's internal object.  Aborts when the source is broken.
void runInternal(Host &host, std::string_view name, std::string_view source, const Value &native);

} // namespace ewgl
