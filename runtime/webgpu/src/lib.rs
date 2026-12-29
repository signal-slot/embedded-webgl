// WebGPU for the runtime, on wgpu.
//
// The JavaScript classes (GPUDevice, GPUBuffer, ...) are in
// runtime/webapi/js/36-webgpu.js.  They keep what a page can read back
// (sizes, formats, labels, the mapping state of a buffer) and call this
// crate for everything else, through one function, ewgpu_call():
//
//   - the operation, a number (the `Op` enum in ops.rs; the script gets the
//     names from ewgpu_names());
//   - numbers: the objects the operation works on, offsets, sizes;
//   - one text: a descriptor as JSON, read into the structs of desc.rs;
//   - byte ranges: the memory of ArrayBuffers of the page, read or filled in place.
//
// The answer is nothing, a number (a new object, mostly) or a text (JSON).
// A render or compute pass is one call: the script records the commands of
// the pass as numbers and hands them over when the pass ends (pass.rs).
//
// Objects.  Every wgpu object lives in the `Context` of its page under a
// number.  The script drops the number when the JavaScript object is
// collected (Op::Release).
//
// Errors.  wgpu validates every call.  What it reports arrives in the
// uncaptured-error handler of the device, which only stores it.  After a
// call that left errors, the caller is told (EWGPU_FLAG_ERRORS), takes them
// (Op::TakeErrors) and gives them to the error scopes of the device or to
// its `uncapturederror` event.  So the scopes are the script's, and errors
// of this layer take the same way as wgpu's.
//
// Threads.  A Context belongs to the thread of its page and is used by no
// other.  wgpu calls back (a buffer was mapped, the GPU finished) only
// inside Op::Poll, on that thread; the callbacks only store an event, which
// the script takes with the result of that call.  Nothing here calls into
// JavaScript.
//
// OpenGL ES.  A device of wgpu's OpenGL backend draws in a context that
// the runtime made for the page (egl.rs).  ewgpu_call(), ewgpu_present() and
// ewgpu_context_free() make it current on the thread of the page.  When
// they return, another context that was current before is current again;
// when none was, the context stays current (GlContext::enter() says why).
//
// Rules of the C interface (ewgl_webgpu.h; keep the two in step):
// - nothing unwinds into C++: a panic ends the call as an internal error;
// - a text of a result belongs to the context and is valid until its next call.

mod adapter;
mod bgra;
mod convert;
mod desc;
mod egl;
mod ops;
mod pass;
mod pixels;
mod present;
mod share;
mod staging;
mod stats;
mod writes;

use std::collections::HashMap;
use std::ffi::c_char;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};

pub use desc::Id;

/// A byte range of the caller: the memory of an ArrayBuffer.
#[repr(C)]
pub struct Span {
    data: *mut u8,
    size: usize,
}

/// What a call answers (ewgl_webgpu.h, ewgpu_result).
#[repr(C)]
pub struct CallResult {
    status: i32,
    flags: u32,
    number: f64,
    text: *const u8,
    text_size: usize,
}

const STATUS_NOTHING: i32 = 0;
const STATUS_NUMBER: i32 = 1;
const STATUS_TEXT: i32 = 2;
const STATUS_TYPE_ERROR: i32 = 3;
const STATUS_OPERATION_ERROR: i32 = 4;
/// Errors wait for Op::TakeErrors.
const FLAG_ERRORS: u32 = 1;
/// Set by the caller in `flags` before the call: it can free memory and call again.
const FLAG_MAY_RETRY: u32 = 2;
/// The answer to it: the GPU had no memory for an object, nothing was made
/// and no error is reported; the caller frees memory and calls again.
const FLAG_RETRY: u32 = 4;
/// The GPU had no memory for something in this call, and the call stands.
const FLAG_OUT_OF_MEMORY: u32 = 8;

/// The answer of an operation.
pub enum Reply {
    Nothing,
    Number(f64),
    Text(String),
}

