// Image files: decoding to an ImageBitmap, and writing a canvas as a file.

//
// Two sets of decoders and encoders do the work (`codec`):
//
// - With std, the `image` crate: PNG, JPEG, GIF and WebP, with the colour
//   profiles of the files (moxcms).
// - Without it (the `embedded` feature, Zephyr), the zune crates and
//   jpeg-encoder: PNG and JPEG only, and colours as the file has them.
//   Mapbox GL JS and three.js use PNG and JPEG.

use crate::canvas::{IntBox, copy_rect, size_allowed, unpremultiply};
use crate::prelude::*;
#[cfg(feature = "std")]
use full as codec;
#[cfg(not(feature = "std"))]
use small as codec;

/// A decoded image: RGBA rows, 8 bits, not premultiplied, top row first.  Its
/// pixels never change once made, so clones in other threads can share it.
pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
    /// createImageBitmap's premultiplyAlpha was "none": a texture gets the
    /// pixels as they are stored.  Otherwise a texture gets them
    /// premultiplied.  Set once, right after the bitmap is made.
    pub straight_alpha: core::sync::atomic::AtomicBool,
}

impl Bitmap {
    /// A part of an image, upside down when `flip_y`; what lies outside the
    /// image is transparent.  None when the part is too large or empty.
    /// `convert` is applied to every pixel of `pixels`.
    pub fn cropped(pixels: &[u8], width: i64, height: i64, part: &IntBox, flip_y: bool, convert: impl Fn([u8; 4]) -> [u8; 4]) -> Option<Bitmap> {
        if !size_allowed(part.width, part.height) {
            return None;
        }
        let data = copy_rect(pixels, width, height, part, flip_y, convert);
        Some(Bitmap { width: part.width as u32, height: part.height as u32, data, straight_alpha: Default::default() })
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Format {
    Png,
    Jpeg,
    Gif,
    WebP,
}

/// Only the formats a page uses.  The format is taken from the data, not from
/// what the page says, and no other decoder is compiled in.
fn sniff(data: &[u8]) -> Option<Format> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(Format::Png)
    } else if data.starts_with(b"\xff\xd8\xff") {
        Some(Format::Jpeg)
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some(Format::Gif)
    } else if data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        Some(Format::WebP)
    } else {
        None
    }
}

const TOO_LARGE: &str = "The image is too large.";

/// Decodes an image file.  Of an animation, the first frame.  The error is a
/// sentence for the page.
pub fn decode(data: &[u8]) -> Result<Bitmap, String> {
    let format = sniff(data).ok_or(codec::NOT_AN_IMAGE)?;
    let (width, height, data) = codec::decode(data, format)?;
    if !size_allowed(width as i64, height as i64) {
        return Err(TOO_LARGE.into());
    }
    Ok(Bitmap { width, height, data, straight_alpha: Default::default() })
}

/// Writes RGBA rows (top row first) as an image file.  `format`: "png",
/// "jpeg" or "webp".  `quality`: 0..=1, or negative for the default of the
/// format.  None when the image cannot be written.
///
/// WebP is written without loss, whatever the quality: the encoder in Rust
/// (the image-webp crate) has no lossy mode.  Without std there is no WebP.
pub fn encode(bytes: &[u8], width: u32, height: u32, premultiplied: bool, format: &str, quality: f64) -> Option<Vec<u8>> {
    let whole = IntBox { x: 0, y: 0, width: width as i64, height: height as i64 };
    let file = match format {
        "jpeg" => {
            // JPEG has no alpha: the image is drawn over opaque black, as the
            // standard says.  Premultiplied colours are exactly that.
            let over_black = |pixel: [u8; 4]| if premultiplied { pixel } else { crate::canvas::premultiply(pixel) };
            let rgb: Vec<u8> = bytes[..(width as usize * height as usize * 4)]
                .chunks_exact(4)
                .flat_map(|pixel| {
                    let pixel = over_black([pixel[0], pixel[1], pixel[2], pixel[3]]);
                    [pixel[0], pixel[1], pixel[2]]
                })
                .collect();
            // The default of browsers is 0.92.
            let quality = if (0.0..=1.0).contains(&quality) { quality } else { 0.92 };
            let quality = ((quality * 100.0).round() as u8).clamp(1, 100);
            codec::write_jpeg(&rgb, width, height, quality)?
        }
        "png" | "webp" => {
            let straight;
            let pixels = if premultiplied {
                straight = copy_rect(bytes, whole.width, whole.height, &whole, false, unpremultiply);
                &straight[..]
            } else {
                &bytes[..(width as usize * height as usize * 4)]
            };
            if format == "png" { codec::write_png(pixels, width, height)? } else { codec::write_webp(pixels, width, height)? }
        }
        _ => return None,
    };
    (!file.is_empty()).then_some(file)
}

