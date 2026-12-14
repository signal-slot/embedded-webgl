// A 2D canvas: its pixels, the drawing state and the drawing itself.
//
// The pixels are RGBA, 8 bits, premultiplied (tiny-skia's Pixmap), as a
// browser keeps a canvas.  getImageData() gives them back without the
// multiplication, so an opaque colour is exact and a translucent one is
// within 1 of what was drawn.

use crate::color::Rgba;
use crate::image::Bitmap;
use crate::path::{CanvasPath, Matrix, OP_RECT};
use crate::text::{self, Font};
use std::sync::{Arc, Mutex};
use tiny_skia::{
    BlendMode, FillRule, FilterQuality, GradientStop, LineCap, LineJoin, LinearGradient, Mask, Paint, Pattern, Pixmap, PixmapRef, Point,
    RadialGradient, Rect, Shader, SpreadMode, Stroke, StrokeDash, Transform,
};

/// No canvas, image or read-back is larger than this many pixels (256 MB as RGBA).
pub const MAX_PIXELS: i64 = 1 << 26;
/// The limit of the Qt adapter (QImage), kept so that both refuse the same sizes.
pub const MAX_SIDE: i64 = 32767;

pub fn size_allowed(width: i64, height: i64) -> bool {
    width >= 1 && height >= 1 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS
}

/// A premultiplied pixel without the multiplication.
pub fn unpremultiply(pixel: [u8; 4]) -> [u8; 4] {
    let a = pixel[3] as u32;
    match a {
        255 => pixel,
        0 => [0; 4],
        _ => {
            let channel = |c: u8| ((c as u32 * 255 + a / 2) / a).min(255) as u8;
            [channel(pixel[0]), channel(pixel[1]), channel(pixel[2]), pixel[3]]
        }
    }
}

pub fn premultiply(pixel: [u8; 4]) -> [u8; 4] {
    let a = pixel[3];
    if a == 255 {
        return pixel;
    }
    [mul_255(pixel[0], a), mul_255(pixel[1], a), mul_255(pixel[2], a), a]
}

/// a × b / 255, rounded: the product of two values that stand for 0..=1.
fn mul_255(a: u8, b: u8) -> u8 {
    let product = a as u32 * b as u32 + 128;
    ((product + (product >> 8)) >> 8) as u8
}

/// An integer rectangle; the right and bottom edges are outside it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct IntBox {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

impl IntBox {
    /// (x, y, width, height) where a negative size extends to the other side.
    pub fn normalized(x: i64, y: i64, width: i64, height: i64) -> IntBox {
        IntBox { x: x.min(x + width), y: y.min(y + height), width: width.abs(), height: height.abs() }
    }

    pub fn intersected(&self, other: &IntBox) -> IntBox {
        let (x, y) = (self.x.max(other.x), self.y.max(other.y));
        let right = (self.x + self.width).min(other.x + other.width);
        let bottom = (self.y + self.height).min(other.y + other.height);
        IntBox { x, y, width: (right - x).max(0), height: (bottom - y).max(0) }
    }

    pub fn is_empty(&self) -> bool {
        self.width <= 0 || self.height <= 0
    }
}

/// Copies the rectangle `from` of an image of `width` x `height` RGBA pixels
/// into a new buffer of the rectangle's size, passing each pixel through
/// `convert`.  What lies outside the image stays transparent black.  The
/// caller has checked the size of `from`.
pub fn copy_rect(pixels: &[u8], width: i64, height: i64, from: &IntBox, flip_y: bool, convert: impl Fn([u8; 4]) -> [u8; 4]) -> Vec<u8> {
    let mut out = vec![0u8; (from.width * from.height * 4) as usize];
    let inside = from.intersected(&IntBox { x: 0, y: 0, width, height });
    if inside.is_empty() {
        return out;
    }
    for y in inside.y..inside.y + inside.height {
        let row = y - from.y;
        let target_row = if flip_y { from.height - 1 - row } else { row };
        let source = ((y * width + inside.x) * 4) as usize;
        let target = ((target_row * from.width + inside.x - from.x) * 4) as usize;
        let count = (inside.width * 4) as usize;
        for (to, pixel) in out[target..target + count].chunks_exact_mut(4).zip(pixels[source..source + count].chunks_exact(4)) {
            to.copy_from_slice(&convert([pixel[0], pixel[1], pixel[2], pixel[3]]));
        }
    }
    out
}

