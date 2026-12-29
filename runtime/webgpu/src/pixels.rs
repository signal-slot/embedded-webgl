// Pixels between textures and the rest of the runtime, which keeps images
// as rows of RGBA, 8 bits each, top row first:
//
//   read_texture()          what a canvas texture holds, for the surface
//                           that shows it and for reading the canvas as an image;
//   copy_external_image()   queue.copyExternalImageToTexture().

use crate::desc::{self, Id};
use crate::ops::Args;
use crate::{Context, Failure, Object, Outcome, Reply, get, parse};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// A half float (IEEE 754 binary16) as f32.
fn half_to_f32(half: u16) -> f32 {
    let sign = if half & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exponent = i32::from((half >> 10) & 0x1f);
    let fraction = f32::from(half & 0x3ff);
    let value = match exponent {
        0 => fraction * 2f32.powi(-24),
        31 => {
            if fraction == 0.0 {
                f32::INFINITY
            } else {
                f32::NAN
            }
        }
        _ => (1.0 + fraction / 1024.0) * 2f32.powi(exponent - 15),
    };
    sign * value
}

/// f32 as a half float, rounded to the nearest; too large becomes infinity.
fn f32_to_half(value: f32) -> u16 {
    let bits = value.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exponent = ((bits >> 23) & 0xff) as i32 - 127;
    let fraction = bits & 0x7f_ffff;
    if exponent == 128 {
        return sign | 0x7c00 | if fraction != 0 { 0x200 } else { 0 };
    }
    if exponent > 15 {
        return sign | 0x7c00;
    }
    if exponent >= -14 {
        // A normal half: 10 bits of the fraction, rounded half to even.
        let mut half = (((exponent + 15) as u32) << 10) | (fraction >> 13);
        let rest = fraction & 0x1fff;
        if rest > 0x1000 || (rest == 0x1000 && half & 1 != 0) {
            half += 1; // may carry into the exponent, which is the right result
        }
        return sign | half as u16;
    }
    if exponent >= -25 {
        // A subnormal half.
        let mantissa = fraction | 0x80_0000;
        let shift = (-exponent - 14 + 13) as u32;
        let mut half = mantissa >> shift;
        let rest = mantissa & ((1 << shift) - 1);
        let middle = 1 << (shift - 1);
        if rest > middle || (rest == middle && half & 1 != 0) {
            half += 1;
        }
        return sign | half as u16;
    }
    sign
}

fn unorm8(value: f32) -> u8 {
    // NaN becomes 0.
    (value.clamp(0.0, 1.0) * 255.0 + 0.5) as u8
}

/// Op::ReadTexture.  n: device, texture, flags (1: bottom row first, as
/// OpenGL has it; 2: the alpha becomes 1).  spans[0] receives the first mip
/// level as RGBA, 8 bits each; its size is width * height * 4.  Answers 1,
/// or 0 when the texture cannot be read this way (its format is none of
/// the formats of a canvas, or the GPU failed).
///
/// This waits for the GPU.  It is the copy that shows a frame for now; see
/// docs/webgpu.md for what replaces it.
pub fn read_texture(context: &mut Context, mut a: Args) -> Outcome {
    let (device_id, texture_id, flags) = (a.id(0)?, a.id(1)?, a.u32(2)?);
    let texture = get!(context, Texture, texture_id)?.clone();
    let (width, height, format) = (texture.width(), texture.height(), texture.format());
    let texel = match format {
        wgpu::TextureFormat::Rgba8Unorm | wgpu::TextureFormat::Bgra8Unorm => 4,
        wgpu::TextureFormat::Rgba16Float => 8,
        _ => return Ok(Reply::Number(0.0)),
    };
    let out = a.span(0)?;
    if out.len() != width as usize * height as usize * 4 || out.is_empty() {
        return Ok(Reply::Number(0.0));
    }
    // The rows of a copy start at multiples of 256 bytes.
    let stride = (width * texel).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
    let size = u64::from(stride) * u64::from(height);

    let Some(Object::Device(state)) = context.objects.get_mut(&device_id) else {
        return get!(context, Device, device_id).map(|_| Reply::Nothing);
    };
    if state.readback.as_ref().is_none_or(|buffer| buffer.size() < size) {
        state.readback = Some(state.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ewgl: texture readback"),
            size,
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        }));
    }
    let buffer = state.readback.as_ref().expect("made above");
    let mut encoder = state.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: texture readback") });
    encoder.copy_texture_to_buffer(
        texture.as_image_copy(),
        wgpu::TexelCopyBufferInfo { buffer, layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(stride), rows_per_image: None } },
        wgpu::Extent3d { width, height, depth_or_array_layers: 1 },
    );
    state.queue.submit([encoder.finish()]);
    let mapped = Arc::new(AtomicBool::new(false));
    let flag = mapped.clone();
    buffer.map_async(wgpu::MapMode::Read, 0..size, move |result| flag.store(result.is_ok(), Ordering::Release));
    let _ = state.device.poll(wgpu::PollType::wait_indefinitely());
    if !mapped.load(Ordering::Acquire) {
        buffer.unmap();
        return Ok(Reply::Number(0.0));
    }
    let Ok(view) = buffer.get_mapped_range(0..size) else {
        buffer.unmap();
        return Ok(Reply::Number(0.0));
    };
    let (bottom_first, opaque) = (flags & 1 != 0, flags & 2 != 0);
    let row_bytes = width as usize * 4;
    for y in 0..height as usize {
        let source = &view[y * stride as usize..][..width as usize * texel as usize];
        let row = if bottom_first { height as usize - 1 - y } else { y };
        let target = &mut out[row * row_bytes..][..row_bytes];
        match format {
            wgpu::TextureFormat::Rgba8Unorm => target.copy_from_slice(source),
            wgpu::TextureFormat::Bgra8Unorm => {
                for (to, from) in target.chunks_exact_mut(4).zip(source.chunks_exact(4)) {
                    to.copy_from_slice(&[from[2], from[1], from[0], from[3]]);
                }
            }
            // The values of a canvas are in sRGB, as in the 8-bit formats; what is outside 0..1 cannot be shown.
            _ => {
                for (to, from) in target.chunks_exact_mut(4).zip(source.chunks_exact(8)) {
                    for channel in 0..4 {
                        to[channel] = unorm8(half_to_f32(u16::from_ne_bytes([from[channel * 2], from[channel * 2 + 1]])));
                    }
                }
            }
        }
        if opaque {
            for pixel in target.chunks_exact_mut(4) {
                pixel[3] = 255;
            }
        }
    }
    drop(view);
    buffer.unmap();
    Ok(Reply::Number(1.0))
}