/// A call that fails as a JavaScript exception.
pub enum Failure {
    /// A TypeError: an argument is not what WebIDL demands.
    Type(String),
    /// A DOMException named OperationError.
    Operation(String),
}

pub type Outcome = Result<Reply, Failure>;

/// GPUErrorFilter, and the class of the error object in JavaScript.
#[derive(Clone, Copy)]
pub enum ErrorKind {
    Validation,
    OutOfMemory,
    Internal,
}

impl ErrorKind {
    fn name(self) -> &'static str {
        match self {
            ErrorKind::Validation => "validation",
            ErrorKind::OutOfMemory => "out-of-memory",
            ErrorKind::Internal => "internal",
        }
    }
}

/// An error of a device that no call has handed to the script yet.
pub struct PendingError {
    pub device: Id,
    pub kind: ErrorKind,
    pub message: String,
}

pub struct DeviceState {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    /// The backend of wgpu that the device draws with.
    pub backend: wgpu::Backend,
    /// The buffer that texture contents are read back through (pixels.rs); it grows as needed.
    pub readback: Option<wgpu::Buffer>,
}

pub struct BufferState {
    pub buffer: wgpu::Buffer,
    pub size: u64,
    /// The usage that the page gave.  The buffer itself has COPY_DST
    /// besides when `filled_late` is set.
    pub usage: wgpu::BufferUsages,
    /// The page fills the buffer at its creation (mappedAtCreation), and
    /// the buffer has no MAP_WRITE usage.  wgpu would fill such a buffer
    /// through a staging buffer of its own, and without memory for that one
    /// the device is lost.  So wgpu does not know of the mapping: the data
    /// waits in the script, and unmap() copies it into the buffer through
    /// a buffer of this layer (staging.rs).
    pub filled_late: bool,
    /// The contents of a buffer with the MAP_WRITE usage.  Such a buffer is
    /// written through mappings only, and wgpu does not let a write mapping
    /// be read, so the copy is what the page sees when it maps the buffer.
    pub shadow: Option<Vec<u8>>,
    /// Counts the mapAsync() calls; an event names the call it answers.
    pub map_serial: u32,
    /// Mapped, or asked to be: from mappedAtCreation or mapAsync() until unmap().
    pub mapped: bool,
    /// destroy() was called.
    pub destroyed: bool,
}

pub struct EncoderState {
    pub device: Id,
    /// None once finish() took it.
    pub encoder: Option<wgpu::CommandEncoder>,
}

/// Everything the script holds by number.
pub enum Object {
    Adapter(wgpu::Adapter),
    Device(DeviceState),
    Buffer(BufferState),
    Texture(wgpu::Texture),
    TextureView(wgpu::TextureView),
    Sampler(wgpu::Sampler),
    BindGroupLayout(wgpu::BindGroupLayout),
    PipelineLayout(wgpu::PipelineLayout),
    BindGroup(wgpu::BindGroup),
    ShaderModule(wgpu::ShaderModule),
    RenderPipeline(wgpu::RenderPipeline),
    ComputePipeline(wgpu::ComputePipeline),
    CommandEncoder(EncoderState),
    /// None once it was submitted.
    CommandBuffer(Option<wgpu::CommandBuffer>),
    RenderBundle(wgpu::RenderBundle),
    QuerySet(wgpu::QuerySet),
}

impl Object {
    fn kind(&self) -> &'static str {
        match self {
            Object::Adapter(_) => "GPUAdapter",
            Object::Device(_) => "GPUDevice",
            Object::Buffer(_) => "GPUBuffer",
            Object::Texture(_) => "GPUTexture",
            Object::TextureView(_) => "GPUTextureView",
            Object::Sampler(_) => "GPUSampler",
            Object::BindGroupLayout(_) => "GPUBindGroupLayout",
            Object::PipelineLayout(_) => "GPUPipelineLayout",
            Object::BindGroup(_) => "GPUBindGroup",
            Object::ShaderModule(_) => "GPUShaderModule",
            Object::RenderPipeline(_) => "GPURenderPipeline",
            Object::ComputePipeline(_) => "GPUComputePipeline",
            Object::CommandEncoder(_) => "GPUCommandEncoder",
            Object::CommandBuffer(_) => "GPUCommandBuffer",
            Object::RenderBundle(_) => "GPURenderBundle",
            Object::QuerySet(_) => "GPUQuerySet",
        }
    }
}

