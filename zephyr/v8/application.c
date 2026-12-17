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
#include <stdlib.h>

#include "page-pool.h"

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
	/* V8's blocks come from the page pool and from malloc (below).  V8
	 * sizes its heap limits from this.  A malloc heap that takes all free
	 * RAM has no size at build time. */
#if defined(CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE) && CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE > 0
	int64_t bytes = CONFIG_COMMON_LIBC_MALLOC_ARENA_SIZE;

#if defined(CONFIG_EWGL_V8_PAGE_POOL_MB)
	bytes += (int64_t)CONFIG_EWGL_V8_PAGE_POOL_MB * 1024 * 1024;
#endif
	return bytes;
#else
	return 0;
#endif
}

/* V8's blocks (patch 0009).  Its heap pages are 256 kB at a multiple of
 * 256 kB.  Zephyr's heap serves such a request from a free piece of the size
 * plus the alignment and gives the two ends back, so in a heap shared with
 * the program's small blocks the free memory soon is in pieces too small for a
 * page: a Mapbox GL JS map on the Verdin AM62P failed to get one with 35 MB
 * free.
 *
 * With CONFIG_EWGL_V8_PAGE_POOL_MB, blocks of 256 kB or more come from a pool
 * of their own, in units of 256 kB.  Nothing else is in it, so any free run of
 * units is usable.  When the pool is full, and for smaller blocks, malloc's
 * heap serves as before. */
#if defined(CONFIG_EWGL_V8_PAGE_POOL_MB) && CONFIG_EWGL_V8_PAGE_POOL_MB > 0

#define POOL_UNIT  (256u * 1024u) /* V8's heap page on 64-bit Arm */
#define POOL_UNITS (CONFIG_EWGL_V8_PAGE_POOL_MB * 4u)

static uint8_t pool[POOL_UNITS * POOL_UNIT] __aligned(POOL_UNIT);
/* For each unit: 0 when free, else the units of the block it is the first
 * of, or UNIT_INSIDE for the other units of a block. */
#define UNIT_INSIDE UINT16_MAX
static uint16_t pool_block[POOL_UNITS];
static struct k_spinlock pool_lock;
static struct v8_page_pool_stats pool_stats = {.size = sizeof(pool)};

/* The heaps' own limits do not know that they share the pool (the page's
 * heap and each worker's), so a heap can keep its garbage while the pool
 * fills.  The handler asks each heap to collect its garbage
 * (ewgl::Engine::memoryPressure()): once when the pool's use goes above
 * three quarters, again only after it went below half, and while blocks
 * come from malloc because the pool is full, at most every 100 ms. */
#define POOL_PRESSURE_HIGH ((sizeof(pool) / 4u) * 3u)
#define POOL_PRESSURE_LOW  (sizeof(pool) / 2u)
#define POOL_FULL_REPEAT_MS 100
static void (*pool_pressure_handler)(void);
static bool pool_pressure_raised;
static int64_t pool_full_told_ms = -POOL_FULL_REPEAT_MS;

void v8_page_pool_set_pressure_handler(void (*handler)(void))
{
	k_spinlock_key_t key = k_spin_lock(&pool_lock);

	pool_pressure_handler = handler;
	k_spin_unlock(&pool_lock, key);
}

/* The first unit of a free run of `units` whose address is a multiple of
 * `alignment`, or -1. */
static int pool_find(size_t units, size_t alignment)
{
	for (size_t first = 0; first + units <= POOL_UNITS;) {
		if ((((uintptr_t)pool + first * POOL_UNIT) & (alignment - 1)) != 0) {
			++first;
			continue;
		}
		size_t used = 0;

		for (size_t unit = first; unit < first + units; ++unit) {
			if (pool_block[unit] != 0) {
				used = unit + 1;
				break;
			}
		}
		if (used == 0) {
			return (int)first;
		}
		first = used;
	}
	return -1;
}

static void *pool_allocate(size_t size, size_t alignment)
{
	const size_t units = DIV_ROUND_UP(size, POOL_UNIT);
	k_spinlock_key_t key = k_spin_lock(&pool_lock);
	const int first = pool_find(units, MAX(alignment, POOL_UNIT));
	void *block = NULL;

	if (first >= 0) {
		pool_block[first] = (uint16_t)units;
		for (size_t unit = first + 1; unit < first + units; ++unit) {
			pool_block[unit] = UNIT_INSIDE;
		}
		pool_stats.in_use += units * POOL_UNIT;
		pool_stats.peak = MAX(pool_stats.peak, pool_stats.in_use);
		block = pool + (size_t)first * POOL_UNIT;
	} else {
		pool_stats.missed += 1;
	}
	/* Decided under the lock, told after it: the handler may take locks of
	 * its own. */
	bool tell = false;

	if (block == NULL) {
		const int64_t now = k_uptime_get();

		if (now - pool_full_told_ms >= POOL_FULL_REPEAT_MS) {
			pool_full_told_ms = now;
			tell = true;
		}
	} else if (!pool_pressure_raised && pool_stats.in_use > POOL_PRESSURE_HIGH) {
		pool_pressure_raised = true;
		tell = true;
	}
	void (*handler)(void) = tell ? pool_pressure_handler : NULL;

	if (handler != NULL) {
		pool_stats.pressure += 1;
	}
	k_spin_unlock(&pool_lock, key);
	if (handler != NULL) {
		handler();
	}
	return block;
}

