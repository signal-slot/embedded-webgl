// ewgl::HttpClient on libcurl.  A client belongs to the thread that creates
// it, the thread of `loop`.
//
// All clients of the process share one thread that runs the transfers
// (curl's multi interface), so the windows and workers share connections.
// The thread starts with the first client and ends with the last.
//
// As a browser's fetch(): redirects are followed, but a request that began
// with https never goes on to http; compressed bodies are decoded; no cookies
// are kept.
//
// Not there, unlike the Qt client (platform/qt/qthttpclient.h): the store of
// responses on disk.  HttpResponse::cached is always false.

#pragma once

#include "platform/eventloop.h"
#include "platform/httpclient.h"

#include <memory>
#include <unordered_map>

namespace ewgl {

class CurlHttpClient : public HttpClient {
public:
    explicit CurlHttpClient(EventLoop &loop);
    // Stops the client's requests.  Their callbacks are not called.
    ~CurlHttpClient() override;

    RequestId send(const HttpRequest &request, Callback done) override;
    void abort(RequestId id) override;

private:
    class Transfers; // the shared thread
    void finished(RequestId id, HttpResponse response);

    EventLoop &m_loop;
    std::shared_ptr<Transfers> m_transfers;
    std::shared_ptr<bool> m_alive = std::make_shared<bool>(true); // the client's thread only
    std::unordered_map<RequestId, Callback> m_callbacks; // of the requests that have not completed
    RequestId m_nextId = 0;
};

} // namespace ewgl
