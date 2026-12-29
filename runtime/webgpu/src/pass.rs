// Render passes, compute passes and render bundles.
//
// The script does not call here for every command of a pass.  It writes the
// commands into a Float64Array: the number of the command (the `Command`
// enum) and then its arguments, all as numbers.  When the pass ends, the
// whole array comes in one call, with the descriptor of the pass, and is
// replayed into a pass of wgpu.  A page draws thousands of times a frame;
// this way the cost of crossing from JavaScript is paid once per pass.
//
// The texts of debug groups and markers are in the descriptor ("$labels");
// a command names one by its index.
//
// wgpu validates the commands as it records them and reports what is wrong
// when the pass ends.  Only what wgpu would answer with a panic (a buffer
// range outside its buffer, a count that overflows) is checked here; such a
// command is reported as a validation error and left out.

use crate::desc::{self, Id};
use crate::ops::{Args, in_buffer};
use crate::{Context, Failure, Object, Outcome, Reply, get, parse};

macro_rules! commands {
    ($($name:ident),* $(,)?) => {
        /// The commands of a pass.  The script learns the numbers from the names (ewgpu_names()).
        #[derive(Clone, Copy)]
        #[repr(u32)]
        pub enum Command { $($name),* }

        impl Command {
            pub const NAMES: &'static [&'static str] = &[$(stringify!($name)),*];
            const ALL: &'static [Command] = &[$(Command::$name),*];
        }
    };
}

// The arguments of each command are listed where it is replayed, below.
commands! {
    SetPipeline, SetBindGroup, SetVertexBuffer, SetIndexBuffer,
    Draw, DrawIndexed, DrawIndirect, DrawIndexedIndirect,
    SetViewport, SetScissorRect, SetBlendConstant, SetStencilReference,
    BeginOcclusionQuery, EndOcclusionQuery, ExecuteBundles,
    PushDebugGroup, PopDebugGroup, InsertDebugMarker,
    DispatchWorkgroups, DispatchWorkgroupsIndirect,
}

/// Reads the recorded numbers one by one.
struct Stream<'a> {
    bytes: &'a [u8],
    labels: &'a [String],
}

impl<'a> Stream<'a> {
    fn new(bytes: &'a [u8], labels: &'a [String]) -> Stream<'a> {
        Stream { bytes, labels }
    }

    fn next(&mut self) -> Result<f64, Failure> {
        let Some((head, rest)) = self.bytes.split_first_chunk::<8>() else {
            return Err(Failure::Type("WebGPU: the commands of a pass end inside a command.".into()));
        };
        self.bytes = rest;
        Ok(f64::from_ne_bytes(*head))
    }

    /// The next command, counted for the statistics of `context`.
    fn command(&mut self, context: &Context) -> Result<Option<Command>, Failure> {
        if self.bytes.is_empty() {
            return Ok(None);
        }
        let number = self.next()?;
        match Command::ALL.get(number as usize) {
            Some(&command) => {
                if let Some(stats) = &context.stats {
                    stats.command(command);
                }
                Ok(Some(command))
            }
            None => Err(Failure::Type(format!("WebGPU: unknown command {number} in a pass."))),
        }
    }

    fn id(&mut self) -> Result<Id, Failure> {
        Ok(self.next()? as Id)
    }
    fn u32(&mut self) -> Result<u32, Failure> {
        Ok(self.next()? as u32)
    }
    fn u64(&mut self) -> Result<u64, Failure> {
        Ok(self.next()? as u64)
    }
    fn f32(&mut self) -> Result<f32, Failure> {
        Ok(self.next()? as f32)
    }
    fn label(&mut self) -> Result<&'a str, Failure> {
        let index = self.next()? as usize;
        self.labels.get(index).map(String::as_str).ok_or_else(|| Failure::Type("WebGPU: a debug label of a pass is missing.".into()))
    }
}

