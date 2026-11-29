// The part of the platform that runs tasks: Qt's event loop in the Qt
// adapter (docs/architecture.md, 4.6).

#pragma once

#include <cstdint>
#include <functional>

namespace mbrt {

class EventLoop {
public:
    using Task = std::function<void()>;
    using TimerId = uint32_t;

    virtual ~EventLoop() = default;

    // Runs `task` on the loop's thread after at least `delayMs` milliseconds.
    // Must be called on the loop's thread.  Returns a non-zero id.
    virtual TimerId postDelayed(double delayMs, Task task) = 0;

    // Like postDelayed, but repeats until cancelled.
    virtual TimerId postRepeating(double intervalMs, Task task) = 0;

    // Runs `task` on the loop's thread.  May be called from any thread.
    virtual void postFromAnyThread(Task task, double delayMs = 0) = 0;

    // Cancels a pending task.  Unknown ids are ignored.
    virtual void cancel(TimerId id) = 0;

    // Milliseconds from a fixed origin, monotonic, with sub-millisecond resolution.
    virtual double now() const = 0;

    // Milliseconds since the Unix epoch at that origin.
    virtual double timeOrigin() const = 0;
};

} // namespace mbrt
