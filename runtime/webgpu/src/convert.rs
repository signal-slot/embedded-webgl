// From the dictionaries of WebGPU (desc.rs) to the types of wgpu, where
// that needs no object of the page.  The defaults of the standard are set here.

use crate::desc;
use std::num::NonZeroU64;

/// GPUBufferUsageFlags.  None when a bit is set that the standard does not have.
pub fn buffer_usages(bits: u32) -> Option<wgpu::BufferUsages> {
    use wgpu::BufferUsages as U;
    // In the order of the bits of WebGPU: MAP_READ = 1 ... QUERY_RESOLVE = 0x200.
    const FLAGS: [U; 10] =
        [U::MAP_READ, U::MAP_WRITE, U::COPY_SRC, U::COPY_DST, U::INDEX, U::VERTEX, U::UNIFORM, U::STORAGE, U::INDIRECT, U::QUERY_RESOLVE];
    if bits >> FLAGS.len() != 0 {
        return None;
    }
    let mut usages = U::empty();
    for (bit, flag) in FLAGS.iter().enumerate() {
        if bits & (1 << bit) != 0 {
            usages |= *flag;
        }
    }
    Some(usages)
}

/// GPUTextureUsageFlags.  None when a bit is set that the standard does not have.
pub fn texture_usages(bits: u32) -> Option<wgpu::TextureUsages> {
    // The bits of wgpu are those of WebGPU (COPY_SRC = 1 ... TRANSIENT_ATTACHMENT = 0x20).
    if bits & !0x3f != 0 {
        return None;
    }
    wgpu::TextureUsages::from_bits(bits)
}

/// GPUShaderStageFlags: VERTEX = 1, FRAGMENT = 2, COMPUTE = 4.
pub fn shader_stages(bits: u32) -> Option<wgpu::ShaderStages> {
    if bits & !7 != 0 {
        return None;
    }
    let mut stages = wgpu::ShaderStages::empty();
    stages.set(wgpu::ShaderStages::VERTEX, bits & 1 != 0);
    stages.set(wgpu::ShaderStages::FRAGMENT, bits & 2 != 0);
    stages.set(wgpu::ShaderStages::COMPUTE, bits & 4 != 0);
    Some(stages)
}

/// GPUColorWriteFlags: RED = 1, GREEN = 2, BLUE = 4, ALPHA = 8.
pub fn color_writes(bits: u32) -> Option<wgpu::ColorWrites> {
    if bits & !0xf != 0 {
        return None;
    }
    let mut writes = wgpu::ColorWrites::empty();
    writes.set(wgpu::ColorWrites::RED, bits & 1 != 0);
    writes.set(wgpu::ColorWrites::GREEN, bits & 2 != 0);
    writes.set(wgpu::ColorWrites::BLUE, bits & 4 != 0);
    writes.set(wgpu::ColorWrites::ALPHA, bits & 8 != 0);
    Some(writes)
}

pub fn texture_dimension(dimension: Option<desc::TextureDimension>) -> wgpu::TextureDimension {
    match dimension {
        Some(desc::TextureDimension::D1) => wgpu::TextureDimension::D1,
        Some(desc::TextureDimension::D2) | None => wgpu::TextureDimension::D2,
        Some(desc::TextureDimension::D3) => wgpu::TextureDimension::D3,
    }
}

pub fn texture_view<'a>(d: &'a desc::TextureViewDescriptor) -> Result<wgpu::TextureViewDescriptor<'a>, String> {
    Ok(wgpu::TextureViewDescriptor {
        label: d.label.as_deref(),
        format: d.format,
        dimension: d.dimension.map(desc::TextureViewDimension::to_wgpu),
        // 0: the usage of the texture.
        usage: if d.usage == 0 { None } else { Some(texture_usages(d.usage).ok_or("The usage of the view has unknown bits.")?) },
        aspect: d.aspect.unwrap_or(wgpu::TextureAspect::All),
        base_mip_level: d.base_mip_level,
        mip_level_count: d.mip_level_count,
        base_array_layer: d.base_array_layer,
        array_layer_count: d.array_layer_count,
        ..Default::default()
    })
}

