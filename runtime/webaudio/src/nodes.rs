// The audio nodes as the audio thread has them: what each does with one
// render quantum (128 frames).
//
// Rules for everything here, because it runs on the audio thread:
// - no allocation and no lock: the memory a node needs is made on the
//   page's thread and arrives in the node or in a message;
// - a message that replaces something (a buffer, a curve) leaves the old
//   thing in the message, which goes back to the page's thread to be freed.

use crate::QUANTUM;
use crate::buffer::BufferData;
use crate::convolver::Convolver;
use crate::mix::{Bus, mix_add_mono};
use crate::param::{Reader, Timeline};
use crate::wave::Wave;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};

pub const OSC_SINE: u32 = 0;
pub const OSC_SQUARE: u32 = 1;
pub const OSC_SAWTOOTH: u32 = 2;
pub const OSC_TRIANGLE: u32 = 3;
pub const OSC_CUSTOM: u32 = 4;

/// An AudioParam of a node.
pub struct Param {
    pub reader: Reader,
    /// The outputs connected to the param: (node, output).
    pub sources: Vec<(u32, u32)>,
    /// The computed values of this quantum.
    pub values: [f32; QUANTUM],
    /// They are all the same.
    pub constant: bool,
    pub a_rate: bool,
    pub min: f32,
    pub max: f32,
    pub default: f32,
}

impl Param {
    pub fn new(default: f32, min: f32, max: f32, a_rate: bool) -> Param {
        let mut reader = Reader::default();
        reader.timeline.base = default;
        Param { reader, sources: Vec::new(), values: [default; QUANTUM], constant: true, a_rate, min, max, default }
    }

    /// The value of a k-rate param, or the first of the quantum.
    pub fn value(&self) -> f32 {
        self.values[0]
    }
}

pub struct Input {
    /// What the connected outputs add up to in this quantum.
    pub bus: Bus,
    pub sources: Vec<(u32, u32)>,
}

/// A node that nothing refers to any more plays out and is then removed.
pub struct Retire {
    /// The frames of silence, in and out, after which it is done.
    pub tail: u64,
    pub quiet: u64,
}

pub struct Node {
    pub proc: Proc,
    pub inputs: Vec<Input>,
    pub params: Vec<Param>,
    pub outputs: Vec<Bus>,
    /// channelInterpretation is "speakers".
    pub speakers: bool,
    /// In a cycle without a DelayNode: the standard mutes such a node.
    pub muted: bool,
    pub retire: Option<Retire>,
}

/// What a node works on in one quantum.
pub struct Io<'a> {
    pub inputs: &'a [Input],
    pub params: &'a [Param],
    pub outputs: &'a mut [Bus],
    /// The first frame of the quantum, counted from the start of the context.
    pub frame: u64,
    pub sample_rate: f64,
    /// The params of the AudioListener, for a PannerNode.
    pub listener: Option<&'a [Param]>,
}

/// A change of a node, from the page's thread.
pub enum Msg {
    Timeline { param: u32, timeline: Timeline },
    /// The value of a param without automation.
    Base { param: u32, value: f32 },
    Rate { param: u32, a_rate: bool },
    Start { when: f64, offset: f64, duration: f64 },
    Stop { when: f64 },
    Buffer(Option<Arc<BufferData>>),
    Loop { on: bool, start: f64, end: f64 },
    OscType { kind: u32, wave: Option<Arc<Wave>> },
    BiquadType(u32),
    Curve(Option<Arc<[f32]>>),
    Panner(PannerSettings),
    Convolver(Option<Box<Convolver>>),
    Retire { tail: u64 },
}

impl Msg {
    /// Whether dropping the message frees memory, which the audio thread must not do.
    pub fn owns_memory(&self) -> bool {
        match self {
            Msg::Timeline { timeline, .. } => timeline.events.capacity() > 0,
            Msg::Buffer(buffer) => buffer.is_some(),
            Msg::OscType { wave, .. } => wave.is_some(),
            Msg::Curve(curve) => curve.is_some(),
            Msg::Convolver(convolver) => convolver.is_some(),
            _ => false,
        }
    }
}

/// When a source plays (AudioScheduledSourceNode).
pub struct Sched {
    pub start: f64,
    pub stop: f64,
    pub ended: bool,
}

/// The first of the 128 frames whose time is at or after `time`; 128 when none is.
fn first_at_or_after(time: f64, frame: u64, sample_rate: f64) -> usize {
    if time == f64::INFINITY {
        return QUANTUM;
    }
    let mut n = ((time * sample_rate).ceil() - frame as f64).clamp(0.0, QUANTUM as f64) as usize;
    // The product above is rounded.  The standard compares times, so make sure of it.
    while n > 0 && (frame + n as u64 - 1) as f64 / sample_rate >= time {
        n -= 1;
    }
    while n < QUANTUM && ((frame + n as u64) as f64 / sample_rate) < time {
        n += 1;
    }
    n
}

impl Sched {
    pub fn new() -> Sched {
        Sched { start: f64::INFINITY, stop: f64::INFINITY, ended: false }
    }

    /// The frames of the quantum in which the source plays: from the first to before the second.
    fn range(&self, frame: u64, sample_rate: f64) -> (usize, usize) {
        if self.ended {
            return (QUANTUM, QUANTUM);
        }
        let begin = first_at_or_after(self.start, frame, sample_rate);
        let end = first_at_or_after(self.stop, frame, sample_rate);
        (begin.min(end), end)
    }

    /// Whether the stop time lies in or before this quantum.  Call at its end.
    fn stops(&mut self, frame: u64, sample_rate: f64) -> bool {
        if self.ended || self.start == f64::INFINITY || ((frame + QUANTUM as u64) as f64 / sample_rate) < self.stop {
            return false;
        }
        self.ended = true;
        true
    }
}

pub struct BufferSource {
    pub sched: Sched,
    pub buffer: Option<Arc<BufferData>>,
    pub looping: bool,
    /// In seconds, as the page gave them.
    pub loop_start: f64,
    pub loop_end: f64,
    pub offset: f64,
    pub duration: f64,
    /// Where the playhead is, in frames of the buffer.
    position: f64,
    /// Where it started.
    first_position: f64,
    /// The frames of the buffer played so far.
    elapsed: f64,
    started: bool,
    entered_loop: bool,
}

