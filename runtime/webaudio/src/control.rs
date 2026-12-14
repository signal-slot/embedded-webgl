// The audio graph as the page's thread has it.
//
// This side decides the shape of the graph: which nodes exist, what is
// connected to what, how many channels every bus has, and the order in
// which the audio thread renders the nodes.  It keeps its own copy of
// what the page may ask for (the value of an AudioParam, the settings of
// an AnalyserNode) and sends the audio thread commands (graph.rs).
//
// Commands are collected and sent together by flush(), which the script
// calls at the end of the task that made them.  So what a page builds in
// one go starts in the same render quantum.

use crate::buffer::BufferData;
use crate::convolver::Convolver;
use crate::fft::Fft;
use crate::graph::{Command, DESTINATION, LISTENER, Layout, Plan, Step};
use crate::mix::Bus;
use crate::nodes::{self, AnalyserShared, Input, Msg, Node, PannerSettings, Param, Proc};
use crate::param::{Ev, Kind as EventKind, Timeline};
use crate::wave::Wave;
use crate::{Failure, MAX_CHANNELS, QUANTUM, Shared};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

/// The kinds of nodes.  The script gets the names in this order (ewa_names()).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Destination,
    Listener,
    Gain,
    BufferSource,
    Oscillator,
    ConstantSource,
    BiquadFilter,
    IirFilter,
    StereoPanner,
    Panner,
    Delay,
    Convolver,
    DynamicsCompressor,
    WaveShaper,
    ChannelSplitter,
    ChannelMerger,
    Analyser,
}

pub const KIND_NAMES: &[&str] = &[
    "Destination",
    "Listener",
    "Gain",
    "BufferSource",
    "Oscillator",
    "ConstantSource",
    "BiquadFilter",
    "IirFilter",
    "StereoPanner",
    "Panner",
    "Delay",
    "Convolver",
    "DynamicsCompressor",
    "WaveShaper",
    "ChannelSplitter",
    "ChannelMerger",
    "Analyser",
];

impl Kind {
    pub fn from_number(number: f64) -> Option<Kind> {
        use Kind::*;
        const ALL: [Kind; 17] = [
            Destination, Listener, Gain, BufferSource, Oscillator, ConstantSource, BiquadFilter, IirFilter, StereoPanner, Panner, Delay, Convolver,
            DynamicsCompressor, WaveShaper, ChannelSplitter, ChannelMerger, Analyser,
        ];
        ALL.get(number as usize).copied().filter(|_| number >= 0.0)
    }
}

/// channelCountMode.
#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Max,
    ClampedMax,
    Explicit,
}

/// An AudioParam on this side: its timeline, and what the page reads back.
pub struct CParam {
    pub timeline: Timeline,
    pub a_rate: bool,
    pub default: f32,
    pub min: f32,
    pub max: f32,
}

/// Where an output is connected to.
#[derive(Clone, Copy, PartialEq)]
struct Target {
    output: u32,
    node: u32,
    /// The input of the node, or its param when `param` is set.
    index: u32,
    param: bool,
}

/// What the audio thread was told about the buses of a node.
#[derive(PartialEq)]
struct Sent {
    inputs: Vec<(usize, Vec<(u32, u32)>)>,
    param_inputs: Vec<Vec<(u32, u32)>>,
    outputs: Vec<usize>,
    speakers: bool,
    muted: bool,
}

/// AnalyserNode: the settings, and the spectrum computed last.
pub struct AnalyserState {
    shared: Arc<AnalyserShared>,
    pub fft_size: usize,
    pub min_decibels: f64,
    pub max_decibels: f64,
    pub smoothing: f64,
    fft: Option<Fft>,
    /// The smoothed magnitudes, one per bin.
    smoothed: Vec<f32>,
    /// The count of frames the spectrum was computed at.
    computed_at: Option<usize>,
}

struct CNode {
    kind: Kind,
    channel_count: usize,
    mode: Mode,
    speakers: bool,
    /// Per input: the outputs connected to it, as (node, output).
    inputs: Vec<Vec<(u32, u32)>>,
    param_inputs: Vec<Vec<(u32, u32)>>,
    outputs: usize,
    targets: Vec<Target>,
    params: Vec<CParam>,
    /// A JavaScript object of the page stands for the node.
    referenced: bool,
    /// A source that was started and has not ended.
    active: bool,
    /// Left to play out; and done with that.
    retiring: bool,
    retired: bool,
    /// BufferSource: the channels of its buffer.  Convolver: of its response; 0 without one.
    data_channels: usize,
    /// Delay: the rings the audio thread has, and maxDelayTime in frames.
    delay_lines: usize,
    max_delay_frames: f64,
    biquad_type: u32,
    /// IirFilter: the coefficients, for getFrequencyResponse.
    iir: Option<(Vec<f64>, Vec<f64>)>,
    analyser: Option<AnalyserState>,
    reduction: Option<Arc<AtomicU32>>,
    sent: Option<Sent>,
}

