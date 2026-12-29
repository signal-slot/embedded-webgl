#include "capi/ewgl.h"

#include "host.h"
#include "input.h"
#include "platform/native/alsaaudio.h"
#include "platform/native/curlhttpclient.h"
#include "platform/native/eglsurface.h"
#include "platform/native/environment.h"
#include "platform/native/eventloop.h"
#include "platform/native/nativegraphics.h"
#include "platform/native/threadfactory.h"

#include <dlfcn.h>

#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <mutex>
#include <optional>
#include <string>
#include <thread>

namespace {

std::string text(const char *value)
{
    return value ? value : "";
}

// V8's ICU data beside this library (icudtl.dat in the directory of
// libembedded-webgl.so, or of the program when the library is linked into
// it): what a view uses when the application names no file.  Empty when
// there is none.
std::string icuDataBesideLibrary()
{
    Dl_info info;
    if (!dladdr(reinterpret_cast<const void *>(&icuDataBesideLibrary), &info) || !info.dli_fname)
        return {};
    std::error_code ignored;
    const std::filesystem::path library = std::filesystem::canonical(info.dli_fname, ignored);
    if (ignored)
        return {};
    const std::filesystem::path file = library.parent_path() / "icudtl.dat";
    return std::filesystem::is_regular_file(file, ignored) ? file.string() : std::string();
}

// The file: address of a directory of this machine.
std::string directoryUrl(const std::filesystem::path &path)
{
    static const char hex[] = "0123456789ABCDEF";
    std::string url = "file://";
    for (const unsigned char c : std::filesystem::absolute(path).lexically_normal().string()) {
        const bool plain = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strchr("/-._~!$&'()*+,;=:@", c);
        if (plain) {
            url += char(c);
        } else {
            url += '%';
            url += hex[c >> 4];
            url += hex[c & 15];
        }
    }
    if (url.back() != '/')
        url += '/';
    return url;
}

char *copy(const std::string &value)
{
    char *out = static_cast<char *>(malloc(value.size() + 1));
    if (out)
        memcpy(out, value.c_str(), value.size() + 1);
    return out;
}

ewgl::input::TouchPoint point(const ewgl_touch_point &in)
{
    ewgl::input::TouchPoint out;
    out.id = in.id;
    out.x = in.x;
    out.y = in.y;
    out.radiusX = in.radius_x;
    out.radiusY = in.radius_y;
    out.force = in.force;
    return out;
}

} // namespace

struct ewgl_view {
    ewgl_view_options options{};
    ewgl::HostOptions hostOptions;

    // What lives on the view's thread, in the order it is made.
    struct Live {
        Live(ewgl_view &view)
            : http(loop),
              threads([](ewgl::EventLoop &loop) -> std::unique_ptr<ewgl::HttpClient> { return std::make_unique<ewgl::CurlHttpClient>(loop); }),
              surface(loop, ewgl::EglScene{view.options.egl_display, view.options.egl_context}),
              host(ewgl::Platform{loop, &http, &threads, &surface, &graphics, &audio}, view.hostOptions)
        {
        }
        ewgl::NativeEventLoop loop;
        ewgl::CurlHttpClient http; // the window's; each worker has its own
        ewgl::NativeGraphics graphics; // Canvas 2D and images, for the page and its workers
        ewgl::NativeThreadFactory threads;
        ewgl::EglSurface surface;
        ewgl::AlsaAudioOutput audio; // where an AudioContext of the page plays
        ewgl::Host host;
        ewgl::Value deliver; // (json): dispatches the message event
        ewgl::Value load;    // (address, global name or null, done): imports a module
        int loading = 0;     // modules being imported and pages being loaded; scripts wait for them
        std::vector<std::function<void()>> waiting; // what runs when they are loaded
    };

    std::thread thread;
    std::mutex mutex;
    std::condition_variable changed;
    // Set by the view's thread under the mutex, once; read by the others after that.
    bool started = false;
    std::string startError;
    Live *live = nullptr;

    void run();
    bool begin(Live &live);
    void fail(const std::string &message, const std::string &stack = {}) const
    {
        if (options.on_error)
            options.on_error(options.user_data, message.c_str(), stack.c_str());
        else
            fprintf(stderr, "ewgl: %s\n%s%s", message.c_str(), stack.c_str(), stack.empty() ? "" : "\n");
    }
    // Runs `task` on the view's thread, in the order of the calls.
    void post(std::function<void(Live &)> task)
    {
        live->loop.postFromAnyThread([this, task = std::move(task)] { task(*live); });
    }
    // The same, but after the modules that are being imported: a script may use them.
    void postInOrder(std::function<void(Live &)> task)
    {
        post([task = std::move(task)](Live &live) {
            if (live.loading)
                live.waiting.push_back([&live, task] { task(live); });
            else
                task(live);
        });
    }
    static void loaded(Live &live)
    {
        --live.loading;
        while (!live.loading && !live.waiting.empty()) {
            const auto next = std::move(live.waiting.front());
            live.waiting.erase(live.waiting.begin());
            next(); // may begin another import
        }
    }
};

