/* The C interface of Web Audio in Rust (src/lib.rs).
 *
 * Written by hand; keep it in step with src/lib.rs.  The only user is
 * webaudio.cpp.  The names do not begin with "ewgl_": that prefix is what
 * libembedded-webgl.so exports (runtime/capi/ewgl.map).
 *
 * The JavaScript classes of Web Audio (runtime/webapi/js/37-webaudio.js)
 * reach the audio graph through one function, ewa_call().  What each
 * operation takes and answers is written at its arm in `call` in src/lib.rs.
 *
 * Threads:
 * - ewa_call() is called by the thread of the page, and by no other.
 * - ewa_render() is called by the audio thread of the device.  It does not
 *   block and does not allocate.
 * - `notify` is called by threads of the library, never by the audio
 *   thread and never during ewa_call().  It must only arrange that the
 *   page's thread runs the operation TakeEvents soon.
 * - The functions do not throw.
 */
#ifndef EWGL_WEBAUDIO_H
#define EWGL_WEBAUDIO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ewa_context ewa_context;

/* A byte range of the caller: the memory of an ArrayBuffer.  An operation
 * reads it or fills it during the call and does not keep it. */
typedef struct ewa_span {
    uint8_t *data;
    size_t size;
} ewa_span;

enum {
    EWA_NOTHING = 0,  /* the operation answers nothing */
    EWA_NUMBER = 1,   /* `number` */
    EWA_TEXT = 2,     /* `text` */
    EWA_EXCEPTION = 3 /* the call throws; `text` is the name of the exception, a line feed, the message */
};

/* What a call answers.  `text` is UTF-8, not terminated; it belongs to the
 * context and is valid until the next call with that context. */
typedef struct ewa_result {
    int32_t status;
    double number;
    const char *text;
    size_t text_size;
} ewa_result;

typedef void (*ewa_notify)(void *user);

/* The names of the operations and of the kinds of nodes, each in the order
 * of its numbers, as JSON: {"ops": [...], "kinds": [...]}.  A static string. */
const char *ewa_names(void);

/* Makes a context of one AudioContext (`length` 0: it plays `channels`
 * channels through ewa_render()) or of one OfflineAudioContext (`length`
 * frames of `channels` channels).  `notify` may be null. */
ewa_context *ewa_context_new(double sample_rate, uint32_t channels, uint64_t length, ewa_notify notify, void *user);
/* Frees the context with its threads.  No ewa_render() may be running or
 * follow.  After it returns `notify` is not called any more.  Null is allowed. */
void ewa_context_free(ewa_context *context);

/* Runs the operation `op` with its numbers and its byte ranges, and writes
 * the answer to `result`. */
void ewa_call(ewa_context *context, uint32_t op, const double *numbers, size_t number_count, const ewa_span *spans, size_t span_count,
              ewa_result *result);

/* Fills `out` with the next `frames` frames: frame after frame, the
 * `channels` channels side by side, floats from -1 to 1.  `channels` is
 * what ewa_context_new() got. */
void ewa_render(ewa_context *context, float *out, size_t frames, uint32_t channels);

#ifdef __cplusplus
}
#endif

#endif
