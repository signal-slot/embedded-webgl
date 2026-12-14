// The dictionaries of WebGPU as they arrive from JavaScript, as JSON text.
//
// The structs use the names of the WebGPU standard (https://www.w3.org/TR/webgpu/),
// so that a descriptor of a page can be read here member by member.
// js/36-webgpu.js writes the JSON: an object of WebGPU (a GPUBuffer, a
// GPUTextureView, ...) has become its number, a sequence an array.  A member
// the page left out is absent or null, and gets the default of the standard
// here.  Members this file does not name are ignored, as WebIDL ignores them.
//
// What cannot be read (a missing required member, an unknown name of an
// enum, a negative size) is a TypeError in JavaScript, as with WebIDL.

use serde::Deserialize;
use std::collections::BTreeMap;

pub use wgpu::{
    AddressMode, BlendFactor, BlendOperation, CompareFunction, FilterMode, FrontFace, IndexFormat, MipmapFilterMode,
    PrimitiveTopology, StencilOperation, TextureAspect, TextureFormat, VertexFormat, VertexStepMode,
};

/// The number of an object (lib.rs, `Objects`).
pub type Id = u32;

fn one() -> u32 {
    1
}
fn all_bits() -> u32 {
    0xffff_ffff
}
fn lod_max() -> f32 {
    32.0
}
fn all_channels() -> u32 {
    0xf
}

/// A WebIDL `double` that may come as `true` or `false` (the constants of a pipeline).
#[derive(Deserialize, Clone, Copy)]
#[serde(untagged)]
pub enum Number {
    Number(f64),
    Boolean(bool),
}

impl Number {
    pub fn value(self) -> f64 {
        match self {
            Number::Number(value) => value,
            Number::Boolean(value) => f64::from(u8::from(value)),
        }
    }
}

// ---------------------------------------------------------------- geometry

/// GPUExtent3D: a sequence or a dictionary.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Extent3d {
    List(Vec<u32>),
    #[serde(rename_all = "camelCase")]
    Dict {
        width: u32,
        #[serde(default = "one")]
        height: u32,
        #[serde(default = "one")]
        depth_or_array_layers: u32,
    },
}

impl Extent3d {
    pub fn to_wgpu(&self) -> Result<wgpu::Extent3d, String> {
        match self {
            Extent3d::List(list) if (1..=3).contains(&list.len()) => Ok(wgpu::Extent3d {
                width: list[0],
                height: list.get(1).copied().unwrap_or(1),
                depth_or_array_layers: list.get(2).copied().unwrap_or(1),
            }),
            Extent3d::List(_) => Err("A GPUExtent3D sequence must have 1, 2 or 3 elements.".into()),
            Extent3d::Dict { width, height, depth_or_array_layers } => {
                Ok(wgpu::Extent3d { width: *width, height: *height, depth_or_array_layers: *depth_or_array_layers })
            }
        }
    }
}

/// GPUOrigin3D, and GPUOrigin2D (where z stays 0): a sequence or a dictionary.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Origin3d {
    List(Vec<u32>),
    Dict {
        #[serde(default)]
        x: u32,
        #[serde(default)]
        y: u32,
        #[serde(default)]
        z: u32,
    },
}

impl Default for Origin3d {
    fn default() -> Self {
        Origin3d::Dict { x: 0, y: 0, z: 0 }
    }
}

impl Origin3d {
    pub fn to_wgpu(&self) -> Result<wgpu::Origin3d, String> {
        match self {
            Origin3d::List(list) if list.len() <= 3 => Ok(wgpu::Origin3d {
                x: list.first().copied().unwrap_or(0),
                y: list.get(1).copied().unwrap_or(0),
                z: list.get(2).copied().unwrap_or(0),
            }),
            Origin3d::List(_) => Err("A GPUOrigin3D sequence must have at most 3 elements.".into()),
            Origin3d::Dict { x, y, z } => Ok(wgpu::Origin3d { x: *x, y: *y, z: *z }),
        }
    }
}