/// Asks the surface of the page what a context can share its textures with
/// (ewgl_webgpu.h, ewgpu_share_function).  False: with nothing.
pub type ShareFunction = unsafe extern "C" fn(user: *mut std::ffi::c_void, share: *mut egl::Share) -> bool;

/// The OpenGL ES context of a page, and the adapter of wgpu that draws in it.
pub(crate) struct Gl {
    pub context: std::rc::Rc<egl::GlContext>,
    /// None when only the context is needed (frames of a Vulkan device go
    /// through it to the surface), or when wgpu cannot use the context.
    pub adapter: Option<wgpu::Adapter>,
    adapter_tried: bool,
}

/// The WebGPU objects of one page.
pub struct Context {
    /// First, so that the objects are dropped before the context they were made in.
    objects: HashMap<Id, Object>,
    /// The writeBuffer() calls that were not sent yet (writes.rs).
    writes: Option<writes::Writes>,
    last_id: Id,
    /// The call that runs wrote nothing because the GPU had no memory for
    /// its data, and changed nothing else (staging.rs).
    took_back: bool,
    /// Filled by the uncaptured-error handlers of the devices, and by this layer.
    errors: Arc<Mutex<Vec<PendingError>>>,
    /// What wgpu's callbacks reported, each as a JSON object (Op::Poll).
    events: Arc<Mutex<Vec<String>>>,
    /// The text of the last result.
    text: String,
    share: Option<(ShareFunction, *mut std::ffi::c_void)>,
    /// What shows frames without a copy (present.rs); made with the first frame.
    presenter: Option<present::Presenter>,
    /// None when no context can be made.
    gl: Option<Gl>,
    gl_tried: bool,
    /// With EWGL_WEBGPU_STATS: what the frames ask of this layer (stats.rs).
    stats: Option<stats::Stats>,
}

/// Finds an object of one kind: `get!(self, Buffer, id)` is a
/// `Result<&BufferState, Failure>`.  The script checks the class of every
/// argument, so a wrong kind here is a texture where a view is meant, or an
/// error of the script.
macro_rules! get {
    ($context:expr, $kind:ident, $id:expr) => {
        match $context.objects.get(&$id) {
            Some($crate::Object::$kind(object)) => Ok(object),
            other => Err($crate::Failure::Type(format!(
                "A {} was expected, not {}.",
                stringify!($kind),
                other.map_or("an object that is gone", |object| object.kind())
            ))),
        }
    };
}
pub(crate) use get;

impl Context {
    fn new(share: Option<(ShareFunction, *mut std::ffi::c_void)>) -> Context {
        Context {
            writes: None,
            took_back: false,
            share,
            presenter: None,
            gl: None,
            gl_tried: false,
            stats: stats::Stats::from_environment(),
            objects: HashMap::new(),
            last_id: 0,
            errors: Arc::new(Mutex::new(Vec::new())),
            events: Arc::new(Mutex::new(Vec::new())),
            text: String::new(),
        }
    }

