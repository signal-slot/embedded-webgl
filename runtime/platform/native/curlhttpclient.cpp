#include "platform/native/curlhttpclient.h"

#include <dlfcn.h>

#include <algorithm>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <thread>
#include <type_traits>
#include <vector>

// The check at the end of this file, where libcurl's header is at hand.
#if __has_include(<curl/curl.h>)
#include <curl/curl.h>
#define EWGL_CURL_HEADER 1
#endif

namespace ewgl {

namespace {

// libcurl, loaded when the first client is made, so that the runtime does
// not need it to start: a page from files runs on a system without it.  The
// library is not linked: Linux systems name it in two ways (libcurl.so.4,
// and libcurl-gnutls.so.4 on Debian and Ubuntu when only that one is there),
// and some give its functions version names that a linked program must
// match.  What follows is the part of curl/curl.h that this file uses; the
// numbers are part of libcurl's binary interface and do not change.
namespace api {

using Easy = void;
using Multi = void;
struct List;
using Code = int; // CURLcode
using Offset = int64_t; // curl_off_t

constexpr Code Ok = 0; // CURLE_OK
constexpr int MultiOk = 0; // CURLM_OK
constexpr long GlobalDefault = 3; // CURL_GLOBAL_DEFAULT
constexpr size_t ErrorSize = 256; // CURL_ERROR_SIZE
constexpr int MessageDone = 1; // CURLMSG_DONE

// CURLOPT_*: the kind of value (long 0, pointer 10000, function 20000,
// curl_off_t 30000) plus the option's number.
enum Option : int {
    WriteData = 10001,
    Url = 10002,
    ErrorBuffer = 10010,
    PostFields = 10015,
    HttpHeader = 10023,
    HeaderData = 10029,
    CustomRequest = 10036,
    NoBody = 44,
    Post = 47,
    FollowLocation = 52,
    MaxRedirs = 68,
    NoSignal = 99,
    AcceptEncoding = 10102,
    Private = 10103,
    Protocols = 181, // a set of bits; for libcurl before 7.85
    RedirProtocols = 182,
    WriteFunction = 20011,
    HeaderFunction = 20079,
    PostFieldSizeLarge = 30120,
    ProtocolsStr = 10318, // libcurl 7.85
    RedirProtocolsStr = 10319,
};
constexpr long ProtocolHttp = 1, ProtocolHttps = 2; // CURLPROTO_HTTP, CURLPROTO_HTTPS

// CURLINFO_*: the kind of value (string 0x100000, long 0x200000) plus the number.
enum Info : int {
    EffectiveUrl = 0x100000 + 1,
    PrivateInfo = 0x100000 + 21,
    ResponseCode = 0x200000 + 2,
    RedirectCount = 0x200000 + 20,
};

constexpr int MaxHostConnections = 7; // CURLMOPT_MAX_HOST_CONNECTIONS

// CURLMsg
struct Message {
    int msg;
    Easy *easy_handle;
    union {
        void *whatever;
        Code result;
    } data;
};

struct Functions {
    Code (*global_init)(long) = nullptr;
    Easy *(*easy_init)() = nullptr;
    void (*easy_cleanup)(Easy *) = nullptr;
    Code (*easy_setopt)(Easy *, int, ...) = nullptr;
    Code (*easy_getinfo)(Easy *, int, ...) = nullptr;
    const char *(*easy_strerror)(Code) = nullptr;
    List *(*slist_append)(List *, const char *) = nullptr;
    void (*slist_free_all)(List *) = nullptr;
    Multi *(*multi_init)() = nullptr;
    int (*multi_cleanup)(Multi *) = nullptr;
    int (*multi_setopt)(Multi *, int, ...) = nullptr;
    int (*multi_add_handle)(Multi *, Easy *) = nullptr;
    int (*multi_remove_handle)(Multi *, Easy *) = nullptr;
    int (*multi_perform)(Multi *, int *) = nullptr;
    Message *(*multi_info_read)(Multi *, int *) = nullptr;
    int (*multi_poll)(Multi *, void *, unsigned, int, int *) = nullptr; // libcurl 7.66
    int (*multi_wakeup)(Multi *) = nullptr; // libcurl 7.68
};

} // namespace api

// The library, loaded and initialised once; null when the system has no
// libcurl, or one older than 7.68.
const api::Functions *curl()
{
    static api::Functions functions;
    static bool loaded = false;
    static std::once_flag once;
    std::call_once(once, [] {
        void *library = nullptr;
        for (const char *name : {"libcurl.so.4", "libcurl-gnutls.so.4"}) {
            if ((library = dlopen(name, RTLD_NOW | RTLD_LOCAL)))
                break;
        }
        if (!library)
            return;
        bool complete = true;
        const auto load = [&](auto &function, const char *name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(dlsym(library, name));
            complete = complete && function;
        };
        load(functions.global_init, "curl_global_init");
        load(functions.easy_init, "curl_easy_init");
        load(functions.easy_cleanup, "curl_easy_cleanup");
        load(functions.easy_setopt, "curl_easy_setopt");
        load(functions.easy_getinfo, "curl_easy_getinfo");
        load(functions.easy_strerror, "curl_easy_strerror");
        load(functions.slist_append, "curl_slist_append");
        load(functions.slist_free_all, "curl_slist_free_all");
        load(functions.multi_init, "curl_multi_init");
        load(functions.multi_cleanup, "curl_multi_cleanup");
        load(functions.multi_setopt, "curl_multi_setopt");
        load(functions.multi_add_handle, "curl_multi_add_handle");
        load(functions.multi_remove_handle, "curl_multi_remove_handle");
        load(functions.multi_perform, "curl_multi_perform");
        load(functions.multi_info_read, "curl_multi_info_read");
        load(functions.multi_poll, "curl_multi_poll");
        load(functions.multi_wakeup, "curl_multi_wakeup");
        if (!complete)
            return; // the library stays loaded and unused
        functions.global_init(api::GlobalDefault);
        loaded = true;
    });
    return loaded ? &functions : nullptr;
}

const char noCurl[] = "this system has no libcurl (libcurl.so.4, version 7.68 or later): only pages from files can be loaded";

// One request, from send() until its result is handed over.  The transfer
// thread owns the curl handle; the strings curl points into live here.
struct Job {
    const void *owner = nullptr; // the client
    HttpClient::RequestId id = 0;
    HttpRequest request;
    // Gives the result to the client, on its thread.  Called once, by the transfer thread.
    std::function<void(HttpResponse)> deliver;

