#include "platform/qt/qteventloop.h"

#include <QDateTime>
#include <QTimer>

#include <algorithm>
#include <chrono>
#include <cmath>

namespace ewgl {

QtEventLoop::QtEventLoop(QObject *parent) : QObject(parent), m_timeOrigin(double(QDateTime::currentMSecsSinceEpoch()))
{
    m_clock.start();
}

EventLoop::TimerId QtEventLoop::post(double ms, Task task, bool repeat)
{
    do {
        ++m_nextId;
    } while (m_nextId == 0 || m_timers.contains(m_nextId));
    const TimerId id = m_nextId;
    auto *timer = new QTimer(this);
    timer->setSingleShot(!repeat);
    timer->setTimerType(Qt::PreciseTimer);
    // QTimer counts whole milliseconds; never fire early.
    timer->setInterval(std::isfinite(ms) && ms > 0 ? int(std::min(std::ceil(ms), 2147483647.0)) : 0);
    connect(timer, &QTimer::timeout, this, [this, id, repeat, task = std::move(task)] {
        if (!repeat) {
            // Remove first: the task may post or cancel timers, including this id.
            if (QTimer *self = m_timers.take(id))
                self->deleteLater();
        }
        task();
    });
    m_timers.insert(id, timer);
    timer->start();
    return id;
}

EventLoop::TimerId QtEventLoop::postDelayed(double delayMs, Task task)
{
    return post(delayMs, std::move(task), false);
}

EventLoop::TimerId QtEventLoop::postRepeating(double intervalMs, Task task)
{
    return post(intervalMs, std::move(task), true);
}

void QtEventLoop::postFromAnyThread(Task task, double delayMs)
{
    // The delay counts from here, not from when the loop takes the call:
    // the loop may be busy until then.
    const auto posted = std::chrono::steady_clock::now();
    QMetaObject::invokeMethod(this, [this, delayMs, posted, task = std::move(task)]() mutable {
        if (delayMs > 0) {
            const double waited = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - posted).count();
            ++m_background;
            postDelayed(std::max(delayMs - waited, 0.0), [this, task = std::move(task)] {
                --m_background;
                task();
            });
        } else {
            task();
        }
    }, Qt::QueuedConnection);
}

void QtEventLoop::cancel(TimerId id)
{
    if (QTimer *timer = m_timers.take(id)) {
        timer->stop();
        timer->deleteLater();
    }
}

double QtEventLoop::now() const
{
    return double(m_clock.nsecsElapsed()) / 1e6;
}

double QtEventLoop::timeOrigin() const
{
    return m_timeOrigin;
}

} // namespace ewgl
