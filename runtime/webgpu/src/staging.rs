// The data of GPUQueue.writeTexture(), of a large GPUQueue.writeBuffer() and
// of copyExternalImageToTexture() on its way to the GPU.
//
// Why.  wgpu's Queue::write_texture() and Queue::write_buffer() put the data
// into a staging buffer of their own, and wgpu loses the device when the GPU
// has no memory for that buffer.  A page that loads many textures on a board
// with little memory then draws nothing more.  A buffer that the page could
// have made itself is different: without memory, wgpu reports an
// out-of-memory error and the device lives.  So the data goes into such a
// buffer here, and a command copies it to where it belongs.  Without memory
// for it the write does not happen and nothing else has changed: the call
// can be made again after the engine collected its garbage (lib.rs), and
// the page gets the error when that fails too.
//
// Errors.  Only a write that wgpu accepts as far as this file can tell goes
// this way (`rows()`, `Context::accepts_write()`); every other write goes to
// wgpu's own call, which reports what is wrong with it.  wgpu checks a write
// to a texture before it asks for memory.

use crate::{Context, ErrorKind, Failure, Id};

/// How the rows of a write to a texture lie in its data.  A row is a row of
/// blocks; a block is one texel unless the format is compressed.
pub(crate) struct Rows {
    /// Where the first row begins.
    offset: usize,
    /// From one row to the next.
    stride: usize,
    /// The bytes of a row that are written.
    bytes: usize,
    /// The rows of an image that are written, and how many rows an image has in the data.
    rows: usize,
    rows_per_image: usize,
    images: usize,
}

/// The rows of a writeTexture() call when the call is right as far as can be
/// told here: the texture can be written to, the size is not empty and is
/// inside the mip level, and the data has all the rows.
pub(crate) fn rows(destination: &wgpu::TexelCopyTextureInfo, layout: &wgpu::TexelCopyBufferLayout, size: wgpu::Extent3d, data: usize) -> Option<Rows> {
    let texture = destination.texture;
    let (format, level) = (texture.format(), destination.mip_level);
    // Depth and stencil have rules of their own for each aspect: wgpu's call knows them.
    if format.is_depth_stencil_format() || texture.sample_count() != 1 || level >= texture.mip_level_count() {
        return None;
    }
    if !texture.usage().contains(wgpu::TextureUsages::COPY_DST) || size.width == 0 || size.height == 0 || size.depth_or_array_layers == 0 {
        return None;
    }
    let (block_width, block_height) = format.block_dimensions();
    let block = format.block_copy_size(None)? as usize;
    // A mip level of a compressed texture is written in whole blocks, also where they reach over its edge.
    let extent = |whole: u32, block: u32| u64::from((whole >> level).max(1).div_ceil(block) * block);
    let depth = match texture.dimension() {
        wgpu::TextureDimension::D3 => (texture.depth_or_array_layers() >> level).max(1),
        _ => texture.depth_or_array_layers(),
    };
    let origin = destination.origin;
    let inside = u64::from(origin.x) + u64::from(size.width) <= extent(texture.width(), block_width)
        && u64::from(origin.y) + u64::from(size.height) <= extent(texture.height(), block_height)
        && u64::from(origin.z) + u64::from(size.depth_or_array_layers) <= u64::from(depth);
    if !inside || !size.width.is_multiple_of(block_width) || !size.height.is_multiple_of(block_height) {
        return None;
    }
    let (rows, images) = ((size.height / block_height) as usize, size.depth_or_array_layers as usize);
    let bytes = (size.width / block_width) as usize * block;
    // bytesPerRow may be left out for one row, rowsPerImage for one image.
    let stride = match layout.bytes_per_row {
        Some(stride) => stride as usize,
        None if rows == 1 && images == 1 => bytes,
        None => return None,
    };
    let rows_per_image = match layout.rows_per_image {
        Some(rows) => rows as usize,
        None if images == 1 => rows,
        None => return None,
    };
    if stride < bytes || rows_per_image < rows {
        return None;
    }
    let offset = usize::try_from(layout.offset).ok()?;
    let last_row = (images - 1).checked_mul(rows_per_image)?.checked_add(rows - 1)?;
    let end = last_row.checked_mul(stride)?.checked_add(offset)?.checked_add(bytes)?;
    (end <= data).then_some(Rows { offset, stride, bytes, rows, rows_per_image, images })
}

impl Context {
    /// A buffer whose first `size` bytes `fill` has written, to copy from.
    /// `None` without memory for it, or when the device is lost: an error
    /// of the device says which.
    pub(crate) fn staging(&self, device_id: Id, device: &wgpu::Device, size: u64, fill: impl FnOnce(&mut wgpu::BufferViewMut)) -> Option<wgpu::Buffer> {
        let errors_before = self.errors.lock().unwrap().len();
        // With MAP_WRITE the buffer is mapped as it is; without it wgpu would
        // fill it through a staging buffer of its own, the one to avoid.
        let staging = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ewgl: data on its way to the GPU"),
            size: size.next_multiple_of(wgpu::COPY_BUFFER_ALIGNMENT),
            usage: wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: true,
        });
        // wgpu told the device's error handler inside the call.
        if self.errors.lock().unwrap().len() != errors_before {
            return None;
        }
        match staging.get_mapped_range_mut(..) {
            Ok(mut view) => fill(&mut view),
            Err(error) => {
                self.error(device_id, ErrorKind::Internal, format!("the data could not be given to the GPU: {error}"));
                return None;
            }
        }
        staging.unmap();
        Some(staging)
    }

    /// Writes rows of `data` into a texture.  Answers whether the data went
    /// to the GPU; when not, nothing has changed and the device has the error.
    pub(crate) fn write_texture_rows(
        &self, device_id: Id, destination: wgpu::TexelCopyTextureInfo, data: &[u8], rows: &Rows, size: wgpu::Extent3d,
    ) -> Result<bool, Failure> {
        let state = crate::get!(self, Device, device_id)?;
        // A copy from a buffer wants this alignment of its rows.
        let stride = rows.bytes.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT as usize);
        let staging = self.staging(device_id, &state.device, (stride * rows.rows * rows.images) as u64, |staging| {
            for image in 0..rows.images {
                for row in 0..rows.rows {
                    let from = rows.offset + (image * rows.rows_per_image + row) * rows.stride;
                    let to = (image * rows.rows + row) * stride;
                    staging.slice(to..to + rows.bytes).copy_from_slice(&data[from..from + rows.bytes]);
                }
            }
        });
        let Some(staging) = staging else {
            return Ok(false);
        };
        let mut encoder = state.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: writeTexture()") });
        let layout = wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(stride as u32), rows_per_image: Some(rows.rows as u32) };
        encoder.copy_buffer_to_texture(wgpu::TexelCopyBufferInfo { buffer: &staging, layout }, destination, size);
        state.queue.submit([encoder.finish()]);
        Ok(true)
    }
}
