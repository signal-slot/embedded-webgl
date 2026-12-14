// Web Audio for the runtime (https://webaudio.github.io/web-audio-api/).
//
// The JavaScript classes (AudioContext, GainNode, ...) are in
// runtime/webapi/js/37-webaudio.js.  They check their arguments as the
// standard says and call this crate for everything else, through one
// function, ewa_call(): an operation (the `Op` enum; the script gets the
// names from ewa_names()), numbers, and byte ranges of ArrayBuffers.
//
// The parts:
//
//   control.rs   the graph on the page's thread: nodes, connections, the
//                order of rendering, the channels of every bus
//   graph.rs     the graph on the audio thread: one render quantum
//   nodes.rs     what each node does with 128 frames
//   param.rs     the automation timeline of an AudioParam
//   convolver.rs, wave.rs, fft.rs, mix.rs    signal processing
//   decode.rs    decodeAudioData
//
// Threads.  ewa_call() is called by the thread of the page only.
// ewa_render() is called by the audio thread of the device: it renders in
// quanta of 128 frames, takes no lock that the page's thread can hold for
// long, and allocates nothing (graph.rs says how).  An OfflineAudioContext
// renders on a thread of this crate.  Files are decoded on threads of this
// crate too.  When something waits for the page (a source ended, a file is
// decoded, the offline rendering is done) the `notify` function of the
// context is called, on a thread that is never the audio thread; the page's
// thread then calls the operation TakeEvents.
//
// Rules of the C interface (ewgl_webaudio.h; keep the two in step):
// - nothing unwinds into C++: a panic ends the call as an exception;
// - the text of a result belongs to the context until its next call.

mod buffer;
mod control;
mod convolver;
mod decode;
mod fft;
mod graph;
mod mix;
mod nodes;
mod param;
mod wave;

