#include "platform/native/eventloop.h"

#include <algorithm>
#include <cmath>
#include <vector>

namespace ewgl {

NativeEventLoop::NativeEventLoop()
    : m_start(Clock::now()),
      m_timeOrigin(std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count())
{
}

NativeEventLoop::Clock::duration NativeEventLoop::toDuration(double ms)
{
    if (!std::isfinite(ms) || ms <= 0)
        return Clock::duration::zero();
    // A delay too long for the clock is as long as the clock allows: about 24 days are enough.
    const double capped = std::min(ms, 2147483647.0);
    // Never early: round up to the clock's unit.
    return std::chrono::ceil<Clock::duration>(std::chrono::duration<double, std::milli>(capped));
}

EventLoop::TimerId NativeEventLoop::post(double ms, Task task, bool repeat, bool background)
{
    do {
        ++m_nextId;
    } while (m_nextId == 0 || m_timers.contains(m_nextId));
    Timer timer;
    timer.interval = toDuration(ms);
    timer.due = Clock::now() + timer.interval;
    timer.order = m_nextOrder++;
    timer.repeat = repeat;
    timer.background = background;
    timer.task = std::move(task);
    if (background)
        ++m_background;
    m_timers.emplace(m_nextId, std::move(timer));
    return m_nextId;
}

EventLoop::TimerId NativeEventLoop::postDelayed(double delayMs, Task task)
{
    return post(delayMs, std::move(task), false, false);
}

EventLoop::TimerId NativeEventLoop::postRepeating(double intervalMs, Task task)
{
    return post(intervalMs, std::move(task), true, false);
}

void NativeEventLoop::postFromAnyThread(Task task, double delayMs)
{
    {
        std::lock_guard lock(m_mutex);
        m_incoming.push_back({std::move(task), delayMs, delayMs > 0 ? Clock::now() + toDuration(delayMs) : Clock::time_point{}});
    }
    m_wake.notify_one();
}

void NativeEventLoop::cancel(TimerId id)
{
    const auto it = m_timers.find(id);
    if (it == m_timers.end())
        return;
    if (it->second.background)
        --m_background;
    m_timers.erase(it);
}

double NativeEventLoop::now() const
{
    return std::chrono::duration<double, std::milli>(Clock::now() - m_start).count();
}

double NativeEventLoop::timeOrigin() const
{
    return m_timeOrigin;
}

void NativeEventLoop::quit(int code)
{
    {
        std::lock_guard lock(m_mutex);
        if (m_quit)
            return; // the first code stays
        m_quit = true;
        m_code = code;
    }
    m_wake.notify_one();
}

int NativeEventLoop::run()
{
    const auto quitting = [this] {
        std::lock_guard lock(m_mutex);
        return m_quit;
    };
    for (;;) {
        // What other threads posted, in the order they posted it.
        std::deque<Incoming> incoming;
        {
            std::unique_lock lock(m_mutex);
            if (m_quit)
                return m_code;
            incoming.swap(m_incoming);
        }
        for (Incoming &entry : incoming) {
            if (entry.delayMs > 0) {
                const TimerId id = post(entry.delayMs, std::move(entry.task), false, true);
                m_timers.at(id).due = entry.due;
            } else {
                entry.task();
                if (quitting())
                    return m_code;
            }
        }

        // The timers that are due now, earliest first.  One that a task posts
        // meanwhile waits for the next round, so that timers of no delay
        // cannot keep the other threads' tasks from running.
        const Clock::time_point time = Clock::now();
        std::vector<std::pair<TimerId, uint64_t>> due;
        for (const auto &[id, timer] : m_timers) {
            if (timer.due <= time)
                due.emplace_back(id, timer.order);
        }
        std::sort(due.begin(), due.end(), [this](const auto &a, const auto &b) {
            const Timer &x = m_timers.at(a.first), &y = m_timers.at(b.first);
            return x.due != y.due ? x.due < y.due : x.order < y.order;
        });
        for (const auto &[id, order] : due) {
            // An earlier task may have cancelled it, and the id may belong to a new timer by now.
            const auto it = m_timers.find(id);
            if (it == m_timers.end() || it->second.order != order)
                continue;
            Task task;
            if (it->second.repeat) {
                // From now, not from when it was due: a loop that fell behind does not run the task in bursts.
                it->second.due = Clock::now() + it->second.interval;
                task = it->second.task;
            } else {
                // Removed first: the task may post or cancel timers, including this id.
                task = std::move(it->second.task);
                if (it->second.background)
                    --m_background;
                m_timers.erase(it);
            }
            task();
            if (quitting())
                return m_code;
        }

        // Sleep until the next timer is due or another thread posts.
        std::unique_lock lock(m_mutex);
        if (m_quit)
            return m_code;
        if (!m_incoming.empty())
            continue;
        if (m_timers.empty()) {
            m_wake.wait(lock);
            continue;
        }
        Clock::time_point next = Clock::time_point::max();
        for (const auto &[id, timer] : m_timers)
            next = std::min(next, timer.due);
        if (next > Clock::now())
            m_wake.wait_until(lock, next);
    }
}

} // namespace ewgl
