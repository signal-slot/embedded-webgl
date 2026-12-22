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
#include <zephyr/kernel/internal/mm.h> /* K_MEM_PHYS_ADDR */

#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

#include "page-pool.h"

/* The defines V8 was built with (v8_generate_external_defines_header):
 * V8_COMPRESS_POINTERS says that its heap needs a cage (below). */
#if __has_include("v8-gn.h")
#include "v8-gn.h"
#endif

/* The option chooses the V8 (out.cmake); a V8 given by hand must be that kind,
 * or the image's memory is laid out for the other one. */
#if defined(CONFIG_EWGL_V8_POINTER_COMPRESSION) && !defined(V8_COMPRESS_POINTERS)
#error "CONFIG_EWGL_V8_POINTER_COMPRESSION=y, but the V8 of V8_ZEPHYR_OUT has no pointer compression."
#endif
#if !defined(CONFIG_EWGL_V8_POINTER_COMPRESSION) && defined(V8_COMPRESS_POINTERS)
#error "The V8 of V8_ZEPHYR_OUT has pointer compression: set CONFIG_EWGL_V8_POINTER_COMPRESSION=y."
#endif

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

#if defined(V8_COMPRESS_POINTERS)
/* With pointer compression V8's heap keeps its pointers as 32-bit offsets
 * from the base of a cage: 4 GB of addresses at a multiple of 4 GB
 * (V8's patch 0012).  RAM is not there on every board (the Verdin AM62P's
 * starts at 2 GB), so the pool is mapped a second time at CAGE_BASE, and its
 * blocks are handed out at those addresses.  Every block V8 asks for comes
 * from the pool, whatever its size: V8 could not point to an object outside
 * the cage.  The pool is at a multiple of 2 MB, so that the second mapping
 * takes few page tables (one entry for each 2 MB). */
#define CAGE_BASE  ((uintptr_t)4 << 30)
#define POOL_ALIGN (2u * 1024u * 1024u)
BUILD_ASSERT(CONFIG_ARM64_VA_BITS > 32, "The cage is at 4 GB of addresses.");
BUILD_ASSERT(CONFIG_EWGL_V8_PAGE_POOL_MB % 2 == 0, "The cage is mapped in units of 2 MB.");
#else
#define POOL_ALIGN POOL_UNIT
#endif

static uint8_t pool[POOL_UNITS * POOL_UNIT] __aligned(POOL_ALIGN);
#if defined(V8_COMPRESS_POINTERS)
/* The pool where V8 sees it: in the cage, once cage_map() mapped it. */
#define POOL_BASE ((uint8_t *)CAGE_BASE)
static bool cage_ready;
#else
#define POOL_BASE pool
#endif
/* For each unit: 0 when free, else the units of the block it is the first
 * of, or UNIT_INSIDE for the other units of a block. */
#define UNIT_INSIDE UINT16_MAX
static uint16_t pool_block[POOL_UNITS];
static struct k_spinlock pool_lock;
static struct v8_page_pool_stats pool_stats = {.size = sizeof(pool)};

/* The heaps' own limits do not know that they share the pool (the page's
 * heap and each worker's), so a heap can keep its garbage while the pool
 * fills.  The handler asks each heap to collect its garbage
 * (ewgl::Engine::memoryPressure()): when the pool's use goes above three
 * quarters, then each time it has grown by a sixteenth of the pool since it
 * was last asked or since its lowest use after that, and while the pool
 * cannot serve a block because it is full, at most every 100 ms.
 *
 * Below seven eighths the heaps are asked to collect in steps (V8's moderate
 * memory pressure: incremental marking).  That keeps the maps that optimized
 * code needs (V8 patch 0017), and the program does not stop for a whole
 * collection in every heap.  From seven eighths on, and when the pool is
 * full, they are asked to collect at once (critical): a collection in steps
 * takes many tasks to free a page, and a heap that finds the pool full
 * inside a collection stops the program.
 *
 * Asking once and then only after the use fell below half was not enough:
 * Mapbox Streets stays between half and full, so after the first time
 * nothing asked again, the pool filled, and V8 stopped inside a collection
 * ("young object promotion failed"), which cannot wait for memory. */
