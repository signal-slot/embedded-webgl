/* The C interface of the graphics library in Rust (src/lib.rs): Canvas 2D,
 * ImageBitmap, image decoding and encoding without Qt.
 *
 * Written by hand; keep it in step with src/lib.rs.  The only user is
 * ../nativegraphics.cpp.  The names do not begin with "ewgl_": that prefix is
 * what libembedded-webgl.so exports (runtime/capi/ewgl.map).
 *
 * Rules:
 * - An object is made by its "_new" function (or, for a bitmap, by one of
 *   several) and freed once with its "_free" function.  A null pointer may be
 *   freed.  Every other function needs a pointer to a live object.
 * - An object is used by one thread at a time.  A bitmap never changes, so
 *   several threads may read one.
 * - Text is UTF-8 with its length in bytes.  The names of properties and of
 *   formats are C strings.
 * - Pixels are rows of RGBA, 8 bits each, top row first.  Those of a canvas
 *   are premultiplied; those of a bitmap and of ImageData are not.
 * - The functions do not throw and do not call back.
 *
 * Built without std (the crate's feature `embedded`, for Zephyr), the library
 * needs the four ewgfx_platform_mutex_* functions at the end of this file
 * from the program, and has only the fonts that ewgfx_fonts_add() hands
 * over.
 */
#ifndef EWGL_GRAPHICS_H
#define EWGL_GRAPHICS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ewgfx_canvas ewgfx_canvas;     /* the pixels and the state of a 2D context */
typedef struct ewgfx_path ewgfx_path;         /* a Path2D */
typedef struct ewgfx_gradient ewgfx_gradient; /* a CanvasGradient */
typedef struct ewgfx_bitmap ewgfx_bitmap;     /* an ImageBitmap */

/* Memory that the library allocated.  The caller frees it with
 * ewgfx_bytes_free(), once; `data` is null when there is nothing. */
typedef struct ewgfx_bytes {
    uint8_t *data;
    size_t size;
} ewgfx_bytes;
void ewgfx_bytes_free(ewgfx_bytes bytes);

/* ---- canvases ---- */

/* A canvas of that size, transparent, in the default state.  A size of 0 or
 * one that is too large (more than 32767 a side or 2^26 pixels) gives a
 * canvas without pixels: drawing on it does nothing. */
ewgfx_canvas *ewgfx_canvas_new(int32_t width, int32_t height);
void ewgfx_canvas_free(ewgfx_canvas *canvas);
/* The memory of the pixels, for the garbage collector. */
size_t ewgfx_canvas_byte_size(const ewgfx_canvas *canvas);
/* New pixels and the default state, as assigning canvas.width does. */
void ewgfx_canvas_resize(ewgfx_canvas *canvas, int32_t width, int32_t height);
void ewgfx_canvas_save(ewgfx_canvas *canvas);
void ewgfx_canvas_restore(ewgfx_canvas *canvas);
/* matrix: a, b, c, d, e, f */
void ewgfx_canvas_set_transform(ewgfx_canvas *canvas, const double matrix[6]);

/* Properties.  `key` is the name in JavaScript.  False: the value is not
 * accepted and the property stays as it was.
 *   numbers: globalAlpha, lineWidth, miterLimit, lineDashOffset,
 *            imageSmoothingEnabled (0 or 1)
 *   strings: fillStyle and strokeStyle (a CSS colour), lineCap, lineJoin,
 *            globalCompositeOperation, font, textAlign, textBaseline
 * For a string, `reported` receives the value as the getter reports it
 * ("#ff0000" for "red"); nothing when the value is not accepted. */
bool ewgfx_canvas_set_number(ewgfx_canvas *canvas, const char *key, double value);
bool ewgfx_canvas_set_string(ewgfx_canvas *canvas, const char *key, const char *value, size_t length, ewgfx_bytes *reported);
/* fillStyle (stroke: false) or strokeStyle (true).  The canvas shares the
 * gradient: stops added later count, and the gradient may be freed first. */