/// The inputs and outputs a node of a kind has; `count` is what the page
/// asked for (ChannelSplitter, ChannelMerger).
fn shape(kind: Kind, count: usize) -> (usize, usize) {
    match kind {
        // The output of the destination is not the page's: it is where the result is read.
        Kind::Destination => (1, 1),
        Kind::Listener => (0, 0),
        Kind::BufferSource | Kind::Oscillator | Kind::ConstantSource => (0, 1),
        Kind::ChannelSplitter => (1, count),
        Kind::ChannelMerger => (count, 1),
        _ => (1, 1),
    }
}

/// (default, min, max, a-rate) of each AudioParam of a kind, in the order
/// the script numbers them.
fn param_specs(kind: Kind, sample_rate: f64, max_delay: f64) -> Vec<(f32, f32, f32, bool)> {
    const MOST: f32 = f32::MAX;
    let nyquist = (sample_rate / 2.0) as f32;
    // The range of detune in the standard: 1200 log2 of the largest float.
    let detune = 153600.0;
    let any = |default: f32| (default, -MOST, MOST, true);
    match kind {
        Kind::Gain => vec![any(1.0)],
        Kind::BufferSource => vec![(1.0, -MOST, MOST, false), (0.0, -MOST, MOST, false)],
        Kind::Oscillator => vec![(440.0, -nyquist, nyquist, true), (0.0, -detune, detune, true)],
        Kind::ConstantSource => vec![any(1.0)],
        Kind::BiquadFilter => vec![(350.0, 0.0, nyquist, true), (0.0, -detune, detune, true), any(1.0), (0.0, -MOST, 1541.0, true)],
        Kind::StereoPanner => vec![(0.0, -1.0, 1.0, true)],
        Kind::Panner => vec![any(0.0), any(0.0), any(0.0), any(1.0), any(0.0), any(0.0)],
        Kind::Listener => vec![any(0.0), any(0.0), any(0.0), any(0.0), any(0.0), any(-1.0), any(0.0), any(1.0), any(0.0)],
        Kind::Delay => vec![(0.0, 0.0, max_delay as f32, true)],
        Kind::DynamicsCompressor => vec![(-24.0, -100.0, 0.0, false), (30.0, 0.0, 40.0, false), (12.0, 1.0, 20.0, false), (0.003, 0.0, 1.0, false), (0.25, 0.0, 1.0, false)],
        _ => Vec::new(),
    }
}

fn invalid_state(message: &str) -> Failure {
    Failure { name: "InvalidStateError", message: message.into() }
}

pub struct Control {
    shared: Arc<Shared>,
    pub sample_rate: f64,
    nodes: Vec<Option<CNode>>,
    /// Numbers of removed nodes, to be used again.
    free: Vec<u32>,
    /// The size of the table of nodes that the audio thread has.
    reserved: usize,
    pending: Vec<Command>,
    /// The shape of the graph changed since the last plan.
    dirty: bool,
    pub buffers: HashMap<u32, Arc<BufferData>>,
    next_buffer: u32,
    waves: HashMap<u32, Arc<Wave>>,
    next_wave: u32,
    /// The tables of the oscillator types square, sawtooth and triangle, made when first used.
    basic_waves: [Option<Arc<Wave>>; 3],
}

impl Control {
    /// `channels`: channelCount of the destination node.
    pub fn new(shared: Arc<Shared>, channels: usize) -> Control {
        let sample_rate = shared.sample_rate;
        let mut control = Control {
            shared,
            sample_rate,
            nodes: vec![None],
            free: Vec::new(),
            reserved: 0,
            pending: Vec::new(),
            dirty: true,
            buffers: HashMap::new(),
            next_buffer: 1,
            waves: HashMap::new(),
            next_wave: 1,
            basic_waves: [None, None, None],
        };
        let destination = control.create(Kind::Destination, channels, Mode::Explicit, true, 0.0, &[], &[]).unwrap_or(0);
        let listener = control.create(Kind::Listener, 1, Mode::Explicit, true, 0.0, &[], &[]).unwrap_or(0);
        debug_assert!(destination == DESTINATION && listener == LISTENER);
        control
    }

    pub fn now(&self) -> f64 {
        self.shared.frames.load(Ordering::Acquire) as f64 / self.sample_rate
    }

    fn node(&mut self, id: f64) -> Result<&mut CNode, Failure> {
        self.nodes.get_mut(id as usize).and_then(Option::as_mut).ok_or_else(|| invalid_state("The node does not exist."))
    }

    fn send(&mut self, id: u32, msg: Msg) {
        self.pending.push(Command::Node(id, msg));
    }

    // ------------------------------------------------------------- nodes