/// What a render pass and a render bundle encoder both record.
trait RenderEncoder {
    fn set_pipeline(&mut self, pipeline: &wgpu::RenderPipeline);
    fn set_bind_group(&mut self, index: u32, group: Option<&wgpu::BindGroup>, offsets: &[u32]);
    fn set_vertex_buffer(&mut self, slot: u32, slice: Option<wgpu::BufferSlice<'_>>);
    fn set_index_buffer(&mut self, slice: wgpu::BufferSlice<'_>, format: wgpu::IndexFormat);
    fn draw(&mut self, vertices: std::ops::Range<u32>, instances: std::ops::Range<u32>);
    fn draw_indexed(&mut self, indices: std::ops::Range<u32>, base_vertex: i32, instances: std::ops::Range<u32>);
    fn draw_indirect(&mut self, buffer: &wgpu::Buffer, offset: u64);
    fn draw_indexed_indirect(&mut self, buffer: &wgpu::Buffer, offset: u64);
    fn push_debug_group(&mut self, label: &str);
    fn pop_debug_group(&mut self);
    fn insert_debug_marker(&mut self, label: &str);
}

macro_rules! render_encoder {
    ($type:ty) => {
        impl RenderEncoder for $type {
            fn set_pipeline(&mut self, pipeline: &wgpu::RenderPipeline) {
                <$type>::set_pipeline(self, pipeline)
            }
            fn set_bind_group(&mut self, index: u32, group: Option<&wgpu::BindGroup>, offsets: &[u32]) {
                <$type>::set_bind_group(self, index, group, offsets)
            }
            fn set_vertex_buffer(&mut self, slot: u32, slice: Option<wgpu::BufferSlice<'_>>) {
                <$type>::set_vertex_buffer(self, slot, slice)
            }
            fn set_index_buffer(&mut self, slice: wgpu::BufferSlice<'_>, format: wgpu::IndexFormat) {
                <$type>::set_index_buffer(self, slice, format)
            }
            fn draw(&mut self, vertices: std::ops::Range<u32>, instances: std::ops::Range<u32>) {
                <$type>::draw(self, vertices, instances)
            }
            fn draw_indexed(&mut self, indices: std::ops::Range<u32>, base_vertex: i32, instances: std::ops::Range<u32>) {
                <$type>::draw_indexed(self, indices, base_vertex, instances)
            }
            fn draw_indirect(&mut self, buffer: &wgpu::Buffer, offset: u64) {
                <$type>::draw_indirect(self, buffer, offset)
            }
            fn draw_indexed_indirect(&mut self, buffer: &wgpu::Buffer, offset: u64) {
                <$type>::draw_indexed_indirect(self, buffer, offset)
            }
            fn push_debug_group(&mut self, label: &str) {
                <$type>::push_debug_group(self, label)
            }
            fn pop_debug_group(&mut self) {
                <$type>::pop_debug_group(self)
            }
            fn insert_debug_marker(&mut self, label: &str) {
                <$type>::insert_debug_marker(self, label)
            }
        }
    };
}
render_encoder!(wgpu::RenderPass<'_>);
render_encoder!(wgpu::RenderBundleEncoder<'_>);

/// first .. first + count, or None when that overflows.
fn range(first: u32, count: u32) -> Option<std::ops::Range<u32>> {
    first.checked_add(count).map(|end| first..end)
}

/// The bytes of a buffer from `offset` on: `size` of them, or all that
/// follow when `size` is negative (the page gave no size).  None, with a
/// validation error, when they are not inside the buffer.
fn slice<'a>(context: &'a Context, device: Id, buffer: Id, offset: u64, size: f64) -> Result<Option<wgpu::BufferSlice<'a>>, Failure> {
    let state = get!(context, Buffer, buffer)?;
    let size = if size < 0.0 { state.size.saturating_sub(offset) } else { size as u64 };
    if !in_buffer(state.size, offset, size) {
        context.validation(device, format!("Offset {offset} and size {size} are not a range of a buffer of {} bytes.", state.size));
        return Ok(None);
    }
    Ok(Some(state.buffer.slice(offset..offset + size)))
}

/// SetBindGroup: index, bind group (0 for null), the count of dynamic offsets, the offsets.
fn bind_group<'a>(context: &'a Context, stream: &mut Stream, offsets: &mut Vec<u32>) -> Result<(u32, Option<&'a wgpu::BindGroup>), Failure> {
    let (index, id, count) = (stream.u32()?, stream.id()?, stream.u32()?);
    offsets.clear();
    for _ in 0..count {
        offsets.push(stream.u32()?);
    }
    let group = if id == 0 { None } else { Some(get!(context, BindGroup, id)?) };
    Ok((index, group))
}

/// Replays one command that render passes and render bundles share.
fn render_command(context: &Context, device: Id, command: Command, stream: &mut Stream, encoder: &mut dyn RenderEncoder, offsets: &mut Vec<u32>) -> Result<(), Failure> {
    match command {
        // pipeline
        Command::SetPipeline => encoder.set_pipeline(get!(context, RenderPipeline, stream.id()?)?),
        Command::SetBindGroup => {
            let (index, group) = bind_group(context, stream, offsets)?;
            encoder.set_bind_group(index, group, offsets);
        }
        // slot, buffer (0 for null), offset, size (-1: to the end)
        Command::SetVertexBuffer => {
            let (slot, buffer, offset, size) = (stream.u32()?, stream.id()?, stream.u64()?, stream.next()?);
            if buffer == 0 {
                encoder.set_vertex_buffer(slot, None);
            } else if let Some(slice) = slice(context, device, buffer, offset, size)? {
                encoder.set_vertex_buffer(slot, Some(slice));
            }
        }
        // buffer, format (0 uint16, 1 uint32), offset, size (-1: to the end)
        Command::SetIndexBuffer => {
            let (buffer, format, offset, size) = (stream.id()?, stream.u32()?, stream.u64()?, stream.next()?);
            let format = if format == 0 { wgpu::IndexFormat::Uint16 } else { wgpu::IndexFormat::Uint32 };
            if let Some(slice) = slice(context, device, buffer, offset, size)? {
                encoder.set_index_buffer(slice, format);
            }
        }
        // vertexCount, instanceCount, firstVertex, firstInstance
        Command::Draw => {
            let (vertices, instances, first_vertex, first_instance) = (stream.u32()?, stream.u32()?, stream.u32()?, stream.u32()?);
            if let Some(stats) = &context.stats {
                stats.draw(vertices, instances);
            }
            match (range(first_vertex, vertices), range(first_instance, instances)) {
                (Some(vertices), Some(instances)) => encoder.draw(vertices, instances),
                _ => context.validation(device, "draw: the vertices or the instances are out of range."),
            }
        }
        // indexCount, instanceCount, firstIndex, baseVertex, firstInstance
        Command::DrawIndexed => {
            let (indices, instances, first_index, base_vertex, first_instance) = (stream.u32()?, stream.u32()?, stream.u32()?, stream.next()? as i32, stream.u32()?);
            if let Some(stats) = &context.stats {
                stats.draw(indices, instances);
            }
            match (range(first_index, indices), range(first_instance, instances)) {
                (Some(indices), Some(instances)) => encoder.draw_indexed(indices, base_vertex, instances),
                _ => context.validation(device, "drawIndexed: the indices or the instances are out of range."),
            }
        }
        // buffer, offset
        Command::DrawIndirect => {
            let (buffer, offset) = (stream.id()?, stream.u64()?);
            encoder.draw_indirect(&get!(context, Buffer, buffer)?.buffer, offset);
        }
        Command::DrawIndexedIndirect => {
            let (buffer, offset) = (stream.id()?, stream.u64()?);
            encoder.draw_indexed_indirect(&get!(context, Buffer, buffer)?.buffer, offset);
        }
        // the index of the label
        Command::PushDebugGroup => encoder.push_debug_group(stream.label()?),
        Command::PopDebugGroup => encoder.pop_debug_group(),
        Command::InsertDebugMarker => encoder.insert_debug_marker(stream.label()?),
        _ => return Err(Failure::Type("WebGPU: a command is in an encoder that does not have it.".into())),
    }
    Ok(())
}

fn timestamp_writes<'a>(context: &'a Context, d: &Option<desc::PassTimestampWrites>) -> Result<Option<wgpu::RenderPassTimestampWrites<'a>>, Failure> {
    let Some(writes) = d else {
        return Ok(None);
    };
    Ok(Some(wgpu::RenderPassTimestampWrites {
        query_set: get!(context, QuerySet, writes.query_set)?,
        beginning_of_pass_write_index: writes.beginning_of_pass_write_index,
        end_of_pass_write_index: writes.end_of_pass_write_index,
    }))
}