use buffer::BufferData;
use control::{Control, Kind, Mode};
use graph::{Command, Event, Garbage, Graph};
use std::cell::UnsafeCell;
use std::ffi::{c_char, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::JoinHandle;

/// The frames of a render quantum.
pub const QUANTUM: usize = 128;
/// The most channels a bus has.
pub const MAX_CHANNELS: usize = 32;

/// A byte range of the caller: the memory of an ArrayBuffer.
#[repr(C)]
pub struct Span {
    data: *mut u8,
    size: usize,
}

/// What a call answers (ewgl_webaudio.h, ewa_result).
#[repr(C)]
pub struct CallResult {
    status: i32,
    number: f64,
    text: *const u8,
    text_size: usize,
}

const STATUS_NOTHING: i32 = 0;
const STATUS_NUMBER: i32 = 1;
const STATUS_TEXT: i32 = 2;
const STATUS_EXCEPTION: i32 = 3;

pub enum Reply {
    Nothing,
    Number(f64),
    Text(String),
}

/// A call that fails as a JavaScript exception: a DOMException with this
/// name, or a TypeError or RangeError.
pub struct Failure {
    pub name: &'static str,
    pub message: String,
}

pub type Outcome = Result<Reply, Failure>;

type Notify = extern "C" fn(*mut c_void);

/// What happened on a thread that is not the audio thread.
enum Late {
    Decoded { request: u32, result: Result<BufferData, String> },
    /// The offline rendering is done.
    Complete(BufferData),
    /// The offline rendering stopped at this frame (OfflineAudioContext.suspend).
    Suspended(u64),
}

#[derive(Default)]
struct OfflineState {
    /// The frames at which the rendering stops and waits.
    suspend_at: Vec<u64>,
    resume: bool,
    abort: bool,
}

/// What the threads of a context share.
pub struct Shared {
    pub sample_rate: f64,
    /// The frames rendered: currentTime.
    pub frames: AtomicU64,
    pub queue: Mutex<Vec<Command>>,
    pub garbage: Mutex<Vec<Garbage>>,
    pub events: Mutex<Vec<Event>>,
    graph: Mutex<Graph>,
    late: Mutex<Vec<Late>>,
    /// The page's thread was told that something waits and has not taken it yet.
    pending: AtomicBool,
    /// None once the context is freed: nobody is told any more.
    notify: Mutex<Option<(Notify, usize)>>,
    /// The thread that tells the page's thread for the audio thread, which must not.
    waker: OnceLock<std::thread::Thread>,
    closing: AtomicBool,
    offline: Mutex<OfflineState>,
    offline_changed: Condvar,
}

impl Shared {
    fn call_notify(&self) {
        if let Some((notify, user)) = *self.notify.lock().unwrap() {
            notify(user as *mut c_void);
        }
    }

    /// Something waits for the page's thread.  Safe on the audio thread: it
    /// only wakes the thread that tells.
    pub fn wake(&self) {
        if self.pending.swap(true, Ordering::AcqRel) {
            return;
        }
        match self.waker.get() {
            Some(thread) => thread.unpark(),
            None => self.call_notify(),
        }
    }

    fn late(&self, event: Late) {
        self.late.lock().unwrap().push(event);
        if !self.pending.swap(true, Ordering::AcqRel) {
            self.call_notify();
        }
    }
}

pub struct Context {
    shared: Arc<Shared>,
    /// Used by the page's thread only.
    control: UnsafeCell<State>,
}

struct State {
    control: Control,
    /// The text of the last result.
    text: String,
    waker: Option<JoinHandle<()>>,
    renderer: Option<JoinHandle<()>>,
    /// An OfflineAudioContext: its length in frames and its channels.
    offline: Option<(u64, usize)>,
}

macro_rules! ops {
    ($($name:ident),* $(,)?) => {
        #[derive(Clone, Copy)]
        #[repr(u32)]
        enum Op { $($name),* }
        const OPS: &[Op] = &[$(Op::$name),*];
        const OP_NAMES: &[&str] = &[$(stringify!($name)),*];
    };
}

// What each operation takes is written at its arm in `call` below.
ops!(
    CreateNode, Release, Connect, Disconnect, SetChannels, ParamSet, ParamEvent, ParamCancel, ParamValue, ParamRate, Start, Stop, SetBuffer, SetLoop,
    SetOscillator, SetBiquadType, SetPanner, SetCurve, SetAnalyser, FrequencyResponse, AnalyserData, Reduction, CreateBuffer, ReleaseBuffer, ReadBuffer,
    BufferInfo, CreateWave, ReleaseWave, CurrentFrame, Flush, TakeEvents, StartRendering, SuspendAt, Resume, Decode,
);

/// The floats in a byte range.  The range may start anywhere, so they are copied.
fn floats(span: &Span) -> Vec<f32> {
    if span.data.is_null() {
        return Vec::new();
    }
    let bytes = unsafe { std::slice::from_raw_parts(span.data, span.size) };
    bytes.chunks_exact(4).map(|chunk| f32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]])).collect()
}

fn doubles(span: &Span) -> Vec<f64> {
    if span.data.is_null() {
        return Vec::new();
    }
    let bytes = unsafe { std::slice::from_raw_parts(span.data, span.size) };
    bytes.chunks_exact(8).map(|chunk| f64::from_ne_bytes(chunk.try_into().unwrap_or([0; 8]))).collect()
}

/// Writes floats into a byte range, as many as fit.
fn write_floats(span: &Span, values: impl Iterator<Item = f32>) {
    if span.data.is_null() {
        return;
    }
    let bytes = unsafe { std::slice::from_raw_parts_mut(span.data, span.size) };
    for (chunk, value) in bytes.chunks_exact_mut(4).zip(values) {
        chunk.copy_from_slice(&value.to_ne_bytes());
    }
}

fn mode(number: f64) -> Mode {
    match number as u32 {
        0 => Mode::Max,
        1 => Mode::ClampedMax,
        _ => Mode::Explicit,
    }
}