static bool pool_free(void *address)
{
	const uintptr_t offset = (uintptr_t)address - (uintptr_t)pool;

	if ((uintptr_t)address < (uintptr_t)pool || offset >= sizeof(pool)) {
		return false;
	}
	const size_t first = offset / POOL_UNIT;
	k_spinlock_key_t key = k_spin_lock(&pool_lock);
	const size_t units = pool_block[first];

	__ASSERT(offset % POOL_UNIT == 0 && units != 0 && units != UNIT_INSIDE,
		 "not the start of a block of the pool");
	for (size_t unit = first; unit < first + units; ++unit) {
		pool_block[unit] = 0;
	}
	pool_stats.in_use -= units * POOL_UNIT;
	if (pool_stats.in_use < POOL_PRESSURE_LOW) {
		pool_pressure_raised = false;
	}
	k_spin_unlock(&pool_lock, key);
	return true;
}

void v8_page_pool_get_stats(struct v8_page_pool_stats *stats)
{
	k_spinlock_key_t key = k_spin_lock(&pool_lock);

	*stats = pool_stats;
	k_spin_unlock(&pool_lock, key);
}

#else

static void *pool_allocate(size_t size, size_t alignment)
{
	ARG_UNUSED(size);
	ARG_UNUSED(alignment);
	return NULL;
}

static bool pool_free(void *address)
{
	ARG_UNUSED(address);
	return false;
}

void v8_page_pool_get_stats(struct v8_page_pool_stats *stats)
{
	*stats = (struct v8_page_pool_stats){0};
}

void v8_page_pool_set_pressure_handler(void (*handler)(void))
{
	ARG_UNUSED(handler);
}

#endif

void *v8_zephyr_allocate(size_t size, size_t alignment)
{
	if (size >= 256u * 1024u || alignment >= 256u * 1024u) {
		void *block = pool_allocate(size, alignment);

		if (block != NULL) {
			return block;
		}
	}
	return aligned_alloc(alignment, size);
}

/* The code area: where V8's code ranges come from (patch 0010).
 *
 * Zephyr's own mappings are writable or executable, never both, and V8 writes
 * into its code pages while code of the same pages runs (it patches a call, or
 * another thread compiles).  So a code range must be readable, writable and
 * executable in the kernel: the bit that forbids execution there (PXN) is
 * cleared in its page table entries.  Nothing else in the image becomes
 * executable.
 *
 * The entries are made once, before the other CPUs start (code_area_map).
 * After that, a code range is made executable and back by changing PXN in
 * entries that stay valid: the Arm architecture allows that while other CPUs
 * use the mapping.  Changing the mapping itself is not safe then:
 * k_mem_update_flags() unmaps the range and maps it again, and it splits the
 * 2 MB block entries at the ends of the range without break-before-make, so
 * the memory of other threads next to it can be unmapped for a moment, and
 * the architecture does not allow such a change while other CPUs may use
 * the mapping.
 *
 * The area is in units of 2 MB at a multiple of 2 MB, so no entry of a code
 * range also maps memory of another block.  V8 takes one code range of 8 MB
 * (Engine::create) for each isolate: the window and each worker. */
#if defined(CONFIG_EWGL_V8_CODE_AREA_MB) && CONFIG_EWGL_V8_CODE_AREA_MB > 0

#define CODE_UNIT  (2u * 1024u * 1024u)
#define CODE_UNITS (CONFIG_EWGL_V8_CODE_AREA_MB / 2u)
BUILD_ASSERT(CONFIG_EWGL_V8_CODE_AREA_MB % 2 == 0, "The code area is in units of 2 MB.");

static uint8_t code_area[CODE_UNITS * CODE_UNIT] __aligned(CODE_UNIT);
/* For each unit: 0 when free, else the units of the block it is the first
 * of, or CODE_UNIT_INSIDE for the other units of a block. */
#define CODE_UNIT_INSIDE UINT16_MAX
static uint16_t code_block[CODE_UNITS];
static struct k_spinlock code_lock;
/* False when the area could not be mapped: V8 then gets no code range. */
static bool code_area_ready;

