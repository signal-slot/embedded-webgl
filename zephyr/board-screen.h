// The screen of a board, for the applications in this directory that draw with
// YakoGL (three-gl, slint-three).

#pragma once

#include <EGL/egl.h>

#include <yakogl_board.h>

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <mutex>
#include <string>
#include <thread>

// The window of the board layer and its EGL surfaces.  With several buffers it
// is that many times as high, and each part of it is a surface.
struct BoardScreen {
    static constexpr size_t maximumParts = 3;

    // "struct": board_window is also the name of the function.
    struct board_window parts[maximumParts] = {};
    gles_native_window native[maximumParts] = {};
    size_t partCount = 0;
    EGLDisplay display = EGL_NO_DISPLAY;
    EGLConfig config = nullptr;
    EGLSurface surfaces[maximumParts] = {};
    const char *name = ""; // of the application, for what is printed
    bool showFailed = false;
    double showMs = 0; // spent in board_show()

    // One buffer on the screen, one being drawn, one for the next frame.
    bool pipelined() const { return partCount >= 3; }

    // Empty when the window and its surfaces were made, else what failed.
    std::string open(const char *application, uint32_t width, uint32_t height, size_t buffers)
    {
        name = application;
        // board_window() gives one window in a run, and a refusal takes
        // nothing: a board without the memory for all parts gets fewer.
        struct board_window window = {};
        int result = -EINVAL;
        for (partCount = std::min(buffers, maximumParts); partCount > 0; --partCount) {
            result = board_window(width, uint32_t(height * partCount), &window);
            if (!result)
                break;
            std::printf("%s: no window for %zu buffer(s) (%d)\n", name, partCount, result);
        }
        if (result)
            return "board_window() = " + std::to_string(result);
        for (size_t i = 0; i < partCount; ++i) {
            const size_t offset = size_t(window.stride) * height * i;
            parts[i] = window;
            parts[i].phys += offset;
            parts[i].cpu = static_cast<uint8_t *>(window.cpu) + offset;
            parts[i].h = height;
            native[i] = {parts[i].phys, parts[i].w, parts[i].h, parts[i].stride, parts[i].format};
            // The GPU draws one frame while the page makes the next; without
            // this the swap waits for its own frame (eglplatform.h).
            if (pipelined())
                native[i].format |= GLES_NATIVE_WINDOW_PIPELINED;
        }
        display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
        if (!eglInitialize(display, nullptr, nullptr))
            return eglFailure("eglInitialize");
        // With depth and stencil a page can draw straight into the windows
        // (EglWindowSurface::drawsIntoWindow()); Slint needs the stencil, and
        // a page in a scene a pbuffer (EglSceneSurface).
        const EGLint wanted[] = {EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
                                 EGL_DEPTH_SIZE, 24, EGL_STENCIL_SIZE, 8,
                                 EGL_SURFACE_TYPE, EGL_WINDOW_BIT | EGL_PBUFFER_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT, EGL_NONE};
        EGLint count = 0;
        if (!eglChooseConfig(display, wanted, &config, 1, &count))
            return eglFailure("eglChooseConfig");
        if (count != 1)
            return "no EGL configuration for RGBA8888 windows";
        // The application shows the window itself (board_show after the
        // swap): it is drawn in place, not through buffers of EGL's own.
        const EGLint inPlace[] = {EGL_RENDER_BUFFER, EGL_SINGLE_BUFFER, EGL_NONE};
        for (size_t i = 0; i < partCount; ++i) {
            surfaces[i] = eglCreateWindowSurface(display, config, &native[i], inPlace);
            if (surfaces[i] == EGL_NO_SURFACE)
                return eglFailure("eglCreateWindowSurface");
        }
        return {};
    }

    static std::string eglFailure(const char *call)
    {
        char text[64];
        snprintf(text, sizeof text, "%s failed (EGL error 0x%04x)", call, unsigned(eglGetError()));
        return text;
    }

    // A frame is complete in parts[index].
    void show(size_t index)
    {
        const auto began = std::chrono::steady_clock::now();
        const int result = board_show(&parts[index]);
        showMs += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - began).count();
        if (result && !showFailed) {
            // Said once; the page goes on drawing.
            std::printf("%s: board_show() = %d (the window is not on the screen)\n", name, result);
            showFailed = true;
        }
        board_watchdog_feed();
    }

    // show() on a thread of the screen's own, for a board whose board_show()
    // waits for the screen's next refresh (i.MX 8M Plus): the caller's thread
    // goes on meanwhile.  One show at a time: a second one waits for the first.
    void showLater(size_t index)
    {
        std::unique_lock lock(m_showMutex);
        if (!m_showThread.joinable())
            m_showThread = std::thread([this] { showLoop(); });
        m_showChanged.wait(lock, [this] { return m_showAsked == none; });
        m_showAsked = index;
        m_showChanged.notify_all();
    }
    // Waits until the part given to showLater() is on the screen.  Call it
    // before drawing into the part that was on the screen until then.
    void waitShown()
    {
        std::unique_lock lock(m_showMutex);
        m_showChanged.wait(lock, [this] { return m_showAsked == none; });
    }

    ~BoardScreen()
    {
        if (!m_showThread.joinable())
            return;
        {
            std::lock_guard lock(m_showMutex);
            m_showEnds = true;
        }
        m_showChanged.notify_all();
        m_showThread.join();
    }

private:
    static constexpr size_t none = SIZE_MAX;

    void showLoop()
    {
        std::unique_lock lock(m_showMutex);
        for (;;) {
            m_showChanged.wait(lock, [this] { return m_showAsked != none || m_showEnds; });
            if (m_showAsked == none)
                return;
            const size_t index = m_showAsked;
            lock.unlock();
            show(index);
            lock.lock();
            m_showAsked = none;
            m_showChanged.notify_all();
        }
    }

    std::mutex m_showMutex;
    std::condition_variable m_showChanged;
    size_t m_showAsked = none; // the part to show, until it is on the screen
    bool m_showEnds = false;
    std::thread m_showThread;
};