void ewgl_view::run()
{
    std::optional<Live> made;
    std::string error;
    {
        made.emplace(*this);
        if (!begin(*made)) {
            error = startError.empty() ? "cannot prepare the page" : startError;
            made.reset();
        }
    }
    {
        std::lock_guard lock(mutex);
        started = true;
        startError = error;
        live = made ? &*made : nullptr;
    }
    changed.notify_all();
    if (!made)
        return;
    made->loop.run();
    // Tasks that are still queued are dropped with the loop.
    made.reset();
}

bool ewgl_view::begin(Live &live)
{
    // Fails now and with a reason, not when the page asks for WebGL.
    if (!live.surface.createGlContext()) {
        startError = "no OpenGL ES 3 context: " + live.surface.error();
        return false;
    }
    live.surface.destroyGlContext();
    live.surface.onUpdate = [this] {
        if (options.on_update)
            options.on_update(options.user_data);
    };

    ewgl::Host &host = live.host;
    host.onConsole = [this](ewgl::LogLevel level, const std::string &line) {
        if (options.on_console)
            options.on_console(options.user_data, int(level), line.c_str());
        else
            fprintf(stderr, "[%s] %s\n", level >= ewgl::LogLevel::Error ? "error" : level >= ewgl::LogLevel::Warn ? "warn" : "log", line.c_str());
    };
    host.onUncaught = [this](const ewgl::JsError &error) { fail(error.message, error.stack); };
    host.onPointerLock = [this](bool locked) {
        if (options.on_pointer_lock)
            options.on_pointer_lock(options.user_data, locked);
    };

    ewgl::Engine &engine = host.engine();
    const ewgl::Value post = engine.function("postMessage", [this](ewgl::CallInfo &call) {
        if (options.on_message)
            options.on_message(options.user_data, call.arg(0).toString().c_str());
        return ewgl::Value();
    });
    // embedder.postMessage(value) for the page; the functions the view calls.
    static const char prepare[] = "(function (post) {\n"
                                  "    const {JSON, MessageEvent} = globalThis;\n"
                                  "    const dispatch = globalThis.dispatchEvent.bind(globalThis);\n"
                                  "    Object.defineProperty(globalThis, 'embedder', {configurable: true, writable: true, value: Object.freeze({\n"
                                  "        postMessage(value) { post(JSON.stringify(value === undefined ? null : value)); },\n"
                                  "    })});\n"
                                  "    return {\n"
                                  "        deliver(json) { dispatch(new MessageEvent('message', {data: JSON.parse(json)})); },\n"
                                  "        load(address, name, done) {\n"
                                  "            import(address).then((module) => {\n"
                                  "                if (name !== null) globalThis[name] = module;\n"
                                  "                done(null, '');\n"
                                  "            }, (error) => done(String(error), String((error && error.stack) || '')));\n"
                                  "        },\n"
                                  "    };\n"
                                  "})";
    // import() in a script is relative to the script; a plain name puts this one at base_url.
    const auto install = host.evaluate(prepare, "embedder");
    if (!install)
        return false;
    const ewgl::Value arguments[] = {post};
    const auto functions = install->call({}, arguments);
    if (!functions)
        return false;
    live.deliver = functions->get("deliver");
    live.load = functions->get("load");
    return true;
}

