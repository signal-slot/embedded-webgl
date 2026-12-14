// The audio graph on the audio thread: the nodes, the order they are
// rendered in, and the render quantum.
//
// The page's thread decides everything about the shape of the graph
// (control.rs): which nodes exist, what is connected, how many channels
// each bus has, the order.  It sends that as commands.  The audio thread
// applies the commands between two quanta and renders.  It allocates
// nothing and waits for no lock:
//
// - commands arrive in a vector that is swapped for an empty one under a
//   lock that is only tried; when the page's thread holds it, the commands
//   wait for the next quantum;
// - what a command replaces is not freed here but sent back (`Garbage`);
// - events for the page (a source ended) go back the same way.

use crate::mix::{Bus, mix_add, mix_add_mono};
use crate::nodes::{Input, Io, Msg, Node, Proc};
use crate::{QUANTUM, Shared};
use std::sync::atomic::Ordering;

pub const DESTINATION: u32 = 1;
pub const LISTENER: u32 = 2;

/// A source reached its end: the page gets an `ended` event.
pub const EVENT_ENDED: u32 = 1;
/// A node that was left to play out is silent now (Msg::Retire).
pub const EVENT_RETIRED: u32 = 2;

#[derive(Clone, Copy)]
pub struct Event {
    pub kind: u32,
    pub id: u32,
}

pub enum Step {
    Process(u32),
    /// A DelayNode in a cycle is rendered in two steps: what it plays
    /// comes first, what it records after the nodes that feed it.
    DelayRead(u32),
    DelayWrite(u32),
}

/// The buses and connections of one node after a change of the graph.
pub struct Layout {
    pub id: u32,
    pub inputs: Vec<Input>,
    pub param_sources: Vec<Vec<(u32, u32)>>,
    pub outputs: Vec<Bus>,
    pub speakers: bool,
    pub muted: bool,
    /// Rings for the channels a DelayNode did not have yet.
    pub delay_lines: Vec<Vec<f32>>,
}

pub struct Plan {
    pub order: Vec<Step>,
    pub layouts: Vec<Layout>,
}

pub enum Command {
    /// A longer table of nodes.  It comes before the node that needs it.
    Reserve(Vec<Option<Box<Node>>>),
    Add(u32, Box<Node>),
    Remove(u32),
    Plan(Box<Plan>),
    Node(u32, Msg),
}

/// What the audio thread no longer needs.  The page's thread frees it.
pub enum Garbage {
    Node(Box<Node>),
    Nodes(Vec<Option<Box<Node>>>),
    Plan(Box<Plan>),
    Msg(Msg),
}

/// A bus quieter than this (-100 dB) counts as silent when a node plays out.
const RETIRE_LEVEL: f32 = 1e-5;

pub struct Graph {
    nodes: Vec<Option<Box<Node>>>,
    order: Vec<Step>,
    /// The frames rendered so far.
    pub frame: u64,
    sample_rate: f64,
    inbox: Vec<Command>,
    garbage: Vec<Garbage>,
    events: Vec<Event>,
    /// For a real-time context: the channels of the device, the last
    /// quantum in the order of the device, and how much of it was handed out.
    out_channels: usize,
    carry: Bus,
    carry_at: usize,
}

impl Graph {
    pub fn new(sample_rate: f64, out_channels: usize) -> Graph {
        Graph {
            nodes: Vec::new(),
            order: Vec::new(),
            frame: 0,
            sample_rate,
            inbox: Vec::with_capacity(256),
            garbage: Vec::with_capacity(1024),
            events: Vec::with_capacity(1024),
            out_channels,
            carry: Bus::new(out_channels),
            carry_at: QUANTUM,
        }
    }