    /// Makes a node.  `value`: maxDelayTime of a DelayNode, the count of
    /// outputs of a ChannelSplitterNode or of inputs of a ChannelMergerNode.
    /// `feedforward`, `feedback`: the coefficients of an IIRFilterNode.
    #[allow(clippy::too_many_arguments)]
    pub fn create(&mut self, kind: Kind, channel_count: usize, mode: Mode, speakers: bool, value: f64, feedforward: &[f64], feedback: &[f64]) -> Result<u32, Failure> {
        let sample_rate = self.sample_rate;
        let (inputs, outputs) = shape(kind, value as usize);
        let specs = param_specs(kind, sample_rate, value);
        let mut node = CNode {
            kind,
            channel_count,
            mode,
            speakers,
            inputs: vec![Vec::new(); inputs],
            param_inputs: vec![Vec::new(); specs.len()],
            outputs,
            targets: Vec::new(),
            params: specs.iter().map(|&(default, min, max, a_rate)| CParam { timeline: Timeline { base: default, events: Vec::new() }, a_rate, default, min, max }).collect(),
            referenced: true,
            active: false,
            retiring: false,
            retired: false,
            data_channels: if kind == Kind::BufferSource { 1 } else { 0 },
            delay_lines: 0,
            max_delay_frames: 0.0,
            biquad_type: nodes::BIQUAD_LOWPASS,
            iir: None,
            analyser: None,
            reduction: None,
            sent: None,
        };
        let proc = match kind {
            Kind::Destination => Proc::Destination,
            Kind::Listener => Proc::Listener,
            Kind::Gain => Proc::Gain,
            Kind::BufferSource => Proc::BufferSource(Box::new(nodes::BufferSource::new())),
            Kind::Oscillator => Proc::Oscillator(Box::new(nodes::Oscillator::new())),
            Kind::ConstantSource => Proc::Constant(nodes::Sched::new()),
            Kind::BiquadFilter => Proc::Biquad(Box::new(nodes::Biquad::new())),
            Kind::IirFilter => {
                node.iir = Some((feedforward.to_vec(), feedback.to_vec()));
                Proc::Iir(Box::new(nodes::Iir::new(feedforward, feedback)))
            }
            Kind::StereoPanner => Proc::StereoPanner,
            Kind::Panner => Proc::Panner(PannerSettings::new()),
            Kind::Delay => {
                node.max_delay_frames = value * sample_rate;
                // Two rings at once: most delays are mono or stereo.
                node.delay_lines = 2;
                Proc::Delay(Box::new(nodes::Delay::new(node.max_delay_frames, 2)))
            }
            Kind::Convolver => Proc::Convolver(None),
            Kind::DynamicsCompressor => {
                let compressor = nodes::Compressor::new(sample_rate);
                node.reduction = Some(compressor.reduction.clone());
                Proc::Compressor(Box::new(compressor))
            }
            Kind::WaveShaper => Proc::WaveShaper(None),
            Kind::ChannelSplitter => Proc::Splitter,
            Kind::ChannelMerger => Proc::Merger,
            Kind::Analyser => {
                let shared = Arc::new(AnalyserShared::new());
                node.analyser =
                    Some(AnalyserState { shared: shared.clone(), fft_size: 2048, min_decibels: -100.0, max_decibels: -30.0, smoothing: 0.8, fft: None, smoothed: Vec::new(), computed_at: None });
                Proc::Analyser(shared)
            }
        };
        let render = Box::new(Node {
            proc,
            // The plan gives the node its buses.
            inputs: Vec::new(),
            params: specs.iter().map(|&(default, min, max, a_rate)| Param::new(default, min, max, a_rate)).collect(),
            outputs: Vec::new(),
            speakers,
            muted: false,
            retire: None,
        });
        // The listener is no node of the page: nothing stands for it there.
        node.referenced = kind != Kind::Listener;
        let id = match self.free.pop() {
            Some(id) => id,
            None => {
                self.nodes.push(None);
                (self.nodes.len() - 1) as u32
            }
        };
        self.nodes[id as usize] = Some(node);
        if id as usize >= self.reserved {
            // Room for more than this one: the table is not made anew for every node.
            self.reserved = (id as usize + 1).next_power_of_two().max(64);
            let mut table = Vec::new();
            table.resize_with(self.reserved, || None);
            self.pending.push(Command::Reserve(table));
        }
        self.pending.push(Command::Add(id, render));
        self.dirty = true;
        Ok(id)
    }

    /// [id, [default, min, max], ...] as JSON: what the script needs of a new node.
    pub fn describe(&self, id: u32) -> String {
        let mut text = format!("[{id}");
        if let Some(node) = self.nodes.get(id as usize).and_then(Option::as_ref) {
            for param in &node.params {
                text += &format!(",[{:e},{:e},{:e}]", param.default, param.min, param.max);
            }
        }
        text + "]"
    }

    /// The JavaScript object of a node was collected.
    pub fn release(&mut self, id: f64) {
        if let Ok(node) = self.node(id) {
            node.referenced = false;
            self.dirty = true;
        }
    }

    pub fn set_channels(&mut self, id: f64, count: usize, mode: Mode, speakers: bool) -> Result<(), Failure> {
        let node = self.node(id)?;
        (node.channel_count, node.mode, node.speakers) = (count, mode, speakers);
        self.dirty = true;
        Ok(())
    }