/// Op::RenderPass.  n: device, encoder.  text: GPURenderPassDescriptor.  spans[0]: the commands.
pub fn render_pass(context: &mut Context, mut a: Args) -> Outcome {
    let (device, encoder_id) = (a.id(0)?, a.id(1)?);
    let d: desc::RenderPassDescriptor = parse(a.text)?;
    let Some(mut encoder) = context.take_encoder(device, encoder_id)? else {
        return Ok(Reply::Nothing);
    };
    let draws_before = context.stats.as_ref().map(crate::stats::Stats::draws_so_far);
    let result = record_render_pass(context, device, &d, a.span(0)?, &mut encoder);
    if let (Some(stats), Some(draws_before)) = (&context.stats, draws_before) {
        stats.pass(describe_targets(context, &d), draws_before);
    }
    context.put_encoder(encoder_id, encoder);
    result.map(|()| Reply::Nothing)
}

/// What a pass draws into, for the statistics: the size, format and sample
/// count of each attachment, and whether it is loaded.
fn describe_targets(context: &Context, d: &desc::RenderPassDescriptor) -> String {
    let describe = |id: Id, loaded: bool| {
        let texture = match context.objects.get(&id) {
            Some(Object::TextureView(view)) => view.texture().clone(),
            Some(Object::Texture(texture)) => texture.clone(),
            _ => return "?".to_string(),
        };
        let samples = if texture.sample_count() > 1 { format!(" x{}", texture.sample_count()) } else { String::new() };
        format!("{}x{} {:?}{samples}{}", texture.width(), texture.height(), texture.format(), if loaded { " loaded" } else { "" })
    };
    let mut parts = Vec::new();
    for attachment in d.color_attachments.iter().flatten() {
        let mut part = describe(attachment.view, matches!(attachment.load_op, desc::LoadOp::Load));
        if let Some(target) = attachment.resolve_target {
            part += &format!(" resolved into {}", describe(target, false));
        }
        parts.push(part);
    }
    if let Some(attachment) = &d.depth_stencil_attachment {
        parts.push(describe(attachment.view, matches!(attachment.depth_load_op, Some(desc::LoadOp::Load))));
    }
    parts.join(" + ")
}