impl BufferSource {
    pub fn new() -> BufferSource {
        BufferSource {
            sched: Sched::new(),
            buffer: None,
            looping: false,
            loop_start: 0.0,
            loop_end: 0.0,
            offset: 0.0,
            duration: f64::INFINITY,
            position: 0.0,
            first_position: 0.0,
            elapsed: 0.0,
            started: false,
            entered_loop: false,
        }
    }

    /// The playback algorithm of the standard
    /// (https://webaudio.github.io/web-audio-api/#playback-AudioBufferSourceNode),
    /// with the playhead counted in frames of the buffer: at a rate of 1 and
    /// equal sample rates it then steps by exactly one frame.
    fn process(&mut self, io: &mut Io) -> bool {
        let out = &mut io.outputs[0];
        let (begin, end) = self.sched.range(io.frame, io.sample_rate);
        let Some(buffer) = self.buffer.as_ref().filter(|buffer| buffer.length > 0) else {
            out.clear();
            // Without a buffer a source that has started ends at once.
            if begin < QUANTUM && !self.sched.ended {
                self.sched.ended = true;
                return true;
            }
            return false;
        };
        if begin >= end {
            out.clear();
            return self.sched.stops(io.frame, io.sample_rate);
        }
        let rate = io.params[0].value() as f64 * 2f64.powf(io.params[1].value() as f64 / 1200.0);
        let rate = if rate.is_finite() { rate } else { 0.0 };
        let length = buffer.length as f64;
        let (loop_start, loop_end) = if self.looping && self.loop_start >= 0.0 && self.loop_end > 0.0 && self.loop_start < self.loop_end {
            (whole_frames(self.loop_start * buffer.sample_rate), whole_frames(self.loop_end * buffer.sample_rate).min(length))
        } else {
            (0.0, length)
        };
        if !self.looping {
            self.entered_loop = false;
        }
        let step = rate * buffer.sample_rate / io.sample_rate;
        let duration = whole_frames(self.duration * buffer.sample_rate);

        // Where the playhead is at each frame; NaN where the source is silent.
        let mut positions = [f64::NAN; QUANTUM];
        let mut finished = false;
        for position in &mut positions[begin..end] {
            if self.elapsed >= duration {
                finished = true;
                break;
            }
            if !self.started {
                self.position = whole_frames(self.offset * buffer.sample_rate);
                if self.looping && rate >= 0.0 && self.position >= loop_end {
                    self.position = loop_end;
                }
                if self.looping && rate < 0.0 && self.position < loop_start {
                    self.position = loop_start;
                }
                self.first_position = self.position;
                self.started = true;
            }
            if self.looping {
                if !self.entered_loop {
                    let from_before = self.first_position < loop_end && self.position >= loop_start;
                    let from_after = self.first_position >= loop_end && self.position < loop_end;
                    self.entered_loop = from_before || from_after;
                }
                let span = loop_end - loop_start;
                if self.entered_loop && span > 0.0 {
                    if self.position >= loop_end {
                        self.position = loop_start + (self.position - loop_start) % span;
                    } else if self.position < loop_start {
                        self.position = loop_end - (loop_end - self.position) % span;
                    }
                }
            }
            if self.position >= 0.0 && self.position < length {
                *position = self.position;
            } else if !self.looping {
                // Past the end, or before the start when played backwards.
                finished = (rate >= 0.0 && self.position >= length) || (rate < 0.0 && self.position < 0.0);
                if finished {
                    break;
                }
            }
            self.position += step;
            self.elapsed += step;
        }

        out.silent = false;
        let wrap = if self.looping { Some(loop_start.max(0.0) as usize) } else { None };
        for c in 0..out.channels {
            let channel = out.channel_mut(c);
            let Some(data) = buffer.channels.get(c) else {
                channel.fill(0.0);
                continue;
            };
            for (sample, &position) in channel.iter_mut().zip(&positions) {
                *sample = if position.is_nan() { 0.0 } else { read(data, position, wrap) };
            }
        }
        if finished && !self.sched.ended {
            self.sched.ended = true;
            return true;
        }
        self.sched.stops(io.frame, io.sample_rate)
    }
}

/// A time of the page as frames of a buffer.  A page computes such a time
/// from a number of frames (frames / sampleRate), and the product gives the
/// number back with a rounding error, a little below it as often as above.
/// So a product that is a whole number but for that error is that number;
/// else a duration of 200 frames would play 201.
fn whole_frames(frames: f64) -> f64 {
    let nearest = frames.round();
    if (frames - nearest).abs() <= nearest.abs() * 4.0 * f64::EPSILON {
        nearest
    } else {
        frames
    }
}

/// The value of `data` at a position between two frames: a straight line
/// between them.  After the last frame comes the first of the loop, or silence.
fn read(data: &[f32], position: f64, wrap: Option<usize>) -> f32 {
    let index = position as usize;
    let fraction = position - index as f64;
    let a = data[index];
    if fraction == 0.0 {
        return a;
    }
    let b = match data.get(index + 1) {
        Some(&b) => b,
        None => wrap.and_then(|first| data.get(first).copied()).unwrap_or(0.0),
    };
    (a as f64 + (b as f64 - a as f64) * fraction) as f32
}

pub struct Oscillator {
    pub sched: Sched,
    pub kind: u32,
    /// The table of every type but the sine.
    pub wave: Option<Arc<Wave>>,
    /// 0 to 1: one period.
    phase: f64,
}

impl Oscillator {
    pub fn new() -> Oscillator {
        Oscillator { sched: Sched::new(), kind: OSC_SINE, wave: None, phase: 0.0 }
    }

