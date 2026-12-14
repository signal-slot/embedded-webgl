// The wgpu instance of the process, its adapters, and the names WebGPU has
// for features and limits.
//
// One instance serves every page of the process.  It is made when a page
// first asks for WebGPU and is never dropped: wgpu's OpenGL ES backend may
// share its EGL display with the surface of the runtime, and ending the
// instance would end that display too.

use crate::desc;
use std::sync::OnceLock;
use wgpu::{Features, Limits};

pub struct Shared {
    /// Never used again, and never dropped (see above).
    pub _instance: wgpu::Instance,
    pub adapters: Vec<wgpu::Adapter>,
}

static SHARED: OnceLock<Option<Shared>> = OnceLock::new();

/// Runs a future of wgpu to its end.  On the backends used here (Vulkan,
/// OpenGL ES) wgpu's futures are ready at once; the loop is for safety.
pub fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    loop {
        if let std::task::Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
        std::thread::yield_now();
    }
}

/// The backends to look for adapters on.  EWGL_WEBGPU_BACKEND=gl or =vulkan
/// leaves only that one; "off" leaves none, and the page has no navigator.gpu.
fn backends() -> wgpu::Backends {
    match std::env::var("EWGL_WEBGPU_BACKEND").as_deref() {
        Ok("gl") => wgpu::Backends::GL,
        Ok("vulkan") => wgpu::Backends::VULKAN,
        Ok("off") => wgpu::Backends::empty(),
        _ => wgpu::Backends::VULKAN | wgpu::Backends::GL,
    }
}

/// How much an adapter is wanted when the page states no preference: a
/// real GPU before a software renderer, and Vulkan before OpenGL ES, whose
/// backend in wgpu lacks parts of WebGPU.
fn rank(info: &wgpu::AdapterInfo) -> u32 {
    let device = match info.device_type {
        wgpu::DeviceType::DiscreteGpu => 0,
        wgpu::DeviceType::IntegratedGpu => 1,
        wgpu::DeviceType::VirtualGpu | wgpu::DeviceType::Other => 2,
        wgpu::DeviceType::Cpu => 3,
    };
    let backend = if info.backend == wgpu::Backend::Vulkan { 0 } else { 1 };
    device * 2 + backend
}

/// The instance and its adapters, best first.  None when there is no adapter.
pub fn shared() -> Option<&'static Shared> {
    SHARED
        .get_or_init(|| {
            let backends = backends();
            if backends.is_empty() {
                return None;
            }
            // No display handle: nothing is shown through wgpu, so its OpenGL
            // ES backend needs no window system (EGL without a surface).
            let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
            descriptor.backends = backends;
            // - Indirect draws are validated, as WebGPU demands.
            // - Timestamps are in nanoseconds, as WebGPU demands, whatever the unit of the driver.
            // - Software renderers (llvmpipe, lavapipe) are adapters too: the fallback adapters.
            // The WGPU_* environment variables of wgpu may change the flags, for debugging.
            descriptor.flags = (wgpu::InstanceFlags::VALIDATION_INDIRECT_CALL
                | wgpu::InstanceFlags::AUTOMATIC_TIMESTAMP_NORMALIZATION
                | wgpu::InstanceFlags::ALLOW_UNDERLYING_NONCOMPLIANT_ADAPTER)
                .with_env();
            let instance = wgpu::Instance::new(descriptor);
            let mut adapters = block_on(instance.enumerate_adapters(backends));
            adapters.sort_by_key(|adapter| rank(&adapter.get_info()));
            if adapters.is_empty() { None } else { Some(Shared { _instance: instance, adapters }) }
        })
        .as_ref()
}