fn record_render_pass(context: &Context, device: Id, d: &desc::RenderPassDescriptor, commands: &[u8], encoder: &mut wgpu::CommandEncoder) -> Result<(), Failure> {
    // A texture stands for its default view.
    let mut views = Vec::new();
    for attachment in d.color_attachments.iter().flatten() {
        context.view_index(attachment.view, &mut views)?;
        if let Some(target) = attachment.resolve_target {
            context.view_index(target, &mut views)?;
        }
    }
    if let Some(attachment) = &d.depth_stencil_attachment {
        context.view_index(attachment.view, &mut views)?;
    }

    let mut colors = Vec::with_capacity(d.color_attachments.len());
    for attachment in &d.color_attachments {
        let Some(attachment) = attachment else {
            colors.push(None);
            continue;
        };
        let load = match attachment.load_op {
            desc::LoadOp::Load => wgpu::LoadOp::Load,
            desc::LoadOp::Clear => wgpu::LoadOp::Clear(match &attachment.clear_value {
                Some(color) => color.to_wgpu().map_err(Failure::Type)?,
                None => wgpu::Color::TRANSPARENT,
            }),
        };
        colors.push(Some(wgpu::RenderPassColorAttachment {
            view: context.view(attachment.view, &views),
            depth_slice: attachment.depth_slice,
            resolve_target: attachment.resolve_target.map(|target| context.view(target, &views)),
            ops: wgpu::Operations { load, store: attachment.store_op.to_wgpu() },
        }));
    }

    let depth_stencil = match &d.depth_stencil_attachment {
        None => None,
        Some(attachment) => {
            if attachment.depth_load_op.is_some() != attachment.depth_store_op.is_some() || attachment.stencil_load_op.is_some() != attachment.stencil_store_op.is_some() {
                context.validation(device, "A depth-stencil attachment needs a load operation and a store operation together, or neither.");
            }
            if attachment.depth_load_op == Some(desc::LoadOp::Clear) && attachment.depth_clear_value.is_none() {
                context.validation(device, "depthClearValue is required when depthLoadOp is 'clear'.");
            }
            // Without operations an aspect is read-only (or the format lacks it).
            let depth_ops = match (attachment.depth_load_op, attachment.depth_store_op, attachment.depth_read_only) {
                (Some(load), Some(store), false) => Some(wgpu::Operations {
                    load: if load == desc::LoadOp::Clear { wgpu::LoadOp::Clear(attachment.depth_clear_value.unwrap_or(0.0)) } else { wgpu::LoadOp::Load },
                    store: store.to_wgpu(),
                }),
                _ => None,
            };
            let stencil_ops = match (attachment.stencil_load_op, attachment.stencil_store_op, attachment.stencil_read_only) {
                (Some(load), Some(store), false) => Some(wgpu::Operations {
                    load: if load == desc::LoadOp::Clear { wgpu::LoadOp::Clear(attachment.stencil_clear_value) } else { wgpu::LoadOp::Load },
                    store: store.to_wgpu(),
                }),
                _ => None,
            };
            Some(wgpu::RenderPassDepthStencilAttachment { view: context.view(attachment.view, &views), depth_ops, stencil_ops })
        }
    };

    let occlusion_query_set = match d.occlusion_query_set {
        Some(id) => Some(get!(context, QuerySet, id)?),
        None => None,
    };
    let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: d.label.as_deref(),
        color_attachments: &colors,
        depth_stencil_attachment: depth_stencil,
        timestamp_writes: timestamp_writes(context, &d.timestamp_writes)?,
        occlusion_query_set,
        multiview_mask: None,
    });

    let mut stream = Stream::new(commands, &d.labels);
    let mut offsets = Vec::new();
    while let Some(command) = stream.command(context)? {
        match command {
            // x, y, width, height, minDepth, maxDepth
            Command::SetViewport => {
                let (x, y, width, height, min, max) = (stream.f32()?, stream.f32()?, stream.f32()?, stream.f32()?, stream.f32()?, stream.f32()?);
                pass.set_viewport(x, y, width, height, min, max);
            }
            // x, y, width, height
            Command::SetScissorRect => {
                let (x, y, width, height) = (stream.u32()?, stream.u32()?, stream.u32()?, stream.u32()?);
                pass.set_scissor_rect(x, y, width, height);
            }
            // r, g, b, a
            Command::SetBlendConstant => {
                let (r, g, b, a) = (stream.next()?, stream.next()?, stream.next()?, stream.next()?);
                pass.set_blend_constant(wgpu::Color { r, g, b, a });
            }
            Command::SetStencilReference => pass.set_stencil_reference(stream.u32()?),
            // the index of the query
            Command::BeginOcclusionQuery => pass.begin_occlusion_query(stream.u32()?),
            Command::EndOcclusionQuery => pass.end_occlusion_query(),
            // the count, then the bundles
            Command::ExecuteBundles => {
                let count = stream.u32()?;
                let mut bundles = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    bundles.push(get!(context, RenderBundle, stream.id()?)?);
                }
                pass.execute_bundles(bundles);
            }
            other => render_command(context, device, other, &mut stream, &mut pass, &mut offsets)?,
        }
    }
    Ok(())
}

