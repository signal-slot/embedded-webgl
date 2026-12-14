// What a Host uses from the platform (docs/architecture.md, 4.6).

#pragma once

#include "platform/eventloop.h"
#include "platform/httpclient.h"

#include <functional>
#include <memory>

namespace ewgl {

class ThreadFactory;
class Surface;
class AudioOutput;
class Host;

// The Web APIs that are implemented on the platform's own painting and image
// decoding: Canvas 2D, ImageBitmap, createImageBitmap().  One object serves
// every global scope, so install() is called on the thread of each Host.
class Graphics {
public:
    virtual ~Graphics() = default;
    // Puts the native half on host.internal() (js/29-canvas.js is the other half).
    virtual void install(Host &host) = 0;
};

// A null pointer leaves out the Web APIs that depend on it.
struct Platform {
    EventLoop &loop;
    HttpClient *http = nullptr;
    ThreadFactory *threads = nullptr;
    Surface *surface = nullptr;
    Graphics *graphics = nullptr;
    // The audio device (platform/audio.h).  Null: Web Audio is there all the
    // same, and no AudioContext is heard.
    AudioOutput *audio = nullptr;
};

// A thread with an event loop of its own, for a worker.
class WorkerThread {
public:
    // Stops the loop, waits for the thread to end, and only then returns.
    virtual ~WorkerThread() = default;

    // Runs `task` on the thread.  May be called from any thread.  Tasks posted
    // after the thread began to stop are dropped.
    virtual void post(std::function<void()> task) = 0;
};

class ThreadFactory {
public:
    virtual ~ThreadFactory() = default;

    // Starts a thread.  On it, `start` runs first, with the platform services
    // that belong to the thread; `stop` runs last, after its loop has ended and
    // while those services still exist.
    virtual std::unique_ptr<WorkerThread> start(std::function<void(const Platform &)> start, std::function<void()> stop) = 0;
};

} // namespace ewgl
