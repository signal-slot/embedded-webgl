// The wgpu instance of the process, its adapters, and the names WebGPU has
// for features and limits.
//
// One instance serves every page of the process.  It is made when a page
// first asks for WebGPU and is never dropped.
//
// The Vulkan adapters belong to the instance and so to the process.  The
// OpenGL ES adapter belongs to a page: it draws in a context that the
// runtime makes for that page (egl.rs), and wgpu's own OpenGL backend is
// not started at all.

use crate::desc;
use crate::egl::GlContext;
use std::rc::Rc;
use std::sync::OnceLock;
use wgpu::{Features, Limits};

pub struct Shared {
    pub instance: wgpu::Instance,
    /// The Vulkan adapters, best first.
    pub adapters: Vec<wgpu::Adapter>,
    /// Whether a page may get an OpenGL ES adapter.
    pub gl: bool,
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

/// The instance and its Vulkan adapters.  None when WebGPU is switched off.
pub fn shared() -> Option<&'static Shared> {
    SHARED
        .get_or_init(|| {
            let backends = backends();
            if backends.is_empty() {
                return None;
            }
            // No display handle: nothing is shown through wgpu.
            let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
            // Not GL: that would start wgpu's own OpenGL backend with a context of its own.
            let vulkan = backends & wgpu::Backends::VULKAN;
            descriptor.backends = vulkan;
            // - Indirect draws are validated, as WebGPU demands.
            // - Timestamps are in nanoseconds, as WebGPU demands, whatever the unit of the driver.
            // - Software renderers (lavapipe) are adapters too: the fallback adapters.
            // The WGPU_* environment variables of wgpu may change the flags, for debugging.
            descriptor.flags = (wgpu::InstanceFlags::VALIDATION_INDIRECT_CALL
                | wgpu::InstanceFlags::AUTOMATIC_TIMESTAMP_NORMALIZATION
                | wgpu::InstanceFlags::ALLOW_UNDERLYING_NONCOMPLIANT_ADAPTER)
                .with_env();
            let instance = wgpu::Instance::new(descriptor);
            let mut adapters = if vulkan.is_empty() { Vec::new() } else { block_on(instance.enumerate_adapters(vulkan)) };
            adapters.sort_by_key(|adapter| rank(&adapter.get_info()));
            Some(Shared { instance, adapters, gl: backends.contains(wgpu::Backends::GL) })
        })
        .as_ref()
}

/// An adapter of wgpu's OpenGL backend that draws in `context`.  None when
/// wgpu cannot use the context (it is older than OpenGL ES 3.0).
///
/// The context must be current now, and whenever the adapter or anything
/// made from it is used or dropped.
pub fn gl_adapter(shared: &Shared, context: &Rc<GlContext>) -> Option<wgpu::Adapter> {
    let options = wgpu::GlBackendOptions::default();
    // SAFETY: the context is current (the caller's promise).  The function
    // addresses are those of the context's driver.
    let exposed = unsafe { wgpu::hal::gles::Adapter::new_external(|name| context.function(name), options) }?;
    // SAFETY: an adapter of wgpu-hal's OpenGL backend goes to wgpu as one.  wgpu
    // asks that it "comes from this instance": the OpenGL backend of this
    // instance is not started, and an adapter from outside belongs to none.
    Some(unsafe { shared.instance.create_adapter_from_hal::<wgpu::hal::api::Gles>(exposed) })
}

/// requestDevice().  The features and limits of `descriptor` are ones the adapter has.
///
/// A Vulkan device also gets the extension that tells OpenGL ES when a
/// frame is finished (share.rs), when the driver has it.  wgpu switches on
/// only the extensions it uses itself, so such a device is opened through
/// wgpu-hal.
pub fn open_device(adapter: &wgpu::Adapter, descriptor: &wgpu::DeviceDescriptor) -> Result<(wgpu::Device, wgpu::Queue), String> {
    if let Some(opened) = open_vulkan_device(adapter, descriptor) {
        return Ok(opened);
    }
    block_on(adapter.request_device(descriptor)).map_err(|error| error.to_string())
}