/// Op::ComputePass.  n: device, encoder.  text: GPUComputePassDescriptor.  spans[0]: the commands.
pub fn compute_pass(context: &mut Context, mut a: Args) -> Outcome {
    let (device, encoder_id) = (a.id(0)?, a.id(1)?);
    let d: desc::ComputePassDescriptor = if a.text.is_empty() { Default::default() } else { parse(a.text)? };
    let Some(mut encoder) = context.take_encoder(device, encoder_id)? else {
        return Ok(Reply::Nothing);
    };
    let result = record_compute_pass(context, &d, a.span(0)?, &mut encoder);
    context.put_encoder(encoder_id, encoder);
    result.map(|()| Reply::Nothing)
}

fn record_compute_pass(context: &Context, d: &desc::ComputePassDescriptor, commands: &[u8], encoder: &mut wgpu::CommandEncoder) -> Result<(), Failure> {
    let timestamp_writes = timestamp_writes(context, &d.timestamp_writes)?.map(|writes| wgpu::ComputePassTimestampWrites {
        query_set: writes.query_set,
        beginning_of_pass_write_index: writes.beginning_of_pass_write_index,
        end_of_pass_write_index: writes.end_of_pass_write_index,
    });
    let mut pass = encoder.begin_compute_pass(&wgpu::ComputePassDescriptor { label: d.label.as_deref(), timestamp_writes });
    let mut stream = Stream::new(commands, &d.labels);
    let mut offsets = Vec::new();
    while let Some(command) = stream.command(context)? {
        match command {
            Command::SetPipeline => pass.set_pipeline(get!(context, ComputePipeline, stream.id()?)?),
            Command::SetBindGroup => {
                let (index, group) = bind_group(context, &mut stream, &mut offsets)?;
                pass.set_bind_group(index, group, &offsets);
            }
            // x, y, z
            Command::DispatchWorkgroups => {
                let (x, y, z) = (stream.u32()?, stream.u32()?, stream.u32()?);
                pass.dispatch_workgroups(x, y, z);
            }
            // buffer, offset
            Command::DispatchWorkgroupsIndirect => {
                let (buffer, offset) = (stream.id()?, stream.u64()?);
                pass.dispatch_workgroups_indirect(&get!(context, Buffer, buffer)?.buffer, offset);
            }
            Command::PushDebugGroup => pass.push_debug_group(stream.label()?),
            Command::PopDebugGroup => pass.pop_debug_group(),
            Command::InsertDebugMarker => pass.insert_debug_marker(stream.label()?),
            _ => return Err(Failure::Type("WebGPU: a command is in an encoder that does not have it.".into())),
        }
    }
    Ok(())
}

