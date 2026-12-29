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
 * - With wgpu's OpenGL backend, the library makes an OpenGL ES context
 *   current on that thread during a call.  It puts back another context
 *   that was current before; when none was, its context stays current
 *   until ewgpu_context_free() (src/egl.rs).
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
/* Set in `flags` by the caller before a call: when the GPU has no memory
 * for an object, the caller can free memory and call again. */
#define EWGPU_FLAG_MAY_RETRY 2u
/* The answer to it: the GPU had no memory for an object.  The call made
 * nothing and reported no error; free memory and call again, without
 * EWGPU_FLAG_MAY_RETRY. */
#define EWGPU_FLAG_RETRY 4u
/* Set in `flags` when the GPU had no memory for something in this call and
 * the call was not taken back: the error is among the device's. */
#define EWGPU_FLAG_OUT_OF_MEMORY 8u

/* What a call answers.  `text` is UTF-8, not terminated; it belongs to the
 * context and is valid until the next call with that context. */
typedef struct ewgpu_result {
    int32_t status;
    uint32_t flags;
    double number;
    const char *text;
    size_t text_size;
} ewgpu_result;


/* The names of the operations and of the commands of a pass, each in the
 * order of its numbers, as JSON: {"ops": [...], "commands": [...]}.  A
 * static string. */
const char *ewgpu_names(void);

/* What an OpenGL ES context of the library shares the textures of the
 * page's surface through (ewgl::EglShare, platform/surface.h): EGLDisplay,
 * EGLContext, EGLConfig. */
typedef struct ewgpu_share {
    void *display;
    void *context;
    void *config;
} ewgpu_share;

/* Fills `share` for the surface of the page.  False: there is nothing to
 * share with (no surface, or one without EGL). */
typedef bool (*ewgpu_share_function)(void *user, ewgpu_share *share);

/* `share` (null is allowed) is called with `user` when the page first needs
 * an OpenGL ES context, on the thread of the context.  Both stay valid
 * until the context is freed. */
ewgpu_context *ewgpu_context_new(ewgpu_share_function share, void *user);
/* Frees the context with its objects.  Null is allowed. */
void ewgpu_context_free(ewgpu_context *context);

/* Whether WebGPU can be used by the page: an adapter exists.  The first
 * call looks for the adapters, which loads the graphics drivers. */
bool ewgpu_context_available(ewgpu_context *context);

/* Where a frame is that ewgpu_present() made: for Surface::presentShared(). */
typedef struct ewgpu_frame {
    uint32_t texture; /* the OpenGL ES texture that holds the frame */
    void *sync;       /* a GLsync: signaled when the GPU has drawn the frame */
    const char *how;  /* how the frame got there, for the statistics; a static string */
} ewgpu_frame;

/* Gives the texture of the surface that a frame is drawn into (`width` x
 * `height`, with alpha or without; Surface::drawingTexture()), or 0. */
typedef uint32_t (*ewgpu_target_function)(void *user, int32_t width, int32_t height, bool alpha);

/* Shows the frame that the texture `texture` of the device `device` holds,
 * without copying it through memory.  `target` is called with `user` for
 * the texture to draw the frame into.  False: it cannot be done; the caller
 * reads the texture (the operation ReadTexture) and uploads the pixels. */
bool ewgpu_present(ewgpu_context *context, uint32_t device, uint32_t texture, bool opaque, ewgpu_target_function target, void *user,
                   ewgpu_frame *frame);

/* Runs the operation `op` with its numbers, its text (UTF-8, `text_size`
 * bytes) and its byte ranges, and writes the answer to `result`, whose
 * `flags` the caller sets before the call: 0 or EWGPU_FLAG_MAY_RETRY. */
void ewgpu_call(ewgpu_context *context, uint32_t op, const double *numbers, size_t number_count, const char *text, size_t text_size,
                const ewgpu_span *spans, size_t span_count, ewgpu_result *result);

#ifdef __cplusplus
}
#endif

#endif