    fn apply(&mut self, command: Command) {
        match command {
            Command::Reserve(mut nodes) => {
                for (to, from) in nodes.iter_mut().zip(self.nodes.iter_mut()) {
                    *to = from.take();
                }
                std::mem::swap(&mut self.nodes, &mut nodes);
                self.garbage.push(Garbage::Nodes(nodes));
            }
            Command::Add(id, node) => {
                if let Some(slot) = self.nodes.get_mut(id as usize) {
                    if let Some(old) = slot.replace(node) {
                        self.garbage.push(Garbage::Node(old));
                    }
                } else {
                    self.garbage.push(Garbage::Node(node));
                }
            }
            Command::Remove(id) => {
                if let Some(node) = self.nodes.get_mut(id as usize).and_then(Option::take) {
                    self.garbage.push(Garbage::Node(node));
                }
            }
            Command::Plan(mut plan) => {
                std::mem::swap(&mut self.order, &mut plan.order);
                for layout in &mut plan.layouts {
                    let Some(node) = self.nodes.get_mut(layout.id as usize).and_then(Option::as_mut) else { continue };
                    std::mem::swap(&mut node.inputs, &mut layout.inputs);
                    std::mem::swap(&mut node.outputs, &mut layout.outputs);
                    for (param, sources) in node.params.iter_mut().zip(&mut layout.param_sources) {
                        std::mem::swap(&mut param.sources, sources);
                    }
                    node.speakers = layout.speakers;
                    node.muted = layout.muted;
                    if let Proc::Delay(delay) = &mut node.proc {
                        // The delay was made with room for every channel count.
                        delay.lines.append(&mut layout.delay_lines);
                    }
                }
                self.garbage.push(Garbage::Plan(plan));
            }
            Command::Node(id, mut msg) => {
                if let Some(node) = self.nodes.get_mut(id as usize).and_then(Option::as_mut) {
                    node.message(&mut msg);
                }
                if msg.owns_memory() {
                    self.garbage.push(Garbage::Msg(msg));
                }
            }
        }
    }

    /// Renders the next 128 frames.  After it the output of the
    /// destination node holds them.
    pub fn render_quantum(&mut self, shared: &Shared) {
        if let Ok(mut queue) = shared.queue.try_lock() {
            std::mem::swap(&mut *queue, &mut self.inbox);
        }
        let mut inbox = std::mem::take(&mut self.inbox);
        for command in inbox.drain(..) {
            self.apply(command);
        }
        self.inbox = inbox;

        for step in &self.order {
            run(&mut self.nodes, step, self.frame, self.sample_rate, &mut self.events);
        }
        self.frame += QUANTUM as u64;
        shared.frames.store(self.frame, Ordering::Release);

        // Hand back what fits without making the vectors of the other side grow.
        if !self.garbage.is_empty() {
            if let Ok(mut garbage) = shared.garbage.try_lock() {
                let room = garbage.capacity() - garbage.len();
                let count = room.min(self.garbage.len());
                garbage.extend(self.garbage.drain(..count));
            }
        }
        if !self.events.is_empty() {
            if let Ok(mut events) = shared.events.try_lock() {
                let room = events.capacity() - events.len();
                let count = room.min(self.events.len());
                events.extend(self.events.drain(..count));
                shared.wake();
            }
        }
    }

    /// What the destination node received in the quantum rendered last.
    pub fn destination(&self) -> Option<&Bus> {
        self.nodes.get(DESTINATION as usize)?.as_ref()?.outputs.first()
    }

    /// For a real-time context: the next `frames` frames for the device,
    /// frame after frame with the channels side by side.
    pub fn render_device(&mut self, shared: &Shared, out: &mut [f32], frames: usize) {
        let channels = self.out_channels;
        let mut done = 0;
        while done < frames {
            if self.carry_at == QUANTUM {
                self.render_quantum(shared);
                let Graph { carry, nodes, .. } = self;
                carry.clear();
                if let Some(bus) = nodes.get(DESTINATION as usize).and_then(Option::as_ref).and_then(|node| node.outputs.first()) {
                    mix_add(carry, bus, true);
                }
                self.carry_at = 0;
            }
            let count = (frames - done).min(QUANTUM - self.carry_at);
            for c in 0..channels {
                let channel = &self.carry.channel(c)[self.carry_at..self.carry_at + count];
                for (i, sample) in channel.iter().enumerate() {
                    out[(done + i) * channels + c] = *sample;
                }
            }
            self.carry_at += count;
            done += count;
        }
    }
}

/// Adds up what is connected to each input of `node`.
fn mix_inputs(nodes: &[Option<Box<Node>>], id: u32, node: &mut Node) {
    let Node { inputs, outputs, speakers, .. } = node;
    for input in inputs.iter_mut() {
        input.bus.clear();
        for &(source, output) in &input.sources {
            // A node that feeds itself is a DelayNode: its output of this quantum is already there.
            let bus = if source == id { outputs.get(output as usize) } else { nodes.get(source as usize).and_then(Option::as_ref).and_then(|node| node.outputs.get(output as usize)) };
            if let Some(bus) = bus {
                mix_add(&mut input.bus, bus, *speakers);
            }
        }
    }
}

