//! EWGL_WEBGPU_STATS: what the frames of a page ask of this layer.
//!
//! Every 120 frames that were shown, one line for the operations of the
//! time between: for each kind of operation, how often it came in a frame
//! and how long it took, wgpu and the driver together; and how many
//! commands the passes of a frame had.  The numbers are averages a frame.
//! Operations that took less than 0.05 ms a frame are summed as "others".
//!
//! The time is that of the calling thread inside the operation.  It says
//! nothing of what the GPU does afterwards.

use crate::ops::Op;
use crate::pass::Command;
use std::cell::{Cell, RefCell};
use std::time::{Duration, Instant};

const FRAMES: u32 = 120;

pub(crate) struct Stats {
    ops: Vec<(u32, Duration)>,
    /// Counted while a pass is replayed, which borrows the context shared.
    commands: Vec<Cell<u32>>,
    /// The call that shows a frame (ewgpu_present).
    present: Duration,
    /// With EWGL_WEBGPU_STATS=gpu: every frame waits for the GPU before it is
    /// shown, and this is the time of the waits.
    gpu_wait: Option<Duration>,
    /// With EWGL_WEBGPU_STATS=gpu: the render passes since the last
    /// submission, and what the GPU took for the passes of a frame, by their
    /// place in the frame: (what the pass draws into, draws, time).
    pending_passes: RefCell<Vec<(String, u32)>>,
    /// The vertices (times instances) of the draws of the pass that is recorded.
    vertices: Cell<u64>,
    passes: Vec<(String, u32, Duration)>,
    passes_of_frame: usize,
    frames: u32,
    since: Instant,
}

impl Stats {
    /// The statistics, when the environment asks for them.
    pub(crate) fn from_environment() -> Option<Stats> {
        std::env::var_os("EWGL_WEBGPU_STATS").filter(|value| value != "0").map(|value| Stats {
            gpu_wait: (value == "gpu").then_some(Duration::ZERO),
            pending_passes: RefCell::default(),
            vertices: Cell::new(0),
            passes: Vec::new(),
            passes_of_frame: 0,
            ops: vec![(0, Duration::ZERO); Op::NAMES.len()],
            commands: vec![Cell::new(0); Command::NAMES.len()],
            present: Duration::ZERO,
            frames: 0,
            since: Instant::now(),
        })
    }

    pub(crate) fn op(&mut self, op: u32, took: Duration) {
        if let Some(entry) = self.ops.get_mut(op as usize) {
            entry.0 += 1;
            entry.1 += took;
        }
    }

    pub(crate) fn command(&self, command: Command) {
        let count = &self.commands[command as usize];
        count.set(count.get() + 1);
    }

    /// Whether a frame waits for the GPU before it is shown.
    pub(crate) fn waits_for_gpu(&self) -> bool {
        self.gpu_wait.is_some()
    }

    /// The GPU has finished what the frame submitted, after `took`.
    pub(crate) fn gpu_waited(&mut self, took: Duration) {
        if let Some(wait) = &mut self.gpu_wait {
            *wait += took;
        }
    }

    /// The draws that were counted so far.
    fn draws(&self) -> u32 {
        self.commands.iter().zip(Command::NAMES).filter(|(_, name)| name.starts_with("Draw")).map(|(count, _)| count.get()).sum()
    }

    /// A render pass was recorded: `target` says what it draws into, and
    /// `draws_before` is [`Self::draws`] from before it.
    pub(crate) fn pass(&self, target: String, draws_before: u32) {
        let vertices = self.vertices.take();
        if self.waits_for_gpu() {
            self.pending_passes.borrow_mut().push((format!("{target}, {vertices} vertices"), self.draws() - draws_before));
        }
    }

    /// A draw of the pass that is recorded has so many vertices, instances counted.
    pub(crate) fn draw(&self, vertices: u32, instances: u32) {
        self.vertices.set(self.vertices.get() + u64::from(vertices) * u64::from(instances));
    }

    /// The draws so far, for [`Self::pass`].
    pub(crate) fn draws_so_far(&self) -> u32 {
        self.draws()
    }

    /// The GPU has finished a submission, `took` after it was submitted: the
    /// time is that of the passes since the submission before.
    pub(crate) fn submission_finished(&mut self, took: Duration) {
        let pending = std::mem::take(&mut *self.pending_passes.borrow_mut());
        let share = took / pending.len().max(1) as u32;
        for (target, draws) in pending {
            let index = self.passes_of_frame;
            self.passes_of_frame += 1;
            if self.passes.len() <= index {
                self.passes.resize(index + 1, (String::new(), 0, Duration::ZERO));
            }
            let entry = &mut self.passes[index];
            (entry.0, entry.1) = (target, draws);
            entry.2 += share;
        }
    }

    /// A frame was shown, in `took`.
    pub(crate) fn frame(&mut self, took: Duration) {
        self.present += took;
        self.frames += 1;
        self.passes_of_frame = 0;
        if self.frames < FRAMES {
            return;
        }
        let frames = self.frames as f64;
        let ms = |time: Duration| time.as_secs_f64() * 1000.0 / frames;
        let mut ops: Vec<(usize, u32, Duration)> = self.ops.iter().enumerate().map(|(op, &(count, time))| (op, count, time)).collect();
        ops.sort_by_key(|&(_, _, time)| std::cmp::Reverse(time));
        let total: Duration = ops.iter().map(|&(_, _, time)| time).sum();
        let mut line = format!(
            "ewgl: webgpu: operations a frame, of {FRAMES} frames in {:.1} s: {:.2} ms in all, and {:.2} ms to show the frame;",
            self.since.elapsed().as_secs_f64(),
            ms(total),
            ms(self.present)
        );
        if let Some(wait) = &mut self.gpu_wait {
            line += &format!(" {:.2} ms more until the GPU had finished the frame,", ms(*wait));
            *wait = Duration::ZERO;
            for (index, (target, draws, time)) in self.passes.drain(..).enumerate() {
                eprintln!("ewgl: webgpu: pass {index} of a frame: {:.2} ms of the GPU for {draws} draws into {target}", ms(time));
            }
        }
        let (mut other_count, mut other_time) = (0, Duration::ZERO);
        for (op, count, time) in ops {
            if ms(time) >= 0.05 {
                line += &format!(" {} {:.1}x {:.2} ms,", Op::NAMES[op], f64::from(count) / frames, ms(time));
            } else {
                other_count += count;
                other_time += time;
            }
        }
        line += &format!(" others {:.1}x {:.2} ms; commands of the passes:", f64::from(other_count) / frames, ms(other_time));
        for (command, count) in self.commands.iter().enumerate().filter(|(_, count)| count.get() > 0) {
            line += &format!(" {} {:.1}", Command::NAMES[command], f64::from(count.get()) / frames);
        }
        eprintln!("{line}");
        self.ops.iter_mut().for_each(|entry| *entry = (0, Duration::ZERO));
        self.commands.iter().for_each(|count| count.set(0));
        (self.present, self.frames, self.since) = (Duration::ZERO, 0, Instant::now());
    }
}
