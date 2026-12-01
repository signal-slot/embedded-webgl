// The native half of fetch(): hands a request to the platform's HttpClient
// and returns the response to the script half (js/27-fetch.js).

#include "host.h"

#include <cstdio>
#include <memory>

namespace mbrt {

namespace {

// "name: value" lines, as the script side passes and receives header lists.
std::vector<std::pair<std::string, std::string>> parseHeaders(const std::string &text)
{
    std::vector<std::pair<std::string, std::string>> out;
    size_t start = 0;
    while (start < text.size()) {
        size_t end = text.find('\n', start);
        if (end == std::string::npos)
            end = text.size();
        const size_t colon = text.find(':', start);
        if (colon != std::string::npos && colon < end)
            out.emplace_back(text.substr(start, colon - start), text.substr(colon + 1, end - colon - 1));
        start = end + 1;
    }
    return out;
}

// A URL for the log: the access token is the account's secret.
std::string redacted(std::string url)
{
    const std::string key = "access_token=";
    for (size_t at = url.find(key); at != std::string::npos; at = url.find(key, at + 1)) {
        const size_t from = at + key.size();
        size_t to = url.find_first_of("&#", from);
        if (to == std::string::npos)
            to = url.size();
        url.replace(from, to - from, "...");
    }
    if (url.starts_with("data:") && url.size() > 64)
        url = url.substr(0, 64) + "...";
    return url;
}

std::string joinHeaders(const std::vector<std::pair<std::string, std::string>> &headers)
{
    std::string out;
    for (const auto &[name, value] : headers) {
        std::string clean = value;
        for (char &c : clean) {
            if (c == '\n' || c == '\r')
                c = ' ';
        }
        out += name + ":" + clean + "\n";
    }
    return out;
}

} // namespace

void installFetch(Host &host)
{
    Engine &engine = host.engine();
    HttpClient *http = host.platform().http;
    if (!http)
        return; // the script half reports that there is no network

    // httpSend(method, url, headers, body, callback) -> id
    // callback(error, aborted, status, statusText, url, redirected, headers, body)
    host.internal().set("httpSend", engine.function("httpSend", [&host, http](CallInfo &call) {
        HttpRequest request;
        request.method = call.arg(0).toString();
        request.url = call.arg(1).toString();
        request.headers = parseHeaders(call.arg(2).toString());
        if (!call.arg(3).isNullish()) {
            const std::span<const uint8_t> bytes = call.arg(3).bytes();
            request.body.assign(reinterpret_cast<const char *>(bytes.data()), bytes.size());
            request.hasBody = true;
        }
        const Value callback = call.arg(4);
        // Empty when the log is off.
        const std::string logged = host.onLog ? request.method + " " + redacted(request.url) : std::string();
        const double start = host.loop().now();
        const HttpClient::RequestId id = http->send(request, [&host, callback, logged, start](HttpResponse response) {
            Engine &engine = host.engine();
            if (!logged.empty()) {
                char timing[48];
                snprintf(timing, sizeof timing, ", %.0f ms", host.loop().now() - start);
                host.log("net", logged + " -> " + (response.error.empty() ? std::to_string(response.status) + ", " + std::to_string(response.body ? response.body->size() : 0) + " bytes" + (response.cached ? ", stored" : "")
                                                                               : (response.aborted ? "aborted" : "failed: " + response.error))
                                    + timing);
            }
            if (!response.error.empty()) {
                const Value args[] = {engine.string(response.error), engine.boolean(response.aborted)};
                host.callback(callback, {}, args);
                return;
            }
            // The body backs the ArrayBuffer directly; it is freed when the buffer is collected.
            std::shared_ptr<std::string> body = response.body;
            const Value buffer = engine.arrayBuffer(body->data(), body->size(), [body] {});
            const Value args[] = {engine.null(), engine.boolean(false), engine.number(response.status), engine.string(response.statusText),
                engine.string(response.url), engine.boolean(response.redirected), engine.string(joinHeaders(response.headers)), buffer};
            host.callback(callback, {}, args);
        });
        return call.engine.number(id);
    }));
    host.internal().set("httpAbort", engine.function("httpAbort", [http](CallInfo &call) {
        http->abort(HttpClient::RequestId(call.arg(0).toNumber()));
        return Value();
    }));
}

} // namespace mbrt