    pub fn connect(&mut self, source: f64, output: f64, target: f64, index: f64, param: bool) -> Result<(), Failure> {
        let entry = (source as u32, output as u32);
        let to = self.node(target)?;
        let list = if param { to.param_inputs.get_mut(index as usize) } else { to.inputs.get_mut(index as usize) };
        let list = list.ok_or_else(|| Failure { name: "IndexSizeError", message: "The input does not exist.".into() })?;
        // The same connection twice is one connection.
        if list.contains(&entry) {
            return Ok(());
        }
        list.push(entry);
        self.node(source)?.targets.push(Target { output: output as u32, node: target as u32, index: index as u32, param });
        self.dirty = true;
        Ok(())
    }

    /// Removes the connections of `source` that `matches` picks.  Returns how many there were.
    fn disconnect_where(&mut self, source: u32, matches: impl Fn(&Target) -> bool) -> usize {
        let Some(node) = self.nodes.get_mut(source as usize).and_then(Option::as_mut) else { return 0 };
        let removed: Vec<Target> = node.targets.iter().copied().filter(|target| matches(target)).collect();
        node.targets.retain(|target| !matches(target));
        for target in &removed {
            let Some(to) = self.nodes.get_mut(target.node as usize).and_then(Option::as_mut) else { continue };
            let list = if target.param { to.param_inputs.get_mut(target.index as usize) } else { to.inputs.get_mut(target.index as usize) };
            if let Some(list) = list {
                list.retain(|entry| *entry != (source, target.output));
            }
        }
        if !removed.is_empty() {
            self.dirty = true;
        }
        removed.len()
    }

    /// The forms of AudioNode.disconnect().  `what`: 0 everything, 1 an
    /// output, 2 a node, 3 a node from an output, 4 an input of a node from
    /// an output, 5 a param, 6 a param from an output.
    pub fn disconnect(&mut self, source: f64, what: u32, output: f64, target: f64, index: f64) -> Result<(), Failure> {
        let (output, node, index) = (output as u32, target as u32, index as u32);
        let count = self.disconnect_where(source as u32, |target| match what {
            0 => true,
            1 => target.output == output,
            2 => !target.param && target.node == node,
            3 => !target.param && target.node == node && target.output == output,
            4 => !target.param && target.node == node && target.output == output && target.index == index,
            5 => target.param && target.node == node && target.index == index,
            _ => target.param && target.node == node && target.index == index && target.output == output,
        });
        if count == 0 && what >= 2 {
            return Err(Failure { name: "InvalidAccessError", message: "The node is not connected to that destination.".into() });
        }
        Ok(())
    }

    fn remove(&mut self, id: u32) {
        self.disconnect_where(id, |_| true);
        let Some(node) = self.nodes.get_mut(id as usize).and_then(Option::take) else { return };
        // What was connected to it is connected to nothing now.
        let sources: Vec<(u32, u32)> = node.inputs.iter().chain(&node.param_inputs).flatten().copied().collect();
        for (source, _) in sources {
            if let Some(from) = self.nodes.get_mut(source as usize).and_then(Option::as_mut) {
                from.targets.retain(|target| target.node != id);
            }
        }
        self.free.push(id);
        self.pending.push(Command::Remove(id));
    }

    // ------------------------------------------------------------ params

    fn param(&mut self, id: f64, index: f64) -> Result<&mut CParam, Failure> {
        self.node(id)?.params.get_mut(index as usize).ok_or_else(|| invalid_state("The AudioParam does not exist."))
    }

    /// Call after a change of a timeline: the audio thread gets the new one.
    fn send_timeline(&mut self, id: f64, index: f64) -> Result<(), Failure> {
        let now = self.now();
        let param = self.param(id, index)?;
        param.timeline.finish(now);
        let timeline = param.timeline.clone();
        self.send(id as u32, Msg::Timeline { param: index as u32, timeline });
        Ok(())
    }

    /// The setter of AudioParam.value.
    pub fn param_set(&mut self, id: f64, index: f64, value: f32) -> Result<(), Failure> {
        let now = self.now();
        let param = self.param(id, index)?;
        if param.timeline.events.is_empty() {
            param.timeline.base = value;
            self.send(id as u32, Msg::Base { param: index as u32, value });
            return Ok(());
        }
        // With automation it is setValueAtTime(value, currentTime), as the standard says.
        self.param_event(id, index, EventKind::SetValue, value, now, 0.0, &[])
    }

    #[allow(clippy::too_many_arguments)]
    pub fn param_event(&mut self, id: f64, index: f64, kind: EventKind, value: f32, time: f64, extra: f64, curve: &[f32]) -> Result<(), Failure> {
        let now = self.now();
        // The standard: a time in the past means now.
        let time = time.max(now);
        let mut event = Ev::new(kind, value, time);
        event.tau = extra;
        if kind == EventKind::Curve {
            event.curve = Some(curve.into());
            event.end = time + extra;
            event.value = curve.last().copied().unwrap_or(0.0);
        }
        let param = self.param(id, index)?;
        if param.timeline.insert(event, now).is_err() {
            return Err(Failure { name: "NotSupportedError", message: "The automation overlaps a setValueCurveAtTime.".into() });
        }
        self.send_timeline(id, index)
    }

