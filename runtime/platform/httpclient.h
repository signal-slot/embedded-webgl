// The part of the platform that speaks HTTP: QNetworkAccessManager in the Qt
// adapter (docs/architecture.md, 4.5).

#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace ewgl {

struct HttpRequest {
    std::string method = "GET";
    std::string url;
    std::vector<std::pair<std::string, std::string>> headers;
    std::string body;
    bool hasBody = false;
};

struct HttpResponse {
    // Empty on success.  Otherwise the request failed before a response
    // arrived, and the other members are not meaningful.
    std::string error;
    bool aborted = false;

    int status = 0;
    std::string statusText;
    std::string url; // after redirects
    bool redirected = false;
    bool cached = false; // answered from what the client had stored, without the network
    std::vector<std::pair<std::string, std::string>> headers;
    // The decoded body.  Shared so that it can back an ArrayBuffer without a copy.
    std::shared_ptr<std::string> body;
};

class HttpClient {
public:
    using RequestId = uint32_t;
    using Callback = std::function<void(HttpResponse)>;

    virtual ~HttpClient() = default;

    // Starts a request.  `done` runs once, on the calling thread's event loop,
    // also when the request fails or is aborted.
    virtual RequestId send(const HttpRequest &request, Callback done) = 0;

    // Aborts a request that has not completed; `done` then reports `aborted`.
    virtual void abort(RequestId id) = 0;
};

} // namespace ewgl
