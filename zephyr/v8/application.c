/* The answers V8 asks of the application it is linked into
 * (src/base/platform/zephyr-application.h in the V8 tree, patch 0007).
 *
 * V8 is one library for every board.  This file is compiled with the
 * application, so the kernel configuration it sees (the layout of struct
 * k_thread, the number of CPUs, the size of malloc's heap) is the image's
 * own.  Every application that links V8 adds it.
 */

#include <zephyr/kernel.h>
#include <zephyr/arch/arm64/lib_helpers.h>
#include <zephyr/kernel/mm.h>

#include <stdbool.h>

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

/* Zephyr's own mappings are writable or executable, never both, and V8 writes
 * into its code pages while code of the same pages runs (it patches a call, or
 * another thread compiles).  So the range first gets page table entries of its
 * own, as ordinary data, and then the bit that forbids execution in the kernel
 * (PXN) is cleared in them.  Nothing else in the image becomes executable. */
#define DESC_VALID      BIT64(0)
#define DESC_TABLE      BIT64(1) /* at levels 0 to 2: the next table, not a block */
#define DESC_PXN        BIT64(53)
#define DESC_ADDRESS    GENMASK64(47, 12)
#define TABLE_BITS      9
#define LAST_LEVEL      3

BUILD_ASSERT(CONFIG_MMU_PAGE_SIZE == 4096, "The walk below is for 4 KB pages.");

/* The page table entry that maps `address`, and the bytes that it maps. */
static uint64_t *page_entry(uintptr_t address, size_t *mapped)
{
	/* The top table resolves what is left of the address bits. */
	int level = LAST_LEVEL - (CONFIG_ARM64_VA_BITS - 12 - 1) / TABLE_BITS;
	uint64_t *table = (uint64_t *)(uintptr_t)(read_ttbr0_el1() & DESC_ADDRESS);

	for (;; ++level) {
		const int shift = 12 + (LAST_LEVEL - level) * TABLE_BITS;
		uint64_t *entry = &table[(address >> shift) & BIT_MASK(TABLE_BITS)];

		if ((*entry & DESC_VALID) == 0) {
			return NULL;
		}
		if (level == LAST_LEVEL || (*entry & DESC_TABLE) == 0) {
			*mapped = BIT64(shift);
			return entry;
		}
		/* Zephyr's tables are in the image, which is mapped one to one. */
		table = (uint64_t *)(uintptr_t)(*entry & DESC_ADDRESS);
	}
}

bool v8_zephyr_set_code_memory(void *address, size_t size, bool executable)
{
	const uintptr_t end = (uintptr_t)address + size;
	size_t mapped;

	/* With user mode, each memory domain can have tables of its own. */
	if (IS_ENABLED(CONFIG_USERSPACE)) {
		return false;
	}
	if (k_mem_update_flags(address, size, K_MEM_PERM_RW | K_MEM_CACHE_WB) != 0) {
		return false;
	}
	if (!executable) {
		return true;
	}
	/* Every entry is checked before one is changed, so that a refusal leaves
	 * no part of the range executable. */
	for (uintptr_t at = (uintptr_t)address; at < end; at += mapped) {
		const uint64_t *entry = page_entry(at, &mapped);

		/* An entry that maps more than the range would open the rest too. */
		if (entry == NULL || (at & (mapped - 1)) != 0 || mapped > end - at) {
			return false;
		}
	}
	for (uintptr_t at = (uintptr_t)address; at < end; at += mapped) {
		*page_entry(at, &mapped) &= ~DESC_PXN;
	}
	__asm__ volatile("dsb ishst; tlbi vmalle1is; dsb ish; isb" : : : "memory");
	return true;
}