/// One pixel as 8-bit RGBA, straight or premultiplied, in the other form.
fn premultiply(pixel: [u8; 4]) -> [u8; 4] {
    let a = u32::from(pixel[3]);
    let scale = |c: u8| ((u32::from(c) * a + 127) / 255) as u8;
    [scale(pixel[0]), scale(pixel[1]), scale(pixel[2]), pixel[3]]
}

fn unpremultiply(pixel: [u8; 4]) -> [u8; 4] {
    let a = u32::from(pixel[3]);
    if a == 0 {
        return [0, 0, 0, 0];
    }
    let scale = |c: u8| ((u32::from(c) * 255 + a / 2) / a).min(255) as u8;
    [scale(pixel[0]), scale(pixel[1]), scale(pixel[2]), pixel[3]]
}

/// Writes one RGBA pixel in a texture format.  False for a format that
/// copyExternalImageToTexture() does not write.
fn encode(format: wgpu::TextureFormat, p: [u8; 4], out: &mut Vec<u8>) -> bool {
    use wgpu::TextureFormat as F;
    let float = |c: u8| f32::from(c) / 255.0;
    match format {
        F::Rgba8Unorm | F::Rgba8UnormSrgb => out.extend_from_slice(&p),
        F::Bgra8Unorm | F::Bgra8UnormSrgb => out.extend_from_slice(&[p[2], p[1], p[0], p[3]]),
        F::R8Unorm => out.push(p[0]),
        F::Rg8Unorm => out.extend_from_slice(&p[..2]),
        F::Rgb10a2Unorm => {
            let ten = |c: u8| (u32::from(c) * 1023 + 127) / 255;
            let two = (u32::from(p[3]) * 3 + 127) / 255;
            out.extend_from_slice(&(ten(p[0]) | ten(p[1]) << 10 | ten(p[2]) << 20 | two << 30).to_le_bytes());
        }
        F::R16Float | F::Rg16Float | F::Rgba16Float => {
            let channels = if format == F::R16Float { 1 } else if format == F::Rg16Float { 2 } else { 4 };
            for &c in &p[..channels] {
                out.extend_from_slice(&f32_to_half(float(c)).to_ne_bytes());
            }
        }
        F::R32Float | F::Rg32Float | F::Rgba32Float => {
            let channels = if format == F::R32Float { 1 } else if format == F::Rg32Float { 2 } else { 4 };
            for &c in &p[..channels] {
                out.extend_from_slice(&float(c).to_ne_bytes());
            }
        }
        _ => return false,
    }
    true
}

/// How many bytes of an image copy_external_image() converts at a time.
const BAND_BYTES: usize = 4 << 20;