/// The `image` crate.
#[cfg(feature = "std")]
mod full {
    use super::Format;
    use crate::prelude::*;
    use image::{ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat};
    use std::io::Cursor;

    pub const NOT_AN_IMAGE: &str = "The image is not PNG, JPEG, WebP or GIF.";

    /// (width, height, RGBA rows).
    pub fn decode(data: &[u8], format: Format) -> Result<(u32, u32, Vec<u8>), String> {
        let format = match format {
            Format::Png => ImageFormat::Png,
            Format::Jpeg => ImageFormat::Jpeg,
            Format::Gif => ImageFormat::Gif,
            Format::WebP => ImageFormat::WebP,
        };
        let mut reader = image::ImageReader::with_format(Cursor::new(data), format);
        // The decoder may not allocate more than the largest image needs,
        // whatever the file claims (16 bits per channel at most).
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(crate::canvas::MAX_PIXELS as u64 * 8);
        reader.limits(limits);
        let mut decoder = reader.into_decoder().map_err(|error| error.to_string())?;
        let (width, height) = decoder.dimensions();
        if !crate::canvas::size_allowed(width as i64, height as i64) {
            return Err(super::TOO_LARGE.into());
        }
        // Before the pixels are read: the decoder is consumed by that.
        let profile = decoder.icc_profile().ok().flatten();
        let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
        let mut image = image::DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
        // As a browser shows it: turned as the camera says, and in sRGB.
        image.apply_orientation(orientation);
        let mut rgba = image.into_rgba8();
        if let Some(profile) = profile {
            to_srgb(&mut rgba, &profile);
        }
        Ok((rgba.width(), rgba.height(), rgba.into_raw()))
    }

    /// Converts pixels from the colour space of an ICC profile to sRGB.  A
    /// profile that cannot be used, or that is not for RGB, leaves them as they are.
    fn to_srgb(pixels: &mut [u8], profile: &[u8]) {
        use moxcms::{ColorProfile, DataColorSpace, Layout, TransformOptions};
        let Ok(profile) = ColorProfile::new_from_slice(profile) else { return };
        if profile.color_space != DataColorSpace::Rgb {
            return;
        }
        let Ok(transform) = profile.create_transform_8bit(Layout::Rgba, &ColorProfile::new_srgb(), Layout::Rgba, TransformOptions::default()) else {
            return;
        };
        // Most profiles in files say "sRGB" in their own words.  Converting from
        // such a profile would only round values, and pixels that carry data (the
        // heights of a terrain tile) must stay exact.  So the conversion is tried
        // on every level of grey and of each primary colour, and is left out
        // when it changes none of them by more than a rounding step.
        let mut probe = Vec::with_capacity(4 * 256 * 4);
        for level in 0..=255u8 {
            for color in [[level; 3], [level, 0, 0], [0, level, 0], [0, 0, level]] {
                probe.extend_from_slice(&[color[0], color[1], color[2], 255]);
            }
        }
        let mut converted = vec![0u8; probe.len()];
        if transform.transform(&probe, &mut converted).is_err() {
            return;
        }
        if probe.iter().zip(&converted).all(|(a, b)| a.abs_diff(*b) <= 1) {
            return;
        }
        let mut out = vec![0u8; pixels.len()];
        if transform.transform(pixels, &mut out).is_ok() {
            pixels.copy_from_slice(&out);
        }
    }