pub fn sampler(d: &desc::SamplerDescriptor) -> wgpu::SamplerDescriptor<'_> {
    wgpu::SamplerDescriptor {
        label: d.label.as_deref(),
        address_mode_u: d.address_mode_u.unwrap_or(wgpu::AddressMode::ClampToEdge),
        address_mode_v: d.address_mode_v.unwrap_or(wgpu::AddressMode::ClampToEdge),
        address_mode_w: d.address_mode_w.unwrap_or(wgpu::AddressMode::ClampToEdge),
        mag_filter: d.mag_filter.unwrap_or(wgpu::FilterMode::Nearest),
        min_filter: d.min_filter.unwrap_or(wgpu::FilterMode::Nearest),
        mipmap_filter: d.mipmap_filter.unwrap_or(wgpu::MipmapFilterMode::Nearest),
        lod_min_clamp: d.lod_min_clamp,
        lod_max_clamp: d.lod_max_clamp,
        compare: d.compare,
        // "maxAnisotropy is clamped to a platform-specific maximum."
        anisotropy_clamp: d.max_anisotropy.clamp(1, 16) as u16,
        border_color: None,
    }
}

/// One entry of a GPUBindGroupLayoutDescriptor.  The error is a validation
/// error: the standard wants exactly one of the binding kinds.
pub fn bind_group_layout_entry(e: &desc::BindGroupLayoutEntry) -> Result<wgpu::BindGroupLayoutEntry, String> {
    let visibility = shader_stages(e.visibility).ok_or("The visibility of a binding has unknown bits.")?;
    let kinds = usize::from(e.buffer.is_some())
        + usize::from(e.sampler.is_some())
        + usize::from(e.texture.is_some())
        + usize::from(e.storage_texture.is_some())
        + usize::from(e.external_texture.is_some());
    if kinds != 1 {
        return Err(format!(
            "Binding {} must have exactly one of buffer, sampler, texture, storageTexture and externalTexture.",
            e.binding
        ));
    }
    let view_dimension = |dimension: Option<desc::TextureViewDimension>| dimension.map_or(wgpu::TextureViewDimension::D2, |d| d.to_wgpu());
    let ty = if let Some(buffer) = &e.buffer {
        wgpu::BindingType::Buffer {
            ty: match buffer.ty {
                Some(desc::BufferBindingType::Uniform) | None => wgpu::BufferBindingType::Uniform,
                Some(desc::BufferBindingType::Storage) => wgpu::BufferBindingType::Storage { read_only: false },
                Some(desc::BufferBindingType::ReadOnlyStorage) => wgpu::BufferBindingType::Storage { read_only: true },
            },
            has_dynamic_offset: buffer.has_dynamic_offset,
            min_binding_size: NonZeroU64::new(buffer.min_binding_size),
        }
    } else if let Some(sampler) = &e.sampler {
        wgpu::BindingType::Sampler(match sampler.ty {
            Some(desc::SamplerBindingType::Filtering) | None => wgpu::SamplerBindingType::Filtering,
            Some(desc::SamplerBindingType::NonFiltering) => wgpu::SamplerBindingType::NonFiltering,
            Some(desc::SamplerBindingType::Comparison) => wgpu::SamplerBindingType::Comparison,
        })
    } else if let Some(texture) = &e.texture {
        wgpu::BindingType::Texture {
            sample_type: match texture.sample_type {
                Some(desc::TextureSampleType::Float) | None => wgpu::TextureSampleType::Float { filterable: true },
                Some(desc::TextureSampleType::UnfilterableFloat) => wgpu::TextureSampleType::Float { filterable: false },
                Some(desc::TextureSampleType::Depth) => wgpu::TextureSampleType::Depth,
                Some(desc::TextureSampleType::Sint) => wgpu::TextureSampleType::Sint,
                Some(desc::TextureSampleType::Uint) => wgpu::TextureSampleType::Uint,
            },
            view_dimension: view_dimension(texture.view_dimension),
            multisampled: texture.multisampled,
        }
    } else if let Some(storage) = &e.storage_texture {
        wgpu::BindingType::StorageTexture {
            access: match storage.access {
                Some(desc::StorageTextureAccess::WriteOnly) | None => wgpu::StorageTextureAccess::WriteOnly,
                Some(desc::StorageTextureAccess::ReadOnly) => wgpu::StorageTextureAccess::ReadOnly,
                Some(desc::StorageTextureAccess::ReadWrite) => wgpu::StorageTextureAccess::ReadWrite,
            },
            format: storage.format,
            view_dimension: view_dimension(storage.view_dimension),
        }
    } else {
        return Err("External textures (GPUExternalTexture) are not supported.".into());
    };
    Ok(wgpu::BindGroupLayoutEntry { binding: e.binding, visibility, ty, count: None })
}