fn call(context: &Context, state: &mut State, op: Op, n: &[f64], spans: &[Span]) -> Outcome {
    let shared = &context.shared;
    let control = &mut state.control;
    // Missing numbers are 0: the script sends what an operation needs.
    let a = |index: usize| n.get(index).copied().unwrap_or(0.0);
    let span = |index: usize| spans.get(index).map(floats).unwrap_or_default();
    let nothing = |result: Result<(), Failure>| result.map(|()| Reply::Nothing);
    match op {
        // kind, channelCount, channelCountMode (0 max, 1 clamped-max, 2 explicit), 1 for "speakers", a
        // value of the kind (control.rs, create), [feedforward and feedback as doubles]
        // -> [id, [default, min, max] of each AudioParam] as JSON
        Op::CreateNode => {
            let kind = Kind::from_number(a(0)).ok_or_else(|| Failure { name: "TypeError", message: "Unknown kind of node.".into() })?;
            let (feedforward, feedback) = (spans.first().map(doubles).unwrap_or_default(), spans.get(1).map(doubles).unwrap_or_default());
            let id = control.create(kind, a(1) as usize, mode(a(2)), a(3) != 0.0, a(4), &feedforward, &feedback)?;
            Ok(Reply::Text(control.describe(id)))
        }
        // node: its JavaScript object was collected
        Op::Release => {
            control.release(a(0));
            Ok(Reply::Nothing)
        }
        // source, output, target, input or param, 1 when it is a param
        Op::Connect => nothing(control.connect(a(0), a(1), a(2), a(3), a(4) != 0.0)),
        // source, which form (control.rs, disconnect), output, target, input or param
        Op::Disconnect => nothing(control.disconnect(a(0), a(1) as u32, a(2), a(3), a(4))),
        // node, channelCount, channelCountMode, 1 for "speakers"
        Op::SetChannels => nothing(control.set_channels(a(0), a(1) as usize, mode(a(2)), a(3) != 0.0)),
        // node, param, value: the setter of AudioParam.value
        Op::ParamSet => nothing(control.param_set(a(0), a(1), a(2) as f32)),
        // node, param, kind (0 setValueAtTime, 1 linearRamp, 2 exponentialRamp, 3 setTarget, 4 setValueCurve),
        // value, time, time constant or duration, [the curve]
        Op::ParamEvent => {
            let kind = match a(2) as u32 {
                0 => param::Kind::SetValue,
                1 => param::Kind::Linear,
                2 => param::Kind::Exponential,
                3 => param::Kind::Target,
                _ => param::Kind::Curve,
            };
            nothing(control.param_event(a(0), a(1), kind, a(3) as f32, a(4), a(5), &span(0)))
        }
        // node, param, time, 1 for cancelAndHoldAtTime
        Op::ParamCancel => nothing(control.param_cancel(a(0), a(1), a(2), a(3) != 0.0)),
        // node, param -> the value now
        Op::ParamValue => Ok(Reply::Number(control.param_value(a(0), a(1))? as f64)),
        // node, param, 1 for a-rate
        Op::ParamRate => nothing(control.param_rate(a(0), a(1), a(2) != 0.0)),
        // node, when, offset, duration (negative: none)
        Op::Start => nothing(control.start(a(0), a(1), a(2), a(3))),
        // node, when
        Op::Stop => nothing(control.stop(a(0), a(1))),
        // node, buffer (0: none), 1 for ConvolverNode.normalize
        Op::SetBuffer => nothing(control.set_buffer(a(0), a(1), a(2) != 0.0)),
        // node, loop, loopStart, loopEnd
        Op::SetLoop => nothing(control.set_loop(a(0), a(1) != 0.0, a(2), a(3))),
        // node, type (0 sine, 1 square, 2 sawtooth, 3 triangle, 4 custom), the PeriodicWave of custom
        Op::SetOscillator => nothing(control.set_oscillator(a(0), a(1) as u32, a(2))),
        // node, type (nodes.rs, BIQUAD_*)
        Op::SetBiquadType => nothing(control.set_biquad_type(a(0), a(1) as u32)),
        // node, distanceModel (0 linear, 1 inverse, 2 exponential), refDistance, maxDistance,
        // rolloffFactor, coneInnerAngle, coneOuterAngle, coneOuterGain
        Op::SetPanner => nothing(control.set_panner(
            a(0),
            nodes::PannerSettings { distance_model: a(1) as u32, ref_distance: a(2), max_distance: a(3), rolloff: a(4), cone_inner: a(5), cone_outer: a(6), cone_outer_gain: a(7) },
        )),
        // node, [the curve]; without it the node has none
        Op::SetCurve => nothing(control.set_curve(a(0), &span(0))),
        // node, fftSize, minDecibels, maxDecibels, smoothingTimeConstant
        Op::SetAnalyser => {
            let analyser = control.analyser(a(0))?;
            analyser.set_fft_size(a(1) as usize);
            (analyser.min_decibels, analyser.max_decibels, analyser.smoothing) = (a(2), a(3), a(4));
            Ok(Reply::Nothing)
        }
        // node, [frequencies], [magnitudes to fill], [phases to fill]
        Op::FrequencyResponse => {
            let response = control.frequency_response(a(0), &span(0))?;
            if let (Some(magnitudes), Some(phases)) = (spans.get(1), spans.get(2)) {
                write_floats(magnitudes, response.iter().map(|&(magnitude, _)| magnitude));
                write_floats(phases, response.iter().map(|&(_, phase)| phase));
            }
            Ok(Reply::Nothing)
        }
        // node, what (0 getFloatFrequencyData, 1 getByteFrequencyData, 2 getFloatTimeDomainData,
        // 3 getByteTimeDomainData), [the array to fill]
        Op::AnalyserData => {
            let analyser = control.analyser(a(0))?;
            let Some(out) = spans.first().filter(|span| !span.data.is_null()) else { return Ok(Reply::Nothing) };
            let (min, max) = (analyser.min_decibels, analyser.max_decibels);
            let bytes = |values: &mut dyn Iterator<Item = f64>| {
                let out = unsafe { std::slice::from_raw_parts_mut(out.data, out.size) };
                for (byte, value) in out.iter_mut().zip(values) {
                    *byte = value.clamp(0.0, 255.0) as u8;
                }
            };
            let decibels = |magnitude: f32| 20.0 * (magnitude as f64).log10();
            match a(1) as u32 {
                0 => write_floats(out, analyser.spectrum().iter().map(|&magnitude| decibels(magnitude) as f32)),
                1 => bytes(&mut analyser.spectrum().iter().map(|&magnitude| (255.0 / (max - min) * (decibels(magnitude) - min)).floor())),
                2 => write_floats(out, analyser.time_domain().into_iter()),
                _ => bytes(&mut analyser.time_domain().into_iter().map(|sample| (128.0 * (1.0 + sample as f64)).floor())),
            }
            Ok(Reply::Nothing)
        }
        // node -> DynamicsCompressorNode.reduction
        Op::Reduction => Ok(Reply::Number(control.reduction(a(0))? as f64)),
        // sampleRate, length, [the samples of each channel]... -> buffer
        Op::CreateBuffer => {
            let length = a(1) as usize;
            let channels: Vec<Vec<f32>> = spans
                .iter()
                .map(|span| {
                    let mut channel = floats(span);
                    channel.resize(length, 0.0);
                    channel
                })
                .collect();
            Ok(Reply::Number(control.add_buffer(BufferData { sample_rate: a(0), length, channels }) as f64))
        }
        // buffer
        Op::ReleaseBuffer => {
            control.buffers.remove(&(a(0) as u32));
            Ok(Reply::Nothing)
        }
        // buffer, channel, first frame, [the array to fill]
        Op::ReadBuffer => {
            if let (Some(buffer), Some(out)) = (control.buffers.get(&(a(0) as u32)), spans.first()) {
                if let Some(channel) = buffer.channels.get(a(1) as usize) {
                    write_floats(out, channel.iter().skip(a(2) as usize).copied());
                }
            }
            Ok(Reply::Nothing)
        }
        // buffer -> [channels, length, sampleRate] as JSON
        Op::BufferInfo => {
            let buffer = control.buffers.get(&(a(0) as u32)).ok_or_else(|| Failure { name: "InvalidStateError", message: "The buffer does not exist.".into() })?;
            Ok(Reply::Text(format!("[{},{},{}]", buffer.channels.len(), buffer.length, buffer.sample_rate)))
        }
        // 1 for disableNormalization, [real], [imag] -> PeriodicWave
        Op::CreateWave => Ok(Reply::Number(control.add_wave(wave::Wave::new(&span(0), &span(1), a(0) == 0.0)) as f64)),
        // PeriodicWave
        Op::ReleaseWave => {
            control.release_wave(a(0));
            Ok(Reply::Nothing)
        }
        // -> the frames rendered so far
        Op::CurrentFrame => Ok(Reply::Number(shared.frames.load(Ordering::Acquire) as f64)),
        // Sends the commands of this task to the audio thread.
        Op::Flush => {
            control.flush();
            Ok(Reply::Nothing)
        }
        // -> what happened since the last call, as JSON: [1, node] a source ended;
        // [3, request, buffer] a file is decoded; [4, request] it cannot be decoded;
        // [5, buffer] the offline rendering is done; [6, frame] it stopped there
        Op::TakeEvents => {
            shared.pending.store(false, Ordering::Release);
            let events = {
                let mut events = shared.events.lock().unwrap();
                if events.is_empty() { Vec::new() } else { std::mem::replace(&mut *events, Vec::with_capacity(1024)) }
            };
            let late = std::mem::take(&mut *shared.late.lock().unwrap());
            let mut items: Vec<String> = Vec::new();
            for event in events {
                control.ended(event.id, event.kind == graph::EVENT_RETIRED);
                if event.kind == graph::EVENT_ENDED {
                    items.push(format!("[1,{}]", event.id));
                }
            }
            for event in late {
                items.push(match event {
                    Late::Decoded { request, result: Ok(data) } => format!("[3,{request},{}]", control.add_buffer(data)),
                    Late::Decoded { request, result: Err(_) } => format!("[4,{request}]"),
                    Late::Complete(data) => format!("[5,{}]", control.add_buffer(data)),
                    Late::Suspended(frame) => format!("[6,{frame}]"),
                });
            }
            control.flush();
            Ok(Reply::Text(format!("[{}]", items.join(","))))
        }
        // Starts the rendering of an OfflineAudioContext, on a thread of its own.
        Op::StartRendering => {
            let Some((length, channels)) = state.offline.filter(|_| state.renderer.is_none()) else {
                return Err(Failure { name: "InvalidStateError", message: "The context cannot be rendered.".into() });
            };
            control.flush();
            let shared = shared.clone();
            let thread = std::thread::Builder::new().name("ewa-offline".into()).spawn(move || render_offline(&shared, length, channels));
            state.renderer = Some(thread.map_err(|error| Failure { name: "InvalidStateError", message: error.to_string() })?);
            Ok(Reply::Nothing)
        }
        // frame: the offline rendering stops before it and waits for Resume
        Op::SuspendAt => {
            shared.offline.lock().unwrap().suspend_at.push(a(0) as u64);
            Ok(Reply::Nothing)
        }
        Op::Resume => {
            control.flush();
            shared.offline.lock().unwrap().resume = true;
            shared.offline_changed.notify_all();
            Ok(Reply::Nothing)
        }
        // request, [the bytes of the file]: decoded on a thread of its own; the answer is an event
        Op::Decode => {
            let request = a(0) as u32;
            let bytes = spans.first().filter(|span| !span.data.is_null()).map(|span| unsafe { std::slice::from_raw_parts(span.data, span.size) }.to_vec()).unwrap_or_default();
            let shared = shared.clone();
            let work = move || {
                let rate = shared.sample_rate;
                let result = catch_unwind(AssertUnwindSafe(|| decode::decode(bytes, rate))).unwrap_or_else(|_| Err("the decoder failed".into()));
                shared.late(Late::Decoded { request, result });
            };
            if std::thread::Builder::new().name("ewa-decode".into()).spawn(work).is_err() {
                context.shared.late(Late::Decoded { request, result: Err("no thread".into()) });
            }
            Ok(Reply::Nothing)
        }
    }
}

