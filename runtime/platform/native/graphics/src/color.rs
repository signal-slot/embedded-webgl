// CSS colours as Canvas 2D takes them and reports them.

use crate::prelude::*;

/// A colour that is not premultiplied.  The alpha has 16 bits, as in the Qt
/// adapter: "0.5" must be reported as 0.5 and not as 0.502 (128 / 255).
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Rgba {
    pub r: u8,
    pub g: u8,
    pub b: u8,
    alpha16: u16,
}

impl Rgba {
    pub const BLACK: Rgba = Rgba { r: 0, g: 0, b: 0, alpha16: 0xffff };

    fn opaque(r: u8, g: u8, b: u8) -> Rgba {
        Rgba { r, g, b, alpha16: 0xffff }
    }

    fn with_alpha8(r: u8, g: u8, b: u8, a: u8) -> Rgba {
        Rgba { r, g, b, alpha16: a as u16 * 257 }
    }

    /// The alpha that is painted with.
    pub fn alpha8(&self) -> u8 {
        (self.alpha16 >> 8) as u8
    }

    /// The colour with its alpha multiplied by `opacity` (0..=1), for tiny-skia.
    pub fn to_skia(self, opacity: f32) -> tiny_skia::Color {
        let alpha = self.alpha8() as f32 / 255.0 * opacity;
        tiny_skia::Color::from_rgba(self.r as f32 / 255.0, self.g as f32 / 255.0, self.b as f32 / 255.0, alpha.clamp(0.0, 1.0))
            .unwrap_or(tiny_skia::Color::TRANSPARENT)
    }

    /// As the fillStyle getter reports a colour: "#rrggbb", or "rgba(r, g, b, a)"
    /// when it is not opaque.
    pub fn serialize(&self) -> String {
        if self.alpha8() == 255 {
            return format!("#{:02x}{:02x}{:02x}", self.r, self.g, self.b);
        }
        format!("rgba({}, {}, {}, {})", self.r, self.g, self.b, format_general(self.alpha16 as f64 / 65535.0, 3))
    }
}

/// A number as C's "%g" prints it with `digits` significant digits: no
/// trailing zeros, and an exponent for very small and very large values.
pub fn format_general(value: f64, digits: usize) -> String {
    if value == 0.0 || !value.is_finite() {
        return if value == 0.0 { "0".into() } else { value.to_string() };
    }
    // Round to the digits first: 0.9996 has the exponent of 1.00.
    let scientific = format!("{:.*e}", digits.saturating_sub(1), value);
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let trim = |text: &str| -> String {
        if text.contains('.') { text.trim_end_matches('0').trim_end_matches('.').to_string() } else { text.to_string() }
    };
    if exponent < -4 || exponent >= digits as i32 {
        let sign = if exponent < 0 { '-' } else { '+' };
        return format!("{}e{}{:02}", trim(mantissa), sign, exponent.abs());
    }
    let decimals = (digits as i32 - 1 - exponent).max(0) as usize;
    trim(&format!("{:.*}", decimals, value))
}

/// A number, or a percentage of `whole`.  None when it is neither, or not finite.
fn number_or_percent(part: &str, whole: f64) -> Option<f64> {
    let value = match part.strip_suffix('%') {
        Some(number) => number.parse::<f64>().ok()? / 100.0 * whole,
        None => part.parse::<f64>().ok()?,
    };
    value.is_finite().then_some(value)
}