    /// The OpenGL ES context of the page; the first call makes it.  In the
    /// share group of the surface when the surface has one, else alone.
    pub(crate) fn gl(&mut self) -> Option<&mut Gl> {
        if !self.gl_tried {
            self.gl_tried = true;
            let mut share = egl::Share { display: std::ptr::null_mut(), context: std::ptr::null_mut(), config: std::ptr::null_mut() };
            // SAFETY: the function and its argument came with ewgpu_context_new(), whose caller keeps them valid.
            let shared = self.share.is_some_and(|(function, user)| unsafe { function(user, &mut share) }) && !share.context.is_null();
            let mut made = Err(String::new());
            if shared {
                made = egl::GlContext::new(Some(share));
                if let Err(message) = &made {
                    eprintln!("ewgl: webgpu: no OpenGL ES context that shares with the surface ({message}); frames will be copied");
                }
            }
            if made.is_err() {
                made = egl::GlContext::new(None);
            }
            match made {
                Ok(context) => self.gl = Some(Gl { context: std::rc::Rc::new(context), adapter: None, adapter_tried: false }),
                Err(message) => eprintln!("ewgl: webgpu: no OpenGL ES context: {message}"),
            }
        }
        self.gl.as_mut()
    }

    /// The OpenGL ES adapter of the page; the first call makes it.
    pub(crate) fn gl_adapter(&mut self) -> Option<wgpu::Adapter> {
        let shared = adapter::shared().filter(|shared| shared.gl)?;
        let gl = self.gl()?;
        if !gl.adapter_tried {
            gl.adapter_tried = true;
            let _current = gl.context.enter();
            gl.adapter = adapter::gl_adapter(shared, &gl.context);
        }
        gl.adapter.clone()
    }

    /// Makes the OpenGL ES context current, when wgpu may need it: an
    /// adapter was made in it.  Until the guard is dropped.
    fn enter_gl(&self) -> Option<egl::Current> {
        self.gl.as_ref().filter(|gl| gl.adapter.is_some()).map(|gl| gl.context.enter())
    }

    /// Whether requestAdapter() can find an adapter.
    fn available(&mut self) -> bool {
        let Some(shared) = adapter::shared() else {
            return false;
        };
        !shared.adapters.is_empty() || self.gl_adapter().is_some()
    }

    /// Stores an object and returns its number, which is never 0.
    pub(crate) fn add(&mut self, object: Object) -> Id {
        self.last_id += 1;
        self.objects.insert(self.last_id, object);
        self.last_id
    }

    /// The answer of an operation that made an object.
    pub(crate) fn made(&mut self, object: Object) -> Outcome {
        Ok(Reply::Number(f64::from(self.add(object))))
    }

    /// Reports an error of this layer as wgpu reports its own.
    pub(crate) fn error(&self, device: Id, kind: ErrorKind, message: impl Into<String>) {
        self.errors.lock().unwrap().push(PendingError { device, kind, message: message.into() });
    }

    pub(crate) fn validation(&self, device: Id, message: impl Into<String>) {
        self.error(device, ErrorKind::Validation, message);
    }

    pub(crate) fn event(&self, json: String) {
        self.events.lock().unwrap().push(json);
    }
}

/// Reads the descriptor of a call.
pub(crate) fn parse<'a, T: serde::Deserialize<'a>>(text: &'a str) -> Result<T, Failure> {
    serde_json::from_str(text).map_err(|error| Failure::Type(format!("The descriptor is not valid: {error}.")))
}

// ---------------------------------------------------------- the C interface

/// Whether WebGPU can be used by the page: an adapter exists.  The first
/// call looks for the adapters, which loads the graphics drivers.
///
/// # Safety
/// `context` is live and used by this thread only.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgpu_context_available(context: *mut Context) -> bool {
    // SAFETY: the caller's promise.
    let context = unsafe { &mut *context };
    catch_unwind(AssertUnwindSafe(|| context.available())).unwrap_or(false)
}

/// The names of the operations and of the commands of a pass, each in the
/// order of its numbers, as JSON: {"ops": [...], "commands": [...]}.  A
/// static C string.
#[unsafe(no_mangle)]
pub extern "C" fn ewgpu_names() -> *const c_char {
    static NAMES: std::sync::OnceLock<std::ffi::CString> = std::sync::OnceLock::new();
    NAMES
        .get_or_init(|| {
            let json = serde_json::json!({"ops": ops::Op::NAMES, "commands": pass::Command::NAMES});
            std::ffi::CString::new(json.to_string()).expect("names have no NUL")
        })
        .as_ptr()
}

