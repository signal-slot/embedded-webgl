// ewgl::EventLoop without a UI toolkit: a loop of its own on the thread that
// runs it (docs/architecture.md, 4.6).  The Slint and Flutter bindings use
// it: the runtime's threads are not the toolkit's.

#pragma once

#include "platform/eventloop.h"

#include <chrono>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <unordered_map>

namespace ewgl {

class NativeEventLoop : public EventLoop {
public:
    // The loop belongs to the thread that calls run().  Timers may be posted
    // on that thread before run(); they start counting when they are posted.
    NativeEventLoop();

    TimerId postDelayed(double delayMs, Task task) override;
    TimerId postRepeating(double intervalMs, Task task) override;
    void postFromAnyThread(Task task, double delayMs = 0) override;
    void cancel(TimerId id) override;
    double now() const override;
    double timeOrigin() const override;

    // Runs tasks until quit() is called, and returns the code given to it.
    // What was posted and has not run by then is dropped.
    int run();

    // Ends run() after the task that is running.  May be called from any
    // thread, and before run(), which then returns at once.
    void quit(int code = 0);

    // Tasks posted with postDelayed or postRepeating that have neither run nor
    // been cancelled.  Tasks from postFromAnyThread are not counted: the engine
    // keeps posting housekeeping work of its own.
    int pendingCount() const { return int(m_timers.size()) - m_background; }

private:
    using Clock = std::chrono::steady_clock;
    struct Timer {
        Clock::time_point due;
        uint64_t order = 0;  // among timers due at the same time, the one posted first runs first
        Clock::duration interval{}; // of a repeating timer
        bool repeat = false;
        bool background = false; // from postFromAnyThread
        Task task;
    };
    struct Incoming {
        Task task;
        double delayMs = 0;
        // When a delayed task is due.  The delay counts from the post, not
        // from when the loop takes the task: the loop may be busy until then.
        Clock::time_point due;
    };

    TimerId post(double ms, Task task, bool repeat, bool background);
    static Clock::duration toDuration(double ms);

    // Owned by the loop's thread.
    std::unordered_map<TimerId, Timer> m_timers;
    TimerId m_nextId = 0;
    uint64_t m_nextOrder = 0;
    int m_background = 0;
    const Clock::time_point m_start;
    const double m_timeOrigin;

    // Shared with the threads that post.
    std::mutex m_mutex;
    std::condition_variable m_wake;
    std::deque<Incoming> m_incoming;
    bool m_quit = false;
    int m_code = 0;
};

} // namespace ewgl