    api::Easy *easy = nullptr;
    api::List *headers = nullptr;
    char error[api::ErrorSize] = "";
    HttpResponse response;

    ~Job()
    {
        // Both are null when there is no libcurl.
        if (easy)
            curl()->easy_cleanup(easy);
        if (headers)
            curl()->slist_free_all(headers);
    }
};

std::string trimmed(std::string_view text)
{
    const auto space = [](char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; };
    while (!text.empty() && space(text.front()))
        text.remove_prefix(1);
    while (!text.empty() && space(text.back()))
        text.remove_suffix(1);
    return std::string(text);
}

size_t onBody(char *data, size_t size, size_t count, void *user)
{
    static_cast<Job *>(user)->response.body->append(data, size * count);
    return size * count;
}

// One line of the response's head.  A redirect and a "100 Continue" are
// responses of their own: each status line begins again.
size_t onHeader(char *data, size_t size, size_t count, void *user)
{
    HttpResponse &response = static_cast<Job *>(user)->response;
    const std::string_view line(data, size * count);
    if (line.starts_with("HTTP/")) {
        response.headers.clear();
        response.body->clear();
        // "HTTP/1.1 404 Not Found": the text after the code.  HTTP/2 has none.
        const size_t code = line.find(' ');
        const size_t text = code == std::string_view::npos ? code : line.find(' ', code + 1);
        response.statusText = text == std::string_view::npos ? std::string() : trimmed(line.substr(text));
    } else if (const size_t colon = line.find(':'); colon != std::string_view::npos && colon > 0) {
        response.headers.emplace_back(trimmed(line.substr(0, colon)), trimmed(line.substr(colon + 1)));
    }
    return size * count;
}

bool hasHeader(const HttpRequest &request, std::string_view name)
{
    return std::any_of(request.headers.begin(), request.headers.end(), [name](const auto &header) {
        return std::equal(header.first.begin(), header.first.end(), name.begin(), name.end(),
                          [](char a, char b) { return std::tolower(static_cast<unsigned char>(a)) == b; });
    });
}

// The curl handle of a job, or false when curl cannot make one.
bool prepare(Job &job)
{
    const api::Functions &c = *curl();
    api::Easy *easy = job.easy = c.easy_init();
    if (!easy)
        return false;
    const HttpRequest &request = job.request;
    job.response.body = std::make_shared<std::string>();
    c.easy_setopt(easy, api::Url, request.url.c_str());
    c.easy_setopt(easy, api::Private, &job);
    c.easy_setopt(easy, api::ErrorBuffer, job.error);
    c.easy_setopt(easy, api::NoSignal, 1L); // no signals in a process with threads
    c.easy_setopt(easy, api::WriteFunction, onBody);
    c.easy_setopt(easy, api::WriteData, &job);
    c.easy_setopt(easy, api::HeaderFunction, onHeader);
    c.easy_setopt(easy, api::HeaderData, &job);
    // Only HTTP: never a file or another protocol that this curl knows.
    // Follow redirects, but never from https to http.  A libcurl before
    // 7.85 does not know the options with names, and takes the sets of bits.
    const bool https = request.url.starts_with("https:");
    if (c.easy_setopt(easy, api::ProtocolsStr, "http,https") != api::Ok
        && c.easy_setopt(easy, api::Protocols, api::ProtocolHttp | api::ProtocolHttps) != api::Ok)
        return false;
    if (c.easy_setopt(easy, api::RedirProtocolsStr, https ? "https" : "http,https") != api::Ok
        && c.easy_setopt(easy, api::RedirProtocols, https ? api::ProtocolHttps : api::ProtocolHttp | api::ProtocolHttps) != api::Ok)
        return false;
    c.easy_setopt(easy, api::FollowLocation, 1L);
    c.easy_setopt(easy, api::MaxRedirs, 20L);
    // Every encoding this curl can decode; the body arrives decoded.
    c.easy_setopt(easy, api::AcceptEncoding, "");

    // GET, POST and HEAD are curl's own, so that a redirect changes the
    // method as HTTP says (a POST becomes a GET after 303).  Any other
    // method keeps its name.
    if (request.method == "HEAD") {
        c.easy_setopt(easy, api::NoBody, 1L);
    } else if (request.method == "POST" || request.hasBody) {
        c.easy_setopt(easy, api::Post, 1L);
        c.easy_setopt(easy, api::PostFields, request.body.data());
        c.easy_setopt(easy, api::PostFieldSizeLarge, api::Offset(request.body.size()));
        if (request.method != "POST")
            c.easy_setopt(easy, api::CustomRequest, request.method.c_str());
    } else if (request.method != "GET") {
        c.easy_setopt(easy, api::CustomRequest, request.method.c_str());
    }

    for (const auto &[name, value] : request.headers) {
        // "Name;" is how curl is told to send a header with no value.
        const std::string line = value.empty() ? name + ";" : name + ": " + value;
        job.headers = c.slist_append(job.headers, line.c_str());
    }
    // What curl would add by itself and the page did not ask for.
    job.headers = c.slist_append(job.headers, "Expect:");
    if (!hasHeader(request, "content-type"))
        job.headers = c.slist_append(job.headers, "Content-Type:");
    if (!hasHeader(request, "accept"))
        job.headers = c.slist_append(job.headers, "Accept:");
    c.easy_setopt(easy, api::HttpHeader, job.headers);
    return true;
}

// The result of a transfer that curl has ended.
void complete(Job &job, api::Code code)
{
    const api::Functions &c = *curl();
    HttpResponse &response = job.response;
    if (code != api::Ok) {
        // No HTTP response: DNS, connection, TLS, a broken body.  HTTP error statuses are responses.
        response.error = job.error[0] ? job.error : c.easy_strerror(code);
        return;
    }
    long status = 0, redirects = 0;
    char *url = nullptr;
    c.easy_getinfo(job.easy, api::ResponseCode, &status);
    c.easy_getinfo(job.easy, api::RedirectCount, &redirects);
    c.easy_getinfo(job.easy, api::EffectiveUrl, &url);
    response.status = int(status);
    response.redirected = redirects > 0;
    response.url = url ? url : job.request.url;
}

} // namespace

// The thread that runs every transfer of the process.
class CurlHttpClient::Transfers {
public:
    // The one of the process; made when there is none.
    static std::shared_ptr<Transfers> shared()
    {
        static std::mutex mutex;
        static std::weak_ptr<Transfers> current;
        std::lock_guard lock(mutex);
        std::shared_ptr<Transfers> transfers = current.lock();
        if (!transfers) {
            transfers = std::make_shared<Transfers>();
            current = transfers;
        }
        return transfers;
    }

