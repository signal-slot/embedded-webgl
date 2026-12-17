// Canvas 2D, ImageBitmap, image decoding and encoding without Qt.
//
// This crate has the whole logic: the drawing state, colours, the `font`
// property, paths, text, images.  It knows nothing of JavaScript.
// ../nativegraphics.cpp is the other part: it takes the arguments out of the
// JavaScript values, calls the functions below, and owns what needs the
// engine or the event loop (the lifetime of the objects, the thread that
// decodes).  So a rule of Canvas is in one place, here, and can be tested
// with `cargo test`.
//
// What a page sees differs from the Qt adapter (platform/qt/qtgraphics.cpp)
// in these points.  The first group is tested by
// tests/runtime/canvas/native/standard.js, where the standard decides.
//
// - A gradient without stops paints nothing; two stops at one offset make a
//   hard edge; a gradient that fills text is placed in the canvas;
//   putImageData with an empty dirty rectangle writes nothing; a font size
//   keeps its fraction.
// - Text is not hinted and glyphs are placed at fractions of a pixel, so
//   advances are not whole numbers (Qt: whole pixels).  The fonts are the
//   ones fontconfig names for the family, the weight and the slant.
// - Edges (shapes, clips, scaled images) are anti-aliased by tiny-skia;
//   single pixels on an edge differ from QPainter's.
// - Glyphs are outlines in one colour: an emoji is drawn from an outline
//   font, not in colour.  A family without a bold face is not made bold.
// - WebP files are written without loss, whatever the quality.
// - Built without std (the feature `embedded`, for Zephyr): only the fonts
//   handed over in memory, only PNG and JPEG, and no colour profiles
//   (docs/zephyr.md, "Canvas 2D と画像").
//
// This file is the C interface, which ewgl_graphics.h declares and
// documents.  Keep the two in step.  Rules for every function:
//
// - A pointer to an object is one that the matching `_new` function
//   returned and that was not freed; the caller keeps to that.
// - An object is used by one thread at a time.  A bitmap never changes, so
//   several threads may read it.
// - Nothing unwinds into C++: a panic (a bug here or in a decoder) ends the
//   call with the result that means failure.

#![cfg_attr(not(any(feature = "std", test)), no_std)]

#[cfg(not(any(feature = "std", feature = "embedded")))]
compile_error!("ewgl-graphics needs the feature `std` or the feature `embedded`");

extern crate alloc;

mod canvas;
mod color;
mod fonts;
mod image;
mod path;
mod sync;
mod text;

/// What every module uses: std's prelude, which a build without std lacks,
/// and there the maths of floats that only std has as methods.
pub(crate) mod prelude {
    pub use alloc::boxed::Box;
    pub use alloc::string::{String, ToString};
    pub use alloc::sync::Arc;
    pub use alloc::vec::Vec;
    pub use alloc::{format, vec};
    #[cfg(not(feature = "std"))]
    pub use num_traits::Float;
    #[cfg(not(feature = "std"))]
    pub use crate::RemEuclid;
}

/// f64::rem_euclid, which core does not have.
#[cfg(not(feature = "std"))]
pub trait RemEuclid {
    fn rem_euclid(self, divisor: Self) -> Self;
}

#[cfg(not(feature = "std"))]
impl RemEuclid for f64 {
    fn rem_euclid(self, divisor: f64) -> f64 {
        // As std defines it.
        let rest = self % divisor;
        if rest < 0.0 { rest + divisor.abs() } else { rest }
    }
}

use canvas::{Canvas, Gradient, ImageSource, IntBox};
use image::Bitmap;
use path::{CanvasPath, Matrix};
use core::ffi::{CStr, c_char};
use prelude::*;

/// Runs `body`; `failed` is the result when it panics.  Without std a panic
/// aborts the program instead (the program's panic handler).
#[cfg(feature = "std")]
fn guard<T>(failed: T, body: impl FnOnce() -> T) -> T {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(body)).unwrap_or(failed)
}

