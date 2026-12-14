// ewgl::ThreadFactory on QThread.  Each thread gets its own QtEventLoop and
// QtHttpClient (OfflineHttpClient where Qt has no network: EWGL_NO_NETWORK).

#pragma once

#include "platform/platform.h"

namespace ewgl {

class QtThreadFactory : public ThreadFactory {
public:
    std::unique_ptr<WorkerThread> start(std::function<void(const Platform &)> start, std::function<void()> stop) override;
};

} // namespace ewgl
