// GPUQueue.writeBuffer() for small data: the writes of a page are gathered
// and go to the GPU together.
//
// Why.  wgpu makes a staging buffer for every Queue::write_buffer().  On
// OpenGL ES that is a buffer of the driver, made, mapped and deleted for a
// write of a few bytes, and on Vulkan an allocation.  three.js with its
// WebGPURenderer writes two uniform buffers for each object it draws, so a
// frame of 200 objects paid for 400 staging buffers (docs/webgpu.md has the
// times).  Here the bytes of all those writes go into one staging buffer,
// and one command buffer copies them to where they belong.
//
// Order.  A write must be in the buffer before anything that the page does
// later can see it: a submit(), a mapping, a copy.  So ops::run() sends the
// gathered writes (Context::flush_writes()) before every operation but the
// ones in `keeps_writes()`, which do nothing on the queue.
//
// Errors.  Only a write that wgpu is sure to accept is gathered
// (`Context::accepts_write()`); every other write goes to wgpu directly,
// after the gathered ones, and wgpu reports what is wrong with it.
//
// A write of more bytes is not gathered but goes the same way by itself,
// and the staging buffer is one that may fail (staging.rs).

use crate::ops::{Op, in_buffer};
use crate::{Context, Id, Object};

/// A write of more bytes than this goes to wgpu directly: copying it twice
/// would cost more than the staging buffer.
const LARGEST_WRITE: usize = 16 * 1024;
/// The gathered bytes are sent when they reach this size, whatever comes next.
const LARGEST_BATCH: usize = 1024 * 1024;

/// The writes to the buffers of one device that were not sent yet.
pub struct Writes {
    device: Id,
    /// The bytes of all writes, one after the other.  Every write has a
    /// multiple of 4 bytes, so each begins where a copy may begin.
    data: Vec<u8>,
    copies: Vec<Copy>,
}

struct Copy {
    /// Keeps the buffer alive when the page lets go of it before the copy.
    buffer: wgpu::Buffer,
    offset: u64,
    /// Where the bytes begin in `Writes::data`, and how many they are.
    from: u64,
    size: u64,
}

/// Whether the gathered writes may wait until after this operation.
pub fn keeps_writes(op: Op) -> bool {
    // Release comes from the garbage collector, at any time.  TakeErrors only reads what was reported.
    matches!(op, Op::WriteBuffer | Op::Release | Op::TakeErrors)
}

impl Context {
    /// Whether wgpu accepts a write of `size` bytes at `offset` for sure.
    fn accepts_write(&self, id: Id, offset: u64, size: usize) -> bool {
        let Some(Object::Buffer(state)) = self.objects.get(&id) else {
            return false;
        };
        // The rules of copyBufferToBuffer() and of writeBuffer(), which are the same for these.
        let usable = state.usage.contains(wgpu::BufferUsages::COPY_DST) && !state.mapped && !state.destroyed;
        usable && size > 0 && size.is_multiple_of(4) && offset.is_multiple_of(4) && in_buffer(state.size, offset, size as u64)
    }

    /// GPUQueue.writeBuffer(): gathers a small write and sends a large one;
    /// a write that may be wrong goes to wgpu, which reports it.
    pub(crate) fn write(&mut self, device_id: Id, id: Id, offset: u64, bytes: &[u8]) -> Result<(), crate::Failure> {
        if !self.accepts_write(id, offset, bytes.len()) {
            self.flush_writes();
            if !self.may_write(device_id, id, "writeBuffer") {
                return Ok(());
            }
            if matches!(self.objects.get(&id), Some(Object::Buffer(state)) if state.filled_late && state.mapped) {
                // wgpu does not know of this mapping (BufferState::filled_late).
                self.validation(device_id, "writeBuffer: the buffer is mapped.");
                return Ok(());
            }
            let queue = &crate::get!(self, Device, device_id)?.queue;
            queue.write_buffer(&crate::get!(self, Buffer, id)?.buffer, offset, bytes);
            return Ok(());
        }
        if bytes.len() > LARGEST_WRITE {
            // Through a buffer of this layer, which may fail without the loss of the device (staging.rs).
            self.flush_writes();
            let state = crate::get!(self, Device, device_id)?;
            let Some(staging) = self.staging(device_id, &state.device, bytes.len() as u64, |staging| staging.slice(..bytes.len()).copy_from_slice(bytes)) else {
                self.took_back = true;
                return Ok(());
            };
            let mut encoder = state.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: writeBuffer()") });
            encoder.copy_buffer_to_buffer(&staging, 0, &crate::get!(self, Buffer, id)?.buffer, offset, bytes.len() as u64);
            state.queue.submit([encoder.finish()]);
            return Ok(());
        }
        if self.writes.as_ref().is_some_and(|writes| writes.device != device_id || writes.data.len() + bytes.len() > LARGEST_BATCH) {
            self.flush_writes();
        }
        let buffer = crate::get!(self, Buffer, id)?.buffer.clone();
        let writes = self.writes.get_or_insert_with(|| Writes { device: device_id, data: Vec::new(), copies: Vec::new() });
        writes.copies.push(Copy { buffer, offset, from: writes.data.len() as u64, size: bytes.len() as u64 });
        writes.data.extend_from_slice(bytes);
        Ok(())
    }

    /// Sends the gathered writes: one staging buffer, one command buffer.
    pub(crate) fn flush_writes(&mut self) {
        let Some(writes) = self.writes.take() else {
            return;
        };
        // A device that is gone has nobody left to see its buffers.
        let Some(Object::Device(state)) = self.objects.get(&writes.device) else {
            return;
        };
        // Out of memory, or the device is lost: the writes are lost with it, and the device has the error.
        let Some(staging) = self.staging(writes.device, &state.device, writes.data.len() as u64, |staging| staging.slice(..writes.data.len()).copy_from_slice(&writes.data)) else {
            return;
        };
        let mut encoder = state.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: gathered writeBuffer() calls") });
        for copy in &writes.copies {
            encoder.copy_buffer_to_buffer(&staging, copy.from, &copy.buffer, copy.offset, copy.size);
        }
        state.queue.submit([encoder.finish()]);
    }
}
