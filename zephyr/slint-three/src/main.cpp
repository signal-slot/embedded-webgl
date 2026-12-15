// slint-three: a three.js page as one part of a Slint window, on the screen of
// a board.  The unmodified WebGLRenderer draws the page (../three-gl/src/
// scene.js) into a texture, and Slint (../rust/src/lib.rs, ../ui/app.slint)
// draws the window with that texture in its WebGLView.
//
// Everything runs on the main thread, for YakoGL takes the calls of one thread
// only.  A frame is: the page's animation frame, the Slint window with the
// page's newest frame, the swap.  The page and Slint each have a context
// (EglSceneSurface).

#include "../../board-screen.h"
#include "host.h"
#include "input.h"
#include "platform/native/eglscenesurface.h"
#include "platform/native/eventloop.h"
#include "platform/native/localdata.h"
#include "platform/native/offlinehttpclient.h"
#include "platform/native/threadfactory.h"

#include <zephyr/kernel.h>
#include <zephyr/sys/mem_stats.h>

#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <string>
#include <string_view>
#include <utility>

extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);

#define EMBEDDED(name) \
    extern "C" const char name[]; \
    extern "C" const uint64_t name##_size;
EMBEDDED(ewgl_scene)
EMBEDDED(ewgl_three_pack)

// ../rust/src/lib.rs
struct Ui;
struct UiFrame {
    double time;
    uint32_t texture, textureWidth, textureHeight;
    float framesPerSecond, pageMs, uiMs;
};
using GetProcAddress = const void *(*)(const char *);
extern "C" Ui *ui_open(GetProcAddress get, uint32_t width, uint32_t height);
extern "C" int ui_render(Ui *ui, const UiFrame *frame);
extern "C" void ui_view_size(Ui *ui, float *width, float *height);

namespace {

constexpr uint32_t windowWidth = CONFIG_SLINT_THREE_WINDOW_WIDTH;
constexpr uint32_t windowHeight = CONFIG_SLINT_THREE_WINDOW_HEIGHT;
constexpr double frameInterval = 1000.0 / 60;

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// Where the time of a frame goes, in ms.
struct Times {
    double page = 0;    // the page's animation frame, with the change to its context
    double toScene = 0; // the change to Slint's context
    double ui = 0;      // Slint
    double swap = 0;    // the swap and board_show()
    double toPage = 0;  // the change to the page's context
    unsigned frames = 0;

