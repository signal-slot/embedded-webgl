// slint-three: a web page as one part of a Slint window, on the screen of a
// board.  The page uses an unmodified library, three.js by default (the scene
// of ../three-gl/src/scene.js) or Mapbox GL JS (src/map.js), chosen with
// SLINT_THREE_LIBRARY (../page-pack.cmake).  It draws into a texture, and
// Slint (../rust/src/lib.rs, ../ui/app.slint) draws the window with that
// texture in its WebGLView.
//
// YakoGL takes the calls of one thread only.  The page (V8) runs on the main
// thread and writes its OpenGL ES calls for the GL thread of EglSurface,
// which runs them on another core; the GL thread also draws the Slint window,
// with the page's newest frame, at the screen's rate.  The page and Slint each
// have a context; the page's frames are textures of both.

#include "../../board-screen.h"
#include "../../fonts.h"
#include "../../v8/page-pool.h"
#include "engine/engine.h"
#include "host.h"
#include "input.h"
#include "platform/native/eglsurface.h"
#include "platform/native/eventloop.h"
#include "platform/native/localdata.h"
#include "platform/native/graphics/ewgl_graphics.h"
#include "platform/native/nativegraphics.h"
#include "platform/native/threadfactory.h"
#include "webgl/glqueue.h"

#include <GLES3/gl3.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/mem_stats.h>
#include <zephyr/sys/sys_heap.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <cstdint>
#include <cstdio>
#include <functional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);
// YakoGL's own report (include/gles_shaderc.h, from YakoGL f1e38f5142 on; weak,
// so that an older YakoGL links too): for row 0, 1, ... until it returns
// null, the name of a static table, the most of it that was in use at once,
// and its length.
extern "C" const char *yakogl_high_water(unsigned int row, size_t *peak, size_t *capacity) __attribute__((weak));
// YakoGL's own blocks in malloc (weak, YakoGL 8ac7937ba1 on): the bytes held
// now and the most held at once.  Either pointer may be null.
extern "C" void yakogl_heap_stats(size_t *in_use, size_t *peak) __attribute__((weak));
// The bytes of the area V8's code range is in (zephyr/v8/application.c).
extern "C" size_t v8_code_area_bytes(void);
#if defined(CONFIG_SYS_HEAP_RUNTIME_STATS) && CONFIG_HEAP_MEM_POOL_SIZE > 0
// Zephyr's own heap, the one k_malloc() serves from (kernel/mempool.c).
extern struct k_heap _system_heap;
#endif

#ifdef CONFIG_YAKOGL_GPU_V3D
extern "C" { // a C header without its own extern "C"
#include "zephyr_v3d.h"
}
#endif

#define EMBEDDED(name) \
    extern "C" const char name[]; \
    extern "C" const uint64_t name##_size;
EMBEDDED(ewgl_page)
EMBEDDED(ewgl_page_pack)

#if __has_include("slint_three_token.h")
#include "slint_three_token.h" // SLINT_THREE_ACCESS_TOKEN, from SLINT_THREE_ACCESS_TOKEN_FILE
#else
#define SLINT_THREE_ACCESS_TOKEN ""
#endif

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
extern "C" void ui_view_position(Ui *ui, float *x, float *y);
extern "C" void ui_set_page_name(Ui *ui, const char *name, size_t length);