#define POOL_PRESSURE_HIGH ((sizeof(pool) / 4u) * 3u)
#define POOL_PRESSURE_STEP (sizeof(pool) / 16u)
#define POOL_PRESSURE_CRITICAL ((sizeof(pool) / 8u) * 7u)
#define POOL_FULL_REPEAT_MS 100
static void (*pool_pressure_handler)(bool critical);
static size_t pool_pressure_next = POOL_PRESSURE_HIGH; /* ask above this use */
static int64_t pool_full_told_ms = -POOL_FULL_REPEAT_MS;

void v8_page_pool_set_pressure_handler(void (*handler)(bool critical))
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
		if ((((uintptr_t)POOL_BASE + first * POOL_UNIT) & (alignment - 1)) != 0) {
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

/* True when the `units` units from `first` on are free. */
static bool pool_free_run(size_t first, size_t units)
{
	for (size_t unit = first; unit < first + units; ++unit) {
		if (pool_block[unit] != 0) {
			return false;
		}
	}
	return true;
}

/* A block of `units` units at `first` if `at` is not NULL (and NULL when
 * they are not free), anywhere at a multiple of `alignment` otherwise. */
static void *pool_allocate_units(size_t units, size_t alignment, const void *at)
{
	k_spinlock_key_t key = k_spin_lock(&pool_lock);
	int first = -1;

	if (at != NULL) {
		const size_t offset = (uintptr_t)at - (uintptr_t)POOL_BASE;

		if ((uintptr_t)at >= (uintptr_t)POOL_BASE && offset % POOL_UNIT == 0 &&
		    units <= POOL_UNITS && offset / POOL_UNIT <= POOL_UNITS - units &&
		    pool_free_run(offset / POOL_UNIT, units)) {
			first = (int)(offset / POOL_UNIT);
		}
	} else {
		first = pool_find(units, MAX(alignment, POOL_UNIT));
	}
	void *block = NULL;

	if (first >= 0) {
		pool_block[first] = (uint16_t)units;
		for (size_t unit = first + 1; unit < first + units; ++unit) {
			pool_block[unit] = UNIT_INSIDE;
		}
		pool_stats.in_use += units * POOL_UNIT;
		pool_stats.peak = MAX(pool_stats.peak, pool_stats.in_use);
		block = POOL_BASE + (size_t)first * POOL_UNIT;
	} else {
		pool_stats.missed += 1;
	}
	/* Decided under the lock, told after it: the handler may take locks of
	 * its own. */
	bool tell = false;
	bool critical = false;

	if (block == NULL) {
		const int64_t now = k_uptime_get();

		if (now - pool_full_told_ms >= POOL_FULL_REPEAT_MS) {
			pool_full_told_ms = now;
			tell = true;
			critical = true;
		}
	} else if (pool_stats.in_use > pool_pressure_next) {
		pool_pressure_next = pool_stats.in_use + POOL_PRESSURE_STEP;
		tell = true;
		critical = pool_stats.in_use > POOL_PRESSURE_CRITICAL;
	}
	void (*handler)(bool) = tell ? pool_pressure_handler : NULL;

	if (handler != NULL) {
		pool_stats.pressure += 1;
		pool_stats.critical += critical ? 1 : 0;
	}
	k_spin_unlock(&pool_lock, key);
	if (handler != NULL) {
		handler(critical);
	}
	return block;
}

static void *pool_allocate(size_t size, size_t alignment)
{
	return pool_allocate_units(DIV_ROUND_UP(size, POOL_UNIT), alignment, NULL);
}

static void *pool_allocate_at(void *address, size_t size)
{
	return pool_allocate_units(DIV_ROUND_UP(size, POOL_UNIT), POOL_UNIT, address);
}

static bool pool_free(void *address)
{
	const uintptr_t offset = (uintptr_t)address - (uintptr_t)POOL_BASE;

	if ((uintptr_t)address < (uintptr_t)POOL_BASE || offset >= sizeof(pool)) {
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
	if (pool_stats.in_use + POOL_PRESSURE_STEP < pool_pressure_next) {
		pool_pressure_next = MAX(POOL_PRESSURE_HIGH, pool_stats.in_use + POOL_PRESSURE_STEP);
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

static void *pool_allocate_at(void *address, size_t size)
{
	ARG_UNUSED(address);
	ARG_UNUSED(size);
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

void v8_page_pool_set_pressure_handler(void (*handler)(bool critical))
{
	ARG_UNUSED(handler);
}

#endif

#if defined(V8_COMPRESS_POINTERS) && !(defined(CONFIG_EWGL_V8_PAGE_POOL_MB) && CONFIG_EWGL_V8_PAGE_POOL_MB > 0)
#error "V8 with pointer compression needs CONFIG_EWGL_V8_PAGE_POOL_MB: its cage is the pool."
#endif

void *v8_zephyr_allocate(size_t size, size_t alignment)
{
#if defined(V8_COMPRESS_POINTERS)
	/* Only the pool is in the cage.  When it is full, V8 collects garbage
	 * or stops: a block from malloc would be out of its reach. */
	return cage_ready ? pool_allocate(size, alignment) : NULL;
#else
	if (size >= 256u * 1024u || alignment >= 256u * 1024u) {
		void *block = pool_allocate(size, alignment);

		if (block != NULL) {
			return block;
		}
	}
	return aligned_alloc(alignment, size);
#endif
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

void *v8_zephyr_allocate_at(void *address, size_t size)
{
	return pool_allocate_at(address, size);
}

uintptr_t v8_zephyr_cage_base(void)
{
#if defined(V8_COMPRESS_POINTERS)
	return cage_ready ? CAGE_BASE : 0;
#else
	return 0;
#endif
}

size_t v8_code_area_bytes(void)
{
#if defined(CONFIG_EWGL_V8_CODE_AREA_MB) && CONFIG_EWGL_V8_CODE_AREA_MB > 0
	return code_area_ready ? sizeof(code_area) : 0;
#else
	return 0;
#endif
}

void *v8_zephyr_allocate_code(size_t size, size_t alignment)
{
	return code_allocate(size, alignment);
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

#if defined(V8_COMPRESS_POINTERS)
/* The kernel's mapping function for an architecture
 * (kernel/include/kernel_arch_interface.h, which is not a public header). */
void arch_mem_map(void *virt, uintptr_t phys, size_t size, uint32_t flags);

/* Maps the pool a second time, at CAGE_BASE.  Like code_area_map(), this runs
 * before the other CPUs start, so nothing else uses the tables meanwhile.
 * The memory keeps its first mapping too, with the same attributes, which the
 * Arm architecture allows. */
static int cage_map(void)
{
	if (IS_ENABLED(CONFIG_USERSPACE)) {
		printk("v8: no cage for pointer compression with user mode\n");
		return 0;
	}
	arch_mem_map((void *)CAGE_BASE, K_MEM_PHYS_ADDR((uintptr_t)pool), sizeof(pool),
		     K_MEM_PERM_RW | K_MEM_CACHE_WB);
	size_t mapped;

	if (page_entry(CAGE_BASE, &mapped) == NULL ||
	    page_entry(CAGE_BASE + sizeof(pool) - 1, &mapped) == NULL) {
		printk("v8: the cage for pointer compression is not mapped\n");
		return 0;
	}
	/* The same memory at both addresses. */
	volatile uint32_t *first = (volatile uint32_t *)pool;
	volatile uint32_t *seen = (volatile uint32_t *)CAGE_BASE;

	*first = 0x76386367u;
	if (*seen != 0x76386367u) {
		printk("v8: the cage for pointer compression shows other memory\n");
		return 0;
	}
	*first = 0;
	cage_ready = true;
	return 0;
}
SYS_INIT(cage_map, POST_KERNEL, 0);

/* Reservations (V8's patch 0013): addresses that get memory only where V8
 * commits it.
 *
 * V8 keeps tables that it indexes without a bounds check: the JavaScript
 * dispatch table and the tables of external pointers.  Each isolate reserves
 * the addresses of a whole table (4 MB and three times 2 MB here) and commits
 * 64 kB segments of it as entries are used.  A Mapbox GL JS map uses a few
 * hundred kB of each isolate's 10 MB.  When a reservation was plain memory,
 * the page and its two workers held 30 MB of the pool for that.
 *
 * A reservation is a range of addresses above the cage.  Memory comes from
 * the pool in its units of 256 kB: a unit is mapped into the range when V8
 * commits a first page of that part, and it goes back to the pool when the
 * last of its pages is decommitted.  Pages that are not committed hold zeros
 * while their unit is mapped, so a page V8 commits always reads as zeros.
 *
 * Mapping and unmapping while other CPUs run is what arch_mem_map() and
 * arch_mem_unmap() are for: they take the lock of the page tables and tell
 * every CPU to forget its cached entries.  No entry that maps other memory
 * changes: the ranges are at multiples of 2 MB, apart from everything else. */
void arch_mem_unmap(void *addr, size_t size);

#define RESERVE_BASE  (CAGE_BASE + ((uintptr_t)4 << 30))
#define RESERVE_ALIGN (2u * 1024u * 1024u)
#define RESERVE_BYTES ((size_t)256 << 20) /* of addresses */
#define RESERVE_MAX   64
#define RESERVE_PAGE  4096u
#define PAGES_IN_UNIT (POOL_UNIT / RESERVE_PAGE)
BUILD_ASSERT(CONFIG_ARM64_VA_BITS > 33, "The reservations are at 8 GB of addresses.");

struct reservation {
	uintptr_t base; /* 0: the slot is free */
	size_t size;    /* a multiple of RESERVE_ALIGN */
	/* For each unit of the range: its memory in the pool, or NULL. */
	void **unit;
	/* For each unit: how many of its pages are committed. */
	uint8_t *unit_pages;
	/* For each page: bit 0 of committed[page / 8] << (page % 8). */
	uint8_t *committed;
};
static struct reservation reservations[RESERVE_MAX];
static K_MUTEX_DEFINE(reserve_lock);

static struct reservation *reservation_of(uintptr_t address)
{
	for (size_t i = 0; i < RESERVE_MAX; ++i) {
		struct reservation *r = &reservations[i];

		if (r->base != 0 && address >= r->base && address - r->base < r->size) {
			return r;
		}
	}
	return NULL;
}

void *v8_zephyr_reserve(size_t size, size_t alignment)
{
	if (!cage_ready || size == 0 || size > RESERVE_BYTES) {
		return NULL;
	}
	size = ROUND_UP(size, RESERVE_ALIGN);
	alignment = MAX(alignment, RESERVE_ALIGN);
	const size_t units = size / POOL_UNIT;
	struct reservation made = {
		.size = size,
		.unit = calloc(units, sizeof(void *)),
		.unit_pages = calloc(units, 1),
		.committed = calloc(DIV_ROUND_UP(size / RESERVE_PAGE, 8), 1),
	};
	struct reservation *slot = NULL;

	k_mutex_lock(&reserve_lock, K_FOREVER);
	if (made.unit != NULL && made.unit_pages != NULL && made.committed != NULL) {
		/* Free addresses: at the start of the range, or after a reservation. */
		for (size_t after = 0; after <= RESERVE_MAX && made.base == 0; ++after) {
			uintptr_t base = RESERVE_BASE;

			if (after > 0) {
				const struct reservation *r = &reservations[after - 1];

				if (r->base == 0) {
					continue;
				}
				base = r->base + r->size;
			}
			base = ROUND_UP(base, alignment);
			bool is_free = base - RESERVE_BASE <= RESERVE_BYTES - size;

			for (size_t i = 0; i < RESERVE_MAX && is_free; ++i) {
				const struct reservation *r = &reservations[i];

				is_free = r->base == 0 || base >= r->base + r->size || base + size <= r->base;
			}
			if (is_free) {
				made.base = base;
			}
		}
		for (size_t i = 0; i < RESERVE_MAX && made.base != 0 && slot == NULL; ++i) {
			if (reservations[i].base == 0) {
				slot = &reservations[i];
				*slot = made;
			}
		}
	}
	k_mutex_unlock(&reserve_lock);
	if (slot == NULL) {
		free(made.unit);
		free(made.unit_pages);
		free(made.committed);
		return NULL;
	}
	return (void *)made.base;
}

/* Gives the unit `unit` of `r` back to the pool. */
static void reservation_drop_unit(struct reservation *r, size_t unit)
{
	arch_mem_unmap((void *)(r->base + unit * POOL_UNIT), POOL_UNIT);
	pool_free(r->unit[unit]);
	r->unit[unit] = NULL;
}

bool v8_zephyr_commit(void *address, size_t size)
{
	bool done = true;

	k_mutex_lock(&reserve_lock, K_FOREVER);
	struct reservation *r = reservation_of((uintptr_t)address);

	if (r == NULL || size > r->size - ((uintptr_t)address - r->base)) {
		k_mutex_unlock(&reserve_lock);
		return false;
	}
	const size_t first = ((uintptr_t)address - r->base) / RESERVE_PAGE;
	const size_t last = first + DIV_ROUND_UP(size, RESERVE_PAGE);

	for (size_t page = first; page < last; ++page) {
		const size_t unit = page / PAGES_IN_UNIT;

		if ((r->committed[page / 8] & BIT(page % 8)) != 0) {
			continue;
		}
		if (r->unit[unit] == NULL) {
			void *memory = pool_allocate(POOL_UNIT, POOL_UNIT);
			void *seen = (void *)(r->base + unit * POOL_UNIT);

			if (memory == NULL) {
				done = false;
				break;
			}
			arch_mem_map(seen, K_MEM_PHYS_ADDR((uintptr_t)pool + ((uintptr_t)memory - (uintptr_t)POOL_BASE)),
				     POOL_UNIT, K_MEM_PERM_RW | K_MEM_CACHE_WB);
			memset(seen, 0, POOL_UNIT);
			r->unit[unit] = memory;
		}
		r->committed[page / 8] |= BIT(page % 8);
		r->unit_pages[unit] += 1;
	}
	k_mutex_unlock(&reserve_lock);
	return done;
}

void v8_zephyr_decommit(void *address, size_t size)
{
	k_mutex_lock(&reserve_lock, K_FOREVER);
	struct reservation *r = reservation_of((uintptr_t)address);

	if (r != NULL && size <= r->size - ((uintptr_t)address - r->base)) {
		const size_t first = ((uintptr_t)address - r->base) / RESERVE_PAGE;
		const size_t last = first + DIV_ROUND_UP(size, RESERVE_PAGE);

		for (size_t page = first; page < last; ++page) {
			const size_t unit = page / PAGES_IN_UNIT;

			if ((r->committed[page / 8] & BIT(page % 8)) == 0) {
				continue;
			}
			r->committed[page / 8] &= ~BIT(page % 8);
			r->unit_pages[unit] -= 1;
			if (r->unit_pages[unit] == 0) {
				reservation_drop_unit(r, unit);
			} else {
				memset((void *)(r->base + page * RESERVE_PAGE), 0, RESERVE_PAGE);
			}
		}
	}
	k_mutex_unlock(&reserve_lock);
}

/* True when `address` was the start of a reservation, which is gone now. */
static bool reservation_free(void *address)
{
	struct reservation gone = {0};

	if ((uintptr_t)address < RESERVE_BASE || (uintptr_t)address - RESERVE_BASE >= RESERVE_BYTES) {
		return false;
	}
	k_mutex_lock(&reserve_lock, K_FOREVER);
	struct reservation *r = reservation_of((uintptr_t)address);

	if (r != NULL && r->base == (uintptr_t)address) {
		for (size_t unit = 0; unit < r->size / POOL_UNIT; ++unit) {
			if (r->unit[unit] != NULL) {
				reservation_drop_unit(r, unit);
			}
		}
		gone = *r;
		r->base = 0;
	}
	k_mutex_unlock(&reserve_lock);
	free(gone.unit);
	free(gone.unit_pages);
	free(gone.committed);
	return gone.base != 0;
}
#else
void *v8_zephyr_reserve(size_t size, size_t alignment)
{
	/* Without the cage's second mapping, nothing here maps memory: V8's
	 * reservations are whole blocks (v8_zephyr_allocate()). */
	ARG_UNUSED(size);
	ARG_UNUSED(alignment);
	return NULL;
}

bool v8_zephyr_commit(void *address, size_t size)
{
	ARG_UNUSED(address);
	ARG_UNUSED(size);
	return false;
}

void v8_zephyr_decommit(void *address, size_t size)
{
	ARG_UNUSED(address);
	ARG_UNUSED(size);
}

static bool reservation_free(void *address)
{
	ARG_UNUSED(address);
	return false;
}
#endif

void v8_zephyr_free(void *address)
{
	if (!reservation_free(address) && !pool_free(address) && !code_free(address)) {
		free(address);
	}
}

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
