// ewgl::EventLoop on the Qt event loop of the thread that creates it.

#pragma once

#include "platform/eventloop.h"

#include <QElapsedTimer>
#include <QHash>
#include <QObject>

class QTimer;

namespace ewgl {

class QtEventLoop : public QObject, public EventLoop {
public:
    explicit QtEventLoop(QObject *parent = nullptr);

    TimerId postDelayed(double delayMs, Task task) override;
    TimerId postRepeating(double intervalMs, Task task) override;
    void postFromAnyThread(Task task, double delayMs = 0) override;
    void cancel(TimerId id) override;
    double now() const override;
    double timeOrigin() const override;

    // Tasks posted with postDelayed or postRepeating that have neither run nor
    // been cancelled.  Tasks from postFromAnyThread are not counted: the engine
    // keeps posting housekeeping work of its own.
    int pendingCount() const { return int(m_timers.size()) - m_background; }

private:
    TimerId post(double ms, Task task, bool repeat);

    QHash<TimerId, QTimer *> m_timers;
    QElapsedTimer m_clock;
    double m_timeOrigin;
    TimerId m_nextId = 0;
    int m_background = 0;
};

} // namespace ewgl