    fn process(&mut self, io: &mut Io) -> bool {
        let out = &mut io.outputs[0];
        let (begin, end) = self.sched.range(io.frame, io.sample_rate);
        if begin >= end {
            out.clear();
            return self.sched.stops(io.frame, io.sample_rate);
        }
        out.silent = false;
        let (frequency, detune) = (&io.params[0], &io.params[1]);
        let nyquist = io.sample_rate / 2.0;
        let channel = out.channel_mut(0);
        channel[..begin].fill(0.0);
        channel[end..].fill(0.0);
        let constant_detune = 2f64.powf(detune.value() as f64 / 1200.0);
        for i in begin..end {
            let factor = if detune.constant { constant_detune } else { 2f64.powf(detune.values[i] as f64 / 1200.0) };
            let hertz = frequency.values[i] as f64 * factor;
            channel[i] = match &self.wave {
                Some(wave) if self.kind != OSC_SINE => wave.sample(self.phase, hertz, nyquist),
                _ => (2.0 * std::f64::consts::PI * self.phase).sin() as f32,
            };
            self.phase += hertz / io.sample_rate;
            self.phase -= self.phase.floor();
        }
        self.sched.stops(io.frame, io.sample_rate)
    }
}

fn constant_source(sched: &mut Sched, io: &mut Io) -> bool {
    let out = &mut io.outputs[0];
    let (begin, end) = sched.range(io.frame, io.sample_rate);
    if begin >= end {
        out.clear();
        return sched.stops(io.frame, io.sample_rate);
    }
    out.silent = false;
    let channel = out.channel_mut(0);
    channel[..begin].fill(0.0);
    channel[end..].fill(0.0);
    channel[begin..end].copy_from_slice(&io.params[0].values[begin..end]);
    sched.stops(io.frame, io.sample_rate)
}

/// Copies the input to the output; channels the input lacks are silent.
fn pass(input: &Bus, out: &mut Bus) {
    if input.silent {
        out.clear();
        return;
    }
    out.silent = false;
    for c in 0..out.channels {
        if c < input.channels {
            out.channel_mut(c).copy_from_slice(input.channel(c));
        } else {
            out.channel_mut(c).fill(0.0);
        }
    }
}

fn gain(io: &mut Io) {
    let (input, out, gain) = (&io.inputs[0].bus, &mut io.outputs[0], &io.params[0]);
    pass(input, out);
    if out.silent {
        return;
    }
    for c in 0..out.channels.min(input.channels) {
        let channel = out.channel_mut(c);
        if gain.constant {
            let gain = gain.value();
            channel.iter_mut().for_each(|sample| *sample *= gain);
        } else {
            channel.iter_mut().zip(&gain.values).for_each(|(sample, gain)| *sample *= gain);
        }
    }
}

// ---------------------------------------------------------------- filters

pub const BIQUAD_LOWPASS: u32 = 0;
pub const BIQUAD_HIGHPASS: u32 = 1;
pub const BIQUAD_BANDPASS: u32 = 2;
pub const BIQUAD_LOWSHELF: u32 = 3;
pub const BIQUAD_HIGHSHELF: u32 = 4;
pub const BIQUAD_PEAKING: u32 = 5;
pub const BIQUAD_NOTCH: u32 = 6;
pub const BIQUAD_ALLPASS: u32 = 7;

