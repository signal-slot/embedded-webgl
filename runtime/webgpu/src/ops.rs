// The operations of ewgpu_call(), one function each.
//
// The comment of each function says what it takes:
//   numbers   n[0], n[1], ...  Nearly always n[0] is the device, which gets
//             the errors of the call.
//   text      the descriptor, as JSON (desc.rs)
//   spans     byte ranges of the page
// and what it answers.  js/36-webgpu.js is the only caller.

use crate::desc::{self, Id};
use crate::{BufferState, Context, DeviceState, EncoderState, ErrorKind, Failure, Object, Outcome, Reply, adapter, convert, get, parse, pass, pixels};
use std::num::NonZeroU64;
use std::sync::Arc;

macro_rules! ops {
    ($($name:ident),* $(,)?) => {
        /// The operations.  The script learns the numbers from the names (ewgpu_names()).
        #[derive(Clone, Copy)]
        #[repr(u32)]
        pub enum Op { $($name),* }

        impl Op {
            pub const NAMES: &'static [&'static str] = &[$(stringify!($name)),*];
            const ALL: &'static [Op] = &[$(Op::$name),*];
        }
    };
}

ops! {
    RequestAdapter, RequestDevice, DeviceDestroy,
    CreateBuffer, BufferDestroy, BufferMapAsync, BufferRead, BufferUnmap, WriteBuffer,
    CreateTexture, TextureDestroy, CreateTextureView, CreateSampler,
    CreateBindGroupLayout, CreatePipelineLayout, CreateBindGroup,
    CreateShaderModule, ShaderCompilationInfo,
    CreateRenderPipeline, CreateComputePipeline, PipelineGetBindGroupLayout,
    CreateCommandEncoder, CopyBufferToBuffer, CopyBufferToTexture, CopyTextureToBuffer, CopyTextureToTexture,
    ClearBuffer, ResolveQuerySet, EncoderDebug, RenderPass, ComputePass, EncoderFinish,
    CreateRenderBundle, Submit, WriteTexture, CopyExternalImage, OnSubmittedWorkDone,
    CreateQuerySet, QuerySetDestroy,
    Poll, TakeErrors, Release, ReadTexture,
}

/// The arguments of a call.
pub struct Args<'a, 'b> {
    pub n: &'a [f64],
    pub text: &'a str,
    pub spans: &'a mut [&'b mut [u8]],
}

impl Args<'_, '_> {
    /// A number that must be there; a missing one is an error of the script.
    pub fn number(&self, index: usize) -> Result<f64, Failure> {
        self.n.get(index).copied().ok_or_else(|| Failure::Type(format!("WebGPU: argument {index} of a call is missing.")))
    }
    pub fn id(&self, index: usize) -> Result<Id, Failure> {
        Ok(self.number(index)? as Id)
    }
    pub fn u32(&self, index: usize) -> Result<u32, Failure> {
        Ok(self.number(index)? as u32)
    }
    pub fn u64(&self, index: usize) -> Result<u64, Failure> {
        Ok(self.number(index)? as u64)
    }
    pub fn span(&mut self, index: usize) -> Result<&mut [u8], Failure> {
        self.spans.get_mut(index).map(|span| &mut **span).ok_or_else(|| Failure::Type(format!("WebGPU: data {index} of a call is missing.")))
    }
}

pub fn run(context: &mut Context, op: u32, n: &[f64], text: &str, spans: &mut [&mut [u8]]) -> Outcome {
    let Some(&op) = Op::ALL.get(op as usize) else {
        return Err(Failure::Type(format!("WebGPU: unknown operation {op}.")));
    };
    let a = Args { n, text, spans };
    if !crate::writes::keeps_writes(op) {
        context.flush_writes();
    }
    match op {
        Op::RequestAdapter => context.request_adapter(a),
        Op::RequestDevice => context.request_device(a),
        Op::DeviceDestroy => context.device_destroy(a),
        Op::CreateBuffer => context.create_buffer(a),
        Op::BufferDestroy => context.buffer_destroy(a),
        Op::BufferMapAsync => context.buffer_map_async(a),
        Op::BufferRead => context.buffer_read(a),
        Op::BufferUnmap => context.buffer_unmap(a),
        Op::WriteBuffer => context.write_buffer(a),
        Op::CreateTexture => context.create_texture(a),
        Op::TextureDestroy => context.texture_destroy(a),
        Op::CreateTextureView => context.create_texture_view(a),
        Op::CreateSampler => context.create_sampler(a),
        Op::CreateBindGroupLayout => context.create_bind_group_layout(a),
        Op::CreatePipelineLayout => context.create_pipeline_layout(a),
        Op::CreateBindGroup => context.create_bind_group(a),
        Op::CreateShaderModule => context.create_shader_module(a),
        Op::ShaderCompilationInfo => context.shader_compilation_info(a),
        Op::CreateRenderPipeline => context.create_render_pipeline(a),
        Op::CreateComputePipeline => context.create_compute_pipeline(a),
        Op::PipelineGetBindGroupLayout => context.pipeline_get_bind_group_layout(a),
        Op::CreateCommandEncoder => context.create_command_encoder(a),
        Op::CopyBufferToBuffer => context.copy_buffer_to_buffer(a),
        Op::CopyBufferToTexture => context.copy_buffer_to_texture(a),
        Op::CopyTextureToBuffer => context.copy_texture_to_buffer(a),
        Op::CopyTextureToTexture => context.copy_texture_to_texture(a),
        Op::ClearBuffer => context.clear_buffer(a),
        Op::ResolveQuerySet => context.resolve_query_set(a),
        Op::EncoderDebug => context.encoder_debug(a),
        Op::RenderPass => pass::render_pass(context, a),
        Op::ComputePass => pass::compute_pass(context, a),
        Op::EncoderFinish => context.encoder_finish(a),
        Op::CreateRenderBundle => pass::render_bundle(context, a),
        Op::Submit => context.submit(a),
        Op::WriteTexture => context.write_texture(a),
        Op::CopyExternalImage => pixels::copy_external_image(context, a),
        Op::OnSubmittedWorkDone => context.on_submitted_work_done(a),
        Op::CreateQuerySet => context.create_query_set(a),
        Op::QuerySetDestroy => context.query_set_destroy(a),
        Op::Poll => context.poll(),
        Op::TakeErrors => context.take_errors(),
        Op::Release => context.release(a),
        Op::ReadTexture => pixels::read_texture(context, a),
    }
}