/// requestAdapter(): the index of the adapter that suits the options, or None.
pub fn choose(shared: &Shared, options: &desc::RequestAdapterOptions) -> Option<usize> {
    let is_cpu = |adapter: &wgpu::Adapter| adapter.get_info().device_type == wgpu::DeviceType::Cpu;
    let mut candidates: Vec<usize> = (0..shared.adapters.len()).collect();
    if options.force_fallback_adapter {
        candidates.retain(|&index| is_cpu(&shared.adapters[index]));
    }
    if options.power_preference == Some(crate::desc::PowerPreference::LowPower) {
        // An integrated GPU first; the order is kept otherwise.
        candidates.sort_by_key(|&index| shared.adapters[index].get_info().device_type != wgpu::DeviceType::IntegratedGpu);
    }
    candidates.first().copied()
}

// ----------------------------------------------------------------- features

/// The features of the WebGPU standard that wgpu has, by their names there.
const FEATURES: &[(&str, Features)] = &[
    ("core-features-and-limits", Features::CORE_FEATURES_AND_LIMITS),
    ("depth-clip-control", Features::DEPTH_CLIP_CONTROL),
    ("depth32float-stencil8", Features::DEPTH32FLOAT_STENCIL8),
    ("texture-compression-bc", Features::TEXTURE_COMPRESSION_BC),
    ("texture-compression-bc-sliced-3d", Features::TEXTURE_COMPRESSION_BC_SLICED_3D),
    ("texture-compression-etc2", Features::TEXTURE_COMPRESSION_ETC2),
    ("texture-compression-astc", Features::TEXTURE_COMPRESSION_ASTC),
    ("texture-compression-astc-sliced-3d", Features::TEXTURE_COMPRESSION_ASTC_SLICED_3D),
    ("timestamp-query", Features::TIMESTAMP_QUERY),
    ("indirect-first-instance", Features::INDIRECT_FIRST_INSTANCE),
    ("shader-f16", Features::SHADER_F16),
    ("rg11b10ufloat-renderable", Features::RG11B10UFLOAT_RENDERABLE),
    ("bgra8unorm-storage", Features::BGRA8UNORM_STORAGE),
    ("float32-filterable", Features::FLOAT32_FILTERABLE),
    ("float32-blendable", Features::FLOAT32_BLENDABLE),
    ("clip-distances", Features::CLIP_DISTANCES),
    ("dual-source-blending", Features::DUAL_SOURCE_BLENDING),
    ("primitive-index", Features::PRIMITIVE_INDEX),
];

pub fn feature_names(features: Features) -> Vec<&'static str> {
    FEATURES.iter().filter(|(_, feature)| features.contains(*feature)).map(|(name, _)| *name).collect()
}

/// The feature with that name; None for a name that is not a feature here.
pub fn feature(name: &str) -> Option<Features> {
    FEATURES.iter().find(|(known, _)| *known == name).map(|(_, feature)| *feature)
}

// ------------------------------------------------------------------- limits

/// Whether a larger value of a limit is the better one ("maximum" limits)
/// or a smaller one (the two alignments).
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Better {
    Higher,
    Lower,
}

pub struct LimitEntry {
    pub name: &'static str,
    pub better: Better,
    pub get: fn(&Limits) -> u64,
    pub set: fn(&mut Limits, u64),
}

macro_rules! limit {
    ($name:literal, $field:ident, $better:ident) => {
        LimitEntry {
            name: $name,
            better: Better::$better,
            get: |limits| limits.$field as u64,
            // The value was checked against the adapter's, so it fits.
            set: |limits, value| limits.$field = value as _,
        }
    };
}

