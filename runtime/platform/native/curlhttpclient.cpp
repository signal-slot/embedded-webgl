#include "platform/native/curlhttpclient.h"

#include <curl/curl.h>

#include <algorithm>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <vector>

namespace ewgl {

namespace {

// One request, from send() until its result is handed over.  The transfer
// thread owns the curl handle; the strings curl points into live here.
struct Job {
    const void *owner = nullptr; // the client
    HttpClient::RequestId id = 0;
    HttpRequest request;
    // Gives the result to the client, on its thread.  Called once, by the transfer thread.
    std::function<void(HttpResponse)> deliver;

    CURL *easy = nullptr;
    curl_slist *headers = nullptr;
    char error[CURL_ERROR_SIZE] = "";
    HttpResponse response;

    ~Job()
    {
        if (easy)
            curl_easy_cleanup(easy);
        curl_slist_free_all(headers);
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
    CURL *easy = job.easy = curl_easy_init();
    if (!easy)
        return false;
    const HttpRequest &request = job.request;
    job.response.body = std::make_shared<std::string>();
    curl_easy_setopt(easy, CURLOPT_URL, request.url.c_str());
    curl_easy_setopt(easy, CURLOPT_PRIVATE, &job);
    curl_easy_setopt(easy, CURLOPT_ERRORBUFFER, job.error);
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L); // no signals in a process with threads
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, onBody);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, &job);
    curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, onHeader);
    curl_easy_setopt(easy, CURLOPT_HEADERDATA, &job);
    curl_easy_setopt(easy, CURLOPT_PROTOCOLS_STR, "http,https");
    // Follow redirects, but never from https to http.
    curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(easy, CURLOPT_MAXREDIRS, 20L);
    curl_easy_setopt(easy, CURLOPT_REDIR_PROTOCOLS_STR, request.url.starts_with("https:") ? "https" : "http,https");
    // Every encoding this curl can decode; the body arrives decoded.
    curl_easy_setopt(easy, CURLOPT_ACCEPT_ENCODING, "");

    // GET, POST and HEAD are curl's own, so that a redirect changes the
    // method as HTTP says (a POST becomes a GET after 303).  Any other
    // method keeps its name.
    if (request.method == "HEAD") {
        curl_easy_setopt(easy, CURLOPT_NOBODY, 1L);
    } else if (request.method == "POST" || request.hasBody) {
        curl_easy_setopt(easy, CURLOPT_POST, 1L);
        curl_easy_setopt(easy, CURLOPT_POSTFIELDS, request.body.data());
        curl_easy_setopt(easy, CURLOPT_POSTFIELDSIZE_LARGE, curl_off_t(request.body.size()));
        if (request.method != "POST")
            curl_easy_setopt(easy, CURLOPT_CUSTOMREQUEST, request.method.c_str());
    } else if (request.method != "GET") {
        curl_easy_setopt(easy, CURLOPT_CUSTOMREQUEST, request.method.c_str());
    }

    for (const auto &[name, value] : request.headers) {
        // "Name;" is how curl is told to send a header with no value.
        const std::string line = value.empty() ? name + ";" : name + ": " + value;
        job.headers = curl_slist_append(job.headers, line.c_str());
    }
    // What curl would add by itself and the page did not ask for.
    job.headers = curl_slist_append(job.headers, "Expect:");
    if (!hasHeader(request, "content-type"))
        job.headers = curl_slist_append(job.headers, "Content-Type:");
    if (!hasHeader(request, "accept"))
        job.headers = curl_slist_append(job.headers, "Accept:");
    curl_easy_setopt(easy, CURLOPT_HTTPHEADER, job.headers);
    return true;
}

// The result of a transfer that curl has ended.
void complete(Job &job, CURLcode code)
{
    HttpResponse &response = job.response;
    if (code != CURLE_OK) {
        // No HTTP response: DNS, connection, TLS, a broken body.  HTTP error statuses are responses.
        response.error = job.error[0] ? job.error : curl_easy_strerror(code);
        return;
    }
    long status = 0, redirects = 0;
    char *url = nullptr;
    curl_easy_getinfo(job.easy, CURLINFO_RESPONSE_CODE, &status);
    curl_easy_getinfo(job.easy, CURLINFO_REDIRECT_COUNT, &redirects);
    curl_easy_getinfo(job.easy, CURLINFO_EFFECTIVE_URL, &url);
    response.status = int(status);
    response.redirected = redirects > 0;
    response.url = url ? url : job.request.url;
}

void initializeCurlOnce()
{
    static std::once_flag once;
    std::call_once(once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });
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

    Transfers()
    {
        initializeCurlOnce();
        m_multi = curl_multi_init();
        // As browsers: a few connections to a host, shared by HTTP/2 streams.
        curl_multi_setopt(m_multi, CURLMOPT_MAX_HOST_CONNECTIONS, 6L);
        m_thread = std::thread([this] { run(); });
    }

    ~Transfers()
    {
        {
            std::lock_guard lock(m_mutex);
            m_stop = true;
        }
        curl_multi_wakeup(m_multi);
        m_thread.join();
        curl_multi_cleanup(m_multi);
    }

    void start(std::unique_ptr<Job> job)
    {
        {
            std::lock_guard lock(m_mutex);
            m_starting.push_back(std::move(job));
        }
        curl_multi_wakeup(m_multi);
    }

    // Ends a request; its result says "aborted".  Nothing happens when it has completed.
    void abort(const void *owner, RequestId id)
    {
        {
            std::lock_guard lock(m_mutex);
            m_aborting.emplace_back(owner, id);
        }
        curl_multi_wakeup(m_multi);
    }

    // Ends every request of a client without a result, and returns when the
    // thread no longer has any of them: the client can be destroyed then.
    void forget(const void *owner)
    {
        std::unique_lock lock(m_mutex);
        m_forgetting.push_back(owner);
        curl_multi_wakeup(m_multi);
        m_forgotten.wait(lock, [&] { return std::find(m_forgetting.begin(), m_forgetting.end(), owner) == m_forgetting.end(); });
    }

private:
    void run()
    {
        std::vector<std::unique_ptr<Job>> running;
        const auto take = [&](Job *job) {
            const auto at = std::find_if(running.begin(), running.end(), [job](const auto &other) { return other.get() == job; });
            std::unique_ptr<Job> taken = std::move(*at);
            running.erase(at);
            curl_multi_remove_handle(m_multi, taken->easy);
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
                if (prepare(*job) && curl_multi_add_handle(m_multi, job->easy) == CURLM_OK) {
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
            curl_multi_perform(m_multi, &active);
            int left = 0;
            while (const CURLMsg *message = curl_multi_info_read(m_multi, &left)) {
                if (message->msg != CURLMSG_DONE)
                    continue;
                Job *found = nullptr;
                curl_easy_getinfo(message->easy_handle, CURLINFO_PRIVATE, &found);
                const CURLcode code = message->data.result;
                complete(*found, code);
                const std::unique_ptr<Job> job = take(found);
                job->deliver(std::move(job->response));
            }
            // Until a socket has something, a timeout of curl's is due, or
            // curl_multi_wakeup() says there is something to do.
            curl_multi_poll(m_multi, nullptr, 0, 1000, nullptr);
        }
        for (const std::unique_ptr<Job> &job : running)
            curl_multi_remove_handle(m_multi, job->easy);
    }

    CURLM *m_multi = nullptr;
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

} // namespace ewgl
