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
// (`Context::gathers()`); every other write goes to wgpu directly, after the
// gathered ones, and wgpu reports what is wrong with it.

use crate::ops::{Op, in_buffer};
use crate::{Context, ErrorKind, Id, Object};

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
    /// Whether a write of `size` bytes at `offset` can wait and be sent
    /// with others: wgpu accepts it for sure, and it is small.
    fn gathers(&self, id: Id, offset: u64, size: usize) -> bool {
        let Some(Object::Buffer(state)) = self.objects.get(&id) else {
            return false;
        };
        // The rules of copyBufferToBuffer() and of writeBuffer(), which are the same for these.
        let usable = state.buffer.usage().contains(wgpu::BufferUsages::COPY_DST) && !state.mapped && !state.destroyed;
        usable && size > 0 && size <= LARGEST_WRITE && size.is_multiple_of(4) && offset.is_multiple_of(4) && in_buffer(state.size, offset, size as u64)
    }

    /// GPUQueue.writeBuffer(): gathers the write, or gives it to wgpu.
    pub(crate) fn write(&mut self, device_id: Id, id: Id, offset: u64, bytes: &[u8]) -> Result<(), crate::Failure> {
        if !self.gathers(id, offset, bytes.len()) {
            self.flush_writes();
            let queue = &crate::get!(self, Device, device_id)?.queue;
            queue.write_buffer(&crate::get!(self, Buffer, id)?.buffer, offset, bytes);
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
        let staging = state.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("ewgl: gathered writeBuffer() data"),
            size: writes.data.len() as u64,
            usage: wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: true,
        });
        match staging.get_mapped_range_mut(..) {
            Ok(mut view) => view.copy_from_slice(&writes.data),
            Err(error) => {
                // Out of memory, or the device is lost: the writes are lost with it.
                let message = format!("writeBuffer: the data could not be given to the GPU: {error}");
                self.error(writes.device, ErrorKind::Internal, message);
                return;
            }
        }
        staging.unmap();
        let mut encoder = state.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: gathered writeBuffer() calls") });
        for copy in &writes.copies {
            encoder.copy_buffer_to_buffer(&staging, copy.from, &copy.buffer, copy.offset, copy.size);
        }
        state.queue.submit([encoder.finish()]);
    }
}
