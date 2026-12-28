// The rule by which the memory watch asks the engines to collect
// (runtime/platform/memorywatch.h), on a store of 1600 units: three quarters
// are 1200, seven eighths 1400, a sixteenth 100.
#include "platform/memorywatch.h"

#include <cstdio>

using ewgl::MemoryLevels;

namespace {

int failed = 0;

void check(bool ok, const char *what)
{
    std::printf("%s - %s\n", ok ? "ok" : "not ok", what);
    if (!ok)
        ++failed;
}

} // namespace

int main()
{
    using Ask = MemoryLevels::Ask;
    const uint64_t total = 1600;
    MemoryLevels levels;
    check(levels.step(1000, total) == Ask::Nothing, "below three quarters nothing is asked");
    check(levels.step(1200, total) == Ask::Nothing, "nor at three quarters");
    check(levels.step(1201, total) == Ask::Collect, "above three quarters the engines are asked once");
    check(levels.step(1250, total) == Ask::Nothing, "not again while the use has grown by less than a sixteenth");
    check(levels.step(1301, total) == Ask::Collect, "again when it has grown by a sixteenth since the last ask");
    check(levels.step(1250, total) == Ask::Nothing, "a fall asks nothing");
    check(levels.step(1349, total) == Ask::Nothing, "the growth counts from the lowest use after the last ask");
    check(levels.step(1350, total) == Ask::Collect, "a sixteenth above that lowest use asks");
    check(levels.step(1401, total) == Ask::Nothing, "above seven eighths, but no sixteenth more: nothing");
    check(levels.step(1450, total) == Ask::CollectNow, "an ask above seven eighths is for a collection at once");
    check(levels.step(1100, total) == Ask::Nothing, "back below three quarters nothing is asked");
    check(levels.step(1500, total) == Ask::CollectNow, "and the next rise asks again, at once when it is that high");

    MemoryLevels unknown;
    check(unknown.step(5, 0) == Ask::Nothing, "a store of unknown size asks nothing");
    check(!MemoryLevels::critical(1400, total) && MemoryLevels::critical(1401, total), "critical is above seven eighths");
    check(!MemoryLevels::critical(5, 0), "a store of unknown size is never critical");

    std::printf("%d failed\n", failed);
    return failed ? 1 : 0;
}