void ewgfx_canvas_set_gradient(ewgfx_canvas *canvas, bool stroke, const ewgfx_gradient *gradient);
/* False when a value is negative or not finite.  An odd list repeats itself. */
bool ewgfx_canvas_set_line_dash(ewgfx_canvas *canvas, const double *values, size_t count);

/* ---- paths ---- */

/* An empty path, or a copy of `copy` when it is not null. */
ewgfx_path *ewgfx_path_new(const ewgfx_path *copy);
void ewgfx_path_free(ewgfx_path *path);
/* One path call.  op: 0 moveTo(x, y), 1 lineTo(x, y), 2 quadraticCurveTo(cpx,
 * cpy, x, y), 3 bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y), 4 closePath(),
 * 5 rect(x, y, w, h), 6 arc(x, y, r, start, end, counterclockwise),
 * 7 ellipse(x, y, rx, ry, rotation, start, end, counterclockwise).  Unused
 * arguments are 0.  A call with an argument that is not finite does nothing.
 * False for a negative radius (the caller throws an IndexSizeError). */
bool ewgfx_path_op(ewgfx_path *path, int32_t op, const double arguments[8]);
/* The same on the current path of a context; the points go through the
 * transform of the moment. */
bool ewgfx_canvas_path_op(ewgfx_canvas *canvas, int32_t op, const double arguments[8]);
/* Appends `other` (which may be `path`), mapped by the matrix a..f. */
void ewgfx_path_add(ewgfx_path *path, const ewgfx_path *other, const double matrix[6]);
void ewgfx_canvas_begin_path(ewgfx_canvas *canvas);

/* ---- drawing ---- */

/* `path` null: the current path of the context. */
void ewgfx_canvas_fill(ewgfx_canvas *canvas, const ewgfx_path *path, bool even_odd);
void ewgfx_canvas_stroke(ewgfx_canvas *canvas, const ewgfx_path *path);
void ewgfx_canvas_clip(ewgfx_canvas *canvas, const ewgfx_path *path, bool even_odd);
/* mode: 0 fillRect, 1 strokeRect, 2 clearRect */
void ewgfx_canvas_rect(ewgfx_canvas *canvas, int32_t mode, double x, double y, double width, double height);
/* drawImage.  rects: sx, sy, sw, sh, dx, dy, dw, dh.  `source` may be `canvas`. */
void ewgfx_canvas_draw_canvas(ewgfx_canvas *canvas, const ewgfx_canvas *source, const double rects[8]);
void ewgfx_canvas_draw_bitmap(ewgfx_canvas *canvas, const ewgfx_bitmap *source, const double rects[8]);
/* The pixels of a rectangle, not premultiplied; transparent outside the
 * canvas.  False when the size is out of range (the limits of a canvas). */
bool ewgfx_canvas_get_image_data(const ewgfx_canvas *canvas, int32_t x, int32_t y, int32_t width, int32_t height, ewgfx_bytes *out);
/* Writes pixels that are not premultiplied at (dx, dy), whatever the state
 * is.  `dirty`: the part of the image to write (x, y, width, height), or
 * null for all of it.  False when `data` is too small for width x height. */
bool ewgfx_canvas_put_image_data(ewgfx_canvas *canvas, const uint8_t *data, size_t size, int32_t width, int32_t height, int32_t dx, int32_t dy,
                                 const int32_t *dirty);
/* A copy of all pixels, premultiplied.  False for a canvas without pixels. */
bool ewgfx_canvas_pixels(const ewgfx_canvas *canvas, ewgfx_bytes *out);

/* ---- text ---- */

/* The advance; the box of the ink, measured from the origin on the baseline
 * (whole pixels); the ascent and descent of the font. */
typedef struct ewgfx_text_metrics {
    double width;
    double left, right, ascent, descent;
    double font_ascent, font_descent;
} ewgfx_text_metrics;
void ewgfx_canvas_measure_text(const ewgfx_canvas *canvas, const char *text, size_t length, ewgfx_text_metrics *out);
/* fillText (stroke: false) or strokeText (true).  `max_width`: null when the
 * page gave none. */
