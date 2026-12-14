#include "platform/native/threadfactory.h"

#include "platform/native/eventloop.h"

#include <condition_variable>
#include <mutex>
#include <thread>
#include <vector>

namespace ewgl {

namespace {

class Thread : public WorkerThread {
public:
    Thread(std::function<void(const Platform &)> start, std::function<void()> stop,
           std::function<std::unique_ptr<HttpClient>(EventLoop &)> http)
        : m_start(std::move(start)), m_stop(std::move(stop)), m_http(std::move(http))
    {
        // The creating thread does not wait for the new one to be ready (a
        // worker takes tens of milliseconds to set up); what is posted in
        // the meantime is kept and runs first.
        m_thread = std::thread([this] { run(); });
    }

    ~Thread() override
    {
        {
            std::unique_lock lock(m_mutex);
            m_stopping = true;
            m_waiting.clear();
            // The loop must exist before it can be told to end.
            m_ready.wait(lock, [this] { return m_loop || m_finished; });
            // Under the lock: the thread takes it before the loop goes away.
            if (m_loop)
                m_loop->quit();
        }
        m_thread.join();
    }

    void post(std::function<void()> task) override
    {
        std::lock_guard lock(m_mutex);
        if (m_stopping || m_finished)
            return;
        if (!m_loop) {
            m_waiting.push_back(std::move(task));
            return;
        }
        m_loop->postFromAnyThread(std::move(task));
    }

private:
    void run()
    {
        {
            NativeEventLoop loop;
            const std::unique_ptr<HttpClient> http = m_http ? m_http(loop) : nullptr;
            m_start(Platform{loop, http.get(), nullptr}); // no nested workers
            {
                std::lock_guard lock(m_mutex);
                m_loop = &loop;
                for (std::function<void()> &task : m_waiting)
                    loop.postFromAnyThread(std::move(task));
                m_waiting.clear();
            }
            m_ready.notify_all();
            loop.run();
            {
                std::lock_guard lock(m_mutex);
                m_loop = nullptr;
            }
            m_stop();
        }
        {
            std::lock_guard lock(m_mutex);
            m_finished = true;
        }
        m_ready.notify_all();
    }

    std::function<void(const Platform &)> m_start;
    std::function<void()> m_stop;
    std::function<std::unique_ptr<HttpClient>(EventLoop &)> m_http;
    std::mutex m_mutex;
    std::condition_variable m_ready;
    NativeEventLoop *m_loop = nullptr;
    std::vector<std::function<void()>> m_waiting; // posted before the loop existed
    bool m_stopping = false;
    bool m_finished = false;
    std::thread m_thread; // the last member: the thread uses the others
};

} // namespace

NativeThreadFactory::NativeThreadFactory(std::function<std::unique_ptr<HttpClient>(EventLoop &)> http) : m_http(std::move(http)) {}

std::unique_ptr<WorkerThread> NativeThreadFactory::start(std::function<void(const Platform &)> start, std::function<void()> stop)
{
    return std::make_unique<Thread>(std::move(start), std::move(stop), m_http);
}

} // namespace ewgl