static void *code_allocate(size_t size, size_t alignment)
{
	const size_t units = DIV_ROUND_UP(size, CODE_UNIT);
	const size_t step = DIV_ROUND_UP(MAX(alignment, CODE_UNIT), CODE_UNIT);
	void *block = NULL;

	if (!code_area_ready || units == 0 || units > CODE_UNITS) {
		return NULL;
	}
	k_spinlock_key_t key = k_spin_lock(&code_lock);

	/* code_area is at a multiple of CODE_UNIT, so a unit whose number is a
	 * multiple of `step` is at a multiple of the alignment. */
	for (size_t first = 0; first + units <= CODE_UNITS; first += step) {
		size_t unit = first;

		while (unit < first + units && code_block[unit] == 0) {
			++unit;
		}
		if (unit == first + units) {
			code_block[first] = (uint16_t)units;
			for (unit = first + 1; unit < first + units; ++unit) {
				code_block[unit] = CODE_UNIT_INSIDE;
			}
			block = code_area + first * CODE_UNIT;
			break;
		}
	}
	k_spin_unlock(&code_lock, key);
	return block;
}

static bool code_free(void *address)
{
	const uintptr_t offset = (uintptr_t)address - (uintptr_t)code_area;

	if ((uintptr_t)address < (uintptr_t)code_area || offset >= sizeof(code_area)) {
		return false;
	}
	const size_t first = offset / CODE_UNIT;
	k_spinlock_key_t key = k_spin_lock(&code_lock);
	const size_t units = code_block[first];

	__ASSERT(offset % CODE_UNIT == 0 && units != 0 && units != CODE_UNIT_INSIDE,
		 "not the start of a block of the code area");
	for (size_t unit = first; unit < first + units; ++unit) {
		code_block[unit] = 0;
	}
	k_spin_unlock(&code_lock, key);
	return true;
}

static bool in_code_area(const void *address, size_t size)
{
	const uintptr_t begin = (uintptr_t)address;

	return begin >= (uintptr_t)code_area && size <= sizeof(code_area) &&
	       begin - (uintptr_t)code_area <= sizeof(code_area) - size;
}

#else

#define code_area_ready false

static void *code_allocate(size_t size, size_t alignment)
{
	ARG_UNUSED(size);
	ARG_UNUSED(alignment);
	return NULL;
}

static bool code_free(void *address)
{
	ARG_UNUSED(address);
	return false;
}

static bool in_code_area(const void *address, size_t size)
{
	ARG_UNUSED(address);
	ARG_UNUSED(size);
	return false;
}

#endif

void *v8_zephyr_allocate_code(size_t size, size_t alignment)
{
	return code_allocate(size, alignment);
}

void v8_zephyr_free(void *address)
{
	if (!pool_free(address) && !code_free(address)) {
		free(address);
	}
}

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

/* True when each entry that maps [begin, end) maps nothing outside it. */
static bool entries_inside(uintptr_t begin, uintptr_t end)
{
	size_t mapped;

	for (uintptr_t at = begin; at < end; at += mapped) {
		const uint64_t *entry = page_entry(at, &mapped);

		if (entry == NULL || (at & (mapped - 1)) != 0 || mapped > end - at) {
			return false;
		}
	}
	return true;
}

#if defined(CONFIG_EWGL_V8_CODE_AREA_MB) && CONFIG_EWGL_V8_CODE_AREA_MB > 0
/* Gives the code area entries of its own, as ordinary data.  This runs at
 * POST_KERNEL, before the kernel starts the other CPUs (z_smp_init() comes
 * after the APPLICATION level), so nothing else uses the mapping while it
 * changes. */
static int code_area_map(void)
{
	/* With user mode, each memory domain can have tables of its own. */
	if (IS_ENABLED(CONFIG_USERSPACE)) {
		return 0;
	}
	if (k_mem_update_flags(code_area, sizeof(code_area), K_MEM_PERM_RW | K_MEM_CACHE_WB) != 0) {
		printk("v8: the code area could not be mapped; V8 gets no code range\n");
		return 0;
	}
	if (!entries_inside((uintptr_t)code_area, (uintptr_t)code_area + sizeof(code_area))) {
		printk("v8: the code area shares page table entries; V8 gets no code range\n");
		return 0;
	}
	code_area_ready = true;
	return 0;
}
SYS_INIT(code_area_map, POST_KERNEL, 0);
#endif

bool v8_zephyr_set_code_memory(void *address, size_t size, bool executable)
{
	const uintptr_t end = (uintptr_t)address + size;
	size_t mapped;

	if (!code_area_ready || !in_code_area(address, size) || !entries_inside((uintptr_t)address, end)) {
		return false;
	}
	for (uintptr_t at = (uintptr_t)address; at < end; at += mapped) {
		uint64_t *entry = page_entry(at, &mapped);

		if (executable) {
			*entry &= ~DESC_PXN;
		} else {
			*entry |= DESC_PXN;
		}
	}
	__asm__ volatile("dsb ishst; tlbi vmalle1is; dsb ish; isb" : : : "memory");
	return true;
}
