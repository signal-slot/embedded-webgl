#include "platform/qt/qtthreadfactory.h"

#include "platform/qt/qteventloop.h"
#include "platform/native/localdata.h"
#ifdef EWGL_NO_NETWORK
#include "platform/native/offlinehttpclient.h"
#else
#include "platform/qt/qthttpclient.h"
#endif

#include <QMutex>
#include <QThread>
#include <QWaitCondition>

#include <vector>

namespace ewgl {

namespace {

class Thread : public QThread, public WorkerThread {
public:
    Thread(std::function<void(const Platform &)> start, std::function<void()> stop) : m_start(std::move(start)), m_stop(std::move(stop))
    {
        // The creating thread does not wait for the new one to be ready (a
        // worker takes tens of milliseconds to set up); what is posted in
        // the meantime is kept and runs first.
        QThread::start();
    }

    ~Thread() override
    {
        {
            QMutexLocker lock(&m_mutex);
            m_stopping = true;
            m_waiting.clear();
            // The loop must exist before it can be told to end.
            while (!m_loop && !m_finished)
                m_ready.wait(&m_mutex);
        }
        quit();
        wait();
    }

    void post(std::function<void()> task) override
    {
        QMutexLocker lock(&m_mutex);
        if (m_stopping || m_finished)
            return;
        if (!m_loop) {
            m_waiting.push_back(std::move(task));
            return;
        }
        QMetaObject::invokeMethod(m_loop, std::move(task), Qt::QueuedConnection);
    }

protected:
    void run() override
    {
        {
            QtEventLoop loop;
#ifdef EWGL_NO_NETWORK
            OfflineHttpClient http(loop);
#else
            QtHttpClient http;
#endif
            LocalDataHttpClient local(loop, http); // the data that came with the device, if any
            m_start(Platform{loop, &local, nullptr}); // no nested workers
            {
                QMutexLocker lock(&m_mutex);
                m_loop = &loop;
                for (std::function<void()> &task : m_waiting)
                    QMetaObject::invokeMethod(m_loop, std::move(task), Qt::QueuedConnection);
                m_waiting.clear();
                m_ready.wakeAll();
            }
            exec();
            {
                QMutexLocker lock(&m_mutex);
                m_loop = nullptr;
            }
            m_stop();
        }
        QMutexLocker lock(&m_mutex);
        m_finished = true;
        m_ready.wakeAll();
    }

private:
    std::function<void(const Platform &)> m_start;
    std::function<void()> m_stop;
    QMutex m_mutex;
    QWaitCondition m_ready;
    QtEventLoop *m_loop = nullptr;
    std::vector<std::function<void()>> m_waiting; // posted before the loop existed
    bool m_stopping = false;
    bool m_finished = false;
};

} // namespace

std::unique_ptr<WorkerThread> QtThreadFactory::start(std::function<void(const Platform &)> start, std::function<void()> stop)
{
    return std::make_unique<Thread>(std::move(start), std::move(stop));
}

} // namespace ewgl