    // Without libcurl there is no thread: every request ends at once with
    // an error that says so.
    Transfers() : m_curl(curl())
    {
        if (!m_curl)
            return;
        m_multi = m_curl->multi_init();
        // As browsers: a few connections to a host, shared by HTTP/2 streams.
        m_curl->multi_setopt(m_multi, api::MaxHostConnections, 6L);
        m_thread = std::thread([this] { run(); });
    }

    ~Transfers()
    {
        if (!m_curl)
            return;
        {
            std::lock_guard lock(m_mutex);
            m_stop = true;
        }
        m_curl->multi_wakeup(m_multi);
        m_thread.join();
        m_curl->multi_cleanup(m_multi);
    }

    void start(std::unique_ptr<Job> job)
    {
        if (!m_curl) {
            job->response.error = noCurl;
            job->deliver(std::move(job->response));
            return;
        }
        {
            std::lock_guard lock(m_mutex);
            m_starting.push_back(std::move(job));
        }
        m_curl->multi_wakeup(m_multi);
    }

    // Ends a request; its result says "aborted".  Nothing happens when it has completed.
    void abort(const void *owner, RequestId id)
    {
        if (!m_curl)
            return;
        {
            std::lock_guard lock(m_mutex);
            m_aborting.emplace_back(owner, id);
        }
        m_curl->multi_wakeup(m_multi);
    }