// ---------------------------------------------------------------- gradients

/// A CanvasGradient.  Script keeps adding stops after the gradient became a
/// fillStyle, so the styles share it.
pub struct Gradient {
    radial: bool,
    /// Linear: x0, y0, x1, y1.  Radial: x0, y0, r0, x1, y1, r1.
    v: [f64; 6],
    stops: Mutex<Vec<(f64, Rgba)>>,
}

impl Gradient {
    pub fn new(radial: bool, v: [f64; 6]) -> Gradient {
        Gradient { radial, v, stops: Mutex::new(Vec::new()) }
    }

    pub fn add_stop(&self, offset: f64, color: Rgba) {
        if let Ok(mut stops) = self.stops.lock() {
            stops.push((offset, color));
        }
    }

    /// None when the gradient paints nothing: without stops, or when its two
    /// points or circles are the same, as Canvas says.
    fn shader(&self, opacity: f32, transform: Transform) -> Option<Shader<'static>> {
        let v = &self.v;
        let mut stops = self.stops.lock().ok()?.clone();
        // Stops at the same offset stay in the order they were added.
        stops.sort_by(|a, b| a.0.total_cmp(&b.0));
        let stops: Vec<GradientStop> = stops.iter().map(|(offset, color)| GradientStop::new(*offset as f32, color.to_skia(opacity))).collect();
        let point = |x: f64, y: f64| Point::from_xy(x as f32, y as f32);
        if self.radial {
            if v[0] == v[3] && v[1] == v[4] && v[2] == v[5] {
                return None;
            }
            RadialGradient::new(point(v[0], v[1]), v[2] as f32, point(v[3], v[4]), v[5] as f32, stops, SpreadMode::Pad, transform)
        } else {
            if v[0] == v[2] && v[1] == v[3] {
                return None;
            }
            LinearGradient::new(point(v[0], v[1]), point(v[2], v[3]), stops, SpreadMode::Pad, transform)
        }
    }
}

#[derive(Clone)]
enum Style {
    Color(Rgba),
    Gradient(Arc<Gradient>),
}

impl Style {
    /// `transform` maps the coordinates of a gradient to those of the path
    /// that is painted.
    fn shader(&self, opacity: f32, transform: Transform) -> Option<Shader<'static>> {
        match self {
            Style::Color(color) => Some(Shader::SolidColor(color.to_skia(opacity))),
            Style::Gradient(gradient) => gradient.shader(opacity, transform),
        }
    }
}

// -------------------------------------------------------------------- state

/// What save() keeps and restore() brings back.
#[derive(Clone)]
struct State {
    ctm: Matrix,
    fill: Style,
    stroke: Style,
    line_width: f64,
    miter_limit: f64,
    dash_offset: f64,
    dash: Vec<f64>,
    cap: LineCap,
    join: LineJoin,
    alpha: f64,
    blend: BlendMode,
    /// The coverage of the clipping region, one byte per pixel; None: no clip.
    clip: Option<Arc<Mask>>,
    font: Font,
    /// 0 start, 1 end, 2 left, 3 right, 4 center
    text_align: usize,
    /// 0 alphabetic, 1 top, 2 hanging, 3 middle, 4 ideographic, 5 bottom
    text_baseline: usize,
    smoothing: bool,
}

impl Default for State {
    fn default() -> State {
        State {
            ctm: Matrix::IDENTITY,
            fill: Style::Color(Rgba::BLACK),
            stroke: Style::Color(Rgba::BLACK),
            line_width: 1.0,
            miter_limit: 10.0,
            dash_offset: 0.0,
            dash: Vec::new(),
            cap: LineCap::Butt,
            join: LineJoin::Miter,
            alpha: 1.0,
            blend: BlendMode::SourceOver,
            clip: None,
            font: Font::default(),
            text_align: 0,
            text_baseline: 0,
            smoothing: true,
        }
    }
}

