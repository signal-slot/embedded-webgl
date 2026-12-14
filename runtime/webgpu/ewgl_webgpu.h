/* The C interface of WebGPU in Rust (src/lib.rs), on the wgpu crate.
 *
 * Written by hand; keep it in step with src/lib.rs.  The only user is
 * webgpu.cpp.  The names do not begin with "ewgl_": that prefix is what
 * libembedded-webgl.so exports (runtime/capi/ewgl.map).
 *
 * The JavaScript classes of WebGPU (runtime/webapi/js/36-webgpu.js) reach
 * wgpu through one function, ewgpu_call().  What each operation takes and
 * answers is written at its function in src/ops.rs.
 *
 * Rules:
 * - A context holds the WebGPU objects of one page.  It is used by the
 *   thread of that page only.
 * - The functions do not throw and do not call back.
 */
#ifndef EWGL_WEBGPU_H
#define EWGL_WEBGPU_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ewgpu_context ewgpu_context;

/* A byte range of the caller: the memory of an ArrayBuffer.  An operation
 * reads it or fills it during the call and does not keep it. */
typedef struct ewgpu_span {
    uint8_t *data;
    size_t size;
} ewgpu_span;

enum {
    EWGPU_NOTHING = 0,         /* the operation answers nothing */
    EWGPU_NUMBER = 1,          /* `number` */
    EWGPU_TEXT = 2,            /* `text` */
    EWGPU_TYPE_ERROR = 3,      /* the call throws a TypeError with the message `text` */
    EWGPU_OPERATION_ERROR = 4  /* the call throws a DOMException named OperationError */
};

/* Set in `flags` when a device has errors that the caller has not taken
 * yet (the operation TakeErrors). */
#define EWGPU_FLAG_ERRORS 1u

/* What a call answers.  `text` is UTF-8, not terminated; it belongs to the
 * context and is valid until the next call with that context. */
typedef struct ewgpu_result {
    int32_t status;
    uint32_t flags;
    double number;
    const char *text;
    size_t text_size;
} ewgpu_result;

/* Whether WebGPU can be used: an adapter exists.  The first call looks for
 * the adapters, which loads the graphics drivers.  Any thread. */
bool ewgpu_available(void);

/* The names of the operations and of the commands of a pass, each in the
 * order of its numbers, as JSON: {"ops": [...], "commands": [...]}.  A
 * static string. */
const char *ewgpu_names(void);

ewgpu_context *ewgpu_context_new(void);
/* Frees the context with its objects.  Null is allowed. */
void ewgpu_context_free(ewgpu_context *context);

/* Runs the operation `op` with its numbers, its text (UTF-8, `text_size`
 * bytes) and its byte ranges, and writes the answer to `result`. */
void ewgpu_call(ewgpu_context *context, uint32_t op, const double *numbers, size_t number_count, const char *text, size_t text_size,
                const ewgpu_span *spans, size_t span_count, ewgpu_result *result);

#ifdef __cplusplus
}
#endif

#endif
