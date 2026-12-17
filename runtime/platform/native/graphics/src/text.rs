// Text for Canvas 2D: the `font` property, and one line of text as glyph
// outlines with its measures.
//
// The glyphs are shaped by rustybuzz and filled as paths by tiny-skia.  There
// is no hinting, so the outlines are those of the font file.

use crate::color::format_general;
use crate::fonts::{self, FontRequest, LoadedFace};
use crate::prelude::*;
use tiny_skia::{PathBuilder, Transform};
use unicode_script::{Script, UnicodeScript};

/// The value of the `font` property.
#[derive(Clone, Debug, PartialEq)]
pub struct Font {
    pub request: FontRequest,
    /// In pixels.
    pub size: f64,
}

impl Default for Font {
    /// "10px sans-serif"
    fn default() -> Font {
        Font { request: FontRequest { families: vec!["sans-serif".into()], weight: 400, italic: false }, size: 10.0 }
    }
}

/// The CSS `font` shorthand: [style] [variant] [weight] [stretch] size[/line-height] family[, family]...
/// Returns the font and the canonical form, which is what the getter reports.
pub fn parse_font(text: &str) -> Option<(Font, String)> {
    const UNITS: [(&str, f64); 10] = [
        ("px", 1.0), ("pt", 4.0 / 3.0), ("pc", 16.0), ("in", 96.0), ("cm", 96.0 / 2.54), ("mm", 96.0 / 25.4), ("q", 96.0 / 101.6),
        ("rem", 16.0), ("em", 16.0), ("%", 0.16),
    ];
    // "12px" or "12px/1.5": the number must have a digit, and no sign or exponent.
    let size_of = |token: &str| -> Option<f64> {
        let token = token.split_once('/').map_or(token, |(size, line_height)| if line_height.is_empty() { token } else { size });
        let (unit, scale) = UNITS.iter().find(|(unit, _)| token.ends_with(unit))?;
        let number = &token[..token.len() - unit.len()];
        let plain = !number.is_empty() && number.bytes().all(|c| c.is_ascii_digit() || c == b'.') && number.ends_with(|c: char| c.is_ascii_digit());
        if !plain || number.matches('.').count() > 1 {
            return None;
        }
        Some(number.parse::<f64>().ok()? * scale)
    };

    let mut rest = text.trim();
    let mut weight: u16 = 400;
    let mut style: Option<String> = None;
    let pixels = loop {
        if rest.is_empty() {
            return None;
        }
        let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
        let token = rest[..end].to_lowercase();
        rest = rest[end..].trim_start();
        if let Some(pixels) = size_of(&token) {
            break pixels;
        }
        match token.as_str() {
            // The default, or not supported.
            "normal" | "small-caps" => {}
            _ if token.ends_with("condensed") || token.ends_with("expanded") => {}
            "italic" | "oblique" => style = Some(token),
            "bold" | "bolder" => weight = 700,
            "lighter" => weight = 300,
            _ => match token.parse::<u16>() {
                Ok(value) if (1..=1000).contains(&value) => weight = value,
                _ => return None,
            },
        }
    };
    let mut families = Vec::new();
    let mut shown = Vec::new();
    for part in rest.split(',') {
        let family = part.trim();
        if family.is_empty() {
            return None;
        }
        shown.push(family);
        let quoted = family.len() >= 2 && (family.starts_with('"') || family.starts_with('\'')) && family.ends_with(&family[..1]);
        families.push(if quoted { family[1..family.len() - 1].to_string() } else { family.to_string() });
    }
    if !(pixels > 0.0) || pixels > 10000.0 {
        return None;
    }
    let mut canonical = Vec::new();
    if let Some(style) = &style {
        canonical.push(style.clone());
    }
    if weight != 400 {
        canonical.push(if weight == 700 { "bold".to_string() } else { weight.to_string() });
    }
    canonical.push(format!("{}px", format_general(pixels, 6)));
    canonical.push(shown.join(", "));
    Some((Font { request: FontRequest { families, weight, italic: style.is_some() }, size: pixels }, canonical.join(" ")))
}

/// Canvas draws one line and treats every kind of white space as a space.
pub fn single_line(text: &str) -> String {
    text.chars().map(|c| if matches!(c, '\t' | '\n' | '\u{c}' | '\r' | '\u{b}') { ' ' } else { c }).collect()
}

