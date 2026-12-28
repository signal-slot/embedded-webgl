// Tells the engines when the machine runs short of memory.
//
// A JavaScript engine collects its garbage by its own limits.  They do not
// know how much memory the machine has left: a page keeps hundreds of
// megabytes of garbage (arrays, canvases, images that nothing refers to any
// more) while the machine has no memory for the page's next buffer.  On a
// board whose GPU takes its memory from the same RAM, the GPU's memory is
// part of that.  A browser has a memory pressure monitor for this.
//
// The watch reads how much memory is in use, of the machine and of the
// process's control group (a container's limit), and asks the engines to
// collect by the rule of MemoryLevels.

#pragma once

#include <cstdint>

namespace ewgl {

// When to ask, from how much of a store of memory is in use.  The rule is
// the one of the page pool on Zephyr (zephyr/v8/application.c):
//   - when the use goes above three quarters;
//   - then each time it has grown by a sixteenth of the store since the
//     engines were last asked, or since its lowest use after that;
//   - above seven eighths the collection is to be done at once.
// Below three quarters nothing is asked, and the next rise asks again.
class MemoryLevels
{
public:
    enum class Ask {
        Nothing,
        Collect,    // in steps
        CollectNow, // at once
    };

    Ask step(uint64_t used, uint64_t total);

    // Whether this much use is above seven eighths.
    static bool critical(uint64_t used, uint64_t total);

private:
    bool m_high = false;
    uint64_t m_mark = 0;
};

// The memory that the process can use, in bytes: the machine's, or the limit
// of the process's control group when that is less.  0 when it is not known
// (not Linux).
uint64_t machineMemory();

// Whether the environment asks for a line on standard error for what is done
// about memory (EWGL_MEMORY_WATCH=log).
bool memoryLog();

// Starts the watch, once for the process; later calls do nothing.
// `pressure(critical)` is called on the watch's own thread, with `critical`
// when the machine or the control group is above seven eighths.  On Linux only:
// elsewhere it does nothing.  In the environment, EWGL_MEMORY_WATCH=off
// keeps it off (for measurements), and EWGL_MEMORY_WATCH=log prints each
// time it asks on the error output.
void startMemoryWatch(void (*pressure)(bool critical));

} // namespace ewgl