/// A context for the WebGPU objects of one page.  `share` (null is allowed)
/// is asked, with `user`, when the page first needs an OpenGL ES context.
///
/// # Safety
/// `share` may be called, on the thread of the context, until the context is freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgpu_context_new(share: Option<ShareFunction>, user: *mut std::ffi::c_void) -> *mut Context {
    Box::into_raw(Box::new(Context::new(share.map(|function| (function, user)))))
}

/// Frees a context with its objects.  Null is allowed.
///
/// # Safety
/// `context` is null or came from ewgpu_context_new() and was not freed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgpu_context_free(context: *mut Context) {
    if !context.is_null() {
        // SAFETY: the caller's promise.  A panic while wgpu drops an object must not reach C++.
        let _ = catch_unwind(AssertUnwindSafe(|| {
            let mut context = unsafe { Box::from_raw(context) };
            let mut gl = context.gl.take();
            {
                // wgpu's OpenGL objects, and the presenter's, go while their context is current.
                let _current = gl.as_ref().map(|gl| gl.context.enter());
                if let Some(mut presenter) = context.presenter.take() {
                    presenter.release();
                }
                drop(context);
                if let Some(gl) = &mut gl {
                    gl.adapter = None;
                }
            }
            // The context itself goes last, when it is current no longer.
            drop(gl);
        }));
    }
}

/// Shows the frame that the texture `texture` of `device` holds, without
/// copying it through memory (present.rs).  `target` is asked, with `user`,
/// for the texture of the surface to draw the frame into.  True: `frame`
/// says where the frame is, for Surface::presentShared().  False: it cannot
/// be done; the caller reads the texture (Op::ReadTexture) and uploads it.
///
/// # Safety
/// `context` is live and used by this thread only.  `target` can be called
/// with `user` during the call.  `frame` is writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgpu_present(
    context: *mut Context, device: Id, texture: Id, opaque: bool, target: present::TargetFunction, user: *mut std::ffi::c_void, frame: *mut present::Frame,
) -> bool {
    // SAFETY: the caller's promise.
    let context = unsafe { &mut *context };
    // A measurement: how long the GPU still works on what the frame submitted.
    if context.stats.as_ref().is_some_and(stats::Stats::waits_for_gpu) {
        let began = std::time::Instant::now();
        if let Some(Object::Device(state)) = context.objects.get(&device) {
            let _ = state.device.poll(wgpu::PollType::wait_indefinitely());
        }
        if let Some(stats) = &mut context.stats {
            stats.gpu_waited(began.elapsed());
        }
    }
    let began = context.stats.is_some().then(std::time::Instant::now);
    let made = catch_unwind(AssertUnwindSafe(|| {
        let _current = context.enter_gl();
        context.present(device, texture, opaque, target, user)
    }));
    if let (Some(began), Some(stats)) = (began, &mut context.stats) {
        stats.frame(began.elapsed());
    }
    match made {
        Ok(Some(made)) => {
            // SAFETY: the caller's promise.
            unsafe { *frame = made };
            true
        }
        _ => false,
    }
}