/// The limits of the WebGPU standard (GPUSupportedLimits), by their names there.
pub const LIMITS: &[LimitEntry] = &[
    limit!("maxTextureDimension1D", max_texture_dimension_1d, Higher),
    limit!("maxTextureDimension2D", max_texture_dimension_2d, Higher),
    limit!("maxTextureDimension3D", max_texture_dimension_3d, Higher),
    limit!("maxTextureArrayLayers", max_texture_array_layers, Higher),
    limit!("maxBindGroups", max_bind_groups, Higher),
    limit!("maxBindGroupsPlusVertexBuffers", max_bind_groups_plus_vertex_buffers, Higher),
    limit!("maxBindingsPerBindGroup", max_bindings_per_bind_group, Higher),
    limit!("maxDynamicUniformBuffersPerPipelineLayout", max_dynamic_uniform_buffers_per_pipeline_layout, Higher),
    limit!("maxDynamicStorageBuffersPerPipelineLayout", max_dynamic_storage_buffers_per_pipeline_layout, Higher),
    limit!("maxSampledTexturesPerShaderStage", max_sampled_textures_per_shader_stage, Higher),
    limit!("maxSamplersPerShaderStage", max_samplers_per_shader_stage, Higher),
    limit!("maxStorageBuffersPerShaderStage", max_storage_buffers_per_shader_stage, Higher),
    limit!("maxStorageBuffersInVertexStage", max_storage_buffers_in_vertex_stage, Higher),
    limit!("maxStorageBuffersInFragmentStage", max_storage_buffers_in_fragment_stage, Higher),
    limit!("maxStorageTexturesPerShaderStage", max_storage_textures_per_shader_stage, Higher),
    limit!("maxStorageTexturesInVertexStage", max_storage_textures_in_vertex_stage, Higher),
    limit!("maxStorageTexturesInFragmentStage", max_storage_textures_in_fragment_stage, Higher),
    limit!("maxUniformBuffersPerShaderStage", max_uniform_buffers_per_shader_stage, Higher),
    limit!("maxUniformBufferBindingSize", max_uniform_buffer_binding_size, Higher),
    limit!("maxStorageBufferBindingSize", max_storage_buffer_binding_size, Higher),
    limit!("minUniformBufferOffsetAlignment", min_uniform_buffer_offset_alignment, Lower),
    limit!("minStorageBufferOffsetAlignment", min_storage_buffer_offset_alignment, Lower),
    limit!("maxVertexBuffers", max_vertex_buffers, Higher),
    limit!("maxBufferSize", max_buffer_size, Higher),
    limit!("maxVertexAttributes", max_vertex_attributes, Higher),
    limit!("maxVertexBufferArrayStride", max_vertex_buffer_array_stride, Higher),
    limit!("maxInterStageShaderVariables", max_inter_stage_shader_variables, Higher),
    limit!("maxColorAttachments", max_color_attachments, Higher),
    limit!("maxColorAttachmentBytesPerSample", max_color_attachment_bytes_per_sample, Higher),
    limit!("maxComputeWorkgroupStorageSize", max_compute_workgroup_storage_size, Higher),
    limit!("maxComputeInvocationsPerWorkgroup", max_compute_invocations_per_workgroup, Higher),
    limit!("maxComputeWorkgroupSizeX", max_compute_workgroup_size_x, Higher),
    limit!("maxComputeWorkgroupSizeY", max_compute_workgroup_size_y, Higher),
    limit!("maxComputeWorkgroupSizeZ", max_compute_workgroup_size_z, Higher),
    limit!("maxComputeWorkgroupsPerDimension", max_compute_workgroups_per_dimension, Higher),
];

/// GPUSupportedLimits as JSON.
pub fn limits_json(limits: &Limits) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    for entry in LIMITS {
        object.insert(entry.name.to_string(), serde_json::json!((entry.get)(limits)));
    }
    serde_json::Value::Object(object)
}