/// Whether `offset` and `size` name bytes inside a buffer of `whole` bytes.
/// wgpu panics on a range outside the buffer, so the ranges of the page are checked first.
pub fn in_buffer(whole: u64, offset: u64, size: u64) -> bool {
    offset <= whole && size <= whole - offset
}

impl Context {
    /// The view an attachment or a binding names: the view itself, or the
    /// default view of a texture, which is made now and kept in `made` for
    /// the time of the call.
    pub(crate) fn view_index(&self, id: Id, made: &mut Vec<(Id, wgpu::TextureView)>) -> Result<(), Failure> {
        match self.objects.get(&id) {
            Some(Object::TextureView(_)) => Ok(()),
            Some(Object::Texture(texture)) => {
                if !made.iter().any(|(known, _)| *known == id) {
                    made.push((id, texture.create_view(&wgpu::TextureViewDescriptor::default())));
                }
                Ok(())
            }
            _ => get!(self, TextureView, id).map(|_| ()),
        }
    }

    /// After view_index(): the view itself.
    pub(crate) fn view<'a>(&'a self, id: Id, made: &'a [(Id, wgpu::TextureView)]) -> &'a wgpu::TextureView {
        match self.objects.get(&id) {
            Some(Object::TextureView(view)) => view,
            _ => &made.iter().find(|(known, _)| *known == id).expect("view_index() made the view").1,
        }
    }

    // ------------------------------------------------- adapter and device

    /// text: GPURequestAdapterOptions.  Answers {id, features, limits, info} as JSON, or nothing: no adapter.
    fn request_adapter(&mut self, a: Args) -> Outcome {
        let options: desc::RequestAdapterOptions = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
        let Some(shared) = adapter::shared() else {
            return Ok(Reply::Nothing);
        };
        // "compatibility" asks for less than "core"; an adapter that does more
        // serves it as well.  Any other level has no adapter, as the standard says.
        if !matches!(options.feature_level.as_deref(), None | Some("core" | "compatibility")) {
            return Ok(Reply::Nothing);
        }
        let gl = if adapter::wants_gl(shared, &options) { self.gl_adapter() } else { None };
        let Some(chosen) = adapter::choose(shared, gl.as_ref(), &options) else {
            return Ok(Reply::Nothing);
        };
        // The adapter of wgpu's OpenGL backend is used with its context current, from here on.
        let _current = self.enter_gl();
        let json = serde_json::json!({
            "features": adapter::feature_names(chosen.features()),
            "limits": adapter::limits_json(&chosen.limits()),
            "info": adapter::info_json(&chosen.get_info()),
            "id": self.last_id + 1,
        });
        self.add(Object::Adapter(chosen));
        Ok(Reply::Text(json.to_string()))
    }

    /// n: adapter.  text: GPUDeviceDescriptor.  Answers {id, features, limits} as JSON.
    fn request_device(&mut self, a: Args) -> Outcome {
        let descriptor: desc::DeviceDescriptor = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
        let chosen = get!(self, Adapter, a.id(0)?)?;
        // A device of an adapter with the core features has them without asking, as the standard says.
        let mut features = chosen.features() & wgpu::Features::CORE_FEATURES_AND_LIMITS;
        for name in &descriptor.required_features {
            match adapter::feature(name) {
                Some(feature) if chosen.features().contains(feature) => features |= feature,
                _ => return Err(Failure::Type(format!("The feature '{name}' is not supported by the adapter."))),
            }
        }
        let limits = adapter::device_limits(&chosen.limits(), &descriptor.required_limits).map_err(Failure::Operation)?;
        let backend = chosen.get_info().backend;
        let (device, queue) = adapter::open_device(chosen, &wgpu::DeviceDescriptor {
            label: descriptor.label.as_deref(),
            required_features: features,
            required_limits: limits,
            // Vulkan memory in blocks of 8 to 64 MB.  wgpu's default asks the
            // driver for blocks of 128 to 256 MB: on a board whose GPU shares
            // the RAM, a small texture then fails when no such block is left.
            memory_hints: wgpu::MemoryHints::MemoryUsage,
            ..Default::default()
        })
        .map_err(Failure::Operation)?;

        let id = self.last_id + 1;
        let errors = self.errors.clone();
        device.on_uncaptured_error(Arc::new(move |error: wgpu::Error| {
            let kind = match &error {
                wgpu::Error::OutOfMemory { .. } => ErrorKind::OutOfMemory,
                wgpu::Error::Validation { .. } => ErrorKind::Validation,
                wgpu::Error::Internal { .. } => ErrorKind::Internal,
            };
            errors.lock().unwrap().push(crate::PendingError { device: id, kind, message: error.to_string() });
        }));
        let events = self.events.clone();
        device.set_device_lost_callback(move |reason, message| {
            let reason = if matches!(reason, wgpu::DeviceLostReason::Destroyed) { "destroyed" } else { "unknown" };
            events.lock().unwrap().push(serde_json::json!({"kind": "lost", "device": id, "reason": reason, "message": message}).to_string());
        });
        let json = serde_json::json!({
            "id": id,
            "features": adapter::feature_names(device.features()),
            "limits": adapter::limits_json(&device.limits()),
            // OpenGL ES has no texture views: a texture has one range of mip
            // levels at a time (checkViews() in 36-webgpu.js).
            "textureViews": backend != wgpu::Backend::Gl,
        });
        self.add(Object::Device(DeviceState { device, queue, backend, readback: None }));
        Ok(Reply::Text(json.to_string()))
    }

