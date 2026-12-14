// An HttpClient for a device without a network: every request fails as one
// does when the network is down, a moment later on the caller's event loop.
// Nothing is answered in its place, so Mapbox GL JS sees what a browser
// would see offline (its session and telemetry requests fail too).

#pragma once

#include "platform/eventloop.h"
#include "platform/httpclient.h"

#include <unordered_map>
#include <utility>

namespace ewgl {

class OfflineHttpClient : public HttpClient {
public:
    explicit OfflineHttpClient(EventLoop &loop) : m_loop(loop) {}
    ~OfflineHttpClient() override
    {
        for (const auto &[id, request] : m_pending)
            m_loop.cancel(request.timer);
    }

    RequestId send(const HttpRequest &, Callback done) override
    {
        const RequestId id = ++m_lastId;
        const EventLoop::TimerId timer = m_loop.postDelayed(0, [this, id] { finish(id, false); });
        m_pending.emplace(id, Pending{timer, std::move(done)});
        return id;
    }

    void abort(RequestId id) override
    {
        const auto found = m_pending.find(id);
        if (found == m_pending.end())
            return;
        m_loop.cancel(found->second.timer);
        found->second.timer = m_loop.postDelayed(0, [this, id] { finish(id, true); });
    }

private:
    struct Pending {
        EventLoop::TimerId timer;
        Callback done;
    };

    void finish(RequestId id, bool aborted)
    {
        const auto found = m_pending.find(id);
        if (found == m_pending.end())
            return;
        Callback done = std::move(found->second.done);
        m_pending.erase(found);
        HttpResponse response;
        response.error = aborted ? "aborted" : "no network";
        response.aborted = aborted;
        done(std::move(response));
    }

    EventLoop &m_loop;
    RequestId m_lastId = 0;
    std::unordered_map<RequestId, Pending> m_pending;
};

} // namespace ewgl