    // Ends every request of a client without a result, and returns when the
    // thread no longer has any of them: the client can be destroyed then.
    void forget(const void *owner)
    {
        if (!m_curl)
            return;
        std::unique_lock lock(m_mutex);
        m_forgetting.push_back(owner);
        m_curl->multi_wakeup(m_multi);
        m_forgotten.wait(lock, [&] { return std::find(m_forgetting.begin(), m_forgetting.end(), owner) == m_forgetting.end(); });
    }

private:
    void run()
    {
        const api::Functions &c = *m_curl;
        std::vector<std::unique_ptr<Job>> running;
        const auto take = [&](Job *job) {
            const auto at = std::find_if(running.begin(), running.end(), [job](const auto &other) { return other.get() == job; });
            std::unique_ptr<Job> taken = std::move(*at);
            running.erase(at);
            c.multi_remove_handle(m_multi, taken->easy);
            return taken;
        };
        for (;;) {
            std::vector<std::unique_ptr<Job>> starting;
            std::vector<std::pair<const void *, RequestId>> aborting;
            std::vector<const void *> forgetting;
            {
                std::lock_guard lock(m_mutex);
                if (m_stop)
                    break;
                starting.swap(m_starting);
                aborting.swap(m_aborting);
                forgetting = m_forgetting;
            }
            for (std::unique_ptr<Job> &job : starting) {
                if (prepare(*job) && c.multi_add_handle(m_multi, job->easy) == api::MultiOk) {
                    running.push_back(std::move(job));
                } else {
                    job->response.error = "the request could not be started";
                    job->deliver(std::move(job->response));
                }
            }
            for (const auto &[owner, id] : aborting) {
                const auto at = std::find_if(running.begin(), running.end(), [&](const auto &job) { return job->owner == owner && job->id == id; });
                if (at == running.end())
                    continue;
                const std::unique_ptr<Job> job = take(at->get());
                job->response.aborted = true;
                job->response.error = "aborted";
                job->deliver(std::move(job->response));
            }
            if (!forgetting.empty()) {
                for (size_t i = running.size(); i-- > 0;) {
                    if (std::find(forgetting.begin(), forgetting.end(), running[i]->owner) != forgetting.end())
                        take(running[i].get());
                }
                std::lock_guard lock(m_mutex);
                // What was asked for meanwhile is still to do.
                m_forgetting.erase(m_forgetting.begin(), m_forgetting.begin() + ptrdiff_t(forgetting.size()));
                // A request of such a client that waits to start is dropped too.
                std::erase_if(m_starting, [&](const auto &job) { return std::find(forgetting.begin(), forgetting.end(), job->owner) != forgetting.end(); });
                m_forgotten.notify_all();
            }

            int active = 0;
            c.multi_perform(m_multi, &active);
            int left = 0;
            while (const api::Message *message = c.multi_info_read(m_multi, &left)) {
                if (message->msg != api::MessageDone)
                    continue;
                Job *found = nullptr;
                c.easy_getinfo(message->easy_handle, api::PrivateInfo, &found);
                const api::Code code = message->data.result;
                complete(*found, code);
                const std::unique_ptr<Job> job = take(found);
                job->deliver(std::move(job->response));
            }
            // Until a socket has something, a timeout of curl's is due, or
            // curl_multi_wakeup() says there is something to do.
            c.multi_poll(m_multi, nullptr, 0, 1000, nullptr);
        }
        for (const std::unique_ptr<Job> &job : running)
            c.multi_remove_handle(m_multi, job->easy);
    }