    pub fn param_cancel(&mut self, id: f64, index: f64, time: f64, hold: bool) -> Result<(), Failure> {
        let time = time.max(self.now());
        let param = self.param(id, index)?;
        if hold {
            param.timeline.cancel_and_hold(time);
        } else {
            param.timeline.cancel(time);
        }
        self.send_timeline(id, index)
    }

    /// The getter of AudioParam.value: what the timeline gives now.
    pub fn param_value(&mut self, id: f64, index: f64) -> Result<f32, Failure> {
        let now = self.now();
        Ok(self.param(id, index)?.timeline.value_at(now))
    }

    pub fn param_rate(&mut self, id: f64, index: f64, a_rate: bool) -> Result<(), Failure> {
        self.param(id, index)?.a_rate = a_rate;
        self.send(id as u32, Msg::Rate { param: index as u32, a_rate });
        Ok(())
    }

    // ------------------------------------------------- what nodes are told

    pub fn start(&mut self, id: f64, when: f64, offset: f64, duration: f64) -> Result<(), Failure> {
        self.node(id)?.active = true;
        self.send(id as u32, Msg::Start { when, offset, duration: if duration >= 0.0 { duration } else { f64::INFINITY } });
        Ok(())
    }

    pub fn stop(&mut self, id: f64, when: f64) -> Result<(), Failure> {
        self.node(id)?;
        self.send(id as u32, Msg::Stop { when });
        Ok(())
    }

    /// The buffer of an AudioBufferSourceNode or a ConvolverNode; 0 is none.
    pub fn set_buffer(&mut self, id: f64, buffer: f64, normalize: bool) -> Result<(), Failure> {
        let data = self.buffers.get(&(buffer as u32)).cloned();
        let node = self.node(id)?;
        let msg = if node.kind == Kind::Convolver {
            node.data_channels = data.as_ref().map_or(0, |data| data.channels.len());
            Msg::Convolver(data.map(|data| Box::new(Convolver::new(&data.channels, if normalize { normalization(&data) } else { 1.0 }))))
        } else {
            node.data_channels = data.as_ref().map_or(1, |data| data.channels.len().max(1));
            Msg::Buffer(data)
        };
        self.dirty = true;
        self.send(id as u32, msg);
        Ok(())
    }

    pub fn set_loop(&mut self, id: f64, on: bool, start: f64, end: f64) -> Result<(), Failure> {
        self.node(id)?;
        self.send(id as u32, Msg::Loop { on, start, end });
        Ok(())
    }

    /// OscillatorNode.type, or its PeriodicWave when `kind` is "custom".
    pub fn set_oscillator(&mut self, id: f64, kind: u32, wave: f64) -> Result<(), Failure> {
        self.node(id)?;
        let wave = match kind {
            nodes::OSC_SINE => None,
            nodes::OSC_CUSTOM => Some(self.waves.get(&(wave as u32)).cloned().ok_or_else(|| invalid_state("The PeriodicWave does not exist."))?),
            _ => Some(self.basic_waves[(kind - 1).min(2) as usize].get_or_insert_with(|| Arc::new(Wave::basic(kind))).clone()),
        };
        self.send(id as u32, Msg::OscType { kind, wave });
        Ok(())
    }

    pub fn set_biquad_type(&mut self, id: f64, kind: u32) -> Result<(), Failure> {
        self.node(id)?.biquad_type = kind;
        self.send(id as u32, Msg::BiquadType(kind));
        Ok(())
    }

    pub fn set_panner(&mut self, id: f64, settings: PannerSettings) -> Result<(), Failure> {
        self.node(id)?;
        self.send(id as u32, Msg::Panner(settings));
        Ok(())
    }

    /// WaveShaperNode.curve; empty for none.
    pub fn set_curve(&mut self, id: f64, curve: &[f32]) -> Result<(), Failure> {
        self.node(id)?;
        self.send(id as u32, Msg::Curve(if curve.is_empty() { None } else { Some(curve.into()) }));
        Ok(())
    }

    pub fn analyser(&mut self, id: f64) -> Result<&mut AnalyserState, Failure> {
        self.node(id)?.analyser.as_mut().ok_or_else(|| invalid_state("The node is not an AnalyserNode."))
    }

    pub fn reduction(&mut self, id: f64) -> Result<f32, Failure> {
        Ok(self.node(id)?.reduction.as_ref().map_or(0.0, |bits| f32::from_bits(bits.load(Ordering::Relaxed))))
    }

    /// getFrequencyResponse of a BiquadFilterNode or an IIRFilterNode.
    pub fn frequency_response(&mut self, id: f64, frequencies: &[f32]) -> Result<Vec<(f32, f32)>, Failure> {
        let now = self.now();
        let sample_rate = self.sample_rate;
        let node = self.node(id)?;
        let (feedforward, feedback) = match &node.iir {
            Some((feedforward, feedback)) => (feedforward.clone(), feedback.clone()),
            None => {
                let value = |index: usize| node.params[index].timeline.value_at(now) as f64;
                let hertz = value(0) * 2f64.powf(value(1) / 1200.0);
                let [b0, b1, b2, a1, a2] = nodes::biquad_coefficients(node.biquad_type, hertz, value(2), value(3), sample_rate);
                (vec![b0, b1, b2], vec![1.0, a1, a2])
            }
        };
        Ok(frequencies.iter().map(|&frequency| nodes::frequency_response(&feedforward, &feedback, frequency as f64, sample_rate)).collect())
    }