/// A Vulkan device with VK_KHR_external_semaphore_fd.  None: the adapter is
/// not Vulkan's or has no such extension, or the device could not be opened
/// this way; the caller then opens it as wgpu does.
fn open_vulkan_device(adapter: &wgpu::Adapter, descriptor: &wgpu::DeviceDescriptor) -> Option<(wgpu::Device, wgpu::Queue)> {
    use ash::khr::external_semaphore_fd::NAME;
    use ash::vk;
    // SAFETY: the adapter of wgpu-hal is only asked what it supports, and for a device.
    let hal_adapter = unsafe { adapter.as_hal::<wgpu::hal::api::Vulkan>() }?;
    // The extension needs Vulkan 1.1 (VK_KHR_external_semaphore is a part of it).
    let version = hal_adapter.physical_device_capabilities().properties().api_version;
    if vk::api_version_major(version) == 1 && vk::api_version_minor(version) < 1 {
        return None;
    }
    if !hal_adapter.physical_device_capabilities().supports_extension(NAME) {
        return None;
    }
    // What wgpu does to the limits in request_device() and not for a device
    // from wgpu-hal: steps 7 to 9 of "a new device" in the WebGPU standard
    // (wgpu-core, instance.rs, normalize_max_resource_per_shader_stage_limits()).
    let mut descriptor = descriptor.clone();
    let limits = &mut descriptor.required_limits;
    limits.max_storage_buffers_per_shader_stage =
        limits.max_storage_buffers_per_shader_stage.max(limits.max_storage_buffers_in_vertex_stage).max(limits.max_storage_buffers_in_fragment_stage);
    limits.max_storage_textures_per_shader_stage =
        limits.max_storage_textures_per_shader_stage.max(limits.max_storage_textures_in_vertex_stage).max(limits.max_storage_textures_in_fragment_stage);
    limits.max_storage_buffers_in_vertex_stage = limits.max_storage_buffers_per_shader_stage;
    limits.max_storage_buffers_in_fragment_stage = limits.max_storage_buffers_per_shader_stage;
    limits.max_storage_textures_in_vertex_stage = limits.max_storage_textures_per_shader_stage;
    limits.max_storage_textures_in_fragment_stage = limits.max_storage_textures_per_shader_stage;

    let add: Box<wgpu::hal::vulkan::CreateDeviceCallback> = Box::new(|arguments| arguments.extensions.push(NAME));
    // SAFETY: the extension is one the physical device has; nothing else is changed.
    let opened = unsafe { hal_adapter.open_with_callback(descriptor.required_features, &descriptor.required_limits, &descriptor.memory_hints, Some(add)) };
    let opened = match opened {
        Ok(opened) => opened,
        Err(error) => {
            eprintln!("ewgl: webgpu: no Vulkan device with VK_KHR_external_semaphore_fd ({error}); opening one without");
            return None;
        }
    };
    drop(hal_adapter);
    // SAFETY: the device is of this adapter, with the features and limits of the descriptor.
    match unsafe { adapter.create_device_from_hal(opened, &descriptor) } {
        Ok(made) => Some(made),
        Err(error) => {
            eprintln!("ewgl: webgpu: wgpu did not take the Vulkan device ({error}); opening one as wgpu does");
            None
        }
    }
}

fn is_cpu(adapter: &wgpu::Adapter) -> bool {
    adapter.get_info().device_type == wgpu::DeviceType::Cpu
}

/// Whether the adapter is a GPU for certain.  Such a Vulkan adapter is
/// better than any OpenGL ES adapter (rank()).
fn is_hardware(adapter: &wgpu::Adapter) -> bool {
    matches!(adapter.get_info().device_type, wgpu::DeviceType::DiscreteGpu | wgpu::DeviceType::IntegratedGpu)
}

/// Whether requestAdapter() has to look at the OpenGL ES adapter of the
/// page: when no Vulkan adapter that suits the options is a GPU for certain.
/// So a page on such a GPU never makes an OpenGL ES adapter.
pub fn wants_gl(shared: &Shared, options: &desc::RequestAdapterOptions) -> bool {
    shared.gl && !shared.adapters.iter().any(|adapter| is_hardware(adapter) && !options.force_fallback_adapter)
}

/// requestAdapter(): the adapter that suits the options, or None.  `gl` is
/// the OpenGL ES adapter of the page, when wants_gl() asked for it and there is one.
pub fn choose(shared: &Shared, gl: Option<&wgpu::Adapter>, options: &desc::RequestAdapterOptions) -> Option<wgpu::Adapter> {
    let mut candidates: Vec<&wgpu::Adapter> = shared.adapters.iter().chain(gl).collect();
    if options.force_fallback_adapter {
        candidates.retain(|adapter| is_cpu(adapter));
    }
    candidates.sort_by_key(|adapter| rank(&adapter.get_info()));
    if options.power_preference == Some(crate::desc::PowerPreference::LowPower) {
        // An integrated GPU first; the order is kept otherwise.
        candidates.sort_by_key(|adapter| adapter.get_info().device_type != wgpu::DeviceType::IntegratedGpu);
    }
    candidates.first().map(|adapter| (*adapter).clone())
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