    void print(const char *what) const
    {
        const double n = std::max(frames, 1u);
        std::printf("slint-three: %s: page %.1f ms, to Slint's context %.1f, Slint %.1f, swap %.1f, to the page's context %.1f\n",
                    what, page / n, toScene / n, ui / n, swap / n, toPage / n);
    }
    void add(const Times &other)
    {
        page += other.page;
        toScene += other.toScene;
        ui += other.ui;
        swap += other.swap;
        toPage += other.toPage;
        frames += other.frames;
    }
};

int run()
{
    using namespace ewgl;

    BoardScreen screen;
    if (const std::string problem = screen.open("slint-three", windowWidth, windowHeight, CONFIG_SLINT_THREE_WINDOW_BUFFERS); !problem.empty()) {
        std::printf("slint-three: %s\n", problem.c_str());
        return -EIO;
    }
    std::printf("slint-three: a window of %ux%u, %zu buffer(s)\n", unsigned(windowWidth), unsigned(windowHeight), screen.partCount);

    // Slint's context, and its window.
    const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
    const EGLContext uiContext = eglCreateContext(screen.display, screen.config, EGL_NO_CONTEXT, version);
    if (!uiContext || !eglMakeCurrent(screen.display, screen.surfaces[0], screen.surfaces[0], uiContext)) {
        std::printf("slint-three: %s\n", BoardScreen::eglFailure("making Slint's context").c_str());
        return -EIO;
    }
    double start = now();
    Ui *const ui = ui_open([](const char *name) { return reinterpret_cast<const void *>(eglGetProcAddress(name)); }, windowWidth, windowHeight);
    if (!ui)
        return -EIO;

    LocalData files;
    if (const std::string problem = files.open(reinterpret_cast<const uint8_t *>(ewgl_three_pack), ewgl_three_pack_size); !problem.empty()) {
        std::printf("slint-three: the block of three.js: %s\n", problem.c_str());
        return -EINVAL;
    }
    LocalData::installed() = &files;

    NativeEventLoop loop;
    OfflineHttpClient offline(loop); // there is no network
    LocalDataHttpClient http(loop, offline);
    NativeThreadFactory threads(nullptr); // workers have no HTTP
    EglSceneSurface surface({screen.display, screen.config, uiContext});

    // Draws the window and shows it.  With three buffers the swap returns
    // while the GPU still draws the window, and the one before is shown: Slint
    // draws a frame each time here, so every window has a next one.
    size_t part = 0, waiting = screen.partCount;
    unsigned shown = 0;
    int problem = 0;
    Times second, total;
    UiFrame uiFrame = {};
    const auto drawWindow = [&] {
        double t = now();
        const auto lap = [&t] {
            const double before = std::exchange(t, now());
            return t - before;
        };
        const EglSceneSurface::Frame page = surface.enterScene(screen.surfaces[part]);
        second.toScene += lap();
        uiFrame.time = t - start;
        uiFrame.texture = page.texture;
        uiFrame.textureWidth = uint32_t(page.width);
        uiFrame.textureHeight = uint32_t(page.height);
        if (ui_render(ui, &uiFrame))
            problem = -EIO;
        second.ui += lap();
        if (!eglSwapBuffers(screen.display, screen.surfaces[part])) {
            std::printf("slint-three: %s\n", BoardScreen::eglFailure("eglSwapBuffers").c_str());
            problem = -EIO;
        }
        if (!screen.pipelined())
            screen.show(part);
        else if (const size_t complete = std::exchange(waiting, part); complete < screen.partCount)
            screen.show(complete);
        part = (part + 1) % screen.partCount;
        ++shown;
        second.swap += lap();
        surface.leaveScene();
        surface.activate();
        second.toPage += lap();
    };

    // The first window has no page yet, and gives the size of the WebGLView.
    drawWindow();
    float viewWidth = 0, viewHeight = 0;
    ui_view_size(ui, &viewWidth, &viewHeight);
    std::printf("slint-three: the Slint window (%.0f ms), the page in it %.0fx%.0f\n", now() - start, double(viewWidth), double(viewHeight));
    if (problem || viewWidth < 1 || viewHeight < 1)
        return -EIO;
    board_watchdog_feed();

    HostOptions options;
    // Threads have 1 MB of stack (prj.conf); V8 must stop well before.
    options.engine.flags = "--stack-size=768";
    options.environment.width = int(viewWidth);
    options.environment.height = int(viewHeight);
    options.environment.screenWidth = int(windowWidth);
    options.environment.screenHeight = int(windowHeight);
    options.environment.platform = "Zephyr";
    Host host(Platform{loop, &http, &threads, &surface}, options);
    host.onConsole = [](LogLevel, const std::string &text) { std::printf("slint-three: %s\n", text.c_str()); };
    int uncaught = 0;
    host.onUncaught = [&](const JsError &error) {
        std::printf("slint-three: uncaught: %s\n%s\n", error.message.c_str(), error.stack.c_str());
        ++uncaught;
    };

    host.importModule(std::string(LocalData::urlPrefix) + "three.module.js", [&](std::expected<Value, JsError> module) {
        if (!module) {
            std::printf("slint-three: three.module.js: %s\n%s\n", module.error().message.c_str(), module.error().stack.c_str());
            problem = -ENOEXEC;
            return;
        }
        host.engine().global().set("THREE", *module);
        if (const auto evaluated = host.evaluate(std::string_view(ewgl_scene, size_t(ewgl_scene_size)), "scene.js"); !evaluated) {
            std::printf("slint-three: scene.js: %s\n%s\n", evaluated.error().message.c_str(), evaluated.error().stack.c_str());
            problem = -ENOEXEC;
        }
    });

    // Slint's own parts move all the time, so the window is drawn at the
    // screen's rate whether the page has a new frame or not.
    double secondBegan = now();
    std::function<void()> frame = [&] {
        const double began = now();
        surface.runPageFrame();
        second.page += now() - began;
        drawWindow();
        ++second.frames;
        board_watchdog_feed();

        if (float width = 0, height = 0; ui_view_size(ui, &width, &height), width != viewWidth || height != viewHeight) {
            viewWidth = width;
            viewHeight = height;
            input::resize(host, double(width), double(height), 1);
        }
        if (const double elapsed = now() - secondBegan; elapsed >= 1000) {
            uiFrame.framesPerSecond = float(second.frames * 1000 / elapsed);
            uiFrame.pageMs = float(second.page / second.frames);
            uiFrame.uiMs = float(second.ui / second.frames);
            std::printf("slint-three: %.1f windows per second\n", double(uiFrame.framesPerSecond));
            second.print("a frame");
            total.add(second);
            second = {};
            secondBegan = now();
        }
        if (problem)
            loop.quit();
        else
            loop.postFromAnyThread(frame, std::max(0.0, frameInterval - (now() - began)));
    };
    loop.postFromAnyThread(frame);

#ifndef CONFIG_SLINT_THREE_RUN_FOREVER
    loop.postDelayed(CONFIG_YAKOGL_BOARD_ANIMATE_S * 1000.0, [&] { loop.quit(); });
#endif
    loop.run();

    std::printf("slint-three: %u windows shown, %u frames of the page, %d uncaught errors\n", shown, surface.frames(), uncaught);
    total.print("over the run, a frame");
    if (sys_memory_stats stats{}; malloc_runtime_stats_get(&stats) == 0)
        std::printf("slint-three: malloc %zu MB in use, at most %zu MB\n", stats.allocated_bytes >> 20, stats.max_allocated_bytes >> 20);
    if (problem == 0 && (surface.frames() == 0 || uncaught))
        problem = -EIO;
    return problem;
}

} // namespace

int main()
{
    std::printf("slint-three: Slint and three.js through YakoGL\n");
    board_finish("slint-three", run());
}