/// b0, b1, b2, a1, a2 of a BiquadFilterNode, divided by a0
/// (https://webaudio.github.io/web-audio-api/#filters-characteristics).
/// `frequency` already has the detune in it.
pub fn biquad_coefficients(kind: u32, frequency: f64, q: f64, gain: f64, sample_rate: f64) -> [f64; 5] {
    let nyquist = sample_rate / 2.0;
    let a = 10f64.powf(gain / 40.0);
    const PASS: [f64; 5] = [1.0, 0.0, 0.0, 0.0, 0.0];
    const NOTHING: [f64; 5] = [0.0; 5];
    let scaled = [a * a, 0.0, 0.0, 0.0, 0.0];
    // At the ends of the range the formulas put poles on the unit circle.
    // These are the limits they have there.
    let (low, high) = (!(frequency > 0.0), frequency >= nyquist);
    if low || high {
        return match kind {
            BIQUAD_LOWPASS => if high { PASS } else { NOTHING },
            BIQUAD_HIGHPASS => if high { NOTHING } else { PASS },
            BIQUAD_BANDPASS => NOTHING,
            BIQUAD_LOWSHELF => if high { scaled } else { PASS },
            BIQUAD_HIGHSHELF => if high { PASS } else { scaled },
            _ => PASS,
        };
    }
    let w0 = 2.0 * std::f64::consts::PI * frequency / sample_rate;
    let (sin, cos) = w0.sin_cos();
    let alpha_q = if q > 0.0 { sin / (2.0 * q) } else { f64::INFINITY };
    let alpha_q_db = sin / (2.0 * 10f64.powf(q / 20.0));
    let alpha_s = sin / 2.0 * std::f64::consts::SQRT_2;
    let root = 2.0 * alpha_s * a.sqrt();
    if !alpha_q.is_finite() {
        // Q is zero: again the limits of the formulas.
        match kind {
            BIQUAD_BANDPASS => return PASS,
            BIQUAD_NOTCH => return NOTHING,
            BIQUAD_ALLPASS => return [-1.0, 0.0, 0.0, 0.0, 0.0],
            BIQUAD_PEAKING => return scaled,
            _ => {}
        }
    }
    let (b0, b1, b2, a0, a1, a2) = match kind {
        BIQUAD_LOWPASS => ((1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0, 1.0 + alpha_q_db, -2.0 * cos, 1.0 - alpha_q_db),
        BIQUAD_HIGHPASS => ((1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0, 1.0 + alpha_q_db, -2.0 * cos, 1.0 - alpha_q_db),
        BIQUAD_BANDPASS => (alpha_q, 0.0, -alpha_q, 1.0 + alpha_q, -2.0 * cos, 1.0 - alpha_q),
        BIQUAD_NOTCH => (1.0, -2.0 * cos, 1.0, 1.0 + alpha_q, -2.0 * cos, 1.0 - alpha_q),
        BIQUAD_ALLPASS => (1.0 - alpha_q, -2.0 * cos, 1.0 + alpha_q, 1.0 + alpha_q, -2.0 * cos, 1.0 - alpha_q),
        BIQUAD_PEAKING => (1.0 + alpha_q * a, -2.0 * cos, 1.0 - alpha_q * a, 1.0 + alpha_q / a, -2.0 * cos, 1.0 - alpha_q / a),
        BIQUAD_LOWSHELF => (
            a * ((a + 1.0) - (a - 1.0) * cos + root),
            2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
            a * ((a + 1.0) - (a - 1.0) * cos - root),
            (a + 1.0) + (a - 1.0) * cos + root,
            -2.0 * ((a - 1.0) + (a + 1.0) * cos),
            (a + 1.0) + (a - 1.0) * cos - root,
        ),
        _ => (
            a * ((a + 1.0) + (a - 1.0) * cos + root),
            -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
            a * ((a + 1.0) + (a - 1.0) * cos - root),
            (a + 1.0) - (a - 1.0) * cos + root,
            2.0 * ((a - 1.0) - (a + 1.0) * cos),
            (a + 1.0) - (a - 1.0) * cos - root,
        ),
    };
    [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]
}

/// The magnitude and phase of sum(b[k] z^-k) / sum(a[k] z^-k) at `frequency`;
/// NaN outside 0 to half the sample rate, as the standard says.
pub fn frequency_response(feedforward: &[f64], feedback: &[f64], frequency: f64, sample_rate: f64) -> (f32, f32) {
    if !(frequency >= 0.0 && frequency <= sample_rate / 2.0) {
        return (f32::NAN, f32::NAN);
    }
    let w = -2.0 * std::f64::consts::PI * frequency / sample_rate;
    let sum = |terms: &[f64]| terms.iter().enumerate().fold((0.0, 0.0), |(re, im), (k, c)| (re + c * (w * k as f64).cos(), im + c * (w * k as f64).sin()));
    let (nr, ni) = sum(feedforward);
    let (dr, di) = sum(feedback);
    let d = dr * dr + di * di;
    let (re, im) = ((nr * dr + ni * di) / d, (ni * dr - nr * di) / d);
    ((re * re + im * im).sqrt() as f32, im.atan2(re) as f32)
}

pub struct Biquad {
    pub kind: u32,
    /// Per channel: the two inputs and the two outputs before.
    state: [[f64; 4]; crate::MAX_CHANNELS],
}

impl Biquad {
    pub fn new() -> Biquad {
        Biquad { kind: BIQUAD_LOWPASS, state: [[0.0; 4]; crate::MAX_CHANNELS] }
    }

    fn process(&mut self, io: &mut Io) {
        let (input, out) = (&io.inputs[0].bus, &mut io.outputs[0]);
        let channels = out.channels.min(crate::MAX_CHANNELS);
        let ringing = self.state[..channels].iter().any(|state| state.iter().any(|value| *value != 0.0));
        if input.silent && !ringing {
            out.clear();
            return;
        }
        out.silent = false;
        let (frequency, detune, q, gain) = (&io.params[0], &io.params[1], &io.params[2], &io.params[3]);
        let coefficients = |i: usize| {
            let hertz = frequency.values[i] as f64 * 2f64.powf(detune.values[i] as f64 / 1200.0);
            biquad_coefficients(self.kind, hertz, q.values[i] as f64, gain.values[i] as f64, io.sample_rate)
        };
        let fixed = frequency.constant && detune.constant && q.constant && gain.constant;
        let first = coefficients(0);
        for c in 0..channels {
            let [mut x1, mut x2, mut y1, mut y2] = self.state[c];
            let channel = out.channel_mut(c);
            for i in 0..QUANTUM {
                let [b0, b1, b2, a1, a2] = if fixed { first } else { coefficients(i) };
                let x = if c < input.channels && !input.silent { input.channel(c)[i] as f64 } else { 0.0 };
                let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
                (x2, x1, y2, y1) = (x1, x, y1, y);
                channel[i] = y as f32;
            }
            // What is left of a sound that ended is far below what a float holds: let it end.
            if input.silent && y1.abs() < 1e-20 && y2.abs() < 1e-20 {
                (x1, x2, y1, y2) = (0.0, 0.0, 0.0, 0.0);
            }
            self.state[c] = [x1, x2, y1, y2];
        }
    }
}

/// The inputs and outputs an IIRFilterNode looks back at: more than the 20
/// coefficients the standard allows on each side, and a power of two.
const IIR_HISTORY: usize = 32;

pub struct Iir {
    /// Divided by feedback[0].
    pub feedforward: Vec<f64>,
    pub feedback: Vec<f64>,
    /// Per channel: the inputs and outputs before, as rings.
    history: Vec<[[f64; IIR_HISTORY]; 2]>,
    at: usize,
    ringing: bool,
}

impl Iir {
    pub fn new(feedforward: &[f64], feedback: &[f64]) -> Iir {
        let a0 = feedback[0];
        Iir {
            feedforward: feedforward.iter().map(|b| b / a0).collect(),
            feedback: feedback.iter().map(|a| a / a0).collect(),
            history: vec![[[0.0; IIR_HISTORY]; 2]; crate::MAX_CHANNELS],
            at: 0,
            ringing: false,
        }
    }

    fn process(&mut self, io: &mut Io) {
        let (input, out) = (&io.inputs[0].bus, &mut io.outputs[0]);
        if input.silent && !self.ringing {
            out.clear();
            return;
        }
        out.silent = false;
        let mask = IIR_HISTORY - 1;
        let mut loudest = 0.0f64;
        for c in 0..out.channels.min(crate::MAX_CHANNELS) {
            let [xs, ys] = &mut self.history[c];
            let channel = out.channel_mut(c);
            let mut at = self.at;
            for i in 0..QUANTUM {
                let x = if c < input.channels && !input.silent { input.channel(c)[i] as f64 } else { 0.0 };
                xs[at] = x;
                let mut y = 0.0;
                for (k, b) in self.feedforward.iter().enumerate() {
                    y += b * xs[(at + IIR_HISTORY - k) & mask];
                }
                for (k, a) in self.feedback.iter().enumerate().skip(1) {
                    y -= a * ys[(at + IIR_HISTORY - k) & mask];
                }
                ys[at] = y;
                channel[i] = y as f32;
                at = (at + 1) & mask;
            }
            loudest = ys.iter().fold(loudest, |peak, y| peak.max(y.abs()));
        }
        self.at = (self.at + QUANTUM) & mask;
        self.ringing = !(input.silent && loudest < 1e-20);
        if !self.ringing {
            self.history.iter_mut().for_each(|history| *history = [[0.0; IIR_HISTORY]; 2]);
        }
    }
}

// ------------------------------------------------------------------ delay

pub struct Delay {
    /// One ring per channel.  The page's thread makes them (plan.rs).
    pub lines: Vec<Vec<f32>>,
    /// The frames of a ring.
    pub length: usize,
    /// maxDelayTime in frames.
    pub max_frames: f64,
    write: usize,
    /// The channels that were written in the quantum before.
    channels: usize,
    /// The frames of silence written since the last sound.
    quiet: usize,
}

impl Delay {
    /// The frames a ring needs for `max_frames` of delay.
    pub fn ring_length(max_frames: f64) -> usize {
        max_frames.ceil() as usize + QUANTUM + 2
    }

    pub fn new(max_frames: f64, channels: usize) -> Delay {
        let length = Delay::ring_length(max_frames);
        let mut lines = Vec::with_capacity(crate::MAX_CHANNELS);
        lines.resize_with(channels, || vec![0.0; length]);
        Delay { lines, length, max_frames, write: 0, channels: 0, quiet: length + QUANTUM }
    }

    /// Whether nothing but silence is in the rings.
    fn empty(&self) -> bool {
        self.quiet >= self.length + QUANTUM
    }

    /// Puts the quantum of `input` into the rings.
    pub fn write(&mut self, input: &Bus, channels: usize) {
        let channels = channels.min(self.lines.len());
        if input.silent && self.empty() {
            self.channels = channels;
            return;
        }
        self.quiet = if input.silent { self.quiet + QUANTUM } else { 0 };
        // A channel that was not written until now gets what "speakers" would have put there.
        for c in self.channels..channels {
            if c == 1 && self.channels == 1 {
                let (first, rest) = self.lines.split_at_mut(1);
                rest[0].copy_from_slice(&first[0]);
            } else {
                self.lines[c].fill(0.0);
            }
        }
        self.channels = channels;
        for c in 0..channels {
            let line = &mut self.lines[c];
            for i in 0..QUANTUM {
                let sample = if c < input.channels && !input.silent { input.channel(c)[i] } else { 0.0 };
                line[(self.write + i) % self.length] = sample;
            }
        }
    }

    /// Reads the quantum that is `delay_time` behind the place write() fills.
    /// `least`: the shortest delay in frames; 128 in a cycle, where the
    /// quantum of now is not written yet.
    pub fn read(&mut self, delay_time: &Param, out: &mut Bus, sample_rate: f64, least: f64) {
        if self.empty() {
            out.clear();
            return;
        }
        out.silent = false;
        for c in 0..out.channels {
            let channel = out.channel_mut(c);
            // A channel that was not written yet: what write() will put there.
            let source = if c >= self.channels && c == 1 && self.channels == 1 { 0 } else { c };
            let Some(line) = self.lines.get(source).filter(|_| source < self.channels) else {
                channel.fill(0.0);
                continue;
            };
            for i in 0..QUANTUM {
                let frames = (delay_time.values[i] as f64 * sample_rate).clamp(least, self.max_frames.max(least));
                let position = (self.write + i + self.length) as f64 - frames;
                let index = position as usize;
                let fraction = (position - index as f64) as f32;
                let a = line[index % self.length];
                channel[i] = if fraction == 0.0 { a } else { a + (line[(index + 1) % self.length] - a) * fraction };
            }
        }
    }

    pub fn advance(&mut self) {
        self.write = (self.write + QUANTUM) % self.length;
    }
}

// ---------------------------------------------------------------- panning

fn stereo_panner(io: &mut Io) {
    let (input, out, pan) = (&io.inputs[0].bus, &mut io.outputs[0], &io.params[0]);
    if input.silent || out.channels < 2 {
        out.clear();
        return;
    }
    out.silent = false;
    let (left, right) = out.data.split_at_mut(QUANTUM);
    let right = &mut right[..QUANTUM];
    let stereo = input.channels >= 2;
    for i in 0..QUANTUM {
        let pan = (pan.values[i] as f64).clamp(-1.0, 1.0);
        let x = if !stereo { (pan + 1.0) / 2.0 } else if pan <= 0.0 { pan + 1.0 } else { pan };
        let (gain_r, gain_l) = (x * std::f64::consts::FRAC_PI_2).sin_cos();
        let (gain_l, gain_r) = (gain_l as f32, gain_r as f32);
        if !stereo {
            let sample = input.channel(0)[i];
            left[i] = sample * gain_l;
            right[i] = sample * gain_r;
        } else {
            let (l, r) = (input.channel(0)[i], input.channel(1)[i]);
            if pan <= 0.0 {
                left[i] = l + r * gain_l;
                right[i] = r * gain_r;
            } else {
                left[i] = l * gain_l;
                right[i] = r + l * gain_r;
            }
        }
    }
}

pub const DISTANCE_LINEAR: u32 = 0;
pub const DISTANCE_INVERSE: u32 = 1;

#[derive(Clone, Copy)]
pub struct PannerSettings {
    pub distance_model: u32,
    pub ref_distance: f64,
    pub max_distance: f64,
    pub rolloff: f64,
    pub cone_inner: f64,
    pub cone_outer: f64,
    pub cone_outer_gain: f64,
}

impl PannerSettings {
    pub fn new() -> PannerSettings {
        PannerSettings { distance_model: DISTANCE_INVERSE, ref_distance: 1.0, max_distance: 10000.0, rolloff: 1.0, cone_inner: 360.0, cone_outer: 360.0, cone_outer_gain: 0.0 }
    }
}

type Vec3 = [f64; 3];
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
fn length(a: Vec3) -> f64 {
    dot(a, a).sqrt()
}
fn scale(a: Vec3, by: f64) -> Vec3 {
    [a[0] * by, a[1] * by, a[2] * by]
}
fn normalize(a: Vec3) -> Vec3 {
    let length = length(a);
    if length == 0.0 { a } else { scale(a, 1.0 / length) }
}

/// The azimuth in degrees of a source as the listener hears it
/// (https://webaudio.github.io/web-audio-api/#azimuth-elevation).
fn azimuth(source: Vec3, listener: Vec3, forward: Vec3, up: Vec3) -> f64 {
    let to_source = sub(source, listener);
    if length(to_source) == 0.0 {
        return 0.0;
    }
    let to_source = normalize(to_source);
    let right = cross(forward, up);
    if length(right) == 0.0 {
        return 0.0;
    }
    let right = normalize(right);
    let forward = normalize(forward);
    let up = cross(right, forward);
    let projected = normalize(sub(to_source, scale(up, dot(to_source, up))));
    let mut azimuth = dot(projected, right).clamp(-1.0, 1.0).acos().to_degrees();
    if dot(projected, forward) < 0.0 {
        azimuth = 360.0 - azimuth;
    }
    if (0.0..=270.0).contains(&azimuth) { 90.0 - azimuth } else { 450.0 - azimuth }
}

impl PannerSettings {
    fn distance_gain(&self, distance: f64) -> f64 {
        let (reference, rolloff) = (self.ref_distance, self.rolloff);
        match self.distance_model {
            DISTANCE_LINEAR => {
                let most = self.max_distance.max(reference);
                let least = self.max_distance.min(reference);
                if most == least {
                    return 1.0;
                }
                1.0 - rolloff.clamp(0.0, 1.0) * (distance.clamp(least, most) - least) / (most - least)
            }
            DISTANCE_INVERSE => {
                if reference == 0.0 {
                    return 0.0;
                }
                reference / (reference + rolloff * (distance.max(reference) - reference))
            }
            // "exponential"
            _ => {
                if reference == 0.0 {
                    return 0.0;
                }
                (distance.max(reference) / reference).powf(-rolloff)
            }
        }
    }

    fn cone_gain(&self, source: Vec3, orientation: Vec3, listener: Vec3) -> f64 {
        if length(orientation) == 0.0 || (self.cone_inner == 360.0 && self.cone_outer == 360.0) {
            return 1.0;
        }
        let to_listener = normalize(sub(listener, source));
        let angle = dot(to_listener, normalize(orientation)).clamp(-1.0, 1.0).acos().to_degrees().abs();
        let (inner, outer) = (self.cone_inner.abs() / 2.0, self.cone_outer.abs() / 2.0);
        if angle <= inner {
            1.0
        } else if angle >= outer {
            self.cone_outer_gain
        } else {
            let x = (angle - inner) / (outer - inner);
            (1.0 - x) + self.cone_outer_gain * x
        }
    }
}

/// The "equalpower" panning of the standard.  "HRTF" is played the same way.
fn panner(settings: &PannerSettings, io: &mut Io) {
    let (input, out) = (&io.inputs[0].bus, &mut io.outputs[0]);
    if input.silent || out.channels < 2 {
        out.clear();
        return;
    }
    out.silent = false;
    let params = io.params;
    let listener = io.listener;
    let vector = |params: &[Param], first: usize, i: usize| -> Vec3 { [params[first].values[i] as f64, params[first + 1].values[i] as f64, params[first + 2].values[i] as f64] };
    let fixed = params.iter().take(6).all(|param| param.constant) && listener.is_none_or(|listener| listener.iter().all(|param| param.constant));
    let stereo = input.channels >= 2;
    // The gains of the two channels, the gain of distance and cone, and whether the source is to the left.
    let gains = |i: usize| -> (f32, f32, f32, bool) {
        let position = vector(params, 0, i);
        let orientation = vector(params, 3, i);
        let (ear, forward, up) = match listener {
            Some(listener) => (vector(listener, 0, i), vector(listener, 3, i), vector(listener, 6, i)),
            None => ([0.0; 3], [0.0, 0.0, -1.0], [0.0, 1.0, 0.0]),
        };
        let mut azimuth = azimuth(position, ear, forward, up).clamp(-180.0, 180.0);
        if azimuth < -90.0 {
            azimuth = -180.0 - azimuth;
        } else if azimuth > 90.0 {
            azimuth = 180.0 - azimuth;
        }
        let x = if !stereo { (azimuth + 90.0) / 180.0 } else if azimuth <= 0.0 { (azimuth + 90.0) / 90.0 } else { azimuth / 90.0 };
        let (gain_r, gain_l) = (x * std::f64::consts::FRAC_PI_2).sin_cos();
        let level = settings.distance_gain(length(sub(position, ear))) * settings.cone_gain(position, orientation, ear);
        (gain_l as f32, gain_r as f32, level as f32, azimuth <= 0.0)
    };
    let first = gains(0);
    let (left, right) = out.data.split_at_mut(QUANTUM);
    let right = &mut right[..QUANTUM];
    for i in 0..QUANTUM {
        let (gain_l, gain_r, level, to_left) = if fixed { first } else { gains(i) };
        if !stereo {
            let sample = input.channel(0)[i] * level;
            left[i] = sample * gain_l;
            right[i] = sample * gain_r;
        } else {
            let (l, r) = (input.channel(0)[i] * level, input.channel(1)[i] * level);
            if to_left {
                left[i] = l + r * gain_l;
                right[i] = r * gain_r;
            } else {
                left[i] = l * gain_l;
                right[i] = r + l * gain_r;
            }
        }
    }
}

// ------------------------------------------------------------- compressor

/// The delay before the gain is applied, so that the gain is down when a peak arrives.
const LOOK_AHEAD_SECONDS: f64 = 0.006;

pub struct Compressor {
    lines: [Vec<f32>; 2],
    at: usize,
    /// The gain now, 0 to 1.
    gain: f64,
    /// The frames of silence since the last sound.
    quiet: usize,
    /// DynamicsCompressorNode.reduction in dB, as the bits of a float.
    pub reduction: Arc<AtomicU32>,
}

/// The compression curve: the level that comes out for a level that goes
/// in, both linear.  Below the threshold nothing changes; above the knee
/// the level rises by 1 dB for `ratio` dB; the knee joins the two smoothly.
pub fn compression_curve(level: f64, threshold: f64, knee: f64, ratio: f64) -> f64 {
    if level <= 0.0 {
        return 0.0;
    }
    let db = 20.0 * level.log10();
    if db < threshold {
        return level;
    }
    let slope = 1.0 / ratio - 1.0;
    let out = if knee > 0.0 && db < threshold + knee {
        db + slope * (db - threshold).powi(2) / (2.0 * knee)
    } else {
        db + slope * (db - threshold - knee / 2.0)
    };
    10f64.powf(out / 20.0)
}

impl Compressor {
    pub fn new(sample_rate: f64) -> Compressor {
        let length = (LOOK_AHEAD_SECONDS * sample_rate).round().max(1.0) as usize;
        Compressor { lines: [vec![0.0; length], vec![0.0; length]], at: 0, gain: 1.0, quiet: usize::MAX / 2, reduction: Arc::new(AtomicU32::new(0f32.to_bits())) }
    }

    /// The standard fixes the stages (look-ahead, curve, attack and release,
    /// make-up gain) and leaves their shapes open.  Here the gain follows
    /// the curve with one time constant for attack and one for release.
    fn process(&mut self, io: &mut Io) {
        let (input, out) = (&io.inputs[0].bus, &mut io.outputs[0]);
        let length = self.lines[0].len();
        self.quiet = if input.silent { self.quiet.saturating_add(QUANTUM) } else { 0 };
        if self.quiet > length + QUANTUM && self.gain > 0.9999 {
            out.clear();
            self.gain = 1.0;
            self.reduction.store(0f32.to_bits(), Ordering::Relaxed);
            return;
        }
        out.silent = false;
        let value = |index: usize| io.params[index].value() as f64;
        let (threshold, knee, ratio, attack, release) = (value(0), value(1), value(2).max(1.0), value(3), value(4));
        let makeup = (1.0 / compression_curve(1.0, threshold, knee, ratio)).powf(0.6);
        let rate = |seconds: f64| if seconds > 0.0 { 1.0 - (-1.0 / (seconds * io.sample_rate)).exp() } else { 1.0 };
        let (attack, release) = (rate(attack), rate(release));
        let channels = out.channels.min(2);
        for i in 0..QUANTUM {
            let mut level = 0.0f32;
            for c in 0..channels.min(input.channels) {
                if !input.silent {
                    level = level.max(input.channel(c)[i].abs());
                }
            }
            let level = level as f64;
            let wanted = if level < 1e-9 { 1.0 } else { compression_curve(level, threshold, knee, ratio) / level };
            self.gain += (wanted - self.gain) * if wanted > self.gain { release } else { attack };
            let gain = (self.gain * makeup) as f32;
            for c in 0..channels {
                let now = if c < input.channels && !input.silent { input.channel(c)[i] } else { 0.0 };
                let delayed = std::mem::replace(&mut self.lines[c][self.at], now);
                out.channel_mut(c)[i] = delayed * gain;
            }
            self.at = (self.at + 1) % length;
        }
        self.reduction.store((20.0 * self.gain.log10() as f32).to_bits(), Ordering::Relaxed);
    }
}

// --------------------------------------------------------------- analyser

/// The most frames an AnalyserNode looks back: the largest fftSize.
pub const ANALYSER_FRAMES: usize = 32768;

/// The newest frames of the input of an AnalyserNode, mixed to one channel.
/// The audio thread writes and the page's thread reads, without a lock: a
/// read during a write may see the newest 128 frames half old, which a
/// spectrum on a screen does not show.
pub struct AnalyserShared {
    ring: Vec<AtomicU32>,
    /// The frames written since the start.
    written: AtomicUsize,
}

impl AnalyserShared {
    pub fn new() -> AnalyserShared {
        AnalyserShared { ring: (0..ANALYSER_FRAMES).map(|_| AtomicU32::new(0)).collect(), written: AtomicUsize::new(0) }
    }

    fn write(&self, block: &[f32; QUANTUM]) {
        let written = self.written.load(Ordering::Relaxed);
        for (i, sample) in block.iter().enumerate() {
            self.ring[(written + i) % ANALYSER_FRAMES].store(sample.to_bits(), Ordering::Relaxed);
        }
        self.written.store(written + QUANTUM, Ordering::Release);
    }

    pub fn written(&self) -> usize {
        self.written.load(Ordering::Acquire)
    }

    /// The newest out.len() frames, oldest first.
    pub fn read(&self, out: &mut [f32]) {
        let written = self.written();
        let count = out.len();
        for (i, sample) in out.iter_mut().enumerate() {
            // Before the first frame there was silence.
            *sample = if written + i < count { 0.0 } else { f32::from_bits(self.ring[(written + i - count) % ANALYSER_FRAMES].load(Ordering::Relaxed)) };
        }
    }
}

fn analyser(shared: &AnalyserShared, io: &mut Io) {
    let (input, out) = (&io.inputs[0].bus, &mut io.outputs[0]);
    pass(input, out);
    let mut mono = [0.0f32; QUANTUM];
    mix_add_mono(&mut mono, input);
    shared.write(&mono);
}

// ------------------------------------------------------------- the others

/// WaveShaperNode: the curve of the standard, without oversampling.
fn wave_shaper(curve: &Option<Arc<[f32]>>, io: &mut Io) {
    let (input, out) = (&io.inputs[0].bus, &mut io.outputs[0]);
    let Some(curve) = curve else { return pass(input, out) };
    let last = (curve.len() - 1) as f32;
    let shape = |x: f32| -> f32 {
        let v = last / 2.0 * (x + 1.0);
        if !(v > 0.0) {
            curve[0]
        } else if v >= last {
            curve[last as usize]
        } else {
            let k = v as usize;
            let f = v - k as f32;
            (1.0 - f) * curve[k] + f * curve[k + 1]
        }
    };
    // A curve may make a sound of silence.
    let rest = shape(0.0);
    if input.silent && rest == 0.0 {
        out.clear();
        return;
    }
    out.silent = false;
    for c in 0..out.channels {
        let channel = out.channel_mut(c);
        if c < input.channels && !input.silent {
            channel.iter_mut().zip(input.channel(c)).for_each(|(sample, x)| *sample = shape(*x));
        } else {
            channel.fill(rest);
        }
    }
}

fn splitter(io: &mut Io) {
    let input = &io.inputs[0].bus;
    for (index, out) in io.outputs.iter_mut().enumerate() {
        if input.silent || index >= input.channels {
            out.clear();
        } else {
            out.silent = false;
            out.channel_mut(0).copy_from_slice(input.channel(index));
        }
    }
}

fn merger(io: &mut Io) {
    let out = &mut io.outputs[0];
    if io.inputs.iter().all(|input| input.bus.silent) {
        out.clear();
        return;
    }
    out.silent = false;
    for c in 0..out.channels {
        match io.inputs.get(c) {
            Some(input) if !input.bus.silent => out.channel_mut(c).copy_from_slice(input.bus.channel(0)),
            _ => out.channel_mut(c).fill(0.0),
        }
    }
}

pub enum Proc {
    Destination,
    Listener,
    Gain,
    BufferSource(Box<BufferSource>),
    Oscillator(Box<Oscillator>),
    Constant(Sched),
    Biquad(Box<Biquad>),
    Iir(Box<Iir>),
    StereoPanner,
    Panner(PannerSettings),
    Delay(Box<Delay>),
    Convolver(Option<Box<Convolver>>),
    Compressor(Box<Compressor>),
    WaveShaper(Option<Arc<[f32]>>),
    Splitter,
    Merger,
    Analyser(Arc<AnalyserShared>),
}

impl Proc {
    /// Renders one quantum.  True when a source ended in it.
    pub fn process(&mut self, io: &mut Io) -> bool {
        match self {
            Proc::Destination => pass(&io.inputs[0].bus, &mut io.outputs[0]),
            Proc::Listener => {}
            Proc::Gain => gain(io),
            Proc::BufferSource(source) => return source.process(io),
            Proc::Oscillator(oscillator) => return oscillator.process(io),
            Proc::Constant(sched) => return constant_source(sched, io),
            Proc::Biquad(biquad) => biquad.process(io),
            Proc::Iir(iir) => iir.process(io),
            Proc::StereoPanner => stereo_panner(io),
            Proc::Panner(settings) => panner(settings, io),
            Proc::Delay(delay) => {
                let channels = io.outputs[0].channels;
                delay.write(&io.inputs[0].bus, channels);
                delay.read(&io.params[0], &mut io.outputs[0], io.sample_rate, 0.0);
                delay.advance();
            }
            Proc::Convolver(Some(convolver)) => convolver.process(&io.inputs[0].bus, &mut io.outputs[0]),
            Proc::Convolver(None) => io.outputs[0].clear(),
            Proc::Compressor(compressor) => compressor.process(io),
            Proc::WaveShaper(curve) => wave_shaper(curve, io),
            Proc::Splitter => splitter(io),
            Proc::Merger => merger(io),
            Proc::Analyser(shared) => analyser(shared, io),
        }
        false
    }

    fn sched(&mut self) -> Option<&mut Sched> {
        match self {
            Proc::BufferSource(source) => Some(&mut source.sched),
            Proc::Oscillator(oscillator) => Some(&mut oscillator.sched),
            Proc::Constant(sched) => Some(sched),
            _ => None,
        }
    }
}

impl Node {
    /// Applies a change.  What it replaces is left in `msg`.
    pub fn message(&mut self, msg: &mut Msg) {
        match msg {
            Msg::Timeline { param, timeline } => {
                if let Some(param) = self.params.get_mut(*param as usize) {
                    param.reader.set(timeline);
                }
            }
            Msg::Base { param, value } => {
                if let Some(param) = self.params.get_mut(*param as usize) {
                    param.reader.timeline.base = *value;
                }
            }
            Msg::Rate { param, a_rate } => {
                if let Some(param) = self.params.get_mut(*param as usize) {
                    param.a_rate = *a_rate;
                }
            }
            Msg::Start { when, offset, duration } => {
                if let Proc::BufferSource(source) = &mut self.proc {
                    source.offset = *offset;
                    source.duration = *duration;
                }
                if let Some(sched) = self.proc.sched() {
                    sched.start = *when;
                }
            }
            Msg::Stop { when } => {
                if let Some(sched) = self.proc.sched() {
                    sched.stop = *when;
                }
            }
            Msg::Buffer(buffer) => {
                if let Proc::BufferSource(source) = &mut self.proc {
                    std::mem::swap(&mut source.buffer, buffer);
                }
            }
            Msg::Loop { on, start, end } => {
                if let Proc::BufferSource(source) = &mut self.proc {
                    (source.looping, source.loop_start, source.loop_end) = (*on, *start, *end);
                }
            }
            Msg::OscType { kind, wave } => {
                if let Proc::Oscillator(oscillator) = &mut self.proc {
                    oscillator.kind = *kind;
                    std::mem::swap(&mut oscillator.wave, wave);
                }
            }
            Msg::BiquadType(kind) => {
                if let Proc::Biquad(biquad) = &mut self.proc {
                    biquad.kind = *kind;
                }
            }
            Msg::Curve(curve) => {
                if let Proc::WaveShaper(current) = &mut self.proc {
                    std::mem::swap(current, curve);
                }
            }
            Msg::Panner(settings) => {
                if let Proc::Panner(current) = &mut self.proc {
                    *current = *settings;
                }
            }
            Msg::Convolver(convolver) => {
                if let Proc::Convolver(current) = &mut self.proc {
                    std::mem::swap(current, convolver);
                }
            }
            Msg::Retire { tail } => self.retire = Some(Retire { tail: *tail, quiet: 0 }),
        }
    }
}