extern "C" {

ewgl_view *ewgl_view_create(const ewgl_view_options *options, char **error)
{
    if (error)
        *error = nullptr;
    if (options && options->struct_size > sizeof(ewgl_view_options)) {
        // Not ignored: a field this library does not know may be what the
        // caller depends on (the scene's context was added that way).
        if (error)
            *error = copy("this embedded-webgl library is older than the header the application was built with");
        return nullptr;
    }
    auto *view = new ewgl_view;
    if (options) // fields an older caller does not know stay zero
        memcpy(&view->options, options, options->struct_size);
    if (view->options.egl_use_current) {
        const ewgl::EglScene scene = ewgl::EglScene::current();
        if (!scene.context) {
            if (error)
                *error = copy("no EGL context is current on this thread: the scene does not render with OpenGL ES on EGL");
            delete view;
            return nullptr;
        }
        view->options.egl_display = scene.display;
        view->options.egl_context = scene.context;
    }
    const ewgl_view_options &o = view->options;

    ewgl::HostOptions &host = view->hostOptions;
    host.kind = ewgl::HostOptions::Kind::Window;
    host.audioOutput = !o.audio_disabled;
    host.engine.icuDataFile = o.icu_data_file ? std::string(o.icu_data_file) : icuDataBesideLibrary();
    if (const char *flags = getenv("EWGL_V8_FLAGS"))
        host.engine.flags = flags;
    // For measurements: a directory that gets a V8 CPU profile of the page
    // and of each worker when the view is destroyed (docs/quick.md).
    if (const char *directory = getenv("EWGL_PROFILE_DIR"))
        host.profileDirectory = directory;
    if (const char *seconds = getenv("EWGL_PROFILE_AFTER"))
        host.profileAfterSeconds = atof(seconds);
    ewgl::Environment &environment = host.environment;
    ewgl::nativeSystemEnvironment(environment);
    if (o.url)
        environment.url = o.url;
    std::error_code ignored;
    environment.scriptBase = o.base_url ? std::string(o.base_url) : directoryUrl(std::filesystem::current_path(ignored));
    if (o.import_map) {
        environment.importMap = o.import_map;
        environment.importMapBase = environment.scriptBase;
    }
    if (o.width > 0 && o.height > 0) {
        environment.width = environment.screenWidth = o.width;
        environment.height = environment.screenHeight = o.height;
    }
    if (o.device_pixel_ratio > 0)
        environment.devicePixelRatio = o.device_pixel_ratio;

    view->thread = std::thread([view] { view->run(); });
    std::unique_lock lock(view->mutex);
    view->changed.wait(lock, [view] { return view->started; });
    if (view->live)
        return view;
    lock.unlock();
    view->thread.join();
    if (error)
        *error = copy(view->startError);
    delete view;
    return nullptr;
}

void ewgl_view_destroy(ewgl_view *view)
{
    if (!view)
        return;
    view->live->loop.quit();
    view->thread.join();
    delete view;
}

void ewgl_free(void *memory)
{
    free(memory);
}

void ewgl_view_run_script(ewgl_view *view, const char *source, const char *name)
{
    view->postInOrder([view, source = text(source), name = text(name)](ewgl_view::Live &live) {
        const auto result = live.host.evaluate(source, name.empty() ? "script" : name);
        if (!result)
            view->fail(result.error().message, result.error().stack);
    });
}

void ewgl_view_import_module(ewgl_view *view, const char *address, const char *global_name)
{
    view->postInOrder([view, address = text(address), global = global_name ? std::optional(std::string(global_name)) : std::nullopt](ewgl_view::Live &live) {
        ++live.loading;
        ewgl::Engine &engine = live.host.engine();
        const ewgl::Value done = engine.function("done", [view, &live, address](ewgl::CallInfo &call) {
            if (!call.arg(0).isNull())
                view->fail(address + ": " + call.arg(0).toString(), call.arg(1).toString());
            ewgl_view::loaded(live);
            return ewgl::Value();
        });
        live.host.runTask([&] {
            const ewgl::Value arguments[] = {engine.string(address), global ? engine.string(*global) : engine.null(), done};
            if (const auto result = live.load.call({}, arguments); !result) {
                view->fail(address + ": " + result.error().message, result.error().stack);
                ewgl_view::loaded(live);
            }
        });
    });
}

void ewgl_view_load_page(ewgl_view *view, const char *address)
{
    view->postInOrder([view, address = text(address)](ewgl_view::Live &live) {
        ++live.loading;
        live.host.loadPage(address, [view, &live, address](std::expected<void, ewgl::JsError> result) {
            if (!result)
                view->fail(result.error().message, result.error().stack);
            ewgl_view::loaded(live);
        });
    });
}

void ewgl_view_post_message(ewgl_view *view, const char *json)
{
    view->postInOrder([view, json = text(json)](ewgl_view::Live &live) {
        live.host.runTask([&] {
            const ewgl::Value arguments[] = {live.host.engine().string(json)};
            const auto result = live.deliver.call({}, arguments);
            if (!result)
                view->fail(result.error().message, result.error().stack);
        });
    });
}

int ewgl_view_take_frame(ewgl_view *view, ewgl_frame *frame)
{
    const ewgl::EglSurface::Frame taken = view->live->surface.take();
    if (frame)
        *frame = {taken.texture, taken.width, taken.height};
    return taken.texture != 0;
}

void ewgl_view_scene_rendered(ewgl_view *view)
{
    view->live->surface.sceneRendered();
}

uint8_t *ewgl_view_grab(ewgl_view *view, int *width, int *height)
{
    // The surface's functions other than take() belong to the view's thread.
    ewgl::EglSurface::Image image;
    std::mutex mutex;
    std::condition_variable done;
    bool finished = false;
    view->post([&](ewgl_view::Live &live) {
        image = live.surface.grab();
        std::lock_guard lock(mutex);
        finished = true;
        done.notify_all();
    });
    {
        std::unique_lock lock(mutex);
        done.wait(lock, [&] { return finished; });
    }
    if (width)
        *width = image.width;
    if (height)
        *height = image.height;
    if (image.pixels.empty())
        return nullptr;
    auto *pixels = static_cast<uint8_t *>(malloc(image.pixels.size()));
    if (pixels)
        memcpy(pixels, image.pixels.data(), image.pixels.size());
    return pixels;
}

void ewgl_view_mouse(ewgl_view *view, int type, double x, double y, int button, unsigned buttons, unsigned modifiers, int click_count)
{
    ewgl::input::Mouse event;
    event.type = type == EWGL_MOUSE_DOWN ? ewgl::input::Mouse::Type::Down : type == EWGL_MOUSE_UP ? ewgl::input::Mouse::Type::Up
        : type == EWGL_MOUSE_LEAVE ? ewgl::input::Mouse::Type::Leave : ewgl::input::Mouse::Type::Move;
    event.x = x;
    event.y = y;
    event.button = button;
    event.buttons = buttons;
    event.modifiers = modifiers;
    event.clickCount = click_count > 0 ? click_count : 1;
    view->post([event](ewgl_view::Live &live) { ewgl::input::mouse(live.host, event); });
}

void ewgl_view_mouse_motion(ewgl_view *view, double delta_x, double delta_y, unsigned buttons, unsigned modifiers)
{
    ewgl::input::Mouse event;
    event.type = ewgl::input::Mouse::Type::Move;
    event.relative = true;
    event.movementX = delta_x;
    event.movementY = delta_y;
    event.buttons = buttons;
    event.modifiers = modifiers;
    view->post([event](ewgl_view::Live &live) { ewgl::input::mouse(live.host, event); });
}

void ewgl_view_pointer_lock_lost(ewgl_view *view)
{
    view->post([](ewgl_view::Live &live) { ewgl::input::pointerLockLost(live.host); });
}

void ewgl_view_wheel(ewgl_view *view, double x, double y, double delta_x, double delta_y, unsigned buttons, unsigned modifiers)
{
    ewgl::input::Wheel event;
    event.x = x;
    event.y = y;
    event.deltaX = delta_x;
    event.deltaY = delta_y;
    event.buttons = buttons;
    event.modifiers = modifiers;
    view->post([event](ewgl_view::Live &live) { ewgl::input::wheel(live.host, event); });
}

void ewgl_view_key(ewgl_view *view, int down, const char *key, const char *code, int key_code, int location, int repeat, unsigned modifiers)
{
    ewgl::input::Key event;
    event.down = down != 0;
    event.key = text(key);
    event.code = text(code);
    event.keyCode = key_code;
    event.location = location;
    event.repeat = repeat != 0;
    event.modifiers = modifiers;
    view->post([event](ewgl_view::Live &live) { ewgl::input::key(live.host, event); });
}

void ewgl_view_touch(ewgl_view *view, int type, const ewgl_touch_point *changed, size_t changed_count, const ewgl_touch_point *active,
                     size_t active_count, unsigned modifiers)
{
    ewgl::input::Touch event;
    event.type = type == EWGL_TOUCH_START ? ewgl::input::Touch::Type::Start : type == EWGL_TOUCH_END ? ewgl::input::Touch::Type::End
        : type == EWGL_TOUCH_CANCEL ? ewgl::input::Touch::Type::Cancel : ewgl::input::Touch::Type::Move;
    for (size_t i = 0; changed && i < changed_count; ++i)
        event.changed.push_back(point(changed[i]));
    for (size_t i = 0; active && i < active_count; ++i)
        event.active.push_back(point(active[i]));
    event.modifiers = modifiers;
    view->post([event](ewgl_view::Live &live) { ewgl::input::touch(live.host, event); });
}

void ewgl_view_resize(ewgl_view *view, double width, double height, double device_pixel_ratio)
{
    view->post([=](ewgl_view::Live &live) {
        ewgl::input::resize(live.host, width, height, device_pixel_ratio > 0 ? device_pixel_ratio : 1);
    });
}

void ewgl_view_set_focus(ewgl_view *view, int focused)
{
    view->post([focused](ewgl_view::Live &live) { ewgl::input::setFocus(live.host, focused != 0); });
}

void ewgl_view_set_visible(ewgl_view *view, int visible)
{
    view->live->surface.setSceneVisible(visible != 0);
    view->post([visible](ewgl_view::Live &live) { ewgl::input::setVisible(live.host, visible != 0); });
}

} // extern "C"
