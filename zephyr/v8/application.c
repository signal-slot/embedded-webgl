/* The answers V8 asks of the application it is linked into
 * (src/base/platform/zephyr-application.h in the V8 tree, patch 0007).
 *
 * V8 is one library for every board.  This file is compiled with the
 * application, so the kernel configuration it sees (the layout of struct
 * k_thread, the number of CPUs, the size of malloc's heap) is the image's
 * own.  Every application that links V8 adds it.
 */

#include <zephyr/kernel.h>

#if !defined(CONFIG_THREAD_STACK_INFO)
#error "V8 needs CONFIG_THREAD_STACK_INFO to find the stack of a thread."
#endif

void v8_zephyr_current_stack(uintptr_t *low, uintptr_t *high)
{
	const struct k_thread *thread = k_current_get();

	*low = thread->stack_info.start;
	*high = thread->stack_info.start + thread->stack_info.size;
}

void v8_zephyr_name_current_thread(const char *name)
{
#if defined(CONFIG_THREAD_NAME)
	k_thread_name_set(k_current_get(), name);
#else
	ARG_UNUSED(name);
#endif
}

int v8_zephyr_cpu_count(void)
{
	return (int)arch_num_cpus();
}

int64_t v8_zephyr_memory_bytes(void)
{
	/* V8's pages come from malloc.  A heap that takes all free RAM has no
	 * size at build time. */
#if defined(CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE) && CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE > 0
	return CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE;
#else
	return 0;
#endif
}
