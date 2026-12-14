// Image files: decoding to an ImageBitmap, and writing a canvas as a file.

use crate::canvas::{IntBox, copy_rect, size_allowed, unpremultiply};
use image::{ExtendedColorType, ImageDecoder, ImageEncoder, ImageFormat};
use std::io::Cursor;

/// A decoded image: RGBA rows, 8 bits, not premultiplied, top row first.  Its
/// pixels never change once made, so clones in other threads can share it.
pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
    /// createImageBitmap's premultiplyAlpha was "none": a texture gets the
    /// pixels as they are stored.  Otherwise a texture gets them
    /// premultiplied.  Set once, right after the bitmap is made.
    pub straight_alpha: std::sync::atomic::AtomicBool,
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

/// Only the formats a page uses.  The format is taken from the data, not from
/// what the page says, and no other decoder is compiled in.
fn sniff(data: &[u8]) -> Option<ImageFormat> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageFormat::Png)
    } else if data.starts_with(b"\xff\xd8\xff") {
        Some(ImageFormat::Jpeg)
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some(ImageFormat::Gif)
    } else if data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        Some(ImageFormat::WebP)
    } else {
        None
    }
}

/// Decodes an image file.  Of an animation, the first frame.  The error is a
/// sentence for the page.
pub fn decode(data: &[u8]) -> Result<Bitmap, String> {
    const TOO_LARGE: &str = "The image is too large.";
    let format = sniff(data).ok_or("The image is not PNG, JPEG, WebP or GIF.")?;
    let mut reader = image::ImageReader::with_format(Cursor::new(data), format);
    // The decoder may not allocate more than the largest image needs,
    // whatever the file claims (16 bits per channel at most).
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(crate::canvas::MAX_PIXELS as u64 * 8);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|error| error.to_string())?;
    let (width, height) = decoder.dimensions();
    if !size_allowed(width as i64, height as i64) {
        return Err(TOO_LARGE.into());
    }
    // Before the pixels are read: the decoder is consumed by that.
    let profile = decoder.icc_profile().ok().flatten();
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = image::DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
    // As a browser shows it: turned as the camera says, and in sRGB.
    image.apply_orientation(orientation);
    let mut rgba = image.into_rgba8();
    if !size_allowed(rgba.width() as i64, rgba.height() as i64) {
        return Err(TOO_LARGE.into());
    }
    if let Some(profile) = profile {
        to_srgb(&mut rgba, &profile);
    }
    Ok(Bitmap { width: rgba.width(), height: rgba.height(), data: rgba.into_raw(), straight_alpha: Default::default() })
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

/// Writes RGBA rows (top row first) as an image file.  `format`: "png",
/// "jpeg" or "webp".  `quality`: 0..=1, or negative for the default of the
/// format.  None when the image cannot be written.
///
/// WebP is written without loss, whatever the quality: the encoder in Rust
/// (the image-webp crate) has no lossy mode.
pub fn encode(bytes: &[u8], width: u32, height: u32, premultiplied: bool, format: &str, quality: f64) -> Option<Vec<u8>> {
    let whole = IntBox { x: 0, y: 0, width: width as i64, height: height as i64 };
    let mut file = Vec::new();
    match format {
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
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut file, quality).write_image(&rgb, width, height, ExtendedColorType::Rgb8).ok()?;
        }
        "png" | "webp" => {
            let straight;
            let pixels = if premultiplied {
                straight = copy_rect(bytes, whole.width, whole.height, &whole, false, unpremultiply);
                &straight[..]
            } else {
                &bytes[..(width as usize * height as usize * 4)]
            };
            if format == "png" {
                image::codecs::png::PngEncoder::new(&mut file).write_image(pixels, width, height, ExtendedColorType::Rgba8).ok()?;
            } else {
                image::codecs::webp::WebPEncoder::new_lossless(&mut file).write_image(pixels, width, height, ExtendedColorType::Rgba8).ok()?;
            }
        }
        _ => return None,
    }
    (!file.is_empty()).then_some(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_are_read_back() {
        let pixels = [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 0, 0, 9, 9, 9, 255];
        for format in ["png", "webp"] {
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
}
