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

// zephyr/v8/page-pool.h, declared here because not every image has V8's pool.
struct v8_page_pool_stats {
    size_t size, in_use, peak;
    unsigned missed, pressure, critical;
};
extern "C" __attribute__((weak)) void v8_page_pool_get_stats(v8_page_pool_stats *stats);

// The memory of the image in one line, for a message about a stop for lack of
// memory (runtime/engine/v8/engine_v8.cpp calls it when V8 gives up).
extern "C" void ewgl_print_memory(void)
{
#ifdef CONFIG_SYS_HEAP_RUNTIME_STATS
    sys_memory_stats stats{};
    if (malloc_runtime_stats_get(&stats) == 0)
        printk("memory: malloc %zu KB in use, %zu KB free, at most %zu KB in use\n", stats.allocated_bytes >> 10, stats.free_bytes >> 10,
               stats.max_allocated_bytes >> 10);
#endif
    if (v8_page_pool_get_stats) {
        v8_page_pool_stats pool{};
        v8_page_pool_get_stats(&pool);
        printk("memory: V8's page pool %zu of %zu KB in use, at most %zu KB, %u blocks from malloc\n", pool.in_use >> 10, pool.size >> 10, pool.peak >> 10,
               pool.missed);
    }
}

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