/// The thread of an OfflineAudioContext: renders `length` frames as fast as it can.
fn render_offline(shared: &Shared, length: u64, channels: usize) {
    let mut graph = shared.graph.lock().unwrap();
    let mut result = vec![vec![0.0f32; length as usize]; channels];
    while graph.frame < length {
        {
            let mut state = shared.offline.lock().unwrap();
            if let Some(index) = state.suspend_at.iter().position(|&frame| frame == graph.frame) {
                state.suspend_at.swap_remove(index);
                state.resume = false;
                shared.late(Late::Suspended(graph.frame));
                while !state.resume && !state.abort {
                    state = shared.offline_changed.wait(state).unwrap();
                }
            }
            if state.abort {
                return;
            }
        }
        let start = graph.frame as usize;
        graph.render_quantum(shared);
        let count = QUANTUM.min(length as usize - start);
        if let Some(bus) = graph.destination().filter(|bus| !bus.silent) {
            for (c, channel) in result.iter_mut().enumerate().take(bus.channels) {
                channel[start..start + count].copy_from_slice(&bus.channel(c)[..count]);
            }
        }
    }
    // The time of the context has gone on by whole render quanta, as the
    // standard has it: past `length` when that is not a multiple of 128.
    shared.late(Late::Complete(BufferData { sample_rate: shared.sample_rate, length: length as usize, channels: result }));
}

