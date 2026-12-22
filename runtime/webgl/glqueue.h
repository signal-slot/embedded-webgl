// The OpenGL ES calls of one context, run in order on a thread of their own
// (docs/glthread.md).
//
// A surface that draws on another thread gives the runtime the functions of
// GlQueue::function() instead of the driver's.  They write each call into
// the queue that is current on the calling thread (makeCurrent()) and
// return; a call that returns something, or writes through a pointer, waits
// until the GL thread has run everything before it and then itself.
//
// The surface creates and uses its contexts only on the GL thread, through
// run() and post(), and gives the queue the driver's functions there
// (setFunctions()).
//
// Built with EWGL_SINGLE_THREAD, the queue has no thread: the calling thread
// is the GL thread, and runs what is queued itself when it flushes or waits.
// That is for a GL driver that takes every call of the process on one thread
// (YakoGL); the surface then switches contexts on that thread (setBind()).

#pragma once

#include "webgl/gl.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <map>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace ewgl {

class GlQueue {
public:
    GlQueue();
    // Runs what is queued, then ends the thread.
    ~GlQueue();
    GlQueue(const GlQueue &) = delete;
    // The memory of all queues' batches (the calls on their way to the GL
    // thread, with the data of uploads), in bytes.  It comes from operator new.
    struct BatchMemory {
        size_t inUse = 0, most = 0;
    };
    static BatchMemory batchMemory();
    // The bytes all queues have written since the start: the calls and the
    // data of uploads.  The growth over a second says how much a page sent to
    // the GL library in it.
    static uint64_t writtenBytes();
    GlQueue &operator=(const GlQueue &) = delete;

    // The queue the functions of function() write to, on the calling thread.
    static void makeCurrent(GlQueue *queue);
    static GlQueue *current();
    // A function that queues the OpenGL ES function `name` ("glDrawArrays"),
    // or null for one the runtime does not use, and for a function of an
    // extension that the driver of the current queue lacks (setFunctions()).  Also "ewglQueueFailed", a
    // bool() that says whether failed() is true for the current queue,
    // "ewglQueueFlush", a void() that is flush() of the current queue, and
    // "ewglQueueResume" (glqueue.cpp).
    static void *function(const char *name);

    // The driver's functions.  On the GL thread, with the context current.
    void setFunctions(const Gl &functions);
    const Gl &functions() const { return m_gl; }
    // Deletes the names made ahead that nothing took.  On the GL thread with
    // the context current, in a task the calling thread waits for (run()).
    // The end of the context would not do it when the context shares its
    // objects with another one that stays.
    void deleteNames();
    // Forgets the names made ahead: the context they belong to is gone.
    void reset();

    // Runs `task` on the GL thread after everything queued so far, and returns at once.
    void post(std::function<void()> task, const char *what = "task");
    // The same, and waits for it.  On the GL thread itself it runs at once.
    // `what` names the wait for the statistics (EWGL_GLQUEUE_STATS).
    void run(const std::function<void()> &task, const char *what = "task");
    // Hands what is queued to the GL thread.  When the GL thread is that far
    // behind (several batches), waits until it has started on one: the
    // calling thread must not get seconds ahead of it, or every call that
    // waits for the GL thread waits that long.  Not with a lock held that
    // the GL thread may take.
    void flush();
    // Called on the GL thread between the batches of calls and while there is
    // nothing to run.  While it returns true it is called again within a
    // millisecond.  Set it before the first call and clear it before the
    // objects it uses go.
    void setPoll(std::function<bool()> poll);
    // EWGL_SINGLE_THREAD: called before what is queued runs, to make the
    // context current; the thread uses other contexts in between.
    void setBind(std::function<void()> bind) { m_bind = std::move(bind); }

    // A call failed on the GL thread in a way that leaves what the runtime
    // knows about the context wrong (a buffer that did not get its size).
    // From then on the GL thread runs no more calls; the runtime is to lose
    // the context.
    bool failed() const { return m_failed; }

#ifdef EWGL_SINGLE_THREAD
    bool onGlThread() const { return true; }
#else
    bool onGlThread() const { return std::this_thread::get_id() == m_thread.get_id(); }
#endif
    std::mutex &mutex() { return m_mutex; }

    // --- for the queued functions (glqueue.cpp)
    struct Record {
        void (*run)(Record *record, GlQueue &queue);
        uint32_t size; // of the record with what follows it, aligned
        const char *what; // the call, for the statistics
    };
    // Room for a record of `size` bytes in the batch being written.
    void *allocate(size_t size);
    // After a record was written.
    void written();
    // Unpack state the sizes of uploads depend on, as last set by the runtime.
    int unpackAlignment = 4;
    unsigned unpackBuffer = 0;
    // Names made ahead, one list per kind (glqueue.cpp).  The GL thread makes
    // more before they run out, into `m_incoming`; the calling thread takes
    // them from there.
    std::vector<unsigned> names[5];
    bool refilling[5] = {}; // a refill is queued; the calling thread's
    std::vector<unsigned> m_incoming[5]; // guarded by m_mutex
    std::atomic<unsigned> m_generation{0}; // of the context the names belong to
    // Moves what the GL thread has made into names[kind].
    void takeIncoming(int kind);
    // Set on the GL thread.
    std::atomic<bool> m_failed{false};
    GLenum m_driverError = GL_NO_ERROR; // the first one the GL thread saw and nobody asked for yet; GL thread only
    // EWGL_GLQUEUE_REFUSE_BUFFER=<bytes>: the GL thread acts as if the driver
    // refused every bufferData of this size, for tests of the lost context.
    unsigned long long m_refuseBufferBytes = 0;

private:
    struct Batch {
        Batch() = default;
        Batch(Batch &&other) noexcept : data(std::move(other.data)), capacity(std::exchange(other.capacity, 0)), used(std::exchange(other.used, 0)) {}
        Batch &operator=(Batch &&other) noexcept
        {
            std::swap(data, other.data);
            std::swap(capacity, other.capacity);
            std::swap(used, other.used);
            return *this;
        }
        ~Batch(); // takes its capacity off batchMemory()
        std::unique_ptr<std::byte[]> data;
        size_t capacity = 0, used = 0;
    };
    void loop();
    void execute(Batch &batch);
    Batch takeBatch(size_t atLeast);

    Gl m_gl;
    Batch m_writing; // the calling thread's
    std::mutex m_mutex;
    std::condition_variable m_wake, m_done, m_room;
    std::deque<Batch> m_ready; // for the GL thread, oldest first
    std::vector<Batch> m_free;
    std::function<bool()> m_poll;
    std::function<void()> m_bind;
    void recycle(Batch batch); // with m_mutex held
    bool m_stop = false;
    uint64_t m_runsQueued = 0, m_runsDone = 0; // run(): queued by the calling thread, finished by the GL thread
    // With EWGL_GLQUEUE_STATS: the waits of run() of the last second, by
    // what waited (count, ms), written to stderr once a second.
    bool m_stats = false;
    bool m_errors = false; // EWGL_GLQUEUE_ERRORS: ask the driver for an error after every call
    std::map<std::string, std::pair<int, double>> m_waits;
    std::chrono::steady_clock::time_point m_statsSince;
    // The GL thread's side of the statistics; the GL thread only.
    void reportGlThread();
    double m_glBusyMs = 0;
    std::map<std::string, std::pair<int, double>> m_glSlow;
    std::chrono::steady_clock::time_point m_glSince = std::chrono::steady_clock::now();
    std::thread m_thread;
};

} // namespace ewgl
