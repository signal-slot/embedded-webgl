// ewgl::ThreadFactory on std::thread.  Each thread gets its own
// NativeEventLoop.

#pragma once

#include "platform/platform.h"

namespace ewgl {

class NativeThreadFactory : public ThreadFactory {
public:
    // `http` makes the HTTP client of a thread, on that thread; a null
    // function leaves the threads without one.
    explicit NativeThreadFactory(std::function<std::unique_ptr<HttpClient>(EventLoop &)> http = {});

    std::unique_ptr<WorkerThread> start(std::function<void(const Platform &)> start, std::function<void()> stop) override;

private:
    std::function<std::unique_ptr<HttpClient>(EventLoop &)> m_http;
};

} // namespace ewgl