const COMPOSITE_OPERATIONS: [(&str, BlendMode); 22] = [
    ("source-over", BlendMode::SourceOver),
    ("source-in", BlendMode::SourceIn),
    ("source-out", BlendMode::SourceOut),
    ("source-atop", BlendMode::SourceAtop),
    ("destination-over", BlendMode::DestinationOver),
    ("destination-in", BlendMode::DestinationIn),
    ("destination-out", BlendMode::DestinationOut),
    ("destination-atop", BlendMode::DestinationAtop),
    ("lighter", BlendMode::Plus),
    ("copy", BlendMode::Source),
    ("xor", BlendMode::Xor),
    ("multiply", BlendMode::Multiply),
    ("screen", BlendMode::Screen),
    ("overlay", BlendMode::Overlay),
    ("darken", BlendMode::Darken),
    ("lighten", BlendMode::Lighten),
    ("color-dodge", BlendMode::ColorDodge),
    ("color-burn", BlendMode::ColorBurn),
    ("hard-light", BlendMode::HardLight),
    ("soft-light", BlendMode::SoftLight),
    ("difference", BlendMode::Difference),
    ("exclusion", BlendMode::Exclusion),
];
const TEXT_ALIGNS: [&str; 5] = ["start", "end", "left", "right", "center"];
const TEXT_BASELINES: [&str; 6] = ["alphabetic", "top", "hanging", "middle", "ideographic", "bottom"];

/// What measureText() reports.  The ink is measured from the origin on the baseline.
#[derive(Default, Clone, Copy)]
pub struct TextMetrics {
    pub width: f64,
    pub left: f64,
    pub right: f64,
    pub ascent: f64,
    pub descent: f64,
    pub font_ascent: f64,
    pub font_descent: f64,
}