/// One line of text, laid out from the origin on its baseline; y grows downwards.
#[derive(Default)]
pub struct Line {
    /// The advance.
    pub width: f64,
    /// The box of the ink (left, top, right, bottom); None when nothing is drawn.
    pub ink: Option<[f64; 4]>,
    /// Of the font, above and below the baseline.
    pub font_ascent: f64,
    pub font_descent: f64,
    /// The outlines of all glyphs; None when nothing is drawn.
    pub outlines: Option<tiny_skia::Path>,
}

/// Lays out `text`, which is a single line.
pub fn layout(font: &Font, text: &str) -> Line {
    let mut line = Line::default();
    let chain = fonts::chain(&font.request);
    let Some(primary) = chain.primary() else {
        return line; // a system without fonts
    };
    {
        // Whole pixels, as a browser reports the font's ascent and descent.
        let face = primary.face();
        let scale = font.size / face.units_per_em() as f64;
        line.font_ascent = (face.ascender() as f64 * scale).round();
        line.font_descent = (-face.descender() as f64 * scale).round();
    }

    let mut outlines = PathBuilder::new();
    for run in visual_runs(text, |c| chain.face_for(c), &primary) {
        let face = run.face.face();
        let scale = font.size / face.units_per_em() as f64;
        let mut buffer = rustybuzz::UnicodeBuffer::new();
        buffer.push_str(&text[run.start..run.end]);
        buffer.set_direction(if run.rtl { rustybuzz::Direction::RightToLeft } else { rustybuzz::Direction::LeftToRight });
        // The script and the language come from the characters of the run.
        buffer.guess_segment_properties();
        // The glyphs come back from left to right, also for a run that reads from right to left.
        let shaped = rustybuzz::shape(face, &[], buffer);
        for (info, position) in shaped.glyph_infos().iter().zip(shaped.glyph_positions()) {
            let x = line.width + position.x_offset as f64 * scale;
            let y = -(position.y_offset as f64) * scale;
            if let Some(glyph) = glyph_outline(&run.face, info.glyph_id, scale) {
                // The pixels a glyph touches when it is drawn at the origin,
                // moved to its place: what a browser reports for a glyph
                // that its rasteriser made a bitmap of.  The small margin
                // hides the rounding of floats.
                let bounds = glyph.compute_tight_bounds().unwrap_or(glyph.bounds());
                const MARGIN: f64 = 1e-3;
                let glyph_box = [
                    x + (bounds.left() as f64 + MARGIN).floor(),
                    y + (bounds.top() as f64 + MARGIN).floor(),
                    x + (bounds.right() as f64 - MARGIN).ceil(),
                    y + (bounds.bottom() as f64 - MARGIN).ceil(),
                ];
                line.ink = Some(match line.ink {
                    Some(ink) => [ink[0].min(glyph_box[0]), ink[1].min(glyph_box[1]), ink[2].max(glyph_box[2]), ink[3].max(glyph_box[3])],
                    None => glyph_box,
                });
                if let Some(placed) = glyph.transform(Transform::from_translate(x as f32, y as f32)) {
                    outlines.push_path(&placed);
                }
            }
            line.width += position.x_advance as f64 * scale;
        }
    }
    line.outlines = outlines.finish();
    line
}

/// A part of the text that one font draws, that is in one script and that
/// reads in one direction.
struct Run {
    start: usize,
    end: usize,
    face: Arc<LoadedFace>,
    /// It reads from right to left (Arabic, Hebrew).
    rtl: bool,
}

/// The runs of `text` in the order they are drawn, from left to right.  The
/// Unicode bidirectional algorithm gives the parts that read in one
/// direction and their order; the line as a whole reads from left to right
/// (the `direction` of a canvas is "ltr" here).  Each part is then split by
/// font and script.
fn visual_runs(text: &str, face_for: impl Fn(char) -> Option<(usize, Arc<LoadedFace>)>, primary: &Arc<LoadedFace>) -> Vec<Run> {
    let mut all = Vec::new();
    let bidi = unicode_bidi::BidiInfo::new(text, Some(unicode_bidi::Level::ltr()));
    // One paragraph, but for a paragraph separator in the text.
    for paragraph in &bidi.paragraphs {
        let (levels, ranges) = bidi.visual_runs(paragraph, paragraph.range.clone());
        for range in ranges {
            let rtl = levels[range.start].is_rtl();
            let mut part = runs(&text[range.clone()], &face_for, primary);
            for run in &mut part {
                run.start += range.start;
                run.end += range.start;
                run.rtl = rtl;
            }
            // Inside a part that reads from right to left, the first run is the rightmost.
            if rtl {
                part.reverse();
            }
            all.append(&mut part);
        }
    }
    all
}