    pub fn write_jpeg(rgb: &[u8], width: u32, height: u32, quality: u8) -> Option<Vec<u8>> {
        let mut file = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut file, quality).write_image(rgb, width, height, ExtendedColorType::Rgb8).ok()?;
        Some(file)
    }

    pub fn write_png(rgba: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
        let mut file = Vec::new();
        image::codecs::png::PngEncoder::new(&mut file).write_image(rgba, width, height, ExtendedColorType::Rgba8).ok()?;
        Some(file)
    }

    pub fn write_webp(rgba: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
        let mut file = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut file).write_image(rgba, width, height, ExtendedColorType::Rgba8).ok()?;
        Some(file)
    }
}

/// The zune crates and jpeg-encoder, which need no std.  Compiled with std
/// too when both features are on, so that the tests compare it with `full`.
#[cfg(feature = "embedded")]
#[cfg_attr(feature = "std", allow(dead_code))]
mod small {
    use super::Format;
    use crate::canvas::MAX_SIDE;
    use crate::prelude::*;
    use zune_core::bytestream::ZCursor;
    use zune_core::colorspace::ColorSpace;
    use zune_core::options::DecoderOptions;

    pub const NOT_AN_IMAGE: &str = "The image is not PNG or JPEG.";

    /// (width, height, RGBA rows).
    pub fn decode(data: &[u8], format: Format) -> Result<(u32, u32, Vec<u8>), String> {
        // No side may be larger than a canvas; the number of pixels is
        // checked before the pixels are read.
        let options = DecoderOptions::new_safe()
            .set_max_width(MAX_SIDE as usize)
            .set_max_height(MAX_SIDE as usize)
            .png_set_add_alpha_channel(true)
            .jpeg_set_out_colorspace(ColorSpace::RGBA);
        match format {
            Format::Png => {
                let mut decoder = zune_png::PngDecoder::new_with_options(ZCursor::new(data), options);
                decoder.decode_headers().map_err(|error| format!("{error:?}"))?;
                let (width, height) = decoder.dimensions().ok_or("The PNG file has no header.")?;
                allowed(width, height)?;
                let pixels = match decoder.decode().map_err(|error| format!("{error:?}"))? {
                    zune_core::result::DecodingResult::U8(pixels) => pixels,
                    // 16 bits to 8, rounded as the `image` crate does it.
                    zune_core::result::DecodingResult::U16(pixels) => pixels.iter().map(|&v| ((v as u32 * 255 + 32767) / 65535) as u8).collect(),
                    _ => return Err("The PNG decoder gave samples that are not integers.".into()),
                };
                let rgba = match decoder.colorspace() {
                    Some(ColorSpace::RGBA) => pixels,
                    Some(ColorSpace::LumaA) => pixels.chunks_exact(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
                    other => return Err(format!("The PNG decoder gave pixels in {other:?}.")),
                };
                Ok((width as u32, height as u32, rgba))
            }
            Format::Jpeg => {
                let mut decoder = zune_jpeg::JpegDecoder::new_with_options(ZCursor::new(data), options);
                decoder.decode_headers().map_err(|error| format!("{error:?}"))?;
                let info = decoder.info().ok_or("The JPEG file has no header.")?;
                allowed(info.width as usize, info.height as usize)?;
                let orientation = decoder.exif().map_or(1, |exif| orientation(exif));
                let pixels = decoder.decode().map_err(|error| format!("{error:?}"))?;
                if decoder.output_colorspace() != Some(ColorSpace::RGBA) {
                    return Err(format!("The JPEG decoder gave pixels in {:?}.", decoder.output_colorspace()));
                }
                // As a browser shows it: turned as the camera says.
                Ok(orient(&pixels, info.width as usize, info.height as usize, orientation))
            }
            Format::Gif | Format::WebP => Err(NOT_AN_IMAGE.into()),
        }
    }

    fn allowed(width: usize, height: usize) -> Result<(), String> {
        if crate::canvas::size_allowed(width as i64, height as i64) { Ok(()) } else { Err(super::TOO_LARGE.into()) }
    }

    /// The Orientation tag (1..=8) of EXIF data, 1 when it has none.
    pub fn orientation(exif: &[u8]) -> u16 {
        let tiff = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
        let little = match tiff.get(..2) {
            Some(b"II") => true,
            Some(b"MM") => false,
            _ => return 1,
        };
        let u16_at = |at: usize| tiff.get(at..at + 2).map(|b| if little { u16::from_le_bytes([b[0], b[1]]) } else { u16::from_be_bytes([b[0], b[1]]) });
        let u32_at = |at: usize| tiff.get(at..at + 4).map(|b| if little { u32::from_le_bytes([b[0], b[1], b[2], b[3]]) } else { u32::from_be_bytes([b[0], b[1], b[2], b[3]]) });
        let found = (|| {
            // The first image file directory: a count, then entries of 12
            // bytes (tag, type, count, value).
            let directory = u32_at(4)? as usize;
            let count = u16_at(directory)? as usize;
            (0..count).find_map(|entry| {
                let at = directory + 2 + entry * 12;
                (u16_at(at)? == 0x0112).then(|| u16_at(at + 8)).flatten()
            })
        })();
        found.filter(|value| (1..=8).contains(value)).unwrap_or(1)
    }

    /// RGBA rows turned as EXIF orientation `orientation` says: (width, height, rows).
    pub fn orient(pixels: &[u8], width: usize, height: usize, orientation: u16) -> (u32, u32, Vec<u8>) {
        let (w, h) = (width, height);
        // Where in the stored image the pixel (x, y) of the shown one is.
        let source: fn(usize, usize, usize, usize) -> (usize, usize) = match orientation {
            2 => |x, y, w, _| (w - 1 - x, y),
            3 => |x, y, w, h| (w - 1 - x, h - 1 - y),
            4 => |x, y, _, h| (x, h - 1 - y),
            5 => |x, y, _, _| (y, x),
            6 => |x, y, _, h| (y, h - 1 - x),
            7 => |x, y, w, h| (w - 1 - y, h - 1 - x),
            8 => |x, y, w, _| (w - 1 - y, x),
            _ => return (w as u32, h as u32, pixels.to_vec()),
        };
        let (out_w, out_h) = if orientation >= 5 { (h, w) } else { (w, h) };
        let mut out = vec![0u8; out_w * out_h * 4];
        for y in 0..out_h {
            for x in 0..out_w {
                let (sx, sy) = source(x, y, w, h);
                let from = (sy * w + sx) * 4;
                out[(y * out_w + x) * 4..][..4].copy_from_slice(&pixels[from..from + 4]);
            }
        }
        (out_w as u32, out_h as u32, out)
    }

    pub fn write_jpeg(rgb: &[u8], width: u32, height: u32, quality: u8) -> Option<Vec<u8>> {
        let mut file = Vec::new();
        jpeg_encoder::Encoder::new(&mut file, quality)
            .encode(rgb, u16::try_from(width).ok()?, u16::try_from(height).ok()?, jpeg_encoder::ColorType::Rgb)
            .ok()?;
        Some(file)
    }

    pub fn write_png(rgba: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
        use zune_core::bit_depth::BitDepth;
        use zune_core::options::EncoderOptions;
        let options = EncoderOptions::new(width as usize, height as usize, ColorSpace::RGBA, BitDepth::Eight);
        let mut file = Vec::new();
        zune_png::PngEncoder::new(rgba, options).encode(&mut file).ok()?;
        Some(file)
    }

    pub fn write_webp(_rgba: &[u8], _width: u32, _height: u32) -> Option<Vec<u8>> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_read_back() {
        let pixels = [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 0, 0, 9, 9, 9, 255];
        let formats: &[&str] = if cfg!(feature = "std") { &["png", "webp"] } else { &["png"] };
        for &format in formats {
            let file = encode(&pixels, 2, 2, false, format, -1.0).unwrap();
            let bitmap = decode(&file).unwrap();
            assert_eq!((bitmap.width, bitmap.height, &bitmap.data[..]), (2, 2, &pixels[..]), "{format}");
        }
        let jpeg = decode(&encode(&pixels, 2, 2, false, "jpeg", 1.0).unwrap()).unwrap();
        assert_eq!((jpeg.width, jpeg.height, jpeg.data[3], jpeg.data[7]), (2, 2, 255, 255));
        assert!(encode(&pixels, 2, 2, false, "bmp", -1.0).is_none());
        assert!(decode(b"not an image").is_err());
        assert!(decode(&encode(&pixels, 2, 2, false, "png", -1.0).unwrap()[..30]).is_err());
    }

    /// The decoders without std give what those of the `image` crate give.
    #[cfg(all(feature = "std", feature = "embedded"))]
    #[test]
    fn the_small_decoders_agree_with_the_image_crate() {
        use image::{DynamicImage, ImageBuffer, ImageFormat, Luma, LumaA, Rgb, Rgba};
        let file = |image: DynamicImage, format: ImageFormat| {
            let mut file = std::io::Cursor::new(Vec::new());
            image.write_to(&mut file, format).unwrap();
            file.into_inner()
        };
        let (w, h) = (5u32, 3u32);
        let value = |x: u32, y: u32, c: u32| ((x * 50 + y * 70 + c * 30) % 256) as u8;
        let pngs = [
            DynamicImage::ImageRgba8(ImageBuffer::from_fn(w, h, |x, y| Rgba([value(x, y, 0), value(x, y, 1), value(x, y, 2), value(x, y, 3)]))),
            DynamicImage::ImageRgb8(ImageBuffer::from_fn(w, h, |x, y| Rgb([value(x, y, 0), value(x, y, 1), value(x, y, 2)]))),
            DynamicImage::ImageLuma8(ImageBuffer::from_fn(w, h, |x, y| Luma([value(x, y, 0)]))),
            DynamicImage::ImageLumaA8(ImageBuffer::from_fn(w, h, |x, y| LumaA([value(x, y, 0), value(x, y, 1)]))),
            DynamicImage::ImageRgba16(ImageBuffer::from_fn(w, h, |x, y| Rgba([value(x, y, 0) as u16 * 257, 1000, 65535, value(x, y, 3) as u16 * 257]))),
        ];
        for (index, image) in pngs.into_iter().enumerate() {
            let png = file(image, ImageFormat::Png);
            assert_eq!(small::decode(&png, Format::Png).unwrap(), full::decode(&png, Format::Png).unwrap(), "PNG {index}");
        }
        // A JPEG with each EXIF orientation: the pixels may differ by the
        // rounding of the decoders, the turn must be the same.
        let jpeg = file(DynamicImage::ImageRgb8(ImageBuffer::from_fn(w, h, |x, y| Rgb([(x * 60) as u8, (y * 120) as u8, 0]))), ImageFormat::Jpeg);
        for orientation in 1..=8u8 {
            // An APP1 segment right after the start of the file, as cameras write it.
            let mut exif = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0".to_vec();
            exif.extend_from_slice(&[orientation, 0, 0, 0, 0, 0, 0]);
            let mut with_exif = jpeg[..2].to_vec();
            with_exif.extend_from_slice(&[0xff, 0xe1]);
            with_exif.extend_from_slice(&(exif.len() as u16 + 2).to_be_bytes());
            with_exif.extend_from_slice(&exif);
            with_exif.extend_from_slice(&jpeg[2..]);
            let (a, b) = (small::decode(&with_exif, Format::Jpeg).unwrap(), full::decode(&with_exif, Format::Jpeg).unwrap());
            assert_eq!((a.0, a.1), (b.0, b.1), "orientation {orientation}");
            assert!(a.2.iter().zip(&b.2).all(|(p, q)| p.abs_diff(*q) <= 8), "orientation {orientation}: {:?} {:?}", a.2, b.2);
        }
        let mut written = small::write_png(&[1, 2, 3, 4, 5, 6, 7, 8], 2, 1).unwrap();
        assert_eq!(full::decode(&written, Format::Png).unwrap(), (2, 1, vec![1, 2, 3, 4, 5, 6, 7, 8]));
        written = small::write_jpeg(&[200, 100, 50], 1, 1, 100).unwrap();
        assert!(full::decode(&written, Format::Jpeg).unwrap().2.iter().zip([200, 100, 50, 255]).all(|(p, q)| p.abs_diff(q) <= 2));
    }
}