/// One operation (see the head of this file, and ewgl_webgpu.h).
///
/// # Safety
/// `context` is live and used by this thread only.  `numbers`, `text` (UTF-8)
/// and `spans` point to that many elements; the memory of each span is valid
/// and not used by anything else during the call.  `result` is writable,
/// and its `flags` are set: 0 or FLAG_MAY_RETRY.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ewgpu_call(
    context: *mut Context, op: u32, numbers: *const f64, number_count: usize, text: *const u8, text_size: usize, spans: *const Span,
    span_count: usize, result: *mut CallResult,
) {
    // SAFETY: the caller's promises, for all of the following.
    let context = unsafe { &mut *context };
    let may_retry = unsafe { (*result).flags } & FLAG_MAY_RETRY != 0;
    // What the context has before the call, to take the call back (below).
    let (objects_before, errors_before) = (context.last_id, context.errors.lock().unwrap().len());
    context.took_back = false;
    let numbers = if number_count == 0 { &[][..] } else { unsafe { std::slice::from_raw_parts(numbers, number_count) } };
    let text = if text_size == 0 { &[][..] } else { unsafe { std::slice::from_raw_parts(text, text_size) } };
    let spans = if span_count == 0 { &[][..] } else { unsafe { std::slice::from_raw_parts(spans, span_count) } };
    let mut buffers: Vec<&mut [u8]> = Vec::with_capacity(spans.len());
    for span in spans {
        buffers.push(if span.size == 0 { &mut [][..] } else { unsafe { std::slice::from_raw_parts_mut(span.data, span.size) } });
    }

    let began = context.stats.is_some().then(std::time::Instant::now);
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let _current = context.enter_gl();
        let text = std::str::from_utf8(text).map_err(|_| Failure::Type("The text is not UTF-8.".into()))?;
        ops::run(context, op, numbers, text, &mut buffers)
    }));
    if let (Some(began), Some(stats)) = (began, &mut context.stats) {
        stats.op(op, began.elapsed());
    }
    let outcome = outcome.unwrap_or_else(|panic| {
        // A bug here or in wgpu.  The page learns of it as an error of the
        // device, as far as a device can be named; the call answers nothing.
        let message = panic.downcast_ref::<String>().cloned().or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string()));
        let device = numbers.first().map_or(0, |&id| id as Id);
        context.error(device, ErrorKind::Internal, format!("WebGPU: internal error: {}", message.unwrap_or_default()));
        Ok(Reply::Nothing)
    });

    let mut out = CallResult { status: STATUS_NOTHING, flags: 0, number: 0.0, text: std::ptr::null(), text_size: 0 };
    // The GPU had no memory for an object that this call made, or for the
    // data that it writes (wgpu tells the device's error handler inside the
    // call).  Much of a machine's
    // memory can be garbage of the page that its engine has not collected
    // yet, and on a board the GPU takes its memory from the same RAM.  So
    // the call is taken back, the objects it made and its errors, and the
    // caller is asked to collect the garbage and to call again.  The second
    // call's errors are the page's.  Other calls are not taken back: what
    // else they changed is not known here.
    if may_retry && (context.last_id > objects_before || context.took_back) {
        let mut errors = context.errors.lock().unwrap();
        if errors.iter().skip(errors_before).any(|error| matches!(error.kind, ErrorKind::OutOfMemory)) {
            errors.truncate(errors_before);
            drop(errors);
            for id in objects_before + 1..=context.last_id {
                context.objects.remove(&id);
            }
            context.last_id = objects_before;
            out.flags = FLAG_RETRY;
            // SAFETY: the caller's promise.
            unsafe { *result = out };
            return;
        }
    }
    let text_of = |context: &mut Context, text: String| {
        context.text = text;
        (context.text.as_ptr(), context.text.len())
    };
    match outcome {
        Ok(Reply::Nothing) => {}
        Ok(Reply::Number(number)) => {
            out.status = STATUS_NUMBER;
            out.number = number;
        }
        Ok(Reply::Text(text)) => {
            out.status = STATUS_TEXT;
            (out.text, out.text_size) = text_of(context, text);
        }
        Err(Failure::Type(message)) => {
            out.status = STATUS_TYPE_ERROR;
            (out.text, out.text_size) = text_of(context, message);
        }
        Err(Failure::Operation(message)) => {
            out.status = STATUS_OPERATION_ERROR;
            (out.text, out.text_size) = text_of(context, message);
        }
    }
    {
        let errors = context.errors.lock().unwrap();
        if !errors.is_empty() {
            out.flags |= FLAG_ERRORS;
        }
        if errors.iter().skip(errors_before).any(|error| matches!(error.kind, ErrorKind::OutOfMemory)) {
            out.flags |= FLAG_OUT_OF_MEMORY;
        }
    }
    // SAFETY: the caller's promise.
    unsafe { *result = out };
}