    pub fn add_buffer(&mut self, data: BufferData) -> u32 {
        let id = self.next_buffer;
        self.next_buffer += 1;
        self.buffers.insert(id, Arc::new(data));
        id
    }

    pub fn add_wave(&mut self, wave: Wave) -> u32 {
        let id = self.next_wave;
        self.next_wave += 1;
        self.waves.insert(id, Arc::new(wave));
        id
    }

    pub fn release_wave(&mut self, id: f64) {
        self.waves.remove(&(id as u32));
    }

    // ----------------------------------------------------- the audio thread

    /// A source ended, or a node has played out.
    pub fn ended(&mut self, id: u32, retired: bool) {
        if let Some(node) = self.nodes.get_mut(id as usize).and_then(Option::as_mut) {
            if retired {
                node.retired = true;
            } else {
                node.active = false;
            }
            self.dirty = true;
        }
    }

    /// Sends what was collected to the audio thread, with a new plan when
    /// the shape of the graph changed, and frees what the audio thread
    /// handed back.
    pub fn flush(&mut self) {
        if self.dirty {
            self.dirty = false;
            self.collect();
            self.plan();
        }
        if !self.pending.is_empty() {
            let mut queue = self.shared.queue.lock().unwrap();
            queue.append(&mut self.pending);
        }
        let garbage = {
            let mut garbage = self.shared.garbage.lock().unwrap();
            if garbage.is_empty() { Vec::new() } else { std::mem::replace(&mut *garbage, Vec::with_capacity(1024)) }
        };
        drop(garbage);
    }

    /// The frames of silence after which a node of a kind has nothing more to play.
    fn tail(&self, node: &CNode) -> Option<u64> {
        let quanta = |frames: f64| frames as u64 + 2 * QUANTUM as u64;
        match node.kind {
            Kind::Delay => Some(quanta(node.max_delay_frames)),
            // The response is as long as a buffer may be; the silence itself is what counts.
            Kind::Convolver | Kind::BiquadFilter | Kind::IirFilter | Kind::DynamicsCompressor => Some(quanta(0.05 * self.sample_rate)),
            _ => None,
        }
    }

    /// Removes the nodes that can make no sound any more: no object of the
    /// page stands for them, they are no playing source, and no such node
    /// feeds them.  A node that may still ring (a delay, a filter) is first
    /// left to play out.
    fn collect(&mut self) {
        loop {
            let count = self.nodes.len();
            let mut live = vec![false; count];
            let mut stack: Vec<usize> = Vec::new();
            for (id, node) in self.nodes.iter().enumerate() {
                let Some(node) = node else { continue };
                if node.referenced || node.active || (node.retiring && !node.retired) || id as u32 == DESTINATION || id as u32 == LISTENER {
                    live[id] = true;
                    stack.push(id);
                }
            }
            // What a live node feeds is live too: it carries the sound on.
            while let Some(id) = stack.pop() {
                let Some(node) = &self.nodes[id] else { continue };
                for target in &node.targets {
                    let next = target.node as usize;
                    if next < count && !live[next] {
                        live[next] = true;
                        stack.push(next);
                    }
                }
            }
            let dead: Vec<u32> = (0..count).filter(|&id| self.nodes[id].is_some() && !live[id]).map(|id| id as u32).collect();
            let mut retiring = false;
            for &id in &dead {
                let Some(node) = self.nodes[id as usize].as_ref() else { continue };
                if node.retired || node.retiring {
                    continue;
                }
                if let Some(tail) = self.tail(node) {
                    if let Some(node) = self.nodes[id as usize].as_mut() {
                        node.retiring = true;
                    }
                    self.send(id, Msg::Retire { tail });
                    retiring = true;
                }
            }
            // The nodes that play out keep alive what they feed: look again.
            if retiring {
                continue;
            }
            for id in dead {
                self.remove(id);
            }
            return;
        }
    }