    const api::Functions *const m_curl;
    api::Multi *m_multi = nullptr;
    std::thread m_thread;
    std::mutex m_mutex; // guards what follows
    std::condition_variable m_forgotten;
    bool m_stop = false;
    std::vector<std::unique_ptr<Job>> m_starting;
    std::vector<std::pair<const void *, RequestId>> m_aborting;
    std::vector<const void *> m_forgetting;
};

CurlHttpClient::CurlHttpClient(EventLoop &loop) : m_loop(loop), m_transfers(Transfers::shared()) {}

CurlHttpClient::~CurlHttpClient()
{
    *m_alive = false;
    // After this the transfer thread has nothing of this client, and so
    // nothing that would post to the client's loop.
    m_transfers->forget(this);
}

HttpClient::RequestId CurlHttpClient::send(const HttpRequest &request, Callback done)
{
    const RequestId id = ++m_nextId;
    m_callbacks.emplace(id, std::move(done));
    auto job = std::make_unique<Job>();
    job->owner = this;
    job->id = id;
    job->request = request;
    job->deliver = [this, id, alive = m_alive, &loop = m_loop](HttpResponse response) {
        // The body can be large: it moves with the task.
        auto shared = std::make_shared<HttpResponse>(std::move(response));
        loop.postFromAnyThread([this, id, alive, shared] {
            if (*alive)
                finished(id, std::move(*shared));
        });
    };
    m_transfers->start(std::move(job));
    return id;
}

void CurlHttpClient::abort(RequestId id)
{
    if (m_callbacks.contains(id))
        m_transfers->abort(this, id);
}

void CurlHttpClient::finished(RequestId id, HttpResponse response)
{
    const auto at = m_callbacks.find(id);
    if (at == m_callbacks.end())
        return;
    const Callback done = std::move(at->second);
    m_callbacks.erase(at);
    done(std::move(response));
}

#ifdef EWGL_CURL_HEADER
// The numbers above are libcurl's, where its header is there to compare.
namespace {
namespace check {
using namespace api;
static_assert(int(Ok) == int(CURLE_OK) && int(MultiOk) == int(CURLM_OK) && int(GlobalDefault) == int(CURL_GLOBAL_DEFAULT) && int(ErrorSize) == int(CURL_ERROR_SIZE));
static_assert(int(MessageDone) == int(CURLMSG_DONE) && int(MaxHostConnections) == int(CURLMOPT_MAX_HOST_CONNECTIONS));
static_assert(int(WriteData) == int(CURLOPT_WRITEDATA) && int(Url) == int(CURLOPT_URL) && int(ErrorBuffer) == int(CURLOPT_ERRORBUFFER) && int(PostFields) == int(CURLOPT_POSTFIELDS));
static_assert(int(HttpHeader) == int(CURLOPT_HTTPHEADER) && int(HeaderData) == int(CURLOPT_HEADERDATA) && int(CustomRequest) == int(CURLOPT_CUSTOMREQUEST));
static_assert(int(NoBody) == int(CURLOPT_NOBODY) && int(Post) == int(CURLOPT_POST) && int(FollowLocation) == int(CURLOPT_FOLLOWLOCATION) && int(MaxRedirs) == int(CURLOPT_MAXREDIRS));
static_assert(int(NoSignal) == int(CURLOPT_NOSIGNAL) && int(AcceptEncoding) == int(CURLOPT_ACCEPT_ENCODING) && int(Private) == int(CURLOPT_PRIVATE));
static_assert(int(WriteFunction) == int(CURLOPT_WRITEFUNCTION) && int(HeaderFunction) == int(CURLOPT_HEADERFUNCTION) && int(PostFieldSizeLarge) == int(CURLOPT_POSTFIELDSIZE_LARGE));
static_assert(int(EffectiveUrl) == int(CURLINFO_EFFECTIVE_URL) && int(PrivateInfo) == int(CURLINFO_PRIVATE) && int(ResponseCode) == int(CURLINFO_RESPONSE_CODE) && int(RedirectCount) == int(CURLINFO_REDIRECT_COUNT));
static_assert(int(ProtocolHttp) == int(CURLPROTO_HTTP) && int(ProtocolHttps) == int(CURLPROTO_HTTPS));
static_assert(sizeof(Message) == sizeof(CURLMsg) && offsetof(Message, easy_handle) == offsetof(CURLMsg, easy_handle) && offsetof(Message, data) == offsetof(CURLMsg, data));
static_assert(sizeof(Offset) == sizeof(curl_off_t));
#if LIBCURL_VERSION_NUM >= 0x075500
static_assert(int(ProtocolsStr) == int(CURLOPT_PROTOCOLS_STR) && int(RedirProtocolsStr) == int(CURLOPT_REDIR_PROTOCOLS_STR));
#endif
} // namespace check
} // namespace
#endif

} // namespace ewgl