/// Op::CopyExternalImage.  n: device.  text: desc::CopyExternalImage.
/// spans[0]: the pixels of the source.
pub fn copy_external_image(context: &mut Context, mut a: Args) -> Outcome {
    let device_id: Id = a.id(0)?;
    let d: desc::CopyExternalImage = parse(a.text)?;
    let size = d.copy_size.to_wgpu().map_err(Failure::Type)?;
    let origin = d.origin.to_wgpu().map_err(Failure::Type)?;
    let source = a.span(0)?;
    let (source_width, source_height) = (d.source_width as usize, d.source_height as usize);
    if source.len() != source_width * source_height * 4 {
        return Err(Failure::Type("WebGPU: the pixels of the source do not have its size.".into()));
    }
    let (x, y, width, height) = (origin.x as usize, origin.y as usize, size.width as usize, size.height as usize);
    if x + width > source_width || y + height > source_height || size.depth_or_array_layers > 1 {
        return Err(Failure::Operation("copyExternalImageToTexture: the copy is not inside the source.".into()));
    }
    let queue = &get!(context, Device, device_id)?.queue;
    let texture = get!(context, Texture, d.destination.texture)?;
    let format = texture.format();
    // What the standard asks of the destination and wgpu's write_texture() does not.
    if !texture.usage().contains(wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_DST) || texture.sample_count() != 1 {
        let message = "copyExternalImageToTexture: the destination needs the usages RENDER_ATTACHMENT and COPY_DST, and one sample.";
        context.validation(device_id, message);
        return Ok(Reply::Nothing);
    }
    if width == 0 || height == 0 || size.depth_or_array_layers == 0 {
        return Ok(Reply::Nothing);
    }

    // The image goes to the texture in bands of rows, so that the converted
    // pixels never take the size of the image a second time (64 MB for a
    // canvas of 4096 x 4096) beside the source and wgpu's own copy.  A copy
    // that does not fit the texture is one band: wgpu refuses it whole, with
    // one error.  And the bands end at the first error of any other kind.
    let destination = d.destination.origin.to_wgpu().map_err(Failure::Type)?;
    let level = d.destination.mip_level;
    let fits = level < texture.mip_level_count()
        && destination.x as usize + width <= (texture.width() >> level).max(1) as usize
        && destination.y as usize + height <= (texture.height() >> level).max(1) as usize;
    let band = if fits { (BAND_BYTES / (width * 4)).max(1) } else { height };
    let errors_before = context.errors.lock().unwrap().len();
    let (mut data, mut took_back) = (Vec::new(), false);
    for first in (0..height).step_by(band) {
        if context.errors.lock().unwrap().len() != errors_before {
            break;
        }
        let rows = band.min(height - first);
        data.clear();
        for row in first..first + rows {
            // flipY turns the copied rectangle upside down.
            let from = y + if d.flip_y { height - 1 - row } else { row };
            let pixels = &source[(from * source_width + x) * 4..][..width * 4];
            for pixel in pixels.chunks_exact(4) {
                let mut pixel = [pixel[0], pixel[1], pixel[2], pixel[3]];
                if d.destination.premultiplied_alpha && !d.source_premultiplied {
                    pixel = premultiply(pixel);
                } else if !d.destination.premultiplied_alpha && d.source_premultiplied {
                    pixel = unpremultiply(pixel);
                }
                if !encode(format, pixel, &mut data) {
                    context.validation(device_id, format!("copyExternalImageToTexture: the format {format:?} of the destination cannot be written from an image."));
                    return Ok(Reply::Nothing);
                }
            }
        }
        let band_destination = wgpu::TexelCopyTextureInfo {
            texture,
            mip_level: level,
            origin: wgpu::Origin3d { y: destination.y + first as u32, ..destination },
            aspect: d.destination.aspect.unwrap_or(wgpu::TextureAspect::All),
        };
        let layout = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some((data.len() / rows) as u32), rows_per_image: Some(rows as u32) };
        let band_size = wgpu::Extent3d { width: width as u32, height: rows as u32, depth_or_array_layers: 1 };
        match crate::staging::rows(&band_destination, &layout, band_size, data.len()) {
            // Without memory for the first band nothing was written, and the call can be made again.
            Some(rows) => {
                if !context.write_texture_rows(device_id, band_destination, &data, &rows, band_size)? {
                    took_back = first == 0;
                    break;
                }
            }
            None => queue.write_texture(band_destination, &data, layout, band_size),
        }
    }
    context.took_back = took_back;
    Ok(Reply::Nothing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn half_floats_convert_both_ways() {
        for (value, half) in [(0.0f32, 0u16), (1.0, 0x3c00), (-2.0, 0xc000), (0.5, 0x3800), (65504.0, 0x7bff), (f32::INFINITY, 0x7c00)] {
            assert_eq!(f32_to_half(value), half, "{value}");
            assert_eq!(half_to_f32(half), value, "{half:#x}");
        }
        assert_eq!(f32_to_half(1e9), 0x7c00);
        assert_eq!(half_to_f32(1), 2f32.powi(-24)); // the smallest subnormal
        assert_eq!(f32_to_half(2f32.powi(-24)), 1);
        assert!(half_to_f32(0x7e00).is_nan());
        // Every 8-bit value survives the way through a half float.
        for byte in 0..=255u8 {
            assert_eq!(unorm8(half_to_f32(f32_to_half(f32::from(byte) / 255.0))), byte);
        }
    }

    #[test]
    fn alpha_is_multiplied_in_and_out() {
        assert_eq!(premultiply([255, 128, 0, 128]), [128, 64, 0, 128]);
        assert_eq!(unpremultiply([128, 64, 0, 128]), [255, 128, 0, 128]);
        assert_eq!(unpremultiply([9, 9, 9, 0]), [0, 0, 0, 0]);
        assert_eq!(premultiply([10, 20, 30, 255]), [10, 20, 30, 255]);
    }
}
