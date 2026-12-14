// bgra8unorm textures on OpenGL ES.
//
// wgpu makes the storage of a bgra8unorm texture as GL_RGBA8 and writes to
// it with the format GL_BGRA (wgpu-hal, gles/conv.rs, describe_texture_format).
// Desktop OpenGL takes that.  OpenGL ES does not: a format that is not the
// one of the storage is GL_INVALID_OPERATION, the write does nothing, and
// the texture stays black.  NVIDIA's OpenGL ES follows the standard here;
// Mesa is lenient.
//
// GL_EXT_texture_format_BGRA8888 has the storage that takes GL_BGRA:
// GL_BGRA8_EXT.  So such a texture is made here, with that storage, and
// given to wgpu.  Everything else about the texture is wgpu's.
//
// The right place for this is wgpu-hal.  When wgpu chooses GL_BGRA8_EXT by
// itself, this file can go.

use glow::HasContext as _;
use wgpu::hal::api::Gles;

const BGRA8_EXT: u32 = 0x93A1;

/// A bgra8unorm texture with storage that OpenGL ES can write to, for a
/// device of wgpu's OpenGL backend whose context is current.  None: the
/// texture is not one of these, or the driver cannot make it; wgpu makes it.
pub(crate) fn create(device: &wgpu::Device, descriptor: &wgpu::TextureDescriptor) -> Option<wgpu::Texture> {
    // A multisampled texture is never written to from memory.
    if descriptor.format != wgpu::TextureFormat::Bgra8Unorm || descriptor.sample_count != 1 {
        return None;
    }
    // wgpu makes a renderbuffer for what is only drawn into; nothing is written to it from memory.
    let drawn_only = (wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TRANSIENT_ATTACHMENT).contains(descriptor.usage);
    if drawn_only && descriptor.dimension == wgpu::TextureDimension::D2 && descriptor.size.depth_or_array_layers == 1 {
        return None;
    }
    // SAFETY: the device of wgpu-hal is only read, and its context is current (the caller says so).
    let hal_device = unsafe { device.as_hal::<Gles>() }?;
    // The lock on the context is wgpu's own: it is let go before wgpu is called.
    if !hal_device.context().lock().supported_extensions().contains("GL_EXT_texture_format_BGRA8888") {
        return None;
    }

    // A texture from outside is not checked by wgpu.  So wgpu makes one of
    // its own first, with the same descriptor, and says whether the
    // descriptor is valid.  Its storage is made and freed again; no pixel is touched.
    let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
    let checked = device.create_texture(descriptor);
    if crate::adapter::block_on(scope.pop()).is_some() {
        // Not valid: wgpu makes the texture once more, to tell the page.
        return None;
    }
    drop(checked);

    let dimension = descriptor.texture_binding_view_dimension.unwrap_or_else(|| descriptor.default_view_dimension());
    let target = match dimension {
        // As wgpu does: OpenGL ES has no 1D textures.
        wgpu::TextureViewDimension::D1 | wgpu::TextureViewDimension::D2 => glow::TEXTURE_2D,
        wgpu::TextureViewDimension::D2Array => glow::TEXTURE_2D_ARRAY,
        wgpu::TextureViewDimension::Cube => glow::TEXTURE_CUBE_MAP,
        wgpu::TextureViewDimension::CubeArray => glow::TEXTURE_CUBE_MAP_ARRAY,
        wgpu::TextureViewDimension::D3 => glow::TEXTURE_3D,
    };
    let layered = matches!(target, glow::TEXTURE_2D_ARRAY | glow::TEXTURE_CUBE_MAP_ARRAY | glow::TEXTURE_3D);
    let (width, height, depth) = (descriptor.size.width as i32, descriptor.size.height as i32, descriptor.size.depth_or_array_layers as i32);
    let levels = descriptor.mip_level_count as i32;

    let gl = hal_device.context().lock();
    // SAFETY: the context is current.  The state that is changed is state
    // that wgpu sets before each of its own writes to a texture.
    let raw = unsafe {
        while gl.get_error() != glow::NO_ERROR {}
        let raw = gl.create_texture().ok()?;
        gl.bind_texture(target, Some(raw));
        if layered {
            gl.tex_storage_3d(target, levels, BGRA8_EXT, width, height, depth);
        } else {
            gl.tex_storage_2d(target, levels, BGRA8_EXT, width, height);
        }
        // The page must read zeros from a new texture.  wgpu clears its own
        // textures before their first use, and cannot clear one from outside.
        gl.bind_buffer(glow::PIXEL_UNPACK_BUFFER, None);
        gl.pixel_store_i32(glow::UNPACK_ALIGNMENT, 1);
        gl.pixel_store_i32(glow::UNPACK_ROW_LENGTH, 0);
        gl.pixel_store_i32(glow::UNPACK_IMAGE_HEIGHT, 0);
        for level in 0..levels {
            let (w, h) = ((width >> level).max(1), (height >> level).max(1));
            // The layers of an array stay; the depth of a 3D texture halves.
            let d = if target == glow::TEXTURE_3D { (depth >> level).max(1) } else { depth };
            let zeros = vec![0u8; w as usize * h as usize * 4 * if layered { d as usize } else { 1 }];
            let pixels = || glow::PixelUnpackData::Slice(Some(&zeros));
            if layered {
                gl.tex_sub_image_3d(target, level, 0, 0, 0, w, h, d, glow::BGRA, glow::UNSIGNED_BYTE, pixels());
            } else if target == glow::TEXTURE_CUBE_MAP {
                for face in 0..6 {
                    gl.tex_sub_image_2d(glow::TEXTURE_CUBE_MAP_POSITIVE_X + face, level, 0, 0, w, h, glow::BGRA, glow::UNSIGNED_BYTE, pixels());
                }
            } else {
                gl.tex_sub_image_2d(target, level, 0, 0, w, h, glow::BGRA, glow::UNSIGNED_BYTE, pixels());
            }
        }
        gl.bind_texture(target, None);
        // An older form of the extension has no storage of this format.
        if gl.get_error() != glow::NO_ERROR {
            gl.delete_texture(raw);
            return None;
        }
        raw
    };
    drop(gl);

    // wgpu-hal reads only the shape and the format from this; the usage is in the descriptor of wgpu.
    let hal_descriptor = wgpu::hal::TextureDescriptor {
        label: descriptor.label,
        size: descriptor.size,
        mip_level_count: descriptor.mip_level_count,
        sample_count: 1,
        dimension: descriptor.dimension,
        format: descriptor.format,
        usage: wgpu::TextureUses::empty(),
        memory_flags: wgpu::hal::MemoryFlags::empty(),
        texture_binding_view_dimension: Some(dimension),
        view_formats: Vec::new(),
    };
    // SAFETY: the texture is as the descriptor says; wgpu owns it from here
    // and deletes it.  It is "cleared": the zeros are in it.
    unsafe {
        let texture = hal_device.texture_from_raw(raw.0, &hal_descriptor, None);
        drop(hal_device);
        Some(device.create_texture_from_hal::<Gles>(texture, descriptor, wgpu::TextureUses::UNINITIALIZED, true))
    }
}