pub fn primitive(d: &desc::PrimitiveState) -> wgpu::PrimitiveState {
    wgpu::PrimitiveState {
        topology: d.topology.unwrap_or(wgpu::PrimitiveTopology::TriangleList),
        strip_index_format: d.strip_index_format,
        front_face: d.front_face.unwrap_or(wgpu::FrontFace::Ccw),
        cull_mode: match d.cull_mode {
            Some(desc::CullMode::Front) => Some(wgpu::Face::Front),
            Some(desc::CullMode::Back) => Some(wgpu::Face::Back),
            Some(desc::CullMode::None) | None => None,
        },
        unclipped_depth: d.unclipped_depth,
        polygon_mode: wgpu::PolygonMode::Fill,
        conservative: false,
    }
}

fn stencil_face(d: &desc::StencilFaceState) -> wgpu::StencilFaceState {
    wgpu::StencilFaceState {
        compare: d.compare.unwrap_or(wgpu::CompareFunction::Always),
        fail_op: d.fail_op.unwrap_or(wgpu::StencilOperation::Keep),
        depth_fail_op: d.depth_fail_op.unwrap_or(wgpu::StencilOperation::Keep),
        pass_op: d.pass_op.unwrap_or(wgpu::StencilOperation::Keep),
    }
}

pub fn depth_stencil(d: &desc::DepthStencilState) -> wgpu::DepthStencilState {
    wgpu::DepthStencilState {
        format: d.format,
        depth_write_enabled: d.depth_write_enabled,
        depth_compare: d.depth_compare,
        stencil: wgpu::StencilState {
            front: stencil_face(&d.stencil_front),
            back: stencil_face(&d.stencil_back),
            read_mask: d.stencil_read_mask,
            write_mask: d.stencil_write_mask,
        },
        bias: wgpu::DepthBiasState { constant: d.depth_bias, slope_scale: d.depth_bias_slope_scale, clamp: d.depth_bias_clamp },
    }
}

pub fn multisample(d: &desc::MultisampleState) -> wgpu::MultisampleState {
    wgpu::MultisampleState { count: d.count, mask: u64::from(d.mask), alpha_to_coverage_enabled: d.alpha_to_coverage_enabled }
}

fn blend_component(d: &desc::BlendComponent) -> wgpu::BlendComponent {
    wgpu::BlendComponent {
        src_factor: d.src_factor.unwrap_or(wgpu::BlendFactor::One),
        dst_factor: d.dst_factor.unwrap_or(wgpu::BlendFactor::Zero),
        operation: d.operation.unwrap_or(wgpu::BlendOperation::Add),
    }
}

pub fn color_target(d: &desc::ColorTargetState) -> Result<wgpu::ColorTargetState, String> {
    Ok(wgpu::ColorTargetState {
        format: d.format,
        blend: d.blend.as_ref().map(|blend| wgpu::BlendState { color: blend_component(&blend.color), alpha: blend_component(&blend.alpha) }),
        write_mask: color_writes(d.write_mask).ok_or("The writeMask of a color target has unknown bits.")?,
    })
}

pub fn vertex_attributes(d: &desc::VertexBufferLayout) -> Vec<wgpu::VertexAttribute> {
    d.attributes
        .iter()
        .map(|a| wgpu::VertexAttribute { format: a.format, offset: a.offset, shader_location: a.shader_location })
        .collect()
}

pub fn constants(d: &std::collections::BTreeMap<String, desc::Number>) -> Vec<(&str, f64)> {
    d.iter().map(|(name, value)| (name.as_str(), value.value())).collect()
}

pub fn texel_copy_layout(offset: u64, bytes_per_row: Option<u32>, rows_per_image: Option<u32>) -> wgpu::TexelCopyBufferLayout {
    wgpu::TexelCopyBufferLayout { offset, bytes_per_row, rows_per_image }
}