void ewgfx_canvas_text(ewgfx_canvas *canvas, bool stroke, const char *text, size_t length, double x, double y, const double *max_width);

/* A font file (TrueType, OpenType or a collection) in memory, which stays
 * there, unchanged, until the program ends.  Text drawn later can use its
 * faces, as the families it asks for and for characters that those lack.
 * For a system without font files (Zephyr).  Where libfontconfig is used,
 * only the fonts it names are used.  Returns how many faces were found (0:
 * not a font). */
size_t ewgfx_fonts_add(const uint8_t *data, size_t size);

/* ---- gradients ---- */

/* values: x0, y0, x1, y1 (linear) or x0, y0, r0, x1, y1, r1 (radial) */
ewgfx_gradient *ewgfx_gradient_new(bool radial, const double values[6]);
void ewgfx_gradient_free(ewgfx_gradient *gradient);
/* False when the colour cannot be parsed. */
bool ewgfx_gradient_add_stop(ewgfx_gradient *gradient, double offset, const char *color, size_t length);

/* ---- bitmaps and image files ---- */

/* Decodes a PNG, JPEG, WebP or GIF file (the first frame of an animation).
 * May be called on any thread.  Null on failure; `error` then receives a
 * sentence for the page. */
ewgfx_bitmap *ewgfx_bitmap_decode(const uint8_t *data, size_t size, ewgfx_bytes *error);
/* The three below copy a part of an image, upside down when `flip_y`.
 * `rect`: x, y, width, height, or null for the whole image; what lies
 * outside the image is transparent.  Null when the part is empty or too
 * large, when `data` is too small, or for a canvas without pixels. */
ewgfx_bitmap *ewgfx_bitmap_from_pixels(const uint8_t *data, size_t size, int32_t width, int32_t height, bool flip_y, const int32_t *rect);
ewgfx_bitmap *ewgfx_bitmap_from_canvas(const ewgfx_canvas *canvas, bool flip_y, const int32_t *rect);
ewgfx_bitmap *ewgfx_bitmap_crop(const ewgfx_bitmap *bitmap, bool flip_y, const int32_t *rect);
void ewgfx_bitmap_free(ewgfx_bitmap *bitmap);
int32_t ewgfx_bitmap_width(const ewgfx_bitmap *bitmap);
int32_t ewgfx_bitmap_height(const ewgfx_bitmap *bitmap);
/* Whether createImageBitmap's premultiplyAlpha was "none" (false at first).
   Set it once, right after the bitmap is made; any thread may read it. */
bool ewgfx_bitmap_straight_alpha(const ewgfx_bitmap *bitmap);
void ewgfx_bitmap_set_straight_alpha(const ewgfx_bitmap *bitmap, bool straight);
/* The pixels, not premultiplied; valid while the bitmap lives.  Read only. */
const uint8_t *ewgfx_bitmap_pixels(const ewgfx_bitmap *bitmap, size_t *size);

/* Writes pixels as an image file.  format: "png", "jpeg" or "webp".
 * quality: 0..1, or negative for the default of the format (JPEG: 0.92).
 * WebP is always written without loss.  False when the image cannot be
 * written. */
bool ewgfx_encode(const uint8_t *data, size_t size, int32_t width, int32_t height, bool premultiplied, const char *format, double quality,
                  ewgfx_bytes *out);

/* ---- what the program gives a build without std ---- */

/* A lock that one thread at a time holds, like std::mutex: made unlocked,
 * locked and unlocked by the same thread, freed when nobody holds it.  _new
 * returns null when there is no memory. */
void *ewgfx_platform_mutex_new(void);
void ewgfx_platform_mutex_free(void *mutex);
void ewgfx_platform_mutex_lock(void *mutex);
void ewgfx_platform_mutex_unlock(void *mutex);

#ifdef __cplusplus
}
#endif

#endif