#[cfg(not(feature = "std"))]
fn guard<T>(_failed: T, body: impl FnOnce() -> T) -> T {
    body()
}

/// Memory that this library allocated and the caller frees with ewgfx_bytes_free().
#[repr(C)]
pub struct Bytes {
    data: *mut u8,
    size: usize,
}

impl Bytes {
    const EMPTY: Bytes = Bytes { data: core::ptr::null_mut(), size: 0 };

    fn from(data: Vec<u8>) -> Bytes {
        let data = Box::into_raw(data.into_boxed_slice());
        Bytes { data: data.cast(), size: data.len() }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bytes_free(bytes: Bytes) {
    if !bytes.data.is_null() {
        // SAFETY: made by Bytes::from, and freed once.
        drop(unsafe { Box::from_raw(core::ptr::slice_from_raw_parts_mut(bytes.data, bytes.size)) });
    }
}

/// UTF-8 text from C++.  Text that is not UTF-8 cannot come from the engine; it reads as empty.
unsafe fn text<'a>(data: *const c_char, length: usize) -> &'a str {
    if data.is_null() {
        return "";
    }
    // SAFETY: the caller gives `length` readable bytes.
    core::str::from_utf8(unsafe { core::slice::from_raw_parts(data.cast(), length) }).unwrap_or("")
}

/// The name of a property or of a format: a C string literal.
unsafe fn name<'a>(key: *const c_char) -> &'a str {
    // SAFETY: the caller gives a string that ends with 0.
    unsafe { CStr::from_ptr(key) }.to_str().unwrap_or("")
}

unsafe fn bytes<'a>(data: *const u8, size: usize) -> &'a [u8] {
    if data.is_null() {
        return &[];
    }
    // SAFETY: the caller gives `size` readable bytes.
    unsafe { core::slice::from_raw_parts(data, size) }
}

/// (x, y, width, height) at `rect`, or the whole image when `rect` is null.
unsafe fn rect_or_whole(rect: *const i32, width: i64, height: i64) -> IntBox {
    if rect.is_null() {
        return IntBox { x: 0, y: 0, width, height };
    }
    // SAFETY: the caller gives four numbers.
    let r = unsafe { &*rect.cast::<[i32; 4]>() };
    IntBox { x: r[0] as i64, y: r[1] as i64, width: r[2] as i64, height: r[3] as i64 }
}

fn bitmap_out(bitmap: Option<Bitmap>) -> *mut Bitmap {
    bitmap.map_or(core::ptr::null_mut(), |bitmap| Box::into_raw(Box::new(bitmap)))
}

// ----------------------------------------------------------------- canvases

#[unsafe(no_mangle)]
pub extern "C" fn ewgfx_canvas_new(width: i32, height: i32) -> *mut Canvas {
    guard(core::ptr::null_mut(), || Box::into_raw(Box::new(Canvas::new(width as i64, height as i64))))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_free(canvas: *mut Canvas) {
    if !canvas.is_null() {
        // SAFETY: made by ewgfx_canvas_new, and freed once.
        drop(unsafe { Box::from_raw(canvas) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_byte_size(canvas: *const Canvas) -> usize {
    unsafe { &*canvas }.byte_size()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_resize(canvas: *mut Canvas, width: i32, height: i32) {
    let canvas = unsafe { &mut *canvas };
    guard((), || canvas.reset(width as i64, height as i64))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_save(canvas: *mut Canvas) {
    let canvas = unsafe { &mut *canvas };
    guard((), || canvas.save())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_restore(canvas: *mut Canvas) {
    let canvas = unsafe { &mut *canvas };
    guard((), || canvas.restore())
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_set_transform(canvas: *mut Canvas, matrix: *const [f64; 6]) {
    unsafe { &mut *canvas }.set_transform(Matrix(unsafe { *matrix }));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_set_number(canvas: *mut Canvas, key: *const c_char, value: f64) -> bool {
    let (canvas, key) = unsafe { (&mut *canvas, name(key)) };
    guard(false, || canvas.set_number(key, value))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_set_string(canvas: *mut Canvas, key: *const c_char, value: *const c_char, length: usize, reported: *mut Bytes) -> bool {
    let (canvas, key, value) = unsafe { (&mut *canvas, name(key), text(value, length)) };
    let accepted = guard(None, || canvas.set_string(key, value));
    unsafe { *reported = accepted.as_ref().map_or(Bytes::EMPTY, |text| Bytes::from(text.clone().into_bytes())) };
    accepted.is_some()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_set_gradient(canvas: *mut Canvas, stroke: bool, gradient: *const Gradient) {
    // SAFETY: `gradient` came from ewgfx_gradient_new (Arc::into_raw); the
    // canvas gets a reference of its own.
    let gradient = unsafe {
        Arc::increment_strong_count(gradient);
        Arc::from_raw(gradient)
    };
    unsafe { &mut *canvas }.set_style_gradient(stroke, gradient);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_set_line_dash(canvas: *mut Canvas, values: *const f64, count: usize) -> bool {
    let values = if values.is_null() { &[] } else { unsafe { core::slice::from_raw_parts(values, count) } };
    let canvas = unsafe { &mut *canvas };
    guard(false, || canvas.set_line_dash(values))
}

// -------------------------------------------------------------------- paths

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_path_new(copy: *const CanvasPath) -> *mut CanvasPath {
    let copy = unsafe { copy.as_ref() };
    guard(core::ptr::null_mut(), || Box::into_raw(Box::new(copy.cloned().unwrap_or_default())))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_path_free(path: *mut CanvasPath) {
    if !path.is_null() {
        // SAFETY: made by ewgfx_path_new, and freed once.
        drop(unsafe { Box::from_raw(path) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_path_op(path: *mut CanvasPath, op: i32, arguments: *const [f64; 8]) -> bool {
    let (path, arguments) = unsafe { (&mut *path, &*arguments) };
    guard(true, || path.op(&Matrix::IDENTITY, op, arguments))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_path_add(path: *mut CanvasPath, other: *const CanvasPath, matrix: *const [f64; 6]) {
    // `other` may be `path`: it is copied before `path` is borrowed for writing.
    let other = unsafe { &*other }.clone();
    let (path, matrix) = unsafe { (&mut *path, Matrix(*matrix)) };
    guard((), || path.add(&other, &matrix))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_path_op(canvas: *mut Canvas, op: i32, arguments: *const [f64; 8]) -> bool {
    let (canvas, arguments) = unsafe { (&mut *canvas, &*arguments) };
    guard(true, || canvas.path_op(op, arguments))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_begin_path(canvas: *mut Canvas) {
    unsafe { &mut *canvas }.begin_path();
}

// ------------------------------------------------------------------ drawing

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_fill(canvas: *mut Canvas, path: *const CanvasPath, even_odd: bool) {
    let (canvas, path) = unsafe { (&mut *canvas, path.as_ref()) };
    guard((), || canvas.fill(path, even_odd))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_stroke(canvas: *mut Canvas, path: *const CanvasPath) {
    let (canvas, path) = unsafe { (&mut *canvas, path.as_ref()) };
    guard((), || canvas.stroke(path))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_clip(canvas: *mut Canvas, path: *const CanvasPath, even_odd: bool) {
    let (canvas, path) = unsafe { (&mut *canvas, path.as_ref()) };
    guard((), || canvas.clip(path, even_odd))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_rect(canvas: *mut Canvas, mode: i32, x: f64, y: f64, width: f64, height: f64) {
    let canvas = unsafe { &mut *canvas };
    guard((), || canvas.rect(mode, x, y, width, height))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_draw_canvas(canvas: *mut Canvas, source: *const Canvas, rects: *const [f64; 8]) {
    let rects = unsafe { &*rects };
    // A canvas may be drawn onto itself; then there is one reference only.
    if core::ptr::eq(canvas, source) {
        let canvas = unsafe { &mut *canvas };
        return guard((), || canvas.draw_image(ImageSource::Itself, rects));
    }
    let (canvas, source) = unsafe { (&mut *canvas, &*source) };
    guard((), || canvas.draw_image(ImageSource::Canvas(source), rects))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_draw_bitmap(canvas: *mut Canvas, source: *const Bitmap, rects: *const [f64; 8]) {
    let (canvas, source, rects) = unsafe { (&mut *canvas, &*source, &*rects) };
    guard((), || canvas.draw_image(ImageSource::Bitmap(source), rects))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_get_image_data(canvas: *const Canvas, x: i32, y: i32, width: i32, height: i32, out: *mut Bytes) -> bool {
    let canvas = unsafe { &*canvas };
    let pixels = guard(None, || canvas.get_image_data(x as i64, y as i64, width as i64, height as i64));
    let ok = pixels.is_some();
    unsafe { *out = pixels.map_or(Bytes::EMPTY, Bytes::from) };
    ok
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_put_image_data(
    canvas: *mut Canvas, data: *const u8, size: usize, width: i32, height: i32, dx: i32, dy: i32, dirty: *const i32,
) -> bool {
    let (canvas, data) = unsafe { (&mut *canvas, bytes(data, size)) };
    // SAFETY: when not null, `dirty` points to four numbers.
    let dirty = unsafe { dirty.cast::<[i32; 4]>().as_ref() }.map(|d| d.map(|v| v as i64));
    guard(false, || canvas.put_image_data(data, width as i64, height as i64, dx as i64, dy as i64, dirty))
}

/// Premultiplied RGBA, a copy; false for a canvas without pixels.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_pixels(canvas: *const Canvas, out: *mut Bytes) -> bool {
    let pixels = unsafe { &*canvas }.pixels().map(|pixels| pixels.to_vec());
    let ok = pixels.is_some();
    unsafe { *out = pixels.map_or(Bytes::EMPTY, Bytes::from) };
    ok
}

// --------------------------------------------------------------------- text

#[repr(C)]
#[derive(Default)]
pub struct TextMetrics {
    width: f64,
    left: f64,
    right: f64,
    ascent: f64,
    descent: f64,
    font_ascent: f64,
    font_descent: f64,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_measure_text(canvas: *const Canvas, string: *const c_char, length: usize, out: *mut TextMetrics) {
    let (canvas, string) = unsafe { (&*canvas, text(string, length)) };
    let m = guard(canvas::TextMetrics::default(), || canvas.measure_text(string));
    unsafe {
        *out = TextMetrics {
            width: m.width,
            left: m.left,
            right: m.right,
            ascent: m.ascent,
            descent: m.descent,
            font_ascent: m.font_ascent,
            font_descent: m.font_descent,
        }
    };
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_canvas_text(canvas: *mut Canvas, stroke: bool, string: *const c_char, length: usize, x: f64, y: f64, max_width: *const f64) {
    let (canvas, string, max_width) = unsafe { (&mut *canvas, text(string, length), max_width.as_ref().copied()) };
    guard((), || canvas.text(stroke, string, x, y, max_width))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_fonts_add(data: *const u8, size: usize) -> usize {
    if data.is_null() {
        return 0;
    }
    // SAFETY: the caller gives `size` bytes that stay readable and unchanged
    // until the program ends.
    let data: &'static [u8] = unsafe { core::slice::from_raw_parts(data, size) };
    guard(0, || fonts::add_static(data))
}

// ---------------------------------------------------------------- gradients

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_gradient_new(radial: bool, values: *const [f64; 6]) -> *const Gradient {
    Arc::into_raw(Arc::new(Gradient::new(radial, unsafe { *values })))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_gradient_free(gradient: *const Gradient) {
    if !gradient.is_null() {
        // SAFETY: the reference that ewgfx_gradient_new gave; canvases keep their own.
        drop(unsafe { Arc::from_raw(gradient) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_gradient_add_stop(gradient: *const Gradient, offset: f64, color: *const c_char, length: usize) -> bool {
    let (gradient, color) = unsafe { (&*gradient, text(color, length)) };
    guard(false, || match color::parse(color) {
        Some(color) => {
            gradient.add_stop(offset, color);
            true
        }
        None => false,
    })
}

// ------------------------------------------------------------------ bitmaps

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_decode(data: *const u8, size: usize, error: *mut Bytes) -> *mut Bitmap {
    let data = unsafe { bytes(data, size) };
    let result = guard(Err("The decoder failed.".to_string()), || image::decode(data));
    let (bitmap, message) = match result {
        Ok(bitmap) => (Some(bitmap), Bytes::EMPTY),
        Err(message) => (None, Bytes::from(message.into_bytes())),
    };
    unsafe { *error = message };
    bitmap_out(bitmap)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_from_pixels(data: *const u8, size: usize, width: i32, height: i32, flip_y: bool, rect: *const i32) -> *mut Bitmap {
    let (data, width, height) = (unsafe { bytes(data, size) }, width as i64, height as i64);
    if !canvas::size_allowed(width, height) || (data.len() as i64) < width * height * 4 {
        return core::ptr::null_mut();
    }
    let part = unsafe { rect_or_whole(rect, width, height) };
    bitmap_out(guard(None, || Bitmap::cropped(data, width, height, &part, flip_y, |pixel| pixel)))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_from_canvas(canvas: *const Canvas, flip_y: bool, rect: *const i32) -> *mut Bitmap {
    let canvas = unsafe { &*canvas };
    let (Some(pixels), (width, height)) = (canvas.pixels(), canvas.size()) else { return core::ptr::null_mut() };
    let part = unsafe { rect_or_whole(rect, width, height) };
    bitmap_out(guard(None, || Bitmap::cropped(pixels, width, height, &part, flip_y, canvas::unpremultiply)))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_crop(bitmap: *const Bitmap, flip_y: bool, rect: *const i32) -> *mut Bitmap {
    let bitmap = unsafe { &*bitmap };
    let (width, height) = (bitmap.width as i64, bitmap.height as i64);
    let part = unsafe { rect_or_whole(rect, width, height) };
    bitmap_out(guard(None, || Bitmap::cropped(&bitmap.data, width, height, &part, flip_y, |pixel| pixel)))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_free(bitmap: *mut Bitmap) {
    if !bitmap.is_null() {
        // SAFETY: made by one of the functions above, and freed once.
        drop(unsafe { Box::from_raw(bitmap) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_width(bitmap: *const Bitmap) -> i32 {
    unsafe { &*bitmap }.width as i32
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_height(bitmap: *const Bitmap) -> i32 {
    unsafe { &*bitmap }.height as i32
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_straight_alpha(bitmap: *const Bitmap) -> bool {
    unsafe { &*bitmap }.straight_alpha.load(core::sync::atomic::Ordering::Relaxed)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_set_straight_alpha(bitmap: *const Bitmap, straight: bool) {
    unsafe { &*bitmap }.straight_alpha.store(straight, core::sync::atomic::Ordering::Relaxed)
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_bitmap_pixels(bitmap: *const Bitmap, size: *mut usize) -> *const u8 {
    let bitmap = unsafe { &*bitmap };
    unsafe { *size = bitmap.data.len() };
    bitmap.data.as_ptr()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgfx_encode(
    data: *const u8, size: usize, width: i32, height: i32, premultiplied: bool, format: *const c_char, quality: f64, out: *mut Bytes,
) -> bool {
    let (data, format) = unsafe { (bytes(data, size), name(format)) };
    let fits = canvas::size_allowed(width as i64, height as i64) && data.len() as i64 >= width as i64 * height as i64 * 4;
    let file = if fits { guard(None, || image::encode(data, width as u32, height as u32, premultiplied, format, quality)) } else { None };
    let ok = file.is_some();
    unsafe { *out = file.map_or(Bytes::EMPTY, Bytes::from) };
    ok
}