/// Op::CreateRenderBundle.  n: device.  text: GPURenderBundleEncoderDescriptor,
/// with the descriptor of finish() as "$bundle".  spans[0]: the commands.
/// Answers the bundle.
pub fn render_bundle(context: &mut Context, mut a: Args) -> Outcome {
    let device_id = a.id(0)?;
    let d: desc::RenderBundleEncoderDescriptor = parse(a.text)?;
    let commands = a.span(0)?;
    let bundle = {
        let context: &Context = context;
        let device = &get!(context, Device, device_id)?.device;
        let mut encoder = device.create_render_bundle_encoder(&wgpu::RenderBundleEncoderDescriptor {
            label: d.label.as_deref(),
            color_formats: &d.color_formats,
            depth_stencil: d.depth_stencil_format.map(|format| wgpu::RenderBundleDepthStencil {
                format,
                depth_read_only: d.depth_read_only,
                stencil_read_only: d.stencil_read_only,
            }),
            sample_count: d.sample_count,
            multiview: None,
        });
        let mut stream = Stream::new(commands, &d.labels);
        let mut offsets = Vec::new();
        while let Some(command) = stream.command(context)? {
            render_command(context, device_id, command, &mut stream, &mut encoder, &mut offsets)?;
        }
        encoder.finish(&wgpu::RenderBundleDescriptor { label: d.bundle.label.as_deref() })
    };
    context.made(Object::RenderBundle(bundle))
}
