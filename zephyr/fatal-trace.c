/* What called the function that ended in a fatal error, for an image that
 * cannot be run under a debugger (a board), or whose error does not come
 * back under one.
 *
 * Zephyr prints the registers of the faulting thread.  After abort() they
 * say nothing: the link register points into abort() itself.  This handler
 * also prints the words of that thread's stack that are addresses of code,
 * innermost first.  Not every one is a return address of the calls that led
 * here (a stack keeps old words), but those calls are among them, in order:
 *
 *   aarch64-zephyr-elf-addr2line -f -C -e zephyr/zephyr.elf <the addresses>
 *
 * An application takes it with ewgl_zephyr_fatal_trace() (runtime.cmake).
 * Not for an image whose board layer has a fatal handler of its own.
 */

#include <zephyr/fatal.h>
#include <zephyr/kernel.h>
#include <zephyr/logging/log_ctrl.h>
#include <zephyr/linker/linker-defs.h>
#include <zephyr/sys/printk.h>

#define FATAL_TRACE_WORDS 96
/* Addresses in one line of the output. */
#define FATAL_TRACE_LINE 4

void k_sys_fatal_error_handler(unsigned int reason, const struct arch_esf *esf)
{
	/* A thread runs in EL1 on SP_EL1, and the exception was taken on the
	 * same stack: the saved registers lie on it, and what the thread had
	 * pushed begins right after them. */
	const struct k_thread *thread = k_current_get();
	const uintptr_t low = thread->stack_info.start;
	const uintptr_t high = low + thread->stack_info.size;
	uintptr_t sp = esf ? (uintptr_t)esf + sizeof(*esf) : 0;
	unsigned int printed = 0;

	/* The log is written out first and is synchronous from here on:
	 * queued, it dropped messages and cut this trace into pieces. */
	LOG_PANIC();

	printk("fatal-trace: reason %u, thread %p (%s), sp %p in %p..%p\n", reason, thread,
	       k_thread_name_get((k_tid_t)thread) ? k_thread_name_get((k_tid_t)thread) : "?",
	       (void *)sp, (void *)low, (void *)high);
	if (sp < low || sp >= high) {
		printk("fatal-trace: the stack pointer is not in the thread's stack\n");
	} else {
		/* One whole line for each printk: a line put together from
		 * several calls was cut by other messages of the log. */
		uintptr_t line[FATAL_TRACE_LINE];
		unsigned int count = 0;

		for (sp &= ~(uintptr_t)7; sp < high && printed < FATAL_TRACE_WORDS; sp += sizeof(uintptr_t)) {
			const uintptr_t word = *(const uintptr_t *)sp;

			if (word < (uintptr_t)__text_region_start || word >= (uintptr_t)__text_region_end) {
				continue;
			}
			line[count++] = word;
			printed++;
			if (count == FATAL_TRACE_LINE) {
				printk("fatal-trace: %p %p %p %p\n", (void *)line[0], (void *)line[1],
				       (void *)line[2], (void *)line[3]);
				count = 0;
			}
		}
		for (unsigned int i = 0; i < count; i++) {
			printk("fatal-trace: %p\n", (void *)line[i]);
		}
	}
	k_fatal_halt(reason);
}
