#include "platform/memorywatch.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>

#if defined(__linux__) && !defined(__ZEPHYR__)
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <fstream>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#endif

namespace ewgl {

bool memoryLog()
{
    static const bool log = [] {
        const char *choice = std::getenv("EWGL_MEMORY_WATCH");
        return choice && !std::strcmp(choice, "log");
    }();
    return log;
}

bool MemoryLevels::critical(uint64_t used, uint64_t total)
{
    return total && used > total / 8 * 7;
}

MemoryLevels::Ask MemoryLevels::step(uint64_t used, uint64_t total)
{
    const uint64_t high = total / 4 * 3, growth = total / 16;
    if (!total || used <= high) {
        m_high = false;
        return Ask::Nothing;
    }
    const Ask ask = critical(used, total) ? Ask::CollectNow : Ask::Collect;
    if (!m_high) {
        m_high = true;
        m_mark = used;
        return ask;
    }
    m_mark = std::min(m_mark, used);
    if (used - m_mark < growth)
        return Ask::Nothing;
    m_mark = used;
    return ask;
}

#if defined(__linux__) && !defined(__ZEPHYR__)

namespace {

struct Use {
    uint64_t used = 0, total = 0;
};

// The value of `key` in a file of "key value" lines, in the file's unit.
std::optional<uint64_t> valueOf(const std::string &text, const char *key)
{
    const size_t length = std::strlen(key);
    size_t at = 0;
    while (at < text.size()) {
        const size_t end = std::min(text.find('\n', at), text.size());
        if (text.compare(at, length, key) == 0 && at + length < end && (text[at + length] == ' ' || text[at + length] == ':'))
            return std::strtoull(text.c_str() + at + length + 1, nullptr, 10);
        at = end + 1;
    }
    return std::nullopt;
}

std::optional<std::string> read(const std::string &file)
{
    std::ifstream in(file);
    if (!in)
        return std::nullopt;
    std::ostringstream text;
    text << in.rdbuf();
    return text.str();
}

// The machine: what the kernel says is available counts as free
// (MemAvailable: free pages and what it can take back from its caches).
std::optional<Use> machineUse()
{
    const auto text = read("/proc/meminfo");
    if (!text)
        return std::nullopt;
    const auto total = valueOf(*text, "MemTotal"), available = valueOf(*text, "MemAvailable");
    if (!total || !available)
        return std::nullopt;
    return Use{(*total - std::min(*total, *available)) * 1024, *total * 1024};
}

// The directory of the process's control group (version 2), or empty.
// Inside a container that is the root of what the container sees.
std::string groupDirectory()
{
    const auto text = read("/proc/self/cgroup");
    if (!text)
        return {};
    // Version 2 has one line, "0::/path".
    const size_t at = text->find("0::");
    if (at == std::string::npos || (at && (*text)[at - 1] != '\n'))
        return {};
    const size_t end = std::min(text->find('\n', at), text->size());
    return "/sys/fs/cgroup" + text->substr(at + 3, end - at - 3);
}

// The control group, when it has a limit.  Its file cache that is not in
// use counts as free: the kernel takes it back before the limit is hit.
std::optional<Use> groupUse(const std::string &directory)
{
    if (directory.empty())
        return std::nullopt;
    const auto max = read(directory + "/memory.max"), current = read(directory + "/memory.current");
    if (!max || !current || max->compare(0, 3, "max") == 0)
        return std::nullopt;
    const uint64_t total = std::strtoull(max->c_str(), nullptr, 10);
    uint64_t used = std::strtoull(current->c_str(), nullptr, 10);
    if (const auto stat = read(directory + "/memory.stat"))
        used -= std::min(used, valueOf(*stat, "inactive_file").value_or(0));
    return Use{used, total};
}

class Watch
{
public:
    Watch(void (*pressure)(bool), bool log)
        : m_pressure(pressure), m_log(log), m_group(groupDirectory()), m_thread([this] { run(); })
    {
    }
    ~Watch()
    {
        {
            std::lock_guard lock(m_mutex);
            m_stop = true;
        }
        m_wake.notify_all();
        m_thread.join();
    }

private:
    void run()
    {
        std::unique_lock lock(m_mutex);
        // Often enough for a page that loads: it can take a hundred
        // megabytes in a second.  Reading the files takes well under 0.1 ms.
        while (!m_wake.wait_for(lock, std::chrono::milliseconds(250), [this] { return m_stop; })) {
            const auto machine = machineUse(), group = groupUse(m_group);
            MemoryLevels::Ask ask = MemoryLevels::Ask::Nothing;
            if (machine)
                ask = std::max(ask, m_machine.step(machine->used, machine->total));
            if (group)
                ask = std::max(ask, m_groupLevels.step(group->used, group->total));
            if (ask == MemoryLevels::Ask::Nothing)
                continue;
            // One store asks; how it is to be done is by the fuller one.
            const bool critical = (machine && MemoryLevels::critical(machine->used, machine->total)) || (group && MemoryLevels::critical(group->used, group->total));
            if (m_log) {
                const auto megabytes = [](uint64_t bytes) { return static_cast<unsigned long long>(bytes >> 20); };
                const Use none;
                fprintf(stderr, "ewgl: memory: in use %llu of %llu MB of the machine, %llu of %llu MB of the control group: the engines are asked to collect %s\n",
                        megabytes(machine.value_or(none).used), megabytes(machine.value_or(none).total), megabytes(group.value_or(none).used),
                        megabytes(group.value_or(none).total), critical ? "at once" : "in steps");
            }
            m_pressure(critical);
        }
    }

    void (*const m_pressure)(bool);
    const bool m_log;
    const std::string m_group;
    MemoryLevels m_machine, m_groupLevels;
    std::mutex m_mutex;
    std::condition_variable m_wake;
    bool m_stop = false;
    std::thread m_thread; // the last member: it uses the others
};

} // namespace

uint64_t machineMemory()
{
    const auto machine = machineUse(), group = groupUse(groupDirectory());
    const uint64_t total = machine ? machine->total : 0;
    return group && (!total || group->total < total) ? group->total : total;
}

void startMemoryWatch(void (*pressure)(bool critical))
{
    const char *choice = std::getenv("EWGL_MEMORY_WATCH");
    if (choice && !std::strcmp(choice, "off"))
        return;
    // Ends with the process (the thread is joined when the statics go).
    static Watch watch(pressure, memoryLog());
}

#else

uint64_t machineMemory()
{
    return 0;
}

void startMemoryWatch(void (*)(bool)) {}

#endif

} // namespace ewgl