/// The limits of a device: the defaults of WebGPU, each lowered to what the
/// adapter can do, and then what the page required.
///
/// An adapter that keeps to the standard can do every default.  wgpu's
/// OpenGL ES backend cannot, so there a device gets what the adapter has
/// instead of no device at all; the page reads the real values from
/// device.limits.
pub fn device_limits(adapter: &Limits, required: &std::collections::BTreeMap<String, Option<f64>>) -> Result<Limits, String> {
    let mut limits = Limits::defaults().or_worse_values_from(adapter);
    for (name, value) in required {
        // An undefined member asks for nothing.
        let Some(value) = value else {
            continue;
        };
        let Some(entry) = LIMITS.iter().find(|entry| entry.name == name) else {
            return Err(format!("{name} is not the name of a limit."));
        };
        if !value.is_finite() || *value < 0.0 || value.fract() != 0.0 {
            return Err(format!("The required limit {name} is not a whole number."));
        }
        let value = *value as u64;
        let supported = (entry.get)(adapter);
        let default = (entry.get)(&limits);
        if entry.better == Better::Higher {
            if value > supported {
                return Err(format!("The required limit {name} ({value}) is more than the adapter supports ({supported})."));
            }
            // A requirement below the default leaves the default.
            if value > default {
                (entry.set)(&mut limits, value);
            }
        } else {
            if value < supported {
                return Err(format!("The required limit {name} ({value}) is less than the adapter supports ({supported})."));
            }
            if !value.is_power_of_two() {
                return Err(format!("The required limit {name} ({value}) is not a power of two."));
            }
            if value < default {
                (entry.set)(&mut limits, value);
            }
        }
    }
    Ok(limits)
}

/// GPUAdapterInfo as JSON.  wgpu knows the vendor as a PCI number and the
/// device as a name, which is the description here.
pub fn info_json(info: &wgpu::AdapterInfo) -> serde_json::Value {
    let vendor = match info.vendor {
        0x1002 => "amd",
        0x10de => "nvidia",
        0x8086 => "intel",
        0x13b5 => "arm",
        0x5143 => "qualcomm",
        0x1010 => "img-tec",
        0x14e4 => "broadcom",
        0x106b => "apple",
        0x10005 => "mesa",
        _ => "",
    };
    serde_json::json!({
        "vendor": vendor,
        "architecture": "",
        "device": if info.device != 0 { format!("0x{:04x}", info.device) } else { String::new() },
        "description": info.name,
        "isFallbackAdapter": info.device_type == wgpu::DeviceType::Cpu,
        // Not of the standard: which backend of wgpu draws, for logs and tests.
        "backend": format!("{:?}", info.backend).to_lowercase(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn required_limits_are_checked_against_the_adapter() {
        let mut adapter = Limits::defaults();
        adapter.max_bind_groups = 8;
        adapter.max_color_attachments = 4; // below the default of 8, as on OpenGL ES
        let none = BTreeMap::new();
        let limits = device_limits(&adapter, &none).unwrap();
        assert_eq!(limits.max_bind_groups, 4); // the default, not the adapter's
        assert_eq!(limits.max_color_attachments, 4); // lowered to the adapter's

        let mut required = BTreeMap::new();
        required.insert("maxBindGroups".to_string(), Some(8.0));
        // Undefined members ask for nothing, whatever their name.
        required.insert("maxVertexBuffers".to_string(), None);
        required.insert("notALimit".to_string(), None);
        assert_eq!(device_limits(&adapter, &required).unwrap().max_bind_groups, 8);
        required.insert("maxBindGroups".to_string(), Some(9.0));
        assert!(device_limits(&adapter, &required).is_err());
        // A value for a name that is no limit is an error.
        let mut unknown = BTreeMap::new();
        unknown.insert("notALimit".to_string(), Some(1.0));
        assert!(device_limits(&adapter, &unknown).is_err());

        // An alignment gets better downwards: the adapter can do 32, the default is 256.
        adapter.min_uniform_buffer_offset_alignment = 32;
        assert_eq!(device_limits(&adapter, &none).unwrap().min_uniform_buffer_offset_alignment, 256);
        let mut required = BTreeMap::new();
        required.insert("minUniformBufferOffsetAlignment".to_string(), Some(64.0));
        assert_eq!(device_limits(&adapter, &required).unwrap().min_uniform_buffer_offset_alignment, 64);
        required.insert("minUniformBufferOffsetAlignment".to_string(), Some(100.0));
        assert!(device_limits(&adapter, &required).is_err(), "not a power of two");
        required.insert("minUniformBufferOffsetAlignment".to_string(), Some(16.0));
        assert!(device_limits(&adapter, &required).is_err(), "below what the adapter can do");
    }
}