namespace {

constexpr uint32_t windowWidth = CONFIG_SLINT_THREE_WINDOW_WIDTH;
constexpr uint32_t windowHeight = CONFIG_SLINT_THREE_WINDOW_HEIGHT;
constexpr double frameInterval = 1000.0 / 60;

double now()
{
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// Where the time of a window goes on the GL thread, in ms.
struct Times {
    double toScene = 0; // the change to Slint's context, and taking the page's frame
    double ui = 0;      // Slint
    double swap = 0;    // the swap and board_show()
    unsigned frames = 0;        // windows
    unsigned newPageFrames = 0; // windows with a frame of the page the one before did not have

    void print(const char *what) const
    {
        const double n = std::max(frames, 1u);
        std::printf("slint-three: %s: to Slint's context %.1f ms, Slint %.1f, swap %.1f\n", what, toScene / n, ui / n, swap / n);
    }
    void add(const Times &other)
    {
        toScene += other.toScene;
        ui += other.ui;
        swap += other.swap;
        frames += other.frames;
        newPageFrames += other.newPageFrames;
    }
};

#ifdef CONFIG_YAKOGL_GPU_V3D
// The V3D's own times of the GPU jobs (the page's and Slint's), from YakoGL's
// OSAL: it keeps the last OSAL_V3D_RECENT_JOBS completed jobs.  Read after
// each swap; a job counts once, by its fence.  The swap step above holds the
// CPU's wait for the GPU and for the screen together; these say how long the
// GPU itself worked.
class GpuJobs
{
public:
    void collect()
    {
        osal_v3d_recent_job_us jobs[OSAL_V3D_RECENT_JOBS];
        const unsigned count = osal_v3d_recent_jobs_us(jobs, OSAL_V3D_RECENT_JOBS);
        for (unsigned i = 0; i < count; ++i) {
            const osal_v3d_recent_job_us &job = jobs[i];
            if (job.fence <= m_lastFence)
                continue;
            m_lastFence = job.fence;
            ++m_jobs;
            m_bin += job.bin;
            // A render whose end the OSAL saw late lasted at most that long:
            // only the others are the GPU's real render time.
            if (job.render_late) {
                ++m_late;
            } else {
                m_render += job.render;
                m_longestRender = std::max(m_longestRender, job.render);
            }
        }
    }
    void print()
    {
        const unsigned onTime = m_jobs - m_late;
        std::printf("slint-three: GPU: %u jobs, bin %.2f ms a job; %u renders seen ending: %.2f ms a job, longest %.2f ms; %u seen late\n",
                    m_jobs, m_jobs ? m_bin / 1000.0 / m_jobs : 0.0, onTime, onTime ? m_render / 1000.0 / onTime : 0.0,
                    m_longestRender / 1000.0, m_late);
        m_jobs = m_late = 0;
        m_bin = m_render = 0;
        m_longestRender = 0;
    }

private:
    uint32_t m_lastFence = 0;
    unsigned m_jobs = 0, m_late = 0;
    uint64_t m_bin = 0, m_render = 0;
    uint32_t m_longestRender = 0;
};
#endif

#ifdef CONFIG_SLINT_THREE_PIXEL_CHECK
// Reads back the page's part of the window that Slint just drew, and checks
// that it is one frame of src/check.js: red = 40 + frame % 200, green = 255 -
// red, blue = 128.  Two frames' colours in one window mean that Slint sampled
// the page's texture while the GPU still wrote it.  And the colour must be
// the one of the frame EglSurface gave (EglSurface::Frame::number): another
// means that Slint read the texture before that frame was in it.
class PixelCheck {
public:
    // `pageFrame`: the number of the page's frame in the window, from 1;
    // 0 before the first.
    void read(Ui *ui, unsigned pageFrame)
    {
        if (++m_windows % every != 0)
            return;
        float x = 0, y = 0, width = 0, height = 0;
        ui_view_position(ui, &x, &y);
        ui_view_size(ui, &width, &height);
        // Inside the view's 2 px border, and below the label over its top
        // left corner (ui/app.slint).
        const int left = int(x) + 4, right = int(x + width) - 4;
        const int top = int(y) + 60, bottom = int(y + height) - 4;
        if (right <= left || bottom <= top)
            return;
        const int w = right - left, h = bottom - top;
        m_width = size_t(w);
        m_pixels.resize(size_t(w) * size_t(h) * 4);
        // OpenGL counts rows from the bottom.
        glReadPixels(left, int(windowHeight) - bottom, w, h, GL_RGBA, GL_UNSIGNED_BYTE, m_pixels.data());
        if (const GLenum error = glGetError(); error != GL_NO_ERROR) {
            std::printf("slint-three: pixel check: glReadPixels: GL error %#x\n", error);
            ++m_bad;
            return;
        }
        ++m_read;
        int first = -1;
        bool mixed = false;
        for (size_t i = 0; i < m_pixels.size(); i += 4) {
            const int red = m_pixels[i], green = m_pixels[i + 1], blue = m_pixels[i + 2];
            if (std::abs(red + green - 255) > tolerance || std::abs(blue - 128) > tolerance) {
                // Not the page yet: the first windows show no frame of it.
                if (m_seen.empty())
                    return;
                report("not a colour of the page", i, red, green, blue);
                ++m_bad;
                return;
            }
            if (first < 0)
                first = red;
            else if (!mixed && std::abs(red - first) > tolerance) {
                report("two frames in one window", i, red, green, blue);
                std::printf("slint-three: pixel check: the first pixel had red %d\n", first);
                mixed = true;
            }
        }
        if (mixed)
            ++m_mixed;
        // check.js counts its frames from 0.
        if (first >= 0 && pageFrame > 0) {
            const int expected = 40 + int((pageFrame - 1) % 200);
            if (std::abs(first - expected) > tolerance) {
                const int behind = (expected - first + 200) % 200;
                if (m_old < 5)
                    std::printf("slint-three: pixel check: window %u shows the frame %d before the one it was given\n", m_windows, behind);
                ++m_old;
            }
        }
        if (first >= 0 && (m_seen.empty() || m_seen.back() != first))
            m_seen.push_back(first);
    }

    // True if the run passes.
    bool print() const
    {
        std::printf("slint-three: pixel check: %u windows read, %u with two frames, %u with an older frame, %u wrong, %zu changes of the page's frame\n",
                    m_read, m_mixed, m_old, m_bad, m_seen.size());
        return m_read > 0 && m_mixed == 0 && m_old == 0 && m_bad == 0 && m_seen.size() > 1;
    }

private:
    static constexpr unsigned every = 4; // windows
    static constexpr int tolerance = 2;  // of 255

    void report(const char *what, size_t at, int red, int green, int blue) const
    {
        if (m_mixed + m_bad >= 5)
            return;
        const size_t pixel = at / 4;
        std::printf("slint-three: pixel check: window %u: %s at the page's (%zu, %zu) from its bottom left: %d %d %d\n",
                    m_windows, what, pixel % m_width, pixel / m_width, red, green, blue);
    }
    unsigned m_windows = 0, m_read = 0, m_mixed = 0, m_old = 0, m_bad = 0;
    size_t m_width = 1; // of the last read, in pixels
    std::vector<uint8_t> m_pixels;
    std::vector<int> m_seen; // the red of each new frame read
};
#endif

int run()
{
    using namespace ewgl;

    // The page's thread (this one) runs V8.  The surface's GL thread runs the
    // page's OpenGL ES calls, and everything else that calls EGL or OpenGL ES:
    // the screen, Slint and the windows.
    NativeEventLoop loop;
    EglSurface surface(loop);

    BoardScreen screen;
    EGLContext uiContext = EGL_NO_CONTEXT;
    Ui *ui = nullptr;
    std::string failure;
    const double start = now();
    surface.runOnGlThread([&] {
        if (std::string problem = screen.open("slint-three", windowWidth, windowHeight, CONFIG_SLINT_THREE_WINDOW_BUFFERS); !problem.empty()) {
            failure = std::move(problem);
            return;
        }
        std::printf("slint-three: a window of %ux%u, %zu buffer(s)\n", unsigned(windowWidth), unsigned(windowHeight), screen.partCount);
        // Slint's context, and its window.
        const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_CONTEXT_MINOR_VERSION, 0, EGL_NONE};
        uiContext = eglCreateContext(screen.display, screen.config, EGL_NO_CONTEXT, version);
        if (!uiContext || !eglMakeCurrent(screen.display, screen.surfaces[0], screen.surfaces[0], uiContext)) {
            failure = BoardScreen::eglFailure("making Slint's context");
            return;
        }
        ui = ui_open([](const char *name) { return reinterpret_cast<const void *>(eglGetProcAddress(name)); }, windowWidth, windowHeight);
        if (!ui) {
            failure = "ui_open() failed";
            return;
        }
        ui_set_page_name(ui, EWGL_PAGE_NAME, sizeof(EWGL_PAGE_NAME) - 1);
    });
    if (!failure.empty()) {
        std::printf("slint-three: %s\n", failure.c_str());
        return -EIO;
    }
    // The page's context shares its textures with Slint's.
    surface.setScene({screen.display, uiContext});
    // The textures of the page's frames take GPU memory (Kconfig).
    surface.setMaximumBuffers(CONFIG_SLINT_THREE_PAGE_FRAMES);

    LocalData files;
    if (const std::string problem = files.open(reinterpret_cast<const uint8_t *>(ewgl_page_pack), ewgl_page_pack_size); !problem.empty()) {
        std::printf("slint-three: the block of the page's files: %s\n", problem.c_str());
        return -EINVAL;
    }
    LocalData::installed() = &files;

    // There is no network: the page and its workers (Mapbox GL JS has some)
    // get the block's files, and every other request fails.
    OfflineLocalDataHttpClient http(loop);
    NativeThreadFactory threads([](EventLoop &workerLoop) -> std::unique_ptr<HttpClient> { return std::make_unique<OfflineLocalDataHttpClient>(workerLoop); });

    // On the GL thread: draws the window with the page's frame and shows it.
    // With three buffers the swap returns while the GPU still draws the
    // window, and the one before is shown.
    size_t part = 0, waiting = screen.partCount;
    unsigned shown = 0;
    std::atomic<int> problem{0};
    Times second, total;
    UiFrame uiFrame = {};
    unsigned lastPageFrame = 0;
#ifdef CONFIG_SLINT_THREE_PIXEL_CHECK
    PixelCheck pixelCheck;
#endif
#ifdef CONFIG_YAKOGL_GPU_V3D
    GpuJobs gpuJobs;
#endif
    const auto drawWindow = [&] {
        double t = now();
        const auto lap = [&t] {
            const double before = std::exchange(t, now());
            return t - before;
        };
        // The part drawn into now was on the screen until the last show.  The
        // wait counts as "to Slint's context" in the times printed: it is
        // long only when the windows come faster than the screen takes them.
#ifdef CONFIG_SLINT_THREE_SHOW_THREAD
        screen.waitShown();
#endif
        if (!eglMakeCurrent(screen.display, screen.surfaces[part], screen.surfaces[part], uiContext)) {
            std::printf("slint-three: %s\n", BoardScreen::eglFailure("eglMakeCurrent (Slint's context)").c_str());
            problem = -EIO;
            return;
        }
        // Each frame of the page once, in their order; the page's next one
        // may run now (EglSurface paces it by the windows).
        const EglSurface::Frame page = surface.take();
        surface.sceneRendered();
        if (page.number != std::exchange(lastPageFrame, page.number))
            ++second.newPageFrames;
        second.toScene += lap();
        uiFrame.time = t - start;
        uiFrame.texture = page.texture;
        uiFrame.textureWidth = uint32_t(page.width);
        uiFrame.textureHeight = uint32_t(page.height);
        if (ui_render(ui, &uiFrame))
            problem = -EIO;
#ifdef CONFIG_SLINT_THREE_PIXEL_CHECK
        pixelCheck.read(ui, page.number);
#endif
        second.ui += lap();
        if (!eglSwapBuffers(screen.display, screen.surfaces[part])) {
            std::printf("slint-three: %s\n", BoardScreen::eglFailure("eglSwapBuffers").c_str());
            problem = -EIO;
        }
        if (!screen.pipelined())
            screen.show(part);
        else if (const size_t complete = std::exchange(waiting, part); complete < screen.partCount)
#ifdef CONFIG_SLINT_THREE_SHOW_THREAD
            screen.showLater(complete);
#else
            screen.show(complete);
#endif
        part = (part + 1) % screen.partCount;
        ++shown;
        second.swap += lap();
#ifdef CONFIG_YAKOGL_GPU_V3D
        gpuJobs.collect();
#endif
        ++second.frames;
    };

    // The first window has no page yet, and gives the size of the WebGLView.
    float viewWidth = 0, viewHeight = 0;
    surface.runOnGlThread([&] {
        drawWindow();
        ui_view_size(ui, &viewWidth, &viewHeight);
    });
    std::printf("slint-three: the Slint window (%.0f ms), the page in it %.0fx%.0f\n", now() - start, double(viewWidth), double(viewHeight));
    if (problem || viewWidth < 1 || viewHeight < 1)
        return -EIO;
    board_watchdog_feed();

    HostOptions options;
    // Threads have 1 MB of stack (prj.conf); V8 must stop well before.
    options.engine.flags = "--stack-size=768 " CONFIG_SLINT_THREE_V8_FLAGS;
    options.environment.width = int(viewWidth);
    options.environment.height = int(viewHeight);
    options.environment.screenWidth = int(windowWidth);
    options.environment.screenHeight = int(windowHeight);
    options.environment.platform = "Zephyr";
#ifdef SLINT_THREE_MEASURE_WEBGL
    // The clock around every WebGL call, for the line below.
    options.measureWebGL = true;
#endif
    // Canvas 2D and images, with the fonts of the image.  Made before the
    // Host and its workers, and outlives them.
    size_t fonts = 0, faces = 0;
    for (const EwglFont *font = ewgl_fonts; font->data; ++font, ++fonts)
        faces += ewgfx_fonts_add(font->data, font->size);
    std::printf("slint-three: %zu font files, %zu faces\n", fonts, faces);
    NativeGraphics graphics;
    Host host(Platform{loop, &http, &threads, &surface, &graphics}, options);
    host.onConsole = [](LogLevel, const std::string &text) { std::printf("slint-three: %s\n", text.c_str()); };
    int uncaught = 0;

    // The page's animation frames, on the page's thread: the time in its
    // callbacks, and of that the time inside WebGL calls (the binding, and
    // writing the calls for the GL thread).
    struct PageFrames {
        int frames = 0;
        double script = 0;
        uint64_t glNanoseconds = 0, glCalls = 0;
        void add(const PageFrames &other)
        {
            frames += other.frames;
            script += other.script;
            glNanoseconds += other.glNanoseconds;
            glCalls += other.glCalls;
        }
        void print(const char *what) const
        {
            if (frames == 0)
                return;
#ifdef SLINT_THREE_MEASURE_WEBGL
            const double gl = double(glNanoseconds) / 1e6;
            std::printf("slint-three: %s: %d page frames, script %.1f ms a frame, of it in WebGL calls %.1f ms (%.0f%%, %llu calls)\n", what, frames,
                        script / frames, gl / frames, script > 0 ? gl * 100 / script : 0.0, (unsigned long long)(glCalls / uint64_t(frames)));
#else
            std::printf("slint-three: %s: %d page frames, script %.1f ms a frame\n", what, frames, script / frames);
#endif
        }
    } pageSecond, pageTotal;
    uint64_t glWritten = 0; // GlQueue::writtenBytes() at the last line of a second
    std::atomic<float> pageMs{0}; // the page's script time a frame, for Slint to show
    double pageSecondBegan = now();
    host.onFrame = [&](double, double script, double) {
        ++pageSecond.frames;
        pageSecond.script += script;
#ifdef SLINT_THREE_MEASURE_WEBGL
        pageSecond.glNanoseconds += host.webgl.nanoseconds;
        pageSecond.glCalls += host.webgl.count;
#endif
        if (const double ended = now(); ended - pageSecondBegan >= 1000) {
            pageMs = float(pageSecond.script / pageSecond.frames);
            pageSecond.print("the page in the last second");
            pageTotal.add(pageSecond);
            pageSecond = {};
            pageSecondBegan = ended;
        }
    };
    host.onUncaught = [&](const JsError &error) {
        std::printf("slint-three: uncaught: %s\n%s\n", error.message.c_str(), error.stack.c_str());
        ++uncaught;
    };

    // The library as its global (THREE, mapboxgl), then the page.
    host.importModule(std::string(LocalData::urlPrefix) + EWGL_PAGE_MODULE, [&](std::expected<Value, JsError> module) {
        if (!module) {
            std::printf("slint-three: %s: %s\n%s\n", EWGL_PAGE_MODULE, module.error().message.c_str(), module.error().stack.c_str());
            problem = -ENOEXEC;
            loop.quit();
            return;
        }
        host.engine().global().set(EWGL_PAGE_GLOBAL, *module);
        // The build's Mapbox access token, if any: a page with Mapbox GL JS
        // passes it on (src/map.js).
        if (constexpr std::string_view token = SLINT_THREE_ACCESS_TOKEN; !token.empty())
            host.engine().global().set("MAPBOX_ACCESS_TOKEN", host.engine().string(token));
        if (const auto evaluated = host.evaluate(std::string_view(ewgl_page, size_t(ewgl_page_size)), "scene.js"); !evaluated) {
            std::printf("slint-three: scene.js: %s\n%s\n", evaluated.error().message.c_str(), evaluated.error().stack.c_str());
            // A page without its context says only that it has none.
            if (!surface.error().empty())
                std::printf("slint-three: the page's OpenGL ES context: %s\n", surface.error().c_str());
            problem = -ENOEXEC;
            loop.quit();
        }
    });

    // Slint's own parts move all the time, so the GL thread draws the window
    // at the screen's rate whether the page has a new frame or not: between
    // the page's calls, and while it waits for them.
    double nextWindow = now(), secondBegan = now();
    bool quitting = false;
    surface.setGlThreadScene([&] {
        if (quitting)
            return false;
        const double began = now();
        if (began < nextWindow)
            return true;
        // A window that is late does not make the next ones come sooner.
        nextWindow = std::max(nextWindow + frameInterval, began);
        drawWindow();
        if (float width = 0, height = 0; ui_view_size(ui, &width, &height), width != viewWidth || height != viewHeight) {
            viewWidth = width;
            viewHeight = height;
            loop.postFromAnyThread([&host, width, height] { input::resize(host, double(width), double(height), 1); });
        }
        // The second ends before its lines are printed: printing takes some
        // milliseconds of the next one.
        if (const double ended = now(), elapsed = ended - secondBegan; elapsed >= 1000) {
            uiFrame.framesPerSecond = float(second.frames * 1000 / elapsed);
            uiFrame.pageMs = pageMs;
            uiFrame.uiMs = float(second.ui / second.frames);
            sys_memory_stats memory{};
            malloc_runtime_stats_get(&memory);
            v8_page_pool_stats pool{};
            v8_page_pool_get_stats(&pool);
            std::printf("slint-three: %.1f windows per second, %.1f with a new frame of the page, malloc %zu MB in use (ArrayBuffers %zu, GL calls on their way %zu, V8's zones %zu), V8's page pool %zu of %zu MB, %zu KB of GL calls and uploads\n",
                        double(uiFrame.framesPerSecond), second.newPageFrames * 1000 / elapsed, memory.allocated_bytes >> 20, ewgl::Engine::arrayBufferMemory().inUse >> 20,
                        ewgl::GlQueue::batchMemory().inUse >> 20, ewgl::Engine::compilerMemory().zones >> 20, pool.in_use >> 20, pool.size >> 20,
                        size_t((ewgl::GlQueue::writtenBytes() - glWritten) >> 10));
            glWritten = ewgl::GlQueue::writtenBytes();
            second.print("a window");
#ifdef CONFIG_YAKOGL_GPU_V3D
            gpuJobs.print();
#endif
            total.add(second);
            second = {};
            secondBegan = ended;
        }
        if (problem) {
            quitting = true;
            loop.postFromAnyThread([&loop] { loop.quit(); });
        }
        return true;
    });

#ifndef CONFIG_SLINT_THREE_RUN_FOREVER
    loop.postDelayed(CONFIG_YAKOGL_BOARD_ANIMATE_S * 1000.0, [&] { loop.quit(); });
#endif
    loop.run();
    // What the scene uses goes with this function.
    surface.setGlThreadScene(nullptr);

    std::printf("slint-three: %u windows shown, %u frames of the page, %d uncaught errors, %u programs the GPU's compiler refused\n", shown, surface.frames(), uncaught, host.webglProgramsNotLinked);
    total.print("over the run, a window");
    pageTotal.add(pageSecond);
    pageTotal.print("the page over the run");
    if (sys_memory_stats stats{}; malloc_runtime_stats_get(&stats) == 0)
        std::printf("slint-three: malloc %zu MB in use, at most %zu MB; of it ArrayBuffers at most %zu MB, GL calls on their way at most %zu MB\n", stats.allocated_bytes >> 20,
                    stats.max_allocated_bytes >> 20, ewgl::Engine::arrayBufferMemory().most >> 20, ewgl::GlQueue::batchMemory().most >> 20);
    if (v8_page_pool_stats pool{}; v8_page_pool_get_stats(&pool), pool.size)
        std::printf("slint-three: V8's page pool: %zu MB in use, at most %zu of %zu MB; %u blocks from malloc when it was full; the heaps asked to collect %u times, %u of them at once\n", pool.in_use >> 20, pool.peak >> 20, pool.size >> 20, pool.missed, pool.pressure, pool.critical);
    // The compilers' own memory: the zones are a part of malloc's figure above.
    {
        const ewgl::Engine::CompilerMemory compilers = ewgl::Engine::compilerMemory();
        std::printf("slint-three: V8's compilers: machine code at most %zu of %zu MB; zones at most %zu MB of malloc\n", compilers.codeMost >> 20, v8_code_area_bytes() >> 20,
                    compilers.zonesMost >> 20);
    }
    // The time the engines' threads were stopped for garbage collections.
    {
        const ewgl::Engine::Collections collections = ewgl::Engine::collections();
        std::printf("slint-three: V8's collections: %u of new objects in %llu ms, %u of a whole heap in %llu ms\n", collections.young,
                    static_cast<unsigned long long>(collections.youngMicroseconds / 1000), collections.full,
                    static_cast<unsigned long long>(collections.fullMicroseconds / 1000));
    }
    // YakoGL's tables are a part of the image, at sizes fixed when it is built.
    if (yakogl_high_water) {
        std::string tables;
        size_t peak = 0, capacity = 0;
        for (unsigned int row = 0; const char *name = yakogl_high_water(row, &peak, &capacity); ++row)
            tables += (tables.empty() ? "" : ", ") + std::string(name) + " " + std::to_string(peak) + " of " + std::to_string(capacity);
        std::printf("slint-three: YakoGL's tables, the most in use at once: %s\n", tables.c_str());
    }
    // What YakoGL itself took from malloc, apart from its tables and the GPU's memory.
    if (yakogl_heap_stats) {
        size_t inUse = 0, peak = 0;
        yakogl_heap_stats(&inUse, &peak);
        std::printf("slint-three: YakoGL's own blocks in malloc: %zu KB in use, at most %zu KB\n", inUse >> 10, peak >> 10);
    }
#if defined(CONFIG_SYS_HEAP_RUNTIME_STATS) && CONFIG_HEAP_MEM_POOL_SIZE > 0
    // Zephyr's own heap (k_malloc): the drivers' memory.
    if (sys_memory_stats stats{}; sys_heap_runtime_stats_get(&_system_heap.heap, &stats) == 0)
        std::printf("slint-three: the system heap: %zu KB in use, at most %zu of %zu KB\n", stats.allocated_bytes >> 10, stats.max_allocated_bytes >> 10,
                    static_cast<size_t>(CONFIG_HEAP_MEM_POOL_SIZE) >> 10);
#endif
    int result = problem;
    // A page draws on without a program that did not link: not a pass.
    if (result == 0 && (surface.frames() == 0 || uncaught || host.webglProgramsNotLinked))
        result = -EIO;
#ifdef CONFIG_SLINT_THREE_PIXEL_CHECK
    if (!pixelCheck.print() && result == 0)
        result = -EIO;
#endif
    return result;
}

} // namespace

int main()
{
    std::printf("slint-three: Slint and a page with %s through YakoGL\n", EWGL_PAGE_MODULE);
    board_finish("slint-three", run());
}