/// Runs `body`; `failed` is the result when it panics.
fn guard<T>(failed: T, body: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(body)).unwrap_or(failed)
}

/// The names of the operations and of the kinds of nodes, each in the order
/// of its numbers, as JSON: {"ops": [...], "kinds": [...]}.
#[unsafe(no_mangle)]
pub extern "C" fn ewa_names() -> *const c_char {
    static NAMES: OnceLock<std::ffi::CString> = OnceLock::new();
    NAMES
        .get_or_init(|| {
            let list = |names: &[&str]| names.iter().map(|name| format!("\"{name}\"")).collect::<Vec<_>>().join(",");
            std::ffi::CString::new(format!("{{\"ops\":[{}],\"kinds\":[{}]}}", list(OP_NAMES), list(control::KIND_NAMES))).unwrap_or_default()
        })
        .as_ptr()
}

/// Makes a context.  `length` 0: a real-time context that plays `channels`
/// channels through ewa_render().  Else an offline context of `length`
/// frames and `channels` channels.
#[unsafe(no_mangle)]
pub extern "C" fn ewa_context_new(sample_rate: f64, channels: u32, length: u64, notify: Option<Notify>, user: *mut c_void) -> *mut Context {
    guard(std::ptr::null_mut(), || {
        let channels = (channels as usize).clamp(1, MAX_CHANNELS);
        let shared = Arc::new(Shared {
            sample_rate,
            frames: AtomicU64::new(0),
            queue: Mutex::new(Vec::with_capacity(256)),
            garbage: Mutex::new(Vec::with_capacity(1024)),
            events: Mutex::new(Vec::with_capacity(1024)),
            graph: Mutex::new(Graph::new(sample_rate, channels)),
            late: Mutex::new(Vec::new()),
            pending: AtomicBool::new(false),
            notify: Mutex::new(notify.map(|notify| (notify, user as usize))),
            waker: OnceLock::new(),
            closing: AtomicBool::new(false),
            offline: Mutex::new(OfflineState::default()),
            offline_changed: Condvar::new(),
        });
        let mut waker = None;
        if length == 0 {
            // The audio thread only wakes this thread, which then tells the page's thread.
            let shared_for_thread = shared.clone();
            let thread = std::thread::Builder::new().name("ewa-events".into()).spawn(move || {
                loop {
                    std::thread::park();
                    if shared_for_thread.closing.load(Ordering::Acquire) {
                        return;
                    }
                    if shared_for_thread.pending.load(Ordering::Acquire) {
                        shared_for_thread.call_notify();
                    }
                }
            });
            if let Ok(thread) = thread {
                let _ = shared.waker.set(thread.thread().clone());
                waker = Some(thread);
            }
        }
        let mut control = Control::new(shared.clone(), channels);
        control.flush();
        let state = State { control, text: String::new(), waker, renderer: None, offline: (length > 0).then_some((length, channels)) };
        Box::into_raw(Box::new(Context { shared, control: UnsafeCell::new(state) }))
    })
}

