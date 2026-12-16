// When malloc cannot give operator new its memory, the image stops with a line
// that says so.  Without this, operator new throws std::bad_alloc; nothing
// catches it, and the C++ library of the Zephyr SDK ends in abort() without a
// message.  printk() is used because it needs no memory.

#include <cstdlib>
#include <new>
#include <zephyr/kernel.h>
#include <zephyr/sys/mem_stats.h>
#include <zephyr/sys/printk.h>

extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);

namespace {

[[noreturn]] void outOfMemory()
{
#ifdef CONFIG_SYS_HEAP_RUNTIME_STATS
    sys_memory_stats stats{};
    if (malloc_runtime_stats_get(&stats) == 0) {
        printk("out of memory: operator new found no block in malloc (%zu KB in use, %zu KB free, at most %zu KB in use)\n",
               stats.allocated_bytes >> 10, stats.free_bytes >> 10, stats.max_allocated_bytes >> 10);
        std::abort();
    }
#endif
    printk("out of memory: operator new found no block in malloc\n");
    std::abort();
}

[[maybe_unused]] const std::new_handler previousHandler = std::set_new_handler(outOfMemory);

} // namespace
