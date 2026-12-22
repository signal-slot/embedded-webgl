/* The pool of V8's heap pages (CONFIG_EWGL_V8_PAGE_POOL_MB, application.c). */
#pragma once

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

struct v8_page_pool_stats {
	size_t size;     /* bytes; 0 without a pool */
	size_t in_use;   /* bytes in V8's blocks now */
	size_t peak;     /* the most bytes in use at once */
	unsigned missed; /* blocks malloc's heap served because the pool was full */
	unsigned pressure; /* times the pool asked the heaps to collect (below) */
	unsigned critical; /* of those, the times it asked them to collect at once */
};

void v8_page_pool_get_stats(struct v8_page_pool_stats *stats);

/* Called, from any thread and inside V8's allocation, when the pool fills
 * (application.c says when).  `critical` is false while the heaps have time
 * to collect in steps, and true when the pool is so full that they must
 * collect at once.  The runtime sets it to ewgl::Engine::memoryPressure()
 * (runtime/engine/v8/engine_v8.cpp). */
void v8_page_pool_set_pressure_handler(void (*handler)(bool critical));

#ifdef __cplusplus
}
#endif