    /// Works out the order of rendering and the channels of every bus, and
    /// tells the audio thread what changed.
    fn plan(&mut self) {
        let count = self.nodes.len();
        let is_delay = |nodes: &[Option<CNode>], id: usize| nodes[id].as_ref().is_some_and(|node| node.kind == Kind::Delay);
        // What a node needs rendered before it.
        let feeders = |nodes: &[Option<CNode>], id: usize, with_inputs: bool| -> Vec<usize> {
            let Some(node) = &nodes[id] else { return Vec::new() };
            let mut list: Vec<usize> = Vec::new();
            if with_inputs {
                list.extend(node.inputs.iter().flatten().map(|&(source, _)| source as usize));
            }
            list.extend(node.param_inputs.iter().flatten().map(|&(source, _)| source as usize));
            if node.kind == Kind::Panner {
                list.push(LISTENER as usize);
            }
            list.retain(|&source| source < count && nodes[source].is_some());
            list
        };

        // A DelayNode in a cycle is split: its output does not wait for its input.
        let all: Vec<Vec<usize>> = (0..count).map(|id| feeders(&self.nodes, id, true)).collect();
        let cyclic = in_cycles(&all);
        let split: Vec<bool> = (0..count).map(|id| cyclic[id] && is_delay(&self.nodes, id)).collect();
        // What is still in a cycle after that has no delay in it: the standard mutes it.
        let needs: Vec<Vec<usize>> = (0..count).map(|id| feeders(&self.nodes, id, !split[id])).collect();
        let muted = in_cycles(&needs);

        // The order: every node after what it needs.  Depth first, without recursion.
        let mut order: Vec<Step> = Vec::new();
        let mut sequence: Vec<usize> = Vec::new();
        let mut state = vec![0u8; count];
        for root in 0..count {
            if self.nodes[root].is_none() || state[root] != 0 {
                continue;
            }
            let mut stack = vec![(root, 0usize)];
            state[root] = 1;
            while let Some(&mut (id, ref mut next)) = stack.last_mut() {
                if let Some(&feeder) = needs[id].get(*next) {
                    *next += 1;
                    if state[feeder] == 0 {
                        state[feeder] = 1;
                        stack.push((feeder, 0));
                    }
                } else {
                    state[id] = 2;
                    sequence.push(id);
                    order.push(if split[id] { Step::DelayRead(id as u32) } else { Step::Process(id as u32) });
                    stack.pop();
                }
            }
        }
        for id in 0..count {
            if split[id] {
                order.push(Step::DelayWrite(id as u32));
            }
        }

        // The channels of every bus.  A split delay learns the channels of
        // its input after its output was used, so go round until nothing changes.
        let mut out_channels: Vec<Vec<usize>> = (0..count).map(|id| vec![1; self.nodes[id].as_ref().map_or(0, |node| node.outputs)]).collect();
        let mut in_channels: Vec<Vec<usize>> = (0..count).map(|id| vec![1; self.nodes[id].as_ref().map_or(0, |node| node.inputs.len())]).collect();
        for _ in 0..MAX_CHANNELS + 2 {
            let mut changed = false;
            for &id in &sequence {
                let Some(node) = &self.nodes[id] else { continue };
                for (index, sources) in node.inputs.iter().enumerate() {
                    let connected = sources.iter().map(|&(source, output)| out_channels.get(source as usize).and_then(|outputs| outputs.get(output as usize)).copied().unwrap_or(1)).max().unwrap_or(1);
                    in_channels[id][index] = match node.mode {
                        Mode::Max => connected,
                        Mode::ClampedMax => connected.min(node.channel_count),
                        Mode::Explicit => node.channel_count,
                    }
                    .clamp(1, MAX_CHANNELS);
                }
                let first = in_channels[id].first().copied().unwrap_or(1);
                let outputs: Vec<usize> = match node.kind {
                    Kind::Listener => Vec::new(),
                    Kind::BufferSource => vec![node.data_channels.clamp(1, MAX_CHANNELS)],
                    Kind::Oscillator | Kind::ConstantSource => vec![1],
                    Kind::StereoPanner | Kind::Panner => vec![2],
                    // A mono input and a mono response give mono; everything else is stereo.
                    Kind::Convolver => vec![if first == 1 && node.data_channels <= 1 { 1 } else { 2 }],
                    Kind::ChannelSplitter => vec![1; node.outputs],
                    Kind::ChannelMerger => vec![node.inputs.len()],
                    _ => vec![first],
                };
                if outputs != out_channels[id] {
                    out_channels[id] = outputs;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        let mut layouts = Vec::new();
        for id in 0..count {
            let Some(node) = self.nodes[id].as_mut() else { continue };
            let sent = Sent {
                inputs: node.inputs.iter().enumerate().map(|(index, sources)| (in_channels[id][index], sources.clone())).collect(),
                param_inputs: node.param_inputs.clone(),
                outputs: out_channels[id].clone(),
                speakers: node.speakers,
                muted: muted[id],
            };
            if node.sent.as_ref() == Some(&sent) {
                continue;
            }
            let mut delay_lines = Vec::new();
            if node.kind == Kind::Delay {
                let wanted = sent.inputs[0].0;
                let length = nodes::Delay::ring_length(node.max_delay_frames);
                while node.delay_lines < wanted {
                    delay_lines.push(vec![0.0; length]);
                    node.delay_lines += 1;
                }
            }
            layouts.push(Layout {
                id: id as u32,
                inputs: sent.inputs.iter().map(|(channels, sources)| Input { bus: Bus::new(*channels), sources: sources.clone() }).collect(),
                param_sources: sent.param_inputs.clone(),
                outputs: sent.outputs.iter().map(|&channels| Bus::new(channels)).collect(),
                speakers: sent.speakers,
                muted: sent.muted,
                delay_lines,
            });
            node.sent = Some(sent);
        }
        self.pending.push(Command::Plan(Box::new(Plan { order, layouts })));
    }
}

/// For each node whether it is in a cycle of `feeders` (a node that feeds itself is).
/// Tarjan's algorithm for strongly connected components, without recursion:
/// a page may chain more nodes than the stack has room for calls.
fn in_cycles(feeders: &[Vec<usize>]) -> Vec<bool> {
    const NONE: usize = usize::MAX;
    let count = feeders.len();
    let mut index = vec![NONE; count];
    let mut low = vec![0usize; count];
    let mut on_stack = vec![false; count];
    let mut cyclic = vec![false; count];
    let mut stack: Vec<usize> = Vec::new();
    let mut next_index = 0;
    for root in 0..count {
        if index[root] != NONE {
            continue;
        }
        let mut calls = vec![(root, 0usize)];
        while let Some(&mut (v, ref mut edge)) = calls.last_mut() {
            if index[v] == NONE {
                index[v] = next_index;
                low[v] = next_index;
                next_index += 1;
                stack.push(v);
                on_stack[v] = true;
            }
            if let Some(&w) = feeders[v].get(*edge) {
                *edge += 1;
                if w == v {
                    cyclic[v] = true;
                } else if index[w] == NONE {
                    calls.push((w, 0));
                } else if on_stack[w] {
                    low[v] = low[v].min(index[w]);
                }
                continue;
            }
            // Every edge of v was followed.
            if low[v] == index[v] {
                let first = stack.iter().rposition(|&w| w == v).unwrap_or(0);
                let component = stack.split_off(first);
                for &w in &component {
                    on_stack[w] = false;
                    if component.len() > 1 {
                        cyclic[w] = true;
                    }
                }
            }
            calls.pop();
            if let Some(&(parent, _)) = calls.last() {
                low[parent] = low[parent].min(low[v]);
            }
        }
    }
    cyclic
}

/// The factor of ConvolverNode.normalize, as the standard computes it.
fn normalization(buffer: &BufferData) -> f32 {
    const GAIN_CALIBRATION: f64 = 0.00125;
    const GAIN_CALIBRATION_SAMPLE_RATE: f64 = 44100.0;
    const MIN_POWER: f64 = 0.000125;
    let channels = buffer.channels.len();
    let sum: f64 = buffer.channels.iter().flatten().map(|&sample| sample as f64 * sample as f64).sum();
    let mut power = (sum / (channels * buffer.length).max(1) as f64).sqrt();
    if !power.is_finite() || power < MIN_POWER {
        power = MIN_POWER;
    }
    let mut scale = 1.0 / power * GAIN_CALIBRATION;
    if buffer.sample_rate > 0.0 {
        scale *= GAIN_CALIBRATION_SAMPLE_RATE / buffer.sample_rate;
    }
    // A response of four channels is played twice on each side.
    if channels == 4 {
        scale *= 0.5;
    }
    scale as f32
}

impl AnalyserState {
    /// The newest fftSize frames.
    pub fn time_domain(&self) -> Vec<f32> {
        let mut data = vec![0.0; self.fft_size];
        self.shared.read(&mut data);
        data
    }

    pub fn set_fft_size(&mut self, size: usize) {
        if size != self.fft_size {
            self.fft_size = size;
            self.smoothed.clear();
            self.computed_at = None;
        }
    }

    /// The smoothed spectrum, as the standard computes it: a Blackman
    /// window, the FFT, the magnitudes divided by the size, and smoothing
    /// over time.  Asked twice within one render quantum it is the same.
    pub fn spectrum(&mut self) -> &[f32] {
        let written = self.shared.written();
        let size = self.fft_size;
        if self.computed_at == Some(written) && self.smoothed.len() == size / 2 {
            return &self.smoothed;
        }
        self.computed_at = Some(written);
        if self.smoothed.len() != size / 2 {
            self.smoothed = vec![0.0; size / 2];
        }
        if self.fft.as_ref().is_none_or(|fft| fft.size() != size) {
            self.fft = Some(Fft::new(size));
        }
        let mut re = self.time_domain();
        let mut im = vec![0.0f32; size];
        let (a0, a1, a2) = (0.42, 0.5, 0.08);
        for (n, sample) in re.iter_mut().enumerate() {
            let x = 2.0 * std::f64::consts::PI * n as f64 / size as f64;
            *sample *= (a0 - a1 * x.cos() + a2 * (2.0 * x).cos()) as f32;
        }
        if let Some(fft) = &self.fft {
            fft.forward(&mut re, &mut im);
        }
        let tau = self.smoothing as f32;
        for (k, smoothed) in self.smoothed.iter_mut().enumerate() {
            let magnitude = (re[k] * re[k] + im[k] * im[k]).sqrt() / size as f32;
            let value = tau * *smoothed + (1.0 - tau) * magnitude;
            *smoothed = if value.is_finite() { value } else { 0.0 };
        }
        &self.smoothed
    }
}