/// The computed value of each AudioParam of `node` for this quantum: the
/// timeline plus what is connected to the param, inside the nominal range.
fn compute_params(nodes: &[Option<Box<Node>>], id: u32, node: &mut Node, frame: u64, sample_rate: f64) {
    let Node { params, outputs, .. } = node;
    for param in params.iter_mut() {
        param.constant = param.reader.fill(frame, sample_rate, param.a_rate, &mut param.values);
        if !param.sources.is_empty() {
            let mut sum = [0.0f32; QUANTUM];
            let mut sound = false;
            for &(source, output) in &param.sources {
                let bus = if source == id { outputs.get(output as usize) } else { nodes.get(source as usize).and_then(Option::as_ref).and_then(|node| node.outputs.get(output as usize)) };
                if let Some(bus) = bus.filter(|bus| !bus.silent) {
                    mix_add_mono(&mut sum, bus);
                    sound = true;
                }
            }
            if sound && param.a_rate {
                param.values.iter_mut().zip(&sum).for_each(|(value, add)| *value += add);
                param.constant = false;
            } else if sound {
                // k-rate: the value of the first frame counts for the quantum.
                let value = param.values[0] + sum[0];
                param.values.fill(value);
            }
        }
        let (min, max, default) = (param.min, param.max, param.default);
        let fix = |value: f32| if value.is_nan() { default } else { value.clamp(min, max) };
        if param.constant {
            let value = fix(param.values[0]);
            if value != param.values[0] || param.values[0].is_nan() {
                param.values.fill(value);
            }
        } else {
            param.values.iter_mut().for_each(|value| *value = fix(*value));
        }
    }
}

/// Counts the silence of a node that plays out, and says when it is done.
fn retire(id: u32, node: &mut Node, events: &mut Vec<Event>) {
    let Some(retire) = &mut node.retire else { return };
    let quiet = node.inputs.iter().all(|input| input.bus.peak() < RETIRE_LEVEL) && node.outputs.iter().all(|bus| bus.peak() < RETIRE_LEVEL);
    retire.quiet = if quiet { retire.quiet + QUANTUM as u64 } else { 0 };
    if retire.quiet >= retire.tail {
        node.retire = None;
        events.push(Event { kind: EVENT_RETIRED, id });
    }
}

fn run(nodes: &mut [Option<Box<Node>>], step: &Step, frame: u64, sample_rate: f64, events: &mut Vec<Event>) {
    let id = match *step {
        Step::Process(id) | Step::DelayRead(id) | Step::DelayWrite(id) => id,
    };
    // The node leaves the table while it is rendered: it reads the outputs of the others.
    let Some(mut node) = nodes.get_mut(id as usize).and_then(Option::take) else { return };
    match step {
        Step::Process(_) => {
            mix_inputs(nodes, id, &mut node);
            compute_params(nodes, id, &mut node, frame, sample_rate);
            if node.muted {
                node.outputs.iter_mut().for_each(Bus::clear);
            } else {
                let listener = if matches!(node.proc, Proc::Panner(_)) { nodes.get(LISTENER as usize).and_then(Option::as_ref).map(|node| &node.params[..]) } else { None };
                let Node { proc, inputs, params, outputs, .. } = &mut *node;
                let mut io = Io { inputs, params, outputs, frame, sample_rate, listener };
                if proc.process(&mut io) {
                    events.push(Event { kind: EVENT_ENDED, id });
                }
            }
            retire(id, &mut node, events);
        }
        Step::DelayRead(_) => {
            compute_params(nodes, id, &mut node, frame, sample_rate);
            let Node { proc, params, outputs, muted, .. } = &mut *node;
            if let (Proc::Delay(delay), Some(out), Some(delay_time)) = (proc, outputs.first_mut(), params.first()) {
                if *muted {
                    out.clear();
                } else {
                    delay.read(delay_time, out, sample_rate, QUANTUM as f64);
                }
            }
        }
        Step::DelayWrite(_) => {
            mix_inputs(nodes, id, &mut node);
            let Node { proc, inputs, outputs, .. } = &mut *node;
            if let (Proc::Delay(delay), Some(input), Some(out)) = (proc, inputs.first(), outputs.first()) {
                delay.write(&input.bus, out.channels);
                delay.advance();
            }
            retire(id, &mut node, events);
        }
    }
    nodes[id as usize] = Some(node);
}