    /// n: device.
    fn device_destroy(&mut self, a: Args) -> Outcome {
        get!(self, Device, a.id(0)?)?.device.destroy();
        Ok(Reply::Nothing)
    }

    // ------------------------------------------------------------ buffers

    /// n: device.  text: GPUBufferDescriptor.  Answers the buffer.
    fn create_buffer(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let d: desc::BufferDescriptor = parse(a.text)?;
        let device = &get!(self, Device, device_id)?.device;
        let usage = convert::buffer_usages(d.usage).unwrap_or_else(|| {
            self.validation(device_id, "The usage of the buffer has unknown bits.");
            wgpu::BufferUsages::empty()
        });
        // See BufferState::filled_late.  A descriptor that wgpu refuses for
        // its mapping (the size) or that this would make valid (no usage)
        // goes to wgpu as it is, which refuses it before it takes memory.
        let filled_late = d.mapped_at_creation && !usage.contains(wgpu::BufferUsages::MAP_WRITE) && !usage.is_empty() && d.size.is_multiple_of(4);
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: d.label.as_deref(),
            size: d.size,
            usage: if filled_late { usage | wgpu::BufferUsages::COPY_DST } else { usage },
            mapped_at_creation: d.mapped_at_creation && !filled_late,
        });
        // A buffer that failed has no memory behind it.
        let shadow = usage.contains(wgpu::BufferUsages::MAP_WRITE) && d.size <= device.limits().max_buffer_size;
        let shadow = shadow.then(|| vec![0; d.size as usize]);
        let state = BufferState { buffer, size: d.size, usage, filled_late, shadow, map_serial: 0, mapped: d.mapped_at_creation, destroyed: false };
        self.made(Object::Buffer(state))
    }

    /// Whether the page may write the buffer with `what`, by the rules that
    /// wgpu cannot check for a buffer that is filled late: it has COPY_DST
    /// that the page did not ask for, and wgpu does not know that it is
    /// mapped.  Reports what is wrong.  A command buffer that uses the
    /// buffer while it is mapped is not refused.
    pub(crate) fn may_write(&self, device_id: Id, id: Id, what: &str) -> bool {
        let Some(Object::Buffer(state)) = self.objects.get(&id) else {
            return true; // the operation says what is wrong
        };
        if !state.filled_late {
            return true;
        }
        if !state.usage.contains(wgpu::BufferUsages::COPY_DST) {
            self.validation(device_id, format!("{what}: the buffer has no COPY_DST usage."));
            return false;
        }
        true
    }

    /// n: device, buffer.
    fn buffer_destroy(&mut self, a: Args) -> Outcome {
        let id = a.id(1)?;
        get!(self, Buffer, id)?.buffer.destroy();
        if let Some(Object::Buffer(state)) = self.objects.get_mut(&id) {
            state.shadow = None;
            state.destroyed = true;
        }
        Ok(Reply::Nothing)
    }

    /// n: device, buffer, mode (1 read, 2 write), offset, size.
    /// Answers the number of this mapping.  The event {kind: "map", buffer,
    /// serial, ok} follows from a later Poll.
    fn buffer_map_async(&mut self, a: Args) -> Outcome {
        let (device_id, id, mode, offset, size) = (a.id(0)?, a.id(1)?, a.u32(2)?, a.u64(3)?, a.u64(4)?);
        let Some(Object::Buffer(state)) = self.objects.get_mut(&id) else {
            return get!(self, Buffer, id).map(|_| Reply::Nothing);
        };
        state.map_serial += 1;
        // Also when the mapping fails: wgpu then says what is wrong with a write.
        state.mapped = true;
        let serial = state.map_serial;
        let report = move |ok: bool| serde_json::json!({"kind": "map", "buffer": id, "serial": serial, "ok": ok}).to_string();
        // The rules of the standard that wgpu would answer with a panic.
        let aligned = offset % 8 == 0 && size % 4 == 0;
        if !aligned || !in_buffer(state.size, offset, size) || !matches!(mode, 1 | 2) {
            let message = format!("mapAsync: the range (offset {offset}, size {size}) or the mode ({mode}) is not valid for a buffer of {} bytes.", state.size);
            self.validation(device_id, message);
            self.event(report(false));
            return Ok(Reply::Number(f64::from(serial)));
        }
        let events = self.events.clone();
        let mode = if mode == 1 { wgpu::MapMode::Read } else { wgpu::MapMode::Write };
        let Some(Object::Buffer(state)) = self.objects.get(&id) else { unreachable!() };
        state.buffer.map_async(mode, offset..offset + size, move |result| {
            events.lock().unwrap().push(report(result.is_ok()));
        });
        Ok(Reply::Number(f64::from(serial)))
    }

    /// n: device, buffer, offset, source (0 the mapped range, 1 the copy of
    /// a MAP_WRITE buffer).  spans[0] is filled with the bytes from `offset` on.
    fn buffer_read(&mut self, mut a: Args) -> Outcome {
        let (id, offset, source) = (a.id(1)?, a.u64(2)?, a.u32(3)?);
        let state = get!(self, Buffer, id)?;
        let out = a.span(0)?;
        if out.is_empty() || !in_buffer(state.size, offset, out.len() as u64) {
            return Ok(Reply::Nothing);
        }
        if source == 1 {
            if let Some(shadow) = &state.shadow {
                out.copy_from_slice(&shadow[offset as usize..offset as usize + out.len()]);
            }
            return Ok(Reply::Nothing);
        }
        match state.buffer.get_mapped_range(offset..offset + out.len() as u64) {
            Ok(view) => out.copy_from_slice(&view),
            Err(error) => return Err(Failure::Operation(error.to_string())),
        }
        Ok(Reply::Nothing)
    }

    /// n: device, buffer, then the offset of each span.  The spans are what
    /// the page wrote into the ranges of a write mapping; they go into the
    /// buffer, and the buffer is unmapped.
    fn buffer_unmap(&mut self, a: Args) -> Outcome {
        let (device_id, id) = (a.id(0)?, a.id(1)?);
        let Some(Object::Buffer(state)) = self.objects.get_mut(&id) else {
            return get!(self, Buffer, id).map(|_| Reply::Nothing);
        };
        if state.filled_late {
            // The first unmap() of the buffer, or one that changes nothing.
            if !std::mem::replace(&mut state.mapped, false) || state.destroyed {
                return Ok(Reply::Nothing);
            }
            let (buffer, size) = (state.buffer.clone(), state.size);
            // The page's ranges, which may overlap; each begins at a multiple of 8 and is a multiple of 4 long.
            let spans = a.spans.iter().enumerate().map(|(index, span)| (a.n.get(2 + index).copied().unwrap_or(0.0) as u64, &**span));
            let spans: Vec<(u64, &[u8])> = spans.filter(|(offset, span)| !span.is_empty() && span.len().is_multiple_of(4) && offset.is_multiple_of(4) && in_buffer(size, *offset, span.len() as u64)).collect();
            let total: usize = spans.iter().map(|(_, span)| span.len()).sum();
            if total == 0 {
                return Ok(Reply::Nothing);
            }
            let device = get!(self, Device, device_id)?;
            let staging = self.staging(device_id, &device.device, total as u64, |staging| {
                let mut at = 0;
                for (_, span) in &spans {
                    staging.slice(at..at + span.len()).copy_from_slice(span);
                    at += span.len();
                }
            });
            let Some(staging) = staging else {
                // No memory for the data: the call is made again, with the buffer as it was.
                self.took_back = true;
                if let Some(Object::Buffer(state)) = self.objects.get_mut(&id) {
                    state.mapped = true;
                }
                return Ok(Reply::Nothing);
            };
            let mut encoder = device.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: a buffer mapped at creation") });
            let mut at = 0;
            for (offset, span) in &spans {
                encoder.copy_buffer_to_buffer(&staging, at, &buffer, *offset, span.len() as u64);
                at += span.len() as u64;
            }
            device.queue.submit([encoder.finish()]);
            return Ok(Reply::Nothing);
        }
        let mut failed = None;
        for (index, span) in a.spans.iter().enumerate() {
            let offset = a.n.get(2 + index).copied().unwrap_or(0.0) as u64;
            if span.is_empty() || !in_buffer(state.size, offset, span.len() as u64) {
                continue;
            }
            match state.buffer.get_mapped_range_mut(offset..offset + span.len() as u64) {
                Ok(mut view) => view.copy_from_slice(span),
                Err(error) => failed = Some(error.to_string()),
            }
            if let Some(shadow) = &mut state.shadow {
                shadow[offset as usize..offset as usize + span.len()].copy_from_slice(span);
            }
        }
        state.buffer.unmap();
        state.mapped = false;
        if let Some(message) = failed {
            self.error(device_id, ErrorKind::Internal, format!("unmap: the data of a mapped range could not be written: {message}"));
        }
        Ok(Reply::Nothing)
    }

    /// n: device, buffer, offset in the buffer.  spans[0]: the bytes.
    fn write_buffer(&mut self, mut a: Args) -> Outcome {
        let (device_id, id, offset) = (a.id(0)?, a.id(1)?, a.u64(2)?);
        self.write(device_id, id, offset, a.span(0)?)?;
        Ok(Reply::Nothing)
    }

    // ----------------------------------------------------------- textures

    /// n: device.  text: GPUTextureDescriptor.  Answers the texture.
    fn create_texture(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let d: desc::TextureDescriptor = parse(a.text)?;
        let size = d.size.to_wgpu().map_err(Failure::Type)?;
        let state = get!(self, Device, device_id)?;
        let (device, backend) = (&state.device, state.backend);
        let usage = convert::texture_usages(d.usage).unwrap_or_else(|| {
            self.validation(device_id, "The usage of the texture has unknown bits.");
            wgpu::TextureUsages::empty()
        });
        let descriptor = wgpu::TextureDescriptor {
            label: d.label.as_deref(),
            size,
            mip_level_count: d.mip_level_count,
            sample_count: d.sample_count,
            dimension: convert::texture_dimension(d.dimension),
            format: d.format,
            usage,
            view_formats: &d.view_formats,
            texture_binding_view_dimension: d.texture_binding_view_dimension.map(desc::TextureViewDimension::to_wgpu),
        };
        // OpenGL ES needs another storage for bgra8unorm than wgpu makes (bgra.rs).
        let special = if backend == wgpu::Backend::Gl { crate::bgra::create(device, &descriptor) } else { None };
        let texture = special.unwrap_or_else(|| device.create_texture(&descriptor));
        self.made(Object::Texture(texture))
    }

    /// n: device, texture.
    fn texture_destroy(&mut self, a: Args) -> Outcome {
        get!(self, Texture, a.id(1)?)?.destroy();
        Ok(Reply::Nothing)
    }

    /// n: device, texture.  text: GPUTextureViewDescriptor, or empty.  Answers the view.
    fn create_texture_view(&mut self, a: Args) -> Outcome {
        let d: desc::TextureViewDescriptor = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
        let texture = get!(self, Texture, a.id(1)?)?;
        let view = texture.create_view(&convert::texture_view(&d).map_err(Failure::Type)?);
        self.made(Object::TextureView(view))
    }

    /// n: device.  text: GPUSamplerDescriptor, or empty.  Answers the sampler.
    fn create_sampler(&mut self, a: Args) -> Outcome {
        let d: desc::SamplerDescriptor = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
        let sampler = get!(self, Device, a.id(0)?)?.device.create_sampler(&convert::sampler(&d));
        self.made(Object::Sampler(sampler))
    }

    // -------------------------------------------------------- bind groups

    /// n: device.  text: GPUBindGroupLayoutDescriptor.  Answers the layout.
    fn create_bind_group_layout(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let d: desc::BindGroupLayoutDescriptor = parse(a.text)?;
        let device = &get!(self, Device, device_id)?.device;
        let mut entries = Vec::with_capacity(d.entries.len());
        for entry in &d.entries {
            match convert::bind_group_layout_entry(entry) {
                Ok(entry) => entries.push(entry),
                // The layout is made without the entry: using it fails then, as an invalid layout does.
                Err(message) => self.validation(device_id, message),
            }
        }
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: d.label.as_deref(), entries: &entries });
        self.made(Object::BindGroupLayout(layout))
    }

    /// n: device.  text: GPUPipelineLayoutDescriptor.  Answers the layout.
    fn create_pipeline_layout(&mut self, a: Args) -> Outcome {
        let d: desc::PipelineLayoutDescriptor = parse(a.text)?;
        let device = &get!(self, Device, a.id(0)?)?.device;
        let mut layouts = Vec::with_capacity(d.bind_group_layouts.len());
        for id in &d.bind_group_layouts {
            layouts.push(match id {
                Some(id) => Some(get!(self, BindGroupLayout, *id)?),
                None => None,
            });
        }
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: d.label.as_deref(),
            bind_group_layouts: &layouts,
            immediate_size: 0,
        });
        self.made(Object::PipelineLayout(layout))
    }

    /// n: device.  text: GPUBindGroupDescriptor.  Answers the bind group.
    fn create_bind_group(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let d: desc::BindGroupDescriptor = parse(a.text)?;
        let device = &get!(self, Device, device_id)?.device;
        let layout = get!(self, BindGroupLayout, d.layout)?;
        // A texture stands for its default view.
        let mut views = Vec::new();
        for entry in &d.entries {
            if let desc::BindingResource::Object(id) = entry.resource {
                if matches!(self.objects.get(&id), Some(Object::Texture(_))) {
                    self.view_index(id, &mut views)?;
                }
            }
        }
        let mut entries = Vec::with_capacity(d.entries.len());
        for entry in &d.entries {
            let resource = match entry.resource {
                desc::BindingResource::Object(id) => match self.objects.get(&id) {
                    Some(Object::Sampler(sampler)) => wgpu::BindingResource::Sampler(sampler),
                    Some(Object::TextureView(_) | Object::Texture(_)) => wgpu::BindingResource::TextureView(self.view(id, &views)),
                    _ => return Err(Failure::Type(format!("The resource of binding {} is not a sampler, a texture view, a texture or a buffer binding.", entry.binding))),
                },
                desc::BindingResource::Buffer { buffer, offset, size } => {
                    let state = get!(self, Buffer, buffer)?;
                    if size == Some(0) || !in_buffer(state.size, offset, size.unwrap_or(0)) {
                        self.validation(device_id, format!("Binding {}: offset {offset} and size {size:?} are not a range of a buffer of {} bytes.", entry.binding, state.size));
                        continue;
                    }
                    wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &state.buffer, offset, size: size.and_then(NonZeroU64::new) })
                }
            };
            entries.push(wgpu::BindGroupEntry { binding: entry.binding, resource });
        }
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor { label: d.label.as_deref(), layout, entries: &entries });
        self.made(Object::BindGroup(group))
    }

    // ---------------------------------------------------------- pipelines

    /// n: device.  text: GPUShaderModuleDescriptor.  Answers the module.
    fn create_shader_module(&mut self, a: Args) -> Outcome {
        let d: desc::ShaderModuleDescriptor = parse(a.text)?;
        let device = &get!(self, Device, a.id(0)?)?.device;
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: d.label.as_deref(),
            source: wgpu::ShaderSource::Wgsl(d.code.as_str().into()),
        });
        self.made(Object::ShaderModule(module))
    }

    /// n: device, module.  text: the code of the module, as it is, not JSON.
    /// Answers GPUCompilationInfo.messages as JSON.
    fn shader_compilation_info(&mut self, a: Args) -> Outcome {
        let module = get!(self, ShaderModule, a.id(1)?)?;
        let code = a.text;
        // wgpu counts bytes of UTF-8; WebGPU counts units of UTF-16.
        let units = |from: u32, to: u32| code.get(from as usize..to as usize).map_or(0, |part| part.encode_utf16().count());
        let info = adapter::block_on(module.get_compilation_info());
        let messages: Vec<_> = info
            .messages
            .iter()
            .map(|message| {
                let kind = match message.message_type {
                    wgpu::CompilationMessageType::Error => "error",
                    wgpu::CompilationMessageType::Warning => "warning",
                    wgpu::CompilationMessageType::Info => "info",
                };
                // Without a place every number is 0, as the standard says.
                let (mut line, mut position, mut offset, mut length) = (0, 0, 0, 0);
                if let Some(at) = message.location {
                    let line_start = at.offset.saturating_sub(at.line_position.saturating_sub(1));
                    line = at.line_number;
                    position = units(line_start, at.offset) + 1;
                    offset = units(0, at.offset);
                    length = units(at.offset, at.offset.saturating_add(at.length));
                }
                serde_json::json!({"message": message.message, "type": kind, "lineNum": line, "linePos": position, "offset": offset, "length": length})
            })
            .collect();
        Ok(Reply::Text(serde_json::Value::Array(messages).to_string()))
    }

    /// The layout of a pipeline descriptor: None for "auto".
    fn pipeline_layout(&self, layout: &desc::PipelineLayout) -> Result<Option<&wgpu::PipelineLayout>, Failure> {
        match layout {
            desc::PipelineLayout::Object(id) => Ok(Some(get!(self, PipelineLayout, *id)?)),
            desc::PipelineLayout::Auto(name) if name == "auto" => Ok(None),
            desc::PipelineLayout::Auto(name) => Err(Failure::Type(format!("The layout of a pipeline is 'auto' or a GPUPipelineLayout, not '{name}'."))),
        }
    }

    /// n: device.  text: GPURenderPipelineDescriptor.  Answers the pipeline.
    fn create_render_pipeline(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let d: desc::RenderPipelineDescriptor = parse(a.text)?;
        let device = &get!(self, Device, device_id)?.device;
        let layout = self.pipeline_layout(&d.layout)?;

        let attributes: Vec<Option<Vec<wgpu::VertexAttribute>>> = d.vertex.buffers.iter().map(|b| b.as_ref().map(convert::vertex_attributes)).collect();
        let buffers: Vec<Option<wgpu::VertexBufferLayout>> = d
            .vertex
            .buffers
            .iter()
            .zip(&attributes)
            .map(|(buffer, attributes)| {
                buffer.as_ref().map(|buffer| wgpu::VertexBufferLayout {
                    array_stride: buffer.array_stride,
                    step_mode: buffer.step_mode.unwrap_or(wgpu::VertexStepMode::Vertex),
                    attributes: attributes.as_deref().unwrap_or(&[]),
                })
            })
            .collect();
        let vertex_constants = convert::constants(&d.vertex.constants);
        let vertex = wgpu::VertexState {
            module: get!(self, ShaderModule, d.vertex.module)?,
            entry_point: d.vertex.entry_point.as_deref(),
            compilation_options: wgpu::PipelineCompilationOptions { constants: &vertex_constants, ..Default::default() },
            buffers: &buffers,
        };

        let mut targets = Vec::new();
        let fragment_constants = d.fragment.as_ref().map(|f| convert::constants(&f.constants)).unwrap_or_default();
        let fragment = match &d.fragment {
            Some(fragment) => {
                for target in &fragment.targets {
                    targets.push(match target {
                        Some(target) => Some(convert::color_target(target).unwrap_or_else(|message| {
                            self.validation(device_id, message);
                            wgpu::ColorTargetState { format: target.format, blend: None, write_mask: wgpu::ColorWrites::ALL }
                        })),
                        None => None,
                    });
                }
                Some(wgpu::FragmentState {
                    module: get!(self, ShaderModule, fragment.module)?,
                    entry_point: fragment.entry_point.as_deref(),
                    compilation_options: wgpu::PipelineCompilationOptions { constants: &fragment_constants, ..Default::default() },
                    targets: &targets,
                })
            }
            None => None,
        };

        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: d.label.as_deref(),
            layout,
            vertex,
            primitive: convert::primitive(&d.primitive),
            depth_stencil: d.depth_stencil.as_ref().map(convert::depth_stencil),
            multisample: convert::multisample(&d.multisample),
            fragment,
            multiview_mask: None,
            cache: None,
        });
        self.made(Object::RenderPipeline(pipeline))
    }

    /// n: device.  text: GPUComputePipelineDescriptor.  Answers the pipeline.
    fn create_compute_pipeline(&mut self, a: Args) -> Outcome {
        let d: desc::ComputePipelineDescriptor = parse(a.text)?;
        let device = &get!(self, Device, a.id(0)?)?.device;
        let constants = convert::constants(&d.compute.constants);
        let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: d.label.as_deref(),
            layout: self.pipeline_layout(&d.layout)?,
            module: get!(self, ShaderModule, d.compute.module)?,
            entry_point: d.compute.entry_point.as_deref(),
            compilation_options: wgpu::PipelineCompilationOptions { constants: &constants, ..Default::default() },
            cache: None,
        });
        self.made(Object::ComputePipeline(pipeline))
    }

    /// n: device, pipeline (render or compute), index.  Answers the layout.
    fn pipeline_get_bind_group_layout(&mut self, a: Args) -> Outcome {
        let (id, index) = (a.id(1)?, a.u32(2)?);
        let layout = match self.objects.get(&id) {
            Some(Object::RenderPipeline(pipeline)) => pipeline.get_bind_group_layout(index),
            Some(Object::ComputePipeline(pipeline)) => pipeline.get_bind_group_layout(index),
            _ => return get!(self, RenderPipeline, id).map(|_| Reply::Nothing),
        };
        self.made(Object::BindGroupLayout(layout))
    }

    // ----------------------------------------------------------- commands

    /// n: device.  text: GPUCommandEncoderDescriptor, or empty.  Answers the encoder.
    fn create_command_encoder(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let d: desc::LabelOnly = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
        let device = &get!(self, Device, device_id)?.device;
        let encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: d.label.as_deref() });
        self.made(Object::CommandEncoder(EncoderState { device: device_id, encoder: Some(encoder) }))
    }

    /// Takes the encoder out of its place, so that the other objects can be
    /// read while it records.  put_encoder() brings it back.  None, with a
    /// validation error, for an encoder that finish() ended.
    pub(crate) fn take_encoder(&mut self, device_id: Id, id: Id) -> Result<Option<wgpu::CommandEncoder>, Failure> {
        let Some(Object::CommandEncoder(state)) = self.objects.get_mut(&id) else {
            return get!(self, CommandEncoder, id).map(|_| None);
        };
        let encoder = state.encoder.take();
        if encoder.is_none() {
            self.validation(device_id, "The command encoder is finished: it records no more commands.");
        }
        Ok(encoder)
    }

    pub(crate) fn put_encoder(&mut self, id: Id, encoder: wgpu::CommandEncoder) {
        if let Some(Object::CommandEncoder(state)) = self.objects.get_mut(&id) {
            state.encoder = Some(encoder);
        }
    }

    /// Runs `record` with the encoder `a.n[1]` of the device `a.n[0]`.
    fn with_encoder(&mut self, a: &Args, record: impl FnOnce(&Context, &mut wgpu::CommandEncoder) -> Result<(), Failure>) -> Outcome {
        let (device_id, id) = (a.id(0)?, a.id(1)?);
        let Some(mut encoder) = self.take_encoder(device_id, id)? else {
            return Ok(Reply::Nothing);
        };
        let result = record(self, &mut encoder);
        self.put_encoder(id, encoder);
        result.map(|()| Reply::Nothing)
    }

    fn texel_texture<'a>(&'a self, d: &desc::TexelCopyTextureInfo) -> Result<wgpu::TexelCopyTextureInfo<'a>, Failure> {
        Ok(wgpu::TexelCopyTextureInfo {
            texture: get!(self, Texture, d.texture)?,
            mip_level: d.mip_level,
            origin: d.origin.to_wgpu().map_err(Failure::Type)?,
            aspect: d.aspect.unwrap_or(wgpu::TextureAspect::All),
        })
    }

    fn texel_buffer<'a>(&'a self, d: &desc::TexelCopyBufferInfo) -> Result<wgpu::TexelCopyBufferInfo<'a>, Failure> {
        Ok(wgpu::TexelCopyBufferInfo {
            buffer: &get!(self, Buffer, d.buffer)?.buffer,
            layout: convert::texel_copy_layout(d.offset, d.bytes_per_row, d.rows_per_image),
        })
    }

    /// n: device, encoder, source, source offset, destination, destination offset, size.
    fn copy_buffer_to_buffer(&mut self, a: Args) -> Outcome {
        let (source, source_offset, destination, destination_offset, size) = (a.id(2)?, a.u64(3)?, a.id(4)?, a.u64(5)?, a.u64(6)?);
        let device_id = a.id(0)?;
        self.with_encoder(&a, |context, encoder| {
            if !context.may_write(device_id, destination, "copyBufferToBuffer") {
                return Ok(());
            }
            let source = &get!(context, Buffer, source)?.buffer;
            let destination = &get!(context, Buffer, destination)?.buffer;
            encoder.copy_buffer_to_buffer(source, source_offset, destination, destination_offset, Some(size));
            Ok(())
        })
    }

    /// n: device, encoder.  text: {source, destination, copySize}.
    fn copy_buffer_to_texture(&mut self, a: Args) -> Outcome {
        let d: desc::CopyBufferToTexture = parse(a.text)?;
        let size = d.copy_size.to_wgpu().map_err(Failure::Type)?;
        self.with_encoder(&a, |context, encoder| {
            encoder.copy_buffer_to_texture(context.texel_buffer(&d.source)?, context.texel_texture(&d.destination)?, size);
            Ok(())
        })
    }

    /// n: device, encoder.  text: {source, destination, copySize}.
    fn copy_texture_to_buffer(&mut self, a: Args) -> Outcome {
        let d: desc::CopyTextureToBuffer = parse(a.text)?;
        let size = d.copy_size.to_wgpu().map_err(Failure::Type)?;
        let device_id = a.id(0)?;
        self.with_encoder(&a, |context, encoder| {
            if !context.may_write(device_id, d.destination.buffer, "copyTextureToBuffer") {
                return Ok(());
            }
            encoder.copy_texture_to_buffer(context.texel_texture(&d.source)?, context.texel_buffer(&d.destination)?, size);
            Ok(())
        })
    }

    /// n: device, encoder.  text: {source, destination, copySize}.
    fn copy_texture_to_texture(&mut self, a: Args) -> Outcome {
        let d: desc::CopyTextureToTexture = parse(a.text)?;
        let size = d.copy_size.to_wgpu().map_err(Failure::Type)?;
        self.with_encoder(&a, |context, encoder| {
            encoder.copy_texture_to_texture(context.texel_texture(&d.source)?, context.texel_texture(&d.destination)?, size);
            Ok(())
        })
    }

    /// n: device, encoder, buffer, offset, size (-1: to the end of the buffer).
    fn clear_buffer(&mut self, a: Args) -> Outcome {
        let (buffer, offset, size) = (a.id(2)?, a.u64(3)?, a.number(4)?);
        let device_id = a.id(0)?;
        self.with_encoder(&a, |context, encoder| {
            if !context.may_write(device_id, buffer, "clearBuffer") {
                return Ok(());
            }
            let buffer = &get!(context, Buffer, buffer)?.buffer;
            encoder.clear_buffer(buffer, offset, if size < 0.0 { None } else { Some(size as u64) });
            Ok(())
        })
    }

    /// n: device, encoder, query set, first query, query count, destination, destination offset.
    fn resolve_query_set(&mut self, a: Args) -> Outcome {
        let (set, first, count, destination, offset) = (a.id(2)?, a.u32(3)?, a.u32(4)?, a.id(5)?, a.u64(6)?);
        let device_id = a.id(0)?;
        self.with_encoder(&a, |context, encoder| {
            let set = get!(context, QuerySet, set)?;
            let destination = &get!(context, Buffer, destination)?.buffer;
            match first.checked_add(count) {
                Some(end) => encoder.resolve_query_set(set, first..end, destination, offset),
                None => context.validation(device_id, "resolveQuerySet: firstQuery + queryCount is too large."),
            }
            Ok(())
        })
    }

    /// n: device, encoder, kind (0 pushDebugGroup, 1 popDebugGroup, 2 insertDebugMarker).  text: the label, as it is.
    fn encoder_debug(&mut self, a: Args) -> Outcome {
        let kind = a.u32(2)?;
        let label = a.text;
        self.with_encoder(&a, |_, encoder| {
            match kind {
                0 => encoder.push_debug_group(label),
                1 => encoder.pop_debug_group(),
                _ => encoder.insert_debug_marker(label),
            }
            Ok(())
        })
    }

    /// n: device, encoder.  text: GPUCommandBufferDescriptor, or empty.  Answers the command buffer.
    fn encoder_finish(&mut self, a: Args) -> Outcome {
        let (device_id, id) = (a.id(0)?, a.id(1)?);
        // wgpu gives a command buffer the label of its encoder.
        let _: desc::LabelOnly = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
        let buffer = self.take_encoder(device_id, id)?.map(wgpu::CommandEncoder::finish);
        self.made(Object::CommandBuffer(buffer))
    }

    /// n: device, then the command buffers.
    fn submit(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let mut buffers = Vec::with_capacity(a.n.len().saturating_sub(1));
        for index in 1..a.n.len() {
            let id = a.id(index)?;
            let Some(Object::CommandBuffer(buffer)) = self.objects.get_mut(&id) else {
                return get!(self, CommandBuffer, id).map(|_| Reply::Nothing);
            };
            match buffer.take() {
                Some(buffer) => buffers.push(buffer),
                None => {
                    self.validation(device_id, "submit: a command buffer is not valid, or was submitted before.");
                    return Ok(Reply::Nothing);
                }
            }
        }
        let state = get!(self, Device, device_id)?;
        state.queue.submit(buffers);
        // A measurement: what the GPU takes for the passes of this submission.
        if self.stats.as_ref().is_some_and(crate::stats::Stats::waits_for_gpu) {
            let began = std::time::Instant::now();
            let _ = state.device.poll(wgpu::PollType::wait_indefinitely());
            let took = began.elapsed();
            if let Some(stats) = &mut self.stats {
                stats.submission_finished(took);
            }
        }
        Ok(Reply::Nothing)
    }

    /// n: device.  text: {destination, dataLayout, size}.  spans[0]: the data, from dataLayout.offset 0 on.
    fn write_texture(&mut self, mut a: Args) -> Outcome {
        let d: desc::WriteTexture = parse(a.text)?;
        let size = d.size.to_wgpu().map_err(Failure::Type)?;
        let device_id = a.id(0)?;
        let layout = convert::texel_copy_layout(d.data_layout.offset, d.data_layout.bytes_per_row, d.data_layout.rows_per_image);
        let (destination, data) = (self.texel_texture(&d.destination)?, a.span(0)?);
        match crate::staging::rows(&destination, &layout, size, data.len()) {
            // Through a buffer of this layer, which may fail without the loss of the device (staging.rs).
            Some(rows) => self.took_back = !self.write_texture_rows(device_id, destination, data, &rows, size)?,
            None => get!(self, Device, device_id)?.queue.write_texture(destination, data, layout, size),
        }
        Ok(Reply::Nothing)
    }

    /// n: device.  Answers a number; the event {kind: "done", device, serial} follows from a later Poll.
    fn on_submitted_work_done(&mut self, a: Args) -> Outcome {
        let device_id = a.id(0)?;
        let queue = &get!(self, Device, device_id)?.queue;
        self.last_id += 1; // a number of its own, though no object
        let serial = self.last_id;
        let events = self.events.clone();
        queue.on_submitted_work_done(move || {
            events.lock().unwrap().push(serde_json::json!({"kind": "done", "device": device_id, "serial": serial}).to_string());
        });
        Ok(Reply::Number(f64::from(serial)))
    }

    // ------------------------------------------------------------ queries

    /// n: device.  text: GPUQuerySetDescriptor.  Answers the query set.
    fn create_query_set(&mut self, a: Args) -> Outcome {
        let d: desc::QuerySetDescriptor = parse(a.text)?;
        let device = &get!(self, Device, a.id(0)?)?.device;
        let set = device.create_query_set(&wgpu::QuerySetDescriptor {
            label: d.label.as_deref(),
            ty: match d.ty {
                desc::QueryType::Occlusion => wgpu::QueryType::Occlusion,
                desc::QueryType::Timestamp => wgpu::QueryType::Timestamp,
            },
            count: d.count,
        });
        self.made(Object::QuerySet(set))
    }

    /// n: device, query set.
    fn query_set_destroy(&mut self, a: Args) -> Outcome {
        get!(self, QuerySet, a.id(1)?)?.destroy();
        Ok(Reply::Nothing)
    }

    // ---------------------------------------------------------- the rest

    /// Lets every device look at what the GPU finished, which runs wgpu's
    /// callbacks, and answers what they reported: a JSON array of events, or nothing.
    fn poll(&mut self) -> Outcome {
        for object in self.objects.values() {
            if let Object::Device(state) = object {
                // An error here is a lost device, which its own callback reports.
                let _ = state.device.poll(wgpu::PollType::Poll);
            }
        }
        let events = std::mem::take(&mut *self.events.lock().unwrap());
        if events.is_empty() { Ok(Reply::Nothing) } else { Ok(Reply::Text(format!("[{}]", events.join(",")))) }
    }

    /// Answers the errors since the last call of this, as JSON: [{device, type, message}].
    fn take_errors(&mut self) -> Outcome {
        let errors = std::mem::take(&mut *self.errors.lock().unwrap());
        let json: Vec<_> = errors
            .iter()
            .map(|error| serde_json::json!({"device": error.device, "type": error.kind.name(), "message": error.message}))
            .collect();
        Ok(Reply::Text(serde_json::Value::Array(json).to_string()))
    }

    /// n: objects that JavaScript no longer has.
    fn release(&mut self, a: Args) -> Outcome {
        for &id in a.n {
            self.objects.remove(&(id as Id));
        }
        Ok(Reply::Nothing)
    }
}