/// What drawImage() draws from.
pub enum ImageSource<'a> {
    /// Another canvas; premultiplied.
    Canvas(&'a Canvas),
    /// The canvas that is drawn on.
    Itself,
    /// A decoded image; not premultiplied.
    Bitmap(&'a Bitmap),
}

// ------------------------------------------------------------------- canvas

pub struct Canvas {
    /// None when the canvas has no pixels: a size of 0, or one that is too large.
    pixmap: Option<Pixmap>,
    state: State,
    stack: Vec<State>,
    /// The current path, in device coordinates: Canvas transforms each point
    /// as it is added.
    path: CanvasPath,
}

impl Canvas {
    pub fn new(width: i64, height: i64) -> Canvas {
        let mut canvas = Canvas { pixmap: None, state: State::default(), stack: Vec::new(), path: CanvasPath::default() };
        canvas.reset(width, height);
        canvas
    }

    /// New pixels and the default state, as assigning canvas.width does.
    pub fn reset(&mut self, width: i64, height: i64) {
        self.pixmap = if size_allowed(width, height) { Pixmap::new(width as u32, height as u32) } else { None };
        self.state = State::default();
        self.stack.clear();
        self.path = CanvasPath::default();
    }

    pub fn byte_size(&self) -> usize {
        self.pixmap.as_ref().map_or(0, |pixmap| pixmap.data().len())
    }

    /// (width, height); (0, 0) without pixels.
    pub fn size(&self) -> (i64, i64) {
        self.pixmap.as_ref().map_or((0, 0), |pixmap| (pixmap.width() as i64, pixmap.height() as i64))
    }

    /// Premultiplied RGBA rows; None without pixels.
    pub fn pixels(&self) -> Option<&[u8]> {
        self.pixmap.as_ref().map(|pixmap| pixmap.data())
    }

    pub fn save(&mut self) {
        self.stack.push(self.state.clone());
    }

    pub fn restore(&mut self) {
        if let Some(state) = self.stack.pop() {
            self.state = state;
        }
    }

    pub fn set_transform(&mut self, matrix: Matrix) {
        self.state.ctm = matrix;
    }

    // ---- properties

    /// Sets a property that is a number (a boolean is 0 or 1).  False when
    /// the value is not accepted; the property then stays as it was.
    pub fn set_number(&mut self, key: &str, value: f64) -> bool {
        let state = &mut self.state;
        let positive = value.is_finite() && value > 0.0;
        match key {
            "globalAlpha" if (0.0..=1.0).contains(&value) => state.alpha = value,
            "lineWidth" if positive => state.line_width = value,
            "miterLimit" if positive => state.miter_limit = value,
            "lineDashOffset" if value.is_finite() => state.dash_offset = value,
            "imageSmoothingEnabled" => state.smoothing = value != 0.0,
            _ => return false,
        }
        true
    }

    /// Sets a property that is a string.  Returns the value as the getter
    /// reports it, or None when the value is not accepted.
    pub fn set_string(&mut self, key: &str, value: &str) -> Option<String> {
        let state = &mut self.state;
        match key {
            "fillStyle" | "strokeStyle" => {
                let color = crate::color::parse(value)?;
                *(if key == "fillStyle" { &mut state.fill } else { &mut state.stroke }) = Style::Color(color);
                return Some(color.serialize());
            }
            "font" => {
                let (font, canonical) = text::parse_font(value)?;
                state.font = font;
                return Some(canonical);
            }
            "lineCap" => {
                state.cap = match value {
                    "butt" => LineCap::Butt,
                    "round" => LineCap::Round,
                    "square" => LineCap::Square,
                    _ => return None,
                }
            }
            "lineJoin" => {
                state.join = match value {
                    "miter" => LineJoin::Miter,
                    "round" => LineJoin::Round,
                    "bevel" => LineJoin::Bevel,
                    _ => return None,
                }
            }
            "globalCompositeOperation" => state.blend = COMPOSITE_OPERATIONS.iter().find(|(name, _)| *name == value)?.1,
            "textAlign" => state.text_align = TEXT_ALIGNS.iter().position(|name| *name == value)?,
            "textBaseline" => state.text_baseline = TEXT_BASELINES.iter().position(|name| *name == value)?,
            _ => return None,
        }
        Some(value.to_string())
    }

    pub fn set_style_gradient(&mut self, stroke: bool, gradient: Arc<Gradient>) {
        *(if stroke { &mut self.state.stroke } else { &mut self.state.fill }) = Style::Gradient(gradient);
    }

    /// False when a value is negative or not finite; the dashes then stay as they were.
    pub fn set_line_dash(&mut self, values: &[f64]) -> bool {
        if values.iter().any(|v| !v.is_finite() || *v < 0.0) {
            return false;
        }
        self.state.dash = values.to_vec();
        if values.len() % 2 == 1 {
            self.state.dash.extend_from_slice(values); // an odd list repeats itself
        }
        true
    }

    // ---- paths

    pub fn begin_path(&mut self) {
        self.path = CanvasPath::default();
    }

    /// One path call on the current path; see CanvasPath::op.
    pub fn path_op(&mut self, op: i32, a: &[f64; 8]) -> bool {
        self.path.op(&self.state.ctm, op, a)
    }

    // ---- drawing

    fn mask(state: &State) -> Option<&Mask> {
        state.clip.as_deref()
    }

    fn paint(state: &State, shader: Shader<'static>) -> Paint<'static> {
        Paint { shader, blend_mode: state.blend, anti_alias: true, ..Paint::default() }
    }

    fn stroke_of(state: &State) -> Stroke {
        // tiny-skia takes dashes in user units and draws the caps of a dash
        // of length 0, both as Canvas says.  Dashes that are all 0 mean a
        // solid line.
        let dash = StrokeDash::new(state.dash.iter().map(|v| *v as f32).collect(), state.dash_offset as f32);
        Stroke { width: state.line_width as f32, miter_limit: state.miter_limit as f32, line_cap: state.cap, line_join: state.join, dash }
    }

    /// Fills a Path2D (in user space), or the current path when `path` is None.
    pub fn fill(&mut self, path: Option<&CanvasPath>, even_odd: bool) {
        let Canvas { pixmap: Some(pixmap), state, path: current, .. } = self else { return };
        // Both become a path in device coordinates.  The transform of now
        // still applies to a gradient: it is in user space.
        let device = match path {
            Some(given) => given.to_skia(&state.ctm),
            None => current.to_skia(&Matrix::IDENTITY),
        };
        let (Some(device), Some(shader)) = (device, state.fill.shader(state.alpha as f32, state.ctm.to_skia())) else { return };
        let rule = if even_odd { FillRule::EvenOdd } else { FillRule::Winding };
        pixmap.fill_path(&device, &Self::paint(state, shader), rule, Transform::identity(), Self::mask(state));
    }

    /// Strokes a Path2D, or the current path when `path` is None.
    pub fn stroke(&mut self, path: Option<&CanvasPath>) {
        let Canvas { pixmap: Some(pixmap), state, path: current, .. } = self else { return };
        // The pen is in user space, so the path must be too; the current
        // path is in device space and goes back.
        let Some(back) = state.ctm.inverted() else { return };
        let user = match path {
            Some(given) => given.to_skia_stroke(&Matrix::IDENTITY),
            None => current.to_skia_stroke(&back),
        };
        let (Some(user), Some(shader)) = (user, state.stroke.shader(state.alpha as f32, Transform::identity())) else { return };
        pixmap.stroke_path(&user, &Self::paint(state, shader), &Self::stroke_of(state), state.ctm.to_skia(), Self::mask(state));
    }

    /// Intersects the clipping region with a Path2D or with the current path.
    pub fn clip(&mut self, path: Option<&CanvasPath>, even_odd: bool) {
        let Canvas { pixmap: Some(pixmap), state, path: current, .. } = self else { return };
        let device = match path {
            Some(given) => given.to_skia(&state.ctm),
            None => current.to_skia(&Matrix::IDENTITY),
        };
        let rule = if even_odd { FillRule::EvenOdd } else { FillRule::Winding };
        let Some(mut mask) = Mask::new(pixmap.width(), pixmap.height()) else { return };
        // An empty path leaves the mask empty: nothing is drawn any more.
        if let Some(device) = device {
            mask.fill_path(&device, rule, true, Transform::identity());
        }
        if let Some(before) = &state.clip {
            for (new, old) in mask.data_mut().iter_mut().zip(before.data()) {
                *new = mul_255(*new, *old);
            }
        }
        state.clip = Some(Arc::new(mask));
    }

    /// fillRect (mode 0), strokeRect (1) and clearRect (2).
    pub fn rect(&mut self, mode: i32, x: f64, y: f64, w: f64, h: f64) {
        if ![x, y, w, h].iter().all(|v| v.is_finite()) {
            return;
        }
        let (x, y, w, h) = (x.min(x + w), y.min(y + h), w.abs(), h.abs());
        if mode == 1 {
            let mut outline = CanvasPath::default();
            outline.op(&Matrix::IDENTITY, OP_RECT, &[x, y, w, h, 0.0, 0.0, 0.0, 0.0]);
            self.stroke(Some(&outline));
            return;
        }
        let Canvas { pixmap: Some(pixmap), state, .. } = self else { return };
        let Some(rect) = Rect::from_xywh(x as f32, y as f32, w as f32, h as f32) else { return };
        let paint = if mode == 0 {
            let Some(shader) = state.fill.shader(state.alpha as f32, Transform::identity()) else { return };
            Self::paint(state, shader)
        } else {
            // Clearing ignores the alpha and the compositing, but not the clip.
            Paint { shader: Shader::SolidColor(tiny_skia::Color::BLACK), blend_mode: BlendMode::Clear, anti_alias: true, ..Paint::default() }
        };
        pixmap.fill_rect(rect, &paint, state.ctm.to_skia(), Self::mask(state));
    }

    /// drawImage: `v` is sx, sy, sw, sh, dx, dy, dw, dh.
    pub fn draw_image(&mut self, source: ImageSource, v: &[f64; 8]) {
        if !v.iter().all(|value| value.is_finite()) {
            return;
        }
        let (width, height) = match &source {
            ImageSource::Canvas(canvas) => canvas.size(),
            ImageSource::Itself => self.size(),
            ImageSource::Bitmap(bitmap) => (bitmap.width as i64, bitmap.height as i64),
        };
        let Canvas { pixmap: Some(pixmap), state, .. } = self else { return };
        // Only the part of the source rectangle that lies in the image is
        // drawn, to the matching part of the destination.
        let normalized = |x: f64, y: f64, w: f64, h: f64| (x.min(x + w), y.min(y + h), w.abs(), h.abs());
        let (fx, fy, fw, fh) = normalized(v[0], v[1], v[2], v[3]);
        let (tx, ty, tw, th) = normalized(v[4], v[5], v[6], v[7]);
        let (px, py) = (fx.max(0.0), fy.max(0.0));
        let (pw, ph) = ((fx + fw).min(width as f64) - px, (fy + fh).min(height as f64) - py);
        if !(fw > 0.0 && fh > 0.0 && pw > 0.0 && ph > 0.0) {
            return;
        }
        let (scale_x, scale_y) = (tw / fw, th / fh);
        let target = Rect::from_xywh((tx + (px - fx) * scale_x) as f32, (ty + (py - fy) * scale_y) as f32, (pw * scale_x) as f32, (ph * scale_y) as f32);
        let Some(target) = target else { return };

        // The pixels that the part touches, premultiplied.  Sampling does not
        // read beyond them, so what is next to the part does not bleed in.
        let whole = IntBox { x: 0, y: 0, width, height };
        let touched = IntBox { x: px.floor() as i64, y: py.floor() as i64, width: 0, height: 0 };
        let touched = IntBox { width: (px + pw).ceil() as i64 - touched.x, height: (py + ph).ceil() as i64 - touched.y, ..touched }.intersected(&whole);
        if touched.is_empty() {
            return;
        }
        let copy = |pixels: &[u8], convert: fn([u8; 4]) -> [u8; 4]| {
            let data = copy_rect(pixels, width, height, &touched, false, convert);
            Pixmap::from_vec(data, tiny_skia::IntSize::from_wh(touched.width as u32, touched.height as u32)?)
        };
        let copied: Option<Pixmap>;
        let pixels: PixmapRef = match &source {
            // Another canvas drawn as a whole needs no copy.
            ImageSource::Canvas(canvas) if touched == whole => match &canvas.pixmap {
                Some(other) => other.as_ref(),
                None => return,
            },
            ImageSource::Canvas(canvas) => {
                copied = canvas.pixels().and_then(|pixels| copy(pixels, |pixel| pixel));
                match &copied {
                    Some(copied) => copied.as_ref(),
                    None => return,
                }
            }
            ImageSource::Itself => {
                copied = copy(pixmap.data(), |pixel| pixel);
                match &copied {
                    Some(copied) => copied.as_ref(),
                    None => return,
                }
            }
            ImageSource::Bitmap(bitmap) => {
                copied = copy(&bitmap.data, premultiply);
                match &copied {
                    Some(copied) => copied.as_ref(),
                    None => return,
                }
            }
        };
        // From the copied pixels to user space.
        let place = Transform::from_row(
            scale_x as f32,
            0.0,
            0.0,
            scale_y as f32,
            (tx + (touched.x as f64 - fx) * scale_x) as f32,
            (ty + (touched.y as f64 - fy) * scale_y) as f32,
        );
        let quality = if state.smoothing { FilterQuality::Bilinear } else { FilterQuality::Nearest };
        let shader = Pattern::new(pixels, SpreadMode::Pad, quality, state.alpha as f32, place);
        let paint = Paint { shader, blend_mode: state.blend, anti_alias: true, ..Paint::default() };
        pixmap.fill_rect(target, &paint, state.ctm.to_skia(), Self::mask(state));
    }

    /// RGBA that is not premultiplied; transparent outside the canvas.  None
    /// when the size is out of range.
    pub fn get_image_data(&self, x: i64, y: i64, width: i64, height: i64) -> Option<Vec<u8>> {
        if !size_allowed(width, height) {
            return None;
        }
        let from = IntBox { x, y, width, height };
        let (own_width, own_height) = self.size();
        Some(copy_rect(self.pixels().unwrap_or(&[]), own_width, own_height, &from, false, unpremultiply))
    }

    /// Writes RGBA that is not premultiplied at (dx, dy), ignoring the
    /// transform, the clip, the alpha and the compositing.  `dirty` is the
    /// part of the image to write (x, y, width, height); None: all of it.
    /// False when `bytes` is too small for the image.
    pub fn put_image_data(&mut self, bytes: &[u8], width: i64, height: i64, dx: i64, dy: i64, dirty: Option<[i64; 4]>) -> bool {
        let Some(pixmap) = &mut self.pixmap else { return true };
        if !size_allowed(width, height) || (bytes.len() as i64) < width * height * 4 {
            return false;
        }
        let image = IntBox { x: 0, y: 0, width, height };
        let dirty = dirty.map_or(image, |d| IntBox::normalized(d[0], d[1], d[2], d[3]).intersected(&image));
        let (own_width, own_height) = (pixmap.width() as i64, pixmap.height() as i64);
        // The dirty part, where it lands on the canvas.
        let target = IntBox { x: dx + dirty.x, y: dy + dirty.y, ..dirty }.intersected(&IntBox { x: 0, y: 0, width: own_width, height: own_height });
        if target.is_empty() {
            return true;
        }
        let data = pixmap.data_mut();
        for y in target.y..target.y + target.height {
            let source = (((y - dy) * width + target.x - dx) * 4) as usize;
            let to = ((y * own_width + target.x) * 4) as usize;
            let count = (target.width * 4) as usize;
            for (to, pixel) in data[to..to + count].chunks_exact_mut(4).zip(bytes[source..source + count].chunks_exact(4)) {
                to.copy_from_slice(&premultiply([pixel[0], pixel[1], pixel[2], pixel[3]]));
            }
        }
        true
    }

    // ---- text

    pub fn measure_text(&self, text: &str) -> TextMetrics {
        let line = text::layout(&self.state.font, &text::single_line(text));
        let ink = line.ink.unwrap_or([0.0; 4]);
        TextMetrics {
            width: line.width,
            left: -ink[0],
            right: ink[2],
            ascent: -ink[1],
            descent: ink[3],
            font_ascent: line.font_ascent,
            font_descent: line.font_descent,
        }
    }

    /// fillText and strokeText.  `max_width`: None when script gave none.
    pub fn text(&mut self, stroke: bool, text: &str, x: f64, y: f64, max_width: Option<f64>) {
        let line_text = text::single_line(text);
        if !x.is_finite() || !y.is_finite() || line_text.is_empty() {
            return;
        }
        let line = text::layout(&self.state.font, &line_text);
        let mut squeeze = 1.0;
        if let Some(max_width) = max_width {
            if !(max_width > 0.0) {
                return;
            }
            if line.width > max_width {
                squeeze = max_width / line.width;
            }
        }
        let width = line.width * squeeze;
        // Text runs left to right: "start" is left.
        let x = match self.state.text_align {
            1 | 3 => x - width,
            4 => x - width / 2.0,
            _ => x,
        };
        let y = match self.state.text_baseline {
            1 => y + line.font_ascent,
            2 => y + line.font_ascent * 0.8,
            3 => y + (line.font_ascent - line.font_descent) / 2.0,
            4 | 5 => y - line.font_descent,
            _ => y,
        };
        // The outlines in user space; the transform, the style and the pen
        // then apply as to any path.
        let place = Transform::from_row(squeeze as f32, 0.0, 0.0, 1.0, x as f32, y as f32);
        let Some(outlines) = line.outlines.and_then(|outlines| outlines.transform(place)) else { return };
        let Canvas { pixmap: Some(pixmap), state, .. } = self else { return };
        let style = if stroke { &state.stroke } else { &state.fill };
        let Some(shader) = style.shader(state.alpha as f32, Transform::identity()) else { return };
        let paint = Self::paint(state, shader);
        if stroke {
            pixmap.stroke_path(&outlines, &paint, &Self::stroke_of(state), state.ctm.to_skia(), Self::mask(state));
        } else {
            pixmap.fill_path(&outlines, &paint, FillRule::Winding, state.ctm.to_skia(), Self::mask(state));
        }
    }
}