/// Splits `text` where the font changes (the first font of the chain that has
/// the character) or the script changes (each run is shaped for one script).
/// The runs are in the order of the text and say nothing of direction yet.
fn runs(text: &str, face_for: impl Fn(char) -> Option<(usize, Arc<LoadedFace>)>, primary: &Arc<LoadedFace>) -> Vec<Run> {
    // What joins the character before it: combining marks, joiners and variation selectors.
    let joins = |c: char| {
        matches!(c as u32, 0x300..=0x36f | 0x1ab0..=0x1aff | 0x1dc0..=0x1dff | 0x20d0..=0x20ff | 0x3099..=0x309a | 0xfe00..=0xfe0f
            | 0xfe20..=0xfe2f | 0x200c..=0x200d | 0xe0100..=0xe01ef)
    };
    let mut runs: Vec<Run> = Vec::new();
    let mut current: Option<(usize, Script)> = None; // of the last run: the font's place in the chain, the script
    for (at, c) in text.char_indices() {
        let end = at + c.len_utf8();
        let script = c.script();
        // Characters of no script of their own (spaces, digits, marks) take the script around them.
        let neutral = matches!(script, Script::Common | Script::Inherited | Script::Unknown);
        if let (Some((index, run_script)), Some(last)) = (current, runs.last_mut()) {
            let same_font = joins(c) || face_for(c).is_some_and(|(found, _)| found == index);
            if same_font && (neutral || script == run_script || run_script == Script::Common) {
                last.end = end;
                if !neutral {
                    current = Some((index, script));
                }
                continue;
            }
        }
        // A character no font has is drawn by the main font, as its "missing glyph".
        let (index, face) = face_for(c).unwrap_or((usize::MAX, primary.clone()));
        current = Some((index, if neutral { Script::Common } else { script }));
        runs.push(Run { start: at, end, face, rtl: false });
    }
    runs
}