/// A CSS colour as Canvas accepts it: names, #hex, rgb(), rgba(), hsl(), hsla().
pub fn parse(input: &str) -> Option<Rgba> {
    let s = input.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if s == "transparent" {
        return Some(Rgba::with_alpha8(0, 0, 0, 0));
    }
    if s == "currentcolor" {
        return Some(Rgba::BLACK);
    }
    if let Some(hex) = s.strip_prefix('#') {
        let digits: Vec<u8> = hex.chars().map(|c| c.to_digit(16).map(|d| d as u8)).collect::<Option<_>>()?;
        let one = |i: usize| digits[i] * 17;
        let two = |i: usize| digits[i] * 16 + digits[i + 1];
        return match digits.len() {
            3 => Some(Rgba::opaque(one(0), one(1), one(2))),
            4 => Some(Rgba::with_alpha8(one(0), one(1), one(2), one(3))),
            6 => Some(Rgba::opaque(two(0), two(2), two(4))),
            8 => Some(Rgba::with_alpha8(two(0), two(2), two(4), two(6))),
            _ => None,
        };
    }
    if let Some(open) = s.find('(').filter(|&open| open > 0 && s.ends_with(')')) {
        let name = &s[..open];
        let body = s[open + 1..s.len() - 1].replace([',', '/'], " ");
        let parts: Vec<&str> = body.split(' ').filter(|part| !part.is_empty()).collect();
        if parts.len() != 3 && parts.len() != 4 {
            return None;
        }
        let alpha = match parts.get(3) {
            Some(part) => number_or_percent(part, 1.0)?.clamp(0.0, 1.0),
            None => 1.0,
        };
        let (r, g, b) = match name {
            "rgb" | "rgba" => {
                let channel = |part: &str| Some(number_or_percent(part, 255.0)?.clamp(0.0, 255.0).round() as u8);
                (channel(parts[0])?, channel(parts[1])?, channel(parts[2])?)
            }
            "hsl" | "hsla" => {
                let hue = number_or_percent(parts[0].strip_suffix("deg").unwrap_or(parts[0]), 360.0)?.rem_euclid(360.0);
                if !parts[1].ends_with('%') || !parts[2].ends_with('%') {
                    return None;
                }
                let saturation = number_or_percent(parts[1], 1.0)?.clamp(0.0, 1.0);
                let lightness = number_or_percent(parts[2], 1.0)?.clamp(0.0, 1.0);
                hsl_to_rgb(hue, saturation, lightness)
            }
            _ => return None,
        };
        return Some(Rgba { r, g, b, alpha16: (alpha * 65535.0).round() as u16 });
    }
    if !s.bytes().all(|c| c.is_ascii_lowercase()) {
        return None;
    }
    let index = NAMES.binary_search_by(|(name, _)| name.cmp(&s.as_str())).ok()?;
    let rgb = NAMES[index].1;
    Some(Rgba::opaque((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8))
}

/// CSS Color 3: hue in degrees, the others 0..=1.
fn hsl_to_rgb(hue: f64, saturation: f64, lightness: f64) -> (u8, u8, u8) {
    let chroma = saturation * lightness.min(1.0 - lightness);
    let channel = |n: f64| {
        let k = (n + hue / 30.0) % 12.0;
        let value = lightness - chroma * (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0);
        (value * 255.0).round() as u8
    };
    (channel(0.0), channel(8.0), channel(4.0))
}

/// The named colours of CSS, sorted by name.
const NAMES: &[(&str, u32)] = &[
    ("aliceblue", 0xf0f8ff), ("antiquewhite", 0xfaebd7), ("aqua", 0x00ffff), ("aquamarine", 0x7fffd4), ("azure", 0xf0ffff),
    ("beige", 0xf5f5dc), ("bisque", 0xffe4c4), ("black", 0x000000), ("blanchedalmond", 0xffebcd), ("blue", 0x0000ff),
    ("blueviolet", 0x8a2be2), ("brown", 0xa52a2a), ("burlywood", 0xdeb887), ("cadetblue", 0x5f9ea0), ("chartreuse", 0x7fff00),
    ("chocolate", 0xd2691e), ("coral", 0xff7f50), ("cornflowerblue", 0x6495ed), ("cornsilk", 0xfff8dc), ("crimson", 0xdc143c),
    ("cyan", 0x00ffff), ("darkblue", 0x00008b), ("darkcyan", 0x008b8b), ("darkgoldenrod", 0xb8860b), ("darkgray", 0xa9a9a9),
    ("darkgreen", 0x006400), ("darkgrey", 0xa9a9a9), ("darkkhaki", 0xbdb76b), ("darkmagenta", 0x8b008b), ("darkolivegreen", 0x556b2f),
    ("darkorange", 0xff8c00), ("darkorchid", 0x9932cc), ("darkred", 0x8b0000), ("darksalmon", 0xe9967a), ("darkseagreen", 0x8fbc8f),
    ("darkslateblue", 0x483d8b), ("darkslategray", 0x2f4f4f), ("darkslategrey", 0x2f4f4f), ("darkturquoise", 0x00ced1),
    ("darkviolet", 0x9400d3), ("deeppink", 0xff1493), ("deepskyblue", 0x00bfff), ("dimgray", 0x696969), ("dimgrey", 0x696969),
    ("dodgerblue", 0x1e90ff), ("firebrick", 0xb22222), ("floralwhite", 0xfffaf0), ("forestgreen", 0x228b22), ("fuchsia", 0xff00ff),
    ("gainsboro", 0xdcdcdc), ("ghostwhite", 0xf8f8ff), ("gold", 0xffd700), ("goldenrod", 0xdaa520), ("gray", 0x808080),
    ("green", 0x008000), ("greenyellow", 0xadff2f), ("grey", 0x808080), ("honeydew", 0xf0fff0), ("hotpink", 0xff69b4),
    ("indianred", 0xcd5c5c), ("indigo", 0x4b0082), ("ivory", 0xfffff0), ("khaki", 0xf0e68c), ("lavender", 0xe6e6fa),
    ("lavenderblush", 0xfff0f5), ("lawngreen", 0x7cfc00), ("lemonchiffon", 0xfffacd), ("lightblue", 0xadd8e6), ("lightcoral", 0xf08080),
    ("lightcyan", 0xe0ffff), ("lightgoldenrodyellow", 0xfafad2), ("lightgray", 0xd3d3d3), ("lightgreen", 0x90ee90),
    ("lightgrey", 0xd3d3d3), ("lightpink", 0xffb6c1), ("lightsalmon", 0xffa07a), ("lightseagreen", 0x20b2aa), ("lightskyblue", 0x87cefa),
    ("lightslategray", 0x778899), ("lightslategrey", 0x778899), ("lightsteelblue", 0xb0c4de), ("lightyellow", 0xffffe0),
    ("lime", 0x00ff00), ("limegreen", 0x32cd32), ("linen", 0xfaf0e6), ("magenta", 0xff00ff), ("maroon", 0x800000),
    ("mediumaquamarine", 0x66cdaa), ("mediumblue", 0x0000cd), ("mediumorchid", 0xba55d3), ("mediumpurple", 0x9370db),
    ("mediumseagreen", 0x3cb371), ("mediumslateblue", 0x7b68ee), ("mediumspringgreen", 0x00fa9a), ("mediumturquoise", 0x48d1cc),
    ("mediumvioletred", 0xc71585), ("midnightblue", 0x191970), ("mintcream", 0xf5fffa), ("mistyrose", 0xffe4e1), ("moccasin", 0xffe4b5),
    ("navajowhite", 0xffdead), ("navy", 0x000080), ("oldlace", 0xfdf5e6), ("olive", 0x808000), ("olivedrab", 0x6b8e23),
    ("orange", 0xffa500), ("orangered", 0xff4500), ("orchid", 0xda70d6), ("palegoldenrod", 0xeee8aa), ("palegreen", 0x98fb98),
    ("paleturquoise", 0xafeeee), ("palevioletred", 0xdb7093), ("papayawhip", 0xffefd5), ("peachpuff", 0xffdab9), ("peru", 0xcd853f),
    ("pink", 0xffc0cb), ("plum", 0xdda0dd), ("powderblue", 0xb0e0e6), ("purple", 0x800080), ("rebeccapurple", 0x663399),
    ("red", 0xff0000), ("rosybrown", 0xbc8f8f), ("royalblue", 0x4169e1), ("saddlebrown", 0x8b4513), ("salmon", 0xfa8072),
    ("sandybrown", 0xf4a460), ("seagreen", 0x2e8b57), ("seashell", 0xfff5ee), ("sienna", 0xa0522d), ("silver", 0xc0c0c0),
    ("skyblue", 0x87ceeb), ("slateblue", 0x6a5acd), ("slategray", 0x708090), ("slategrey", 0x708090), ("snow", 0xfffafa),
    ("springgreen", 0x00ff7f), ("steelblue", 0x4682b4), ("tan", 0xd2b48c), ("teal", 0x008080), ("thistle", 0xd8bfd8),
    ("tomato", 0xff6347), ("turquoise", 0x40e0d0), ("violet", 0xee82ee), ("wheat", 0xf5deb3), ("white", 0xffffff),
    ("whitesmoke", 0xf5f5f5), ("yellow", 0xffff00), ("yellowgreen", 0x9acd32),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_sorted() {
        assert!(NAMES.windows(2).all(|pair| pair[0].0 < pair[1].0));
    }

    #[test]
    fn colours_are_reported_as_a_browser_does() {
        let cases = [
            ("red", "#ff0000"), ("#0f0", "#00ff00"), ("#0000ff80", "rgba(0, 0, 255, 0.502)"), ("rgb(10, 20, 30)", "#0a141e"),
            ("rgba(10,20,30,0.5)", "rgba(10, 20, 30, 0.5)"), ("rgb(10 20 30 / 50%)", "rgba(10, 20, 30, 0.5)"),
            ("hsl(120, 100%, 50%)", "#00ff00"), ("transparent", "rgba(0, 0, 0, 0)"), ("  Black ", "#000000"),
            ("rgba(1, 2, 3, 0.25)", "rgba(1, 2, 3, 0.25)"), ("hsl(210deg 50% 40%)", "#336699"),
        ];
        for (input, expected) in cases {
            assert_eq!(parse(input).map(|c| c.serialize()).as_deref(), Some(expected), "{input}");
        }
        for bad in ["no-such-colour", "#12", "rgb(1,2)", "", "#12345g", "hsl(1, 2, 3)", "rgb(a, b, c)", "rgb(inf, 0, 0)"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn general_format() {
        assert_eq!(format_general(48.0, 6), "48");
        assert_eq!(format_general(40.0 / 3.0, 6), "13.3333");
        assert_eq!(format_general(0.5, 3), "0.5");
        assert_eq!(format_general(0.00001, 3), "1e-05");
        assert_eq!(format_general(1234567.0, 6), "1.23457e+06");
    }
}