/// Frees the context with all it holds.  The device must not call
/// ewa_render() any more.  Null is allowed.
///
/// # Safety
/// `context` is null or came from ewa_context_new() and was not freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewa_context_free(context: *mut Context) {
    if context.is_null() {
        return;
    }
    let _ = guard((), || {
        let context = unsafe { Box::from_raw(context) };
        let shared = context.shared.clone();
        // From here on nobody is told anything: the receiver may be gone.
        *shared.notify.lock().unwrap() = None;
        shared.closing.store(true, Ordering::Release);
        shared.offline.lock().unwrap().abort = true;
        shared.offline_changed.notify_all();
        let mut state = context.control.into_inner();
        if let Some(thread) = state.waker.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
        if let Some(thread) = state.renderer.take() {
            let _ = thread.join();
        }
    });
}

/// Runs the operation `op` with its numbers and byte ranges and writes the
/// answer to `result`.  The page's thread only.
///
/// # Safety
/// The pointers are valid for the sizes given with them, and `context` came
/// from ewa_context_new().
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewa_call(context: *mut Context, op: u32, numbers: *const f64, number_count: usize, spans: *const Span, span_count: usize, result: *mut CallResult) {
    let result = unsafe { &mut *result };
    *result = CallResult { status: STATUS_NOTHING, number: 0.0, text: std::ptr::null(), text_size: 0 };
    if context.is_null() {
        return;
    }
    let context = unsafe { &*context };
    // The page's thread is the only one that touches this part.
    let state = unsafe { &mut *context.control.get() };
    let numbers = if number_count == 0 { &[] } else { unsafe { std::slice::from_raw_parts(numbers, number_count) } };
    let spans = if span_count == 0 { &[] } else { unsafe { std::slice::from_raw_parts(spans, span_count) } };
    let outcome = match OPS.get(op as usize) {
        Some(&op) => catch_unwind(AssertUnwindSafe(|| call(context, state, op, numbers, spans)))
            .unwrap_or_else(|_| Err(Failure { name: "InvalidStateError", message: "Web Audio failed inside the runtime.".into() })),
        None => Err(Failure { name: "TypeError", message: "Unknown operation.".into() }),
    };
    match outcome {
        Ok(Reply::Nothing) => return,
        Ok(Reply::Number(number)) => {
            result.status = STATUS_NUMBER;
            result.number = number;
            return;
        }
        Ok(Reply::Text(text)) => {
            result.status = STATUS_TEXT;
            state.text = text;
        }
        Err(failure) => {
            result.status = STATUS_EXCEPTION;
            state.text = format!("{}\n{}", failure.name, failure.message);
        }
    }
    result.text = state.text.as_ptr();
    result.text_size = state.text.len();
}

/// Fills `out` with the next `frames` frames of a real-time context: frame
/// after frame, the channels of ewa_context_new() side by side.  The audio
/// thread calls it.  It does not block and does not allocate.
///
/// # Safety
/// `out` has room for `frames` times the channels of the context, and
/// `context` came from ewa_context_new().
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewa_render(context: *mut Context, out: *mut f32, frames: usize, channels: u32) {
    let out = unsafe { std::slice::from_raw_parts_mut(out, frames * channels as usize) };
    out.fill(0.0);
    if context.is_null() {
        return;
    }
    let shared = &unsafe { &*context }.shared;
    // Only this thread takes the lock while the context plays.
    if let Ok(mut graph) = shared.graph.try_lock() {
        graph.render_device(shared, out, frames);
    }
}