/// The outline of a glyph in pixels, with its origin at (0, 0) and y
/// downwards.  None for a glyph without an outline (a space).
fn glyph_outline(face: &LoadedFace, glyph: u32, scale: f64) -> Option<tiny_skia::Path> {
    struct Outline<'a> {
        builder: PathBuilder,
        matrix: &'a [f32; 4],
        scale: f32,
    }
    impl Outline<'_> {
        fn map(&self, x: f32, y: f32) -> (f32, f32) {
            let m = self.matrix;
            ((m[0] * x + m[1] * y) * self.scale, -(m[2] * x + m[3] * y) * self.scale)
        }
    }
    impl rustybuzz::ttf_parser::OutlineBuilder for Outline<'_> {
        fn move_to(&mut self, x: f32, y: f32) {
            let (x, y) = self.map(x, y);
            self.builder.move_to(x, y);
        }
        fn line_to(&mut self, x: f32, y: f32) {
            let (x, y) = self.map(x, y);
            self.builder.line_to(x, y);
        }
        fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
            let ((x1, y1), (x, y)) = (self.map(x1, y1), self.map(x, y));
            self.builder.quad_to(x1, y1, x, y);
        }
        fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
            let ((x1, y1), (x2, y2), (x, y)) = (self.map(x1, y1), self.map(x2, y2), self.map(x, y));
            self.builder.cubic_to(x1, y1, x2, y2, x, y);
        }
        fn close(&mut self) {
            self.builder.close();
        }
    }
    let mut outline = Outline { builder: PathBuilder::new(), matrix: &face.matrix, scale: scale as f32 };
    face.face().outline_glyph(rustybuzz::ttf_parser::GlyphId(u16::try_from(glyph).ok()?), &mut outline)?;
    outline.builder.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_font_property() {
        let cases = [
            ("10px sans-serif", "10px sans-serif", 10.0, 400, false),
            ("normal 400 48px sans-serif", "48px sans-serif", 48.0, 400, false),
            ("italic bold 20px \"Noto Sans\", serif", "italic bold 20px \"Noto Sans\", serif", 20.0, 700, true),
            ("500 48px sans-serif", "500 48px sans-serif", 48.0, 500, false),
            ("  12pt/1.5   Arial ", "16px Arial", 16.0, 400, false),
            ("oblique small-caps lighter semi-condensed 1.5em 'A B',C", "oblique 300 24px 'A B', C", 24.0, 300, true),
            (".5in x", "48px x", 48.0, 400, false),
        ];
        for (input, canonical, size, weight, italic) in cases {
            let (font, text) = parse_font(input).unwrap_or_else(|| panic!("{input}"));
            assert_eq!((text.as_str(), font.size, font.request.weight, font.request.italic), (canonical, size, weight, italic), "{input}");
        }
        assert_eq!(parse_font("italic bold 20px \"Noto Sans\", serif").unwrap().0.request.families, ["Noto Sans", "serif"]);
        for bad in ["not a font", "", "12px", "12px ,", "0px x", "20000px x", "-1px x", "1e2px x", "12 x", "bold", "1001 12px x", "5.px x"] {
            assert!(parse_font(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn a_line_has_measures_and_outlines() {
        crate::fonts::for_tests();
        let font = Font { size: 48.0, ..Font::default() };
        let line = layout(&font, "A");
        let ink = line.ink.expect("ink");
        assert!(line.width > 20.0 && line.width < 48.0, "{}", line.width);
        assert!(ink.iter().all(|v| v.fract() == 0.0), "{ink:?}");
        assert!(line.font_ascent > 30.0 && line.font_descent > 5.0);
        assert!(line.outlines.is_some());
        // Advances add up.  Not "AA": some fonts (DejaVu Sans) kern that pair.
        let h = layout(&font, "H").width;
        assert!((layout(&font, "HH").width - 2.0 * h).abs() < 1.0);
        let empty = layout(&font, "");
        assert!(empty.width == 0.0 && empty.ink.is_none() && empty.outlines.is_none());
        let space = layout(&font, " ");
        assert!(space.width > 0.0 && space.ink.is_none());
        assert!(layout(&font, "東京").width > 80.0);
    }

    #[test]
    fn runs_are_in_the_order_they_are_drawn() {
        crate::fonts::for_tests();
        let chain = fonts::chain(&Font::default().request);
        let primary = chain.primary().expect("a font");
        let order = |text: &str| -> Vec<(String, bool)> {
            visual_runs(text, |c| chain.face_for(c), &primary).iter().map(|run| (text[run.start..run.end].trim().to_string(), run.rtl)).collect()
        };
        // Hebrew between Latin: three parts, in the order of the text.
        let mixed = order("abc \u{5e9}\u{5dc}\u{5d5}\u{5dd} def");
        let parts: Vec<(&str, bool)> = mixed.iter().map(|(text, rtl)| (text.as_str(), *rtl)).filter(|(text, _)| !text.is_empty()).collect();
        assert_eq!(parts, [("abc", false), ("\u{5e9}\u{5dc}\u{5d5}\u{5dd}", true), ("def", false)]);
        // Two Arabic words are one part that reads from right to left: the
        // shaper puts the first word on the right.
        let arabic = order("\u{633}\u{644}\u{627}\u{645} \u{639}\u{644}\u{64a}\u{643}\u{645}");
        assert!(!arabic.is_empty() && arabic.iter().all(|(_, rtl)| *rtl), "{arabic:?}");
        // A number after Hebrew belongs to the Hebrew part: it is drawn
        // left of it, and its digits still read from left to right.
        let numbers = order("\u{5d0}\u{5d1} 12");
        let parts: Vec<(&str, bool)> = numbers.iter().map(|(text, rtl)| (text.as_str(), *rtl)).filter(|(text, _)| !text.is_empty()).collect();
        assert_eq!(parts, [("12", false), ("\u{5d0}\u{5d1}", true)]);
        assert!(order("").is_empty());
    }
}