/// GPUColor: a sequence of four numbers or a dictionary.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Color {
    List(Vec<f64>),
    Dict { r: f64, g: f64, b: f64, a: f64 },
}

impl Color {
    pub fn to_wgpu(&self) -> Result<wgpu::Color, String> {
        match self {
            Color::List(list) if list.len() == 4 => Ok(wgpu::Color { r: list[0], g: list[1], b: list[2], a: list[3] }),
            Color::List(_) => Err("A GPUColor sequence must have 4 elements.".into()),
            Color::Dict { r, g, b, a } => Ok(wgpu::Color { r: *r, g: *g, b: *b, a: *a }),
        }
    }
}

// ------------------------------------------------------- adapter and device

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum PowerPreference {
    LowPower,
    HighPerformance,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RequestAdapterOptions {
    pub feature_level: Option<String>,
    pub power_preference: Option<PowerPreference>,
    #[serde(default)]
    pub force_fallback_adapter: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDescriptor {
    pub label: Option<String>,
    #[serde(default)]
    pub required_features: Vec<String>,
    /// record<DOMString, (GPUSize64 or undefined)>; a member that is undefined is left out.
    #[serde(default)]
    pub required_limits: BTreeMap<String, Option<f64>>,
}

// ------------------------------------------------------------------ buffers

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferDescriptor {
    pub label: Option<String>,
    pub size: u64,
    pub usage: u32,
    #[serde(default)]
    pub mapped_at_creation: bool,
}

// ----------------------------------------------------------------- textures

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
pub enum TextureDimension {
    #[serde(rename = "1d")]
    D1,
    #[serde(rename = "2d")]
    D2,
    #[serde(rename = "3d")]
    D3,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
pub enum TextureViewDimension {
    #[serde(rename = "1d")]
    D1,
    #[serde(rename = "2d")]
    D2,
    #[serde(rename = "2d-array")]
    D2Array,
    #[serde(rename = "cube")]
    Cube,
    #[serde(rename = "cube-array")]
    CubeArray,
    #[serde(rename = "3d")]
    D3,
}

impl TextureViewDimension {
    pub fn to_wgpu(self) -> wgpu::TextureViewDimension {
        match self {
            TextureViewDimension::D1 => wgpu::TextureViewDimension::D1,
            TextureViewDimension::D2 => wgpu::TextureViewDimension::D2,
            TextureViewDimension::D2Array => wgpu::TextureViewDimension::D2Array,
            TextureViewDimension::Cube => wgpu::TextureViewDimension::Cube,
            TextureViewDimension::CubeArray => wgpu::TextureViewDimension::CubeArray,
            TextureViewDimension::D3 => wgpu::TextureViewDimension::D3,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureDescriptor {
    pub label: Option<String>,
    pub size: Extent3d,
    #[serde(default = "one")]
    pub mip_level_count: u32,
    #[serde(default = "one")]
    pub sample_count: u32,
    pub dimension: Option<TextureDimension>,
    pub format: TextureFormat,
    pub usage: u32,
    #[serde(default)]
    pub view_formats: Vec<TextureFormat>,
    pub texture_binding_view_dimension: Option<TextureViewDimension>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TextureViewDescriptor {
    pub label: Option<String>,
    pub format: Option<TextureFormat>,
    pub dimension: Option<TextureViewDimension>,
    #[serde(default)]
    pub usage: u32,
    pub aspect: Option<TextureAspect>,
    #[serde(default)]
    pub base_mip_level: u32,
    pub mip_level_count: Option<u32>,
    #[serde(default)]
    pub base_array_layer: u32,
    pub array_layer_count: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SamplerDescriptor {
    pub label: Option<String>,
    pub address_mode_u: Option<AddressMode>,
    pub address_mode_v: Option<AddressMode>,
    pub address_mode_w: Option<AddressMode>,
    pub mag_filter: Option<FilterMode>,
    pub min_filter: Option<FilterMode>,
    pub mipmap_filter: Option<MipmapFilterMode>,
    #[serde(default)]
    pub lod_min_clamp: f32,
    #[serde(default = "lod_max")]
    pub lod_max_clamp: f32,
    pub compare: Option<CompareFunction>,
    #[serde(default = "one")]
    pub max_anisotropy: u32,
}

// -------------------------------------------------------------- bind groups

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BufferBindingType {
    Uniform,
    Storage,
    ReadOnlyStorage,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferBindingLayout {
    #[serde(rename = "type")]
    pub ty: Option<BufferBindingType>,
    #[serde(default)]
    pub has_dynamic_offset: bool,
    #[serde(default)]
    pub min_binding_size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SamplerBindingType {
    Filtering,
    NonFiltering,
    Comparison,
}

#[derive(Deserialize)]
pub struct SamplerBindingLayout {
    #[serde(rename = "type")]
    pub ty: Option<SamplerBindingType>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TextureSampleType {
    Float,
    UnfilterableFloat,
    Depth,
    Sint,
    Uint,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureBindingLayout {
    pub sample_type: Option<TextureSampleType>,
    pub view_dimension: Option<TextureViewDimension>,
    #[serde(default)]
    pub multisampled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StorageTextureAccess {
    WriteOnly,
    ReadOnly,
    ReadWrite,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageTextureBindingLayout {
    pub access: Option<StorageTextureAccess>,
    pub format: TextureFormat,
    pub view_dimension: Option<TextureViewDimension>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BindGroupLayoutEntry {
    pub binding: u32,
    pub visibility: u32,
    pub buffer: Option<BufferBindingLayout>,
    pub sampler: Option<SamplerBindingLayout>,
    pub texture: Option<TextureBindingLayout>,
    pub storage_texture: Option<StorageTextureBindingLayout>,
    /// Present only to say that it is not supported.
    pub external_texture: Option<serde_json::Value>,
}

#[derive(Deserialize)]
pub struct BindGroupLayoutDescriptor {
    pub label: Option<String>,
    pub entries: Vec<BindGroupLayoutEntry>,
}

/// GPUBindingResource: an object (a sampler, a texture view, a texture), or
/// a GPUBufferBinding.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum BindingResource {
    Object(Id),
    Buffer {
        buffer: Id,
        #[serde(default)]
        offset: u64,
        size: Option<u64>,
    },
}

#[derive(Deserialize)]
pub struct BindGroupEntry {
    pub binding: u32,
    pub resource: BindingResource,
}

#[derive(Deserialize)]
pub struct BindGroupDescriptor {
    pub label: Option<String>,
    pub layout: Id,
    pub entries: Vec<BindGroupEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineLayoutDescriptor {
    pub label: Option<String>,
    pub bind_group_layouts: Vec<Option<Id>>,
}

// ---------------------------------------------------------------- pipelines

#[derive(Deserialize)]
pub struct ShaderModuleDescriptor {
    pub label: Option<String>,
    pub code: String,
}

/// The `layout` of a pipeline: "auto" or a GPUPipelineLayout.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum PipelineLayout {
    Object(Id),
    Auto(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgrammableStage {
    pub module: Id,
    pub entry_point: Option<String>,
    #[serde(default)]
    pub constants: BTreeMap<String, Number>,
}

#[derive(Deserialize)]
pub struct ComputePipelineDescriptor {
    pub label: Option<String>,
    pub layout: PipelineLayout,
    pub compute: ProgrammableStage,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VertexAttribute {
    pub format: VertexFormat,
    pub offset: u64,
    pub shader_location: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VertexBufferLayout {
    pub array_stride: u64,
    pub step_mode: Option<VertexStepMode>,
    pub attributes: Vec<VertexAttribute>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VertexState {
    pub module: Id,
    pub entry_point: Option<String>,
    #[serde(default)]
    pub constants: BTreeMap<String, Number>,
    #[serde(default)]
    pub buffers: Vec<Option<VertexBufferLayout>>,
}

/// GPUCullMode: wgpu has no name for "none".
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum CullMode {
    None,
    Front,
    Back,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveState {
    pub topology: Option<PrimitiveTopology>,
    pub strip_index_format: Option<IndexFormat>,
    pub front_face: Option<FrontFace>,
    pub cull_mode: Option<CullMode>,
    #[serde(default)]
    pub unclipped_depth: bool,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StencilFaceState {
    pub compare: Option<CompareFunction>,
    pub fail_op: Option<StencilOperation>,
    pub depth_fail_op: Option<StencilOperation>,
    pub pass_op: Option<StencilOperation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DepthStencilState {
    pub format: TextureFormat,
    pub depth_write_enabled: Option<bool>,
    pub depth_compare: Option<CompareFunction>,
    #[serde(default)]
    pub stencil_front: StencilFaceState,
    #[serde(default)]
    pub stencil_back: StencilFaceState,
    #[serde(default = "all_bits")]
    pub stencil_read_mask: u32,
    #[serde(default = "all_bits")]
    pub stencil_write_mask: u32,
    #[serde(default)]
    pub depth_bias: i32,
    #[serde(default)]
    pub depth_bias_slope_scale: f32,
    #[serde(default)]
    pub depth_bias_clamp: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultisampleState {
    #[serde(default = "one")]
    pub count: u32,
    #[serde(default = "all_bits")]
    pub mask: u32,
    #[serde(default)]
    pub alpha_to_coverage_enabled: bool,
}

impl Default for MultisampleState {
    fn default() -> Self {
        MultisampleState { count: 1, mask: 0xffff_ffff, alpha_to_coverage_enabled: false }
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BlendComponent {
    pub operation: Option<BlendOperation>,
    pub src_factor: Option<BlendFactor>,
    pub dst_factor: Option<BlendFactor>,
}

#[derive(Deserialize)]
pub struct BlendState {
    pub color: BlendComponent,
    pub alpha: BlendComponent,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorTargetState {
    pub format: TextureFormat,
    pub blend: Option<BlendState>,
    #[serde(default = "all_channels")]
    pub write_mask: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentState {
    pub module: Id,
    pub entry_point: Option<String>,
    #[serde(default)]
    pub constants: BTreeMap<String, Number>,
    pub targets: Vec<Option<ColorTargetState>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPipelineDescriptor {
    pub label: Option<String>,
    pub layout: PipelineLayout,
    pub vertex: VertexState,
    #[serde(default)]
    pub primitive: PrimitiveState,
    pub depth_stencil: Option<DepthStencilState>,
    #[serde(default)]
    pub multisample: MultisampleState,
    pub fragment: Option<FragmentState>,
}

// ----------------------------------------------------------------- commands

#[derive(Deserialize, Default)]
pub struct LabelOnly {
    pub label: Option<String>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum LoadOp {
    Load,
    Clear,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum StoreOp {
    Store,
    Discard,
}

impl StoreOp {
    pub fn to_wgpu(self) -> wgpu::StoreOp {
        match self {
            StoreOp::Store => wgpu::StoreOp::Store,
            StoreOp::Discard => wgpu::StoreOp::Discard,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPassColorAttachment {
    /// A GPUTextureView, or a GPUTexture, which stands for its default view.
    pub view: Id,
    pub depth_slice: Option<u32>,
    pub resolve_target: Option<Id>,
    pub clear_value: Option<Color>,
    pub load_op: LoadOp,
    pub store_op: StoreOp,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPassDepthStencilAttachment {
    pub view: Id,
    pub depth_clear_value: Option<f32>,
    pub depth_load_op: Option<LoadOp>,
    pub depth_store_op: Option<StoreOp>,
    #[serde(default)]
    pub depth_read_only: bool,
    #[serde(default)]
    pub stencil_clear_value: u32,
    pub stencil_load_op: Option<LoadOp>,
    pub stencil_store_op: Option<StoreOp>,
    #[serde(default)]
    pub stencil_read_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassTimestampWrites {
    pub query_set: Id,
    pub beginning_of_pass_write_index: Option<u32>,
    pub end_of_pass_write_index: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderPassDescriptor {
    pub label: Option<String>,
    pub color_attachments: Vec<Option<RenderPassColorAttachment>>,
    pub depth_stencil_attachment: Option<RenderPassDepthStencilAttachment>,
    pub occlusion_query_set: Option<Id>,
    pub timestamp_writes: Option<PassTimestampWrites>,
    /// Not a member of the standard: the texts of the debug groups and
    /// markers of the pass, which its commands name by their index (pass.rs).
    #[serde(default, rename = "$labels")]
    pub labels: Vec<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ComputePassDescriptor {
    pub label: Option<String>,
    pub timestamp_writes: Option<PassTimestampWrites>,
    #[serde(default, rename = "$labels")]
    pub labels: Vec<String>,
}

/// GPURenderBundleEncoderDescriptor, and the GPURenderBundleDescriptor of
/// finish() as `bundle`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderBundleEncoderDescriptor {
    pub label: Option<String>,
    pub color_formats: Vec<Option<TextureFormat>>,
    pub depth_stencil_format: Option<TextureFormat>,
    #[serde(default = "one")]
    pub sample_count: u32,
    #[serde(default)]
    pub depth_read_only: bool,
    #[serde(default)]
    pub stencil_read_only: bool,
    #[serde(default, rename = "$bundle")]
    pub bundle: LabelOnly,
    #[serde(default, rename = "$labels")]
    pub labels: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QueryType {
    Occlusion,
    Timestamp,
}

#[derive(Deserialize)]
pub struct QuerySetDescriptor {
    pub label: Option<String>,
    #[serde(rename = "type")]
    pub ty: QueryType,
    pub count: u32,
}

// ------------------------------------------------------------------- copies

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TexelCopyBufferInfo {
    pub buffer: Id,
    #[serde(default)]
    pub offset: u64,
    pub bytes_per_row: Option<u32>,
    pub rows_per_image: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TexelCopyBufferLayout {
    #[serde(default)]
    pub offset: u64,
    pub bytes_per_row: Option<u32>,
    pub rows_per_image: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TexelCopyTextureInfo {
    pub texture: Id,
    #[serde(default)]
    pub mip_level: u32,
    #[serde(default)]
    pub origin: Origin3d,
    pub aspect: Option<TextureAspect>,
    /// Of GPUCopyExternalImageDestInfo.
    #[serde(default)]
    pub premultiplied_alpha: bool,
}

/// copyBufferToTexture(source, destination, copySize).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyBufferToTexture {
    pub source: TexelCopyBufferInfo,
    pub destination: TexelCopyTextureInfo,
    pub copy_size: Extent3d,
}

/// copyTextureToBuffer(source, destination, copySize).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyTextureToBuffer {
    pub source: TexelCopyTextureInfo,
    pub destination: TexelCopyBufferInfo,
    pub copy_size: Extent3d,
}

/// copyTextureToTexture(source, destination, copySize).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyTextureToTexture {
    pub source: TexelCopyTextureInfo,
    pub destination: TexelCopyTextureInfo,
    pub copy_size: Extent3d,
}

/// queue.writeTexture(destination, data, dataLayout, size); the data comes beside it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteTexture {
    pub destination: TexelCopyTextureInfo,
    #[serde(default)]
    pub data_layout: TexelCopyBufferLayout,
    pub size: Extent3d,
}

/// queue.copyExternalImageToTexture(source, destination, copySize).  The
/// script has read the source already: its pixels come beside this, as
/// rows of RGBA, 8 bits each, top row first (js/25-image.js).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyExternalImage {
    /// The size of the pixels that came, and whether they are premultiplied.
    pub source_width: u32,
    pub source_height: u32,
    pub source_premultiplied: bool,
    /// GPUCopyExternalImageSourceInfo.
    #[serde(default)]
    pub origin: Origin3d,
    #[serde(default)]
    pub flip_y: bool,
    pub destination: TexelCopyTextureInfo,
    pub copy_size: Extent3d,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads `"name"` as T for every name: the names of the standard must
    /// be the names serde knows.
    fn all<T: serde::de::DeserializeOwned>(names: &[&str]) {
        for name in names {
            if let Err(error) = serde_json::from_str::<T>(&format!("\"{name}\"")) {
                panic!("{name}: {error}");
            }
        }
    }

    #[test]
    fn enums_have_the_names_of_the_standard() {
        all::<AddressMode>(&["clamp-to-edge", "repeat", "mirror-repeat"]);
        all::<FilterMode>(&["nearest", "linear"]);
        all::<MipmapFilterMode>(&["nearest", "linear"]);
        all::<CompareFunction>(&["never", "less", "equal", "less-equal", "greater", "not-equal", "greater-equal", "always"]);
        all::<TextureAspect>(&["all", "stencil-only", "depth-only"]);
        all::<TextureDimension>(&["1d", "2d", "3d"]);
        all::<TextureViewDimension>(&["1d", "2d", "2d-array", "cube", "cube-array", "3d"]);
        all::<BufferBindingType>(&["uniform", "storage", "read-only-storage"]);
        all::<SamplerBindingType>(&["filtering", "non-filtering", "comparison"]);
        all::<TextureSampleType>(&["float", "unfilterable-float", "depth", "sint", "uint"]);
        all::<StorageTextureAccess>(&["write-only", "read-only", "read-write"]);
        all::<PrimitiveTopology>(&["point-list", "line-list", "line-strip", "triangle-list", "triangle-strip"]);
        all::<FrontFace>(&["ccw", "cw"]);
        all::<CullMode>(&["none", "front", "back"]);
        all::<IndexFormat>(&["uint16", "uint32"]);
        all::<VertexStepMode>(&["vertex", "instance"]);
        all::<StencilOperation>(&["keep", "zero", "replace", "invert", "increment-clamp", "decrement-clamp", "increment-wrap", "decrement-wrap"]);
        all::<BlendOperation>(&["add", "subtract", "reverse-subtract", "min", "max"]);
        all::<BlendFactor>(&[
            "zero", "one", "src", "one-minus-src", "src-alpha", "one-minus-src-alpha", "dst", "one-minus-dst", "dst-alpha",
            "one-minus-dst-alpha", "src-alpha-saturated", "constant", "one-minus-constant", "src1", "one-minus-src1", "src1-alpha",
            "one-minus-src1-alpha",
        ]);
        all::<LoadOp>(&["load", "clear"]);
        all::<StoreOp>(&["store", "discard"]);
        all::<QueryType>(&["occlusion", "timestamp"]);
        all::<VertexFormat>(&[
            "uint8", "uint8x2", "uint8x4", "sint8", "sint8x2", "sint8x4", "unorm8", "unorm8x2", "unorm8x4", "snorm8", "snorm8x2",
            "snorm8x4", "uint16", "uint16x2", "uint16x4", "sint16", "sint16x2", "sint16x4", "unorm16", "unorm16x2", "unorm16x4",
            "snorm16", "snorm16x2", "snorm16x4", "float16", "float16x2", "float16x4", "float32", "float32x2", "float32x3",
            "float32x4", "uint32", "uint32x2", "uint32x3", "uint32x4", "sint32", "sint32x2", "sint32x3", "sint32x4",
            "unorm10-10-10-2", "unorm8x4-bgra",
        ]);
        all::<TextureFormat>(&[
            "r8unorm", "r8snorm", "r8uint", "r8sint", "r16unorm", "r16snorm", "r16uint", "r16sint", "r16float", "rg8unorm",
            "rg8snorm", "rg8uint", "rg8sint", "r32uint", "r32sint", "r32float", "rg16unorm", "rg16snorm", "rg16uint", "rg16sint",
            "rg16float", "rgba8unorm", "rgba8unorm-srgb", "rgba8snorm", "rgba8uint", "rgba8sint", "bgra8unorm", "bgra8unorm-srgb",
            "rgb9e5ufloat", "rgb10a2uint", "rgb10a2unorm", "rg11b10ufloat", "rg32uint", "rg32sint", "rg32float", "rgba16unorm",
            "rgba16snorm", "rgba16uint", "rgba16sint", "rgba16float", "rgba32uint", "rgba32sint", "rgba32float", "stencil8",
            "depth16unorm", "depth24plus", "depth24plus-stencil8", "depth32float", "depth32float-stencil8", "bc1-rgba-unorm",
            "bc1-rgba-unorm-srgb", "bc2-rgba-unorm", "bc2-rgba-unorm-srgb", "bc3-rgba-unorm", "bc3-rgba-unorm-srgb", "bc4-r-unorm",
            "bc4-r-snorm", "bc5-rg-unorm", "bc5-rg-snorm", "bc6h-rgb-ufloat", "bc6h-rgb-float", "bc7-rgba-unorm",
            "bc7-rgba-unorm-srgb", "etc2-rgb8unorm", "etc2-rgb8unorm-srgb", "etc2-rgb8a1unorm", "etc2-rgb8a1unorm-srgb",
            "etc2-rgba8unorm", "etc2-rgba8unorm-srgb", "eac-r11unorm", "eac-r11snorm", "eac-rg11unorm", "eac-rg11snorm",
            "astc-4x4-unorm", "astc-4x4-unorm-srgb", "astc-5x4-unorm", "astc-5x4-unorm-srgb", "astc-5x5-unorm",
            "astc-5x5-unorm-srgb", "astc-6x5-unorm", "astc-6x5-unorm-srgb", "astc-6x6-unorm", "astc-6x6-unorm-srgb",
            "astc-8x5-unorm", "astc-8x5-unorm-srgb", "astc-8x6-unorm", "astc-8x6-unorm-srgb", "astc-8x8-unorm",
            "astc-8x8-unorm-srgb", "astc-10x5-unorm", "astc-10x5-unorm-srgb", "astc-10x6-unorm", "astc-10x6-unorm-srgb",
            "astc-10x8-unorm", "astc-10x8-unorm-srgb", "astc-10x10-unorm", "astc-10x10-unorm-srgb", "astc-12x10-unorm",
            "astc-12x10-unorm-srgb", "astc-12x12-unorm", "astc-12x12-unorm-srgb",
        ]);
    }

    #[test]
    fn dictionaries_take_sequences_and_defaults() {
        let size: Extent3d = serde_json::from_str("[4,2]").unwrap();
        assert_eq!(size.to_wgpu().unwrap(), wgpu::Extent3d { width: 4, height: 2, depth_or_array_layers: 1 });
        let size: Extent3d = serde_json::from_str(r#"{"width":4,"depthOrArrayLayers":6}"#).unwrap();
        assert_eq!(size.to_wgpu().unwrap(), wgpu::Extent3d { width: 4, height: 1, depth_or_array_layers: 6 });
        let sampler: SamplerDescriptor = serde_json::from_str("{}").unwrap();
        assert_eq!(sampler.lod_max_clamp, 32.0);
        assert_eq!(sampler.max_anisotropy, 1);
        let resource: BindingResource = serde_json::from_str(r#"{"buffer":7,"size":16}"#).unwrap();
        assert!(matches!(resource, BindingResource::Buffer { buffer: 7, offset: 0, size: Some(16) }));
        assert!(serde_json::from_str::<BufferDescriptor>(r#"{"size":-1,"usage":8}"#).is_err());
    }
}
