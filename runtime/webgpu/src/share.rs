// Images that Vulkan and OpenGL ES both use: the way of a frame from a
// Vulkan device to the surface (present.rs).
//
// The memory of the image is a dma-buf.  Vulkan makes the image and exports
// the memory as a file descriptor; EGL imports the descriptor as an
// EGLImage, which becomes an OpenGL ES texture.  wgpu copies the texture of
// the canvas into the image, and present.rs draws the frame from the
// OpenGL ES texture into the surface's texture.
//
// Why a dma-buf and not GL_EXT_memory_object_fd: the OpenGL ES drivers of
// embedded boards (Mali, V3D, Vivante) import dma-bufs, for video and for
// their window systems, and few of them have memory objects.  Desktop
// drivers have both.
//
// What it takes:
//   Vulkan      VK_KHR_external_memory_fd, VK_EXT_external_memory_dma_buf,
//               VK_EXT_image_drm_format_modifier (wgpu switches them on
//               when the driver has them)
//   EGL         EGL_EXT_image_dma_buf_import,
//               EGL_EXT_image_dma_buf_import_modifiers, EGL_KHR_image_base
//   OpenGL ES   GL_OES_EGL_image
// and a layout of the image (a "DRM format modifier") that both sides know.
//
// Order.  The GPU must have finished the copy before OpenGL ES reads the
// image, and OpenGL ES must have read it before the next copy into it.
//   Vulkan before OpenGL ES   the copy signals a semaphore, whose state
//       goes to EGL as a sync file (VK_KHR_external_semaphore_fd,
//       EGL_ANDROID_native_fence_sync), and OpenGL ES waits for it on the
//       GPU's side (EGL_KHR_wait_sync).  Without these extensions this
//       thread waits until the GPU has finished the copy.
//   OpenGL ES before Vulkan   each image has a sync object of the blit that
//       read it last.  An image is used again only when that is signaled;
//       until then another image takes the frame.

use crate::egl::GlContext;
use crate::present::{Presenter, Source};
use ash::vk;
use glow::HasContext as _;
use std::ffi::c_void;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
use wgpu::hal::api::Vulkan;

// EGL_EXT_image_dma_buf_import and its modifiers.
const EGL_LINUX_DMA_BUF_EXT: u32 = 0x3270;
const EGL_LINUX_DRM_FOURCC_EXT: i32 = 0x3271;
const EGL_DMA_BUF_PLANE0_FD_EXT: i32 = 0x3272;
const EGL_DMA_BUF_PLANE0_OFFSET_EXT: i32 = 0x3273;
const EGL_DMA_BUF_PLANE0_PITCH_EXT: i32 = 0x3274;
const EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT: i32 = 0x3443;
const EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT: i32 = 0x3444;
const EGL_WIDTH: i32 = 0x3057;
const EGL_HEIGHT: i32 = 0x3056;
const EGL_NONE: i32 = 0x3038;
// EGL_ANDROID_native_fence_sync.
const EGL_SYNC_NATIVE_FENCE_ANDROID: u32 = 0x3144;
const EGL_SYNC_NATIVE_FENCE_FD_ANDROID: i32 = 0x3145;

type EglQueryDmaBufModifiers = unsafe extern "system" fn(*mut c_void, i32, i32, *mut u64, *mut u32, *mut i32) -> u32;
type EglCreateImage = unsafe extern "system" fn(*mut c_void, *mut c_void, u32, *mut c_void, *const i32) -> *mut c_void;
type EglDestroyImage = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;
type GlImageTargetTexture = unsafe extern "system" fn(u32, *mut c_void);
type EglCreateSync = unsafe extern "system" fn(*mut c_void, u32, *const i32) -> *mut c_void;
type EglWaitSync = unsafe extern "system" fn(*mut c_void, *mut c_void, i32) -> i32;
type EglDestroySync = unsafe extern "system" fn(*mut c_void, *mut c_void) -> u32;

/// The DRM name ("fourcc") of a canvas format, and its format in Vulkan.
fn formats(format: wgpu::TextureFormat) -> Option<(u32, vk::Format)> {
    let fourcc = |name: &[u8; 4]| u32::from_le_bytes(*name);
    match format {
        // DRM names the channels from the highest bits of a little-endian word down.
        wgpu::TextureFormat::Rgba8Unorm => Some((fourcc(b"AB24"), vk::Format::R8G8B8A8_UNORM)),
        wgpu::TextureFormat::Bgra8Unorm => Some((fourcc(b"AR24"), vk::Format::B8G8R8A8_UNORM)),
        wgpu::TextureFormat::Rgba16Float => Some((fourcc(b"AB4H"), vk::Format::R16G16B16A16_SFLOAT)),
        _ => None,
    }
}

fn has(list: &str, name: &str) -> bool {
    list.split_ascii_whitespace().any(|extension| extension == name)
}

/// The address of a function of EGL or OpenGL ES, or an error that names it.
fn function(context: &GlContext, name: &str) -> Result<*const c_void, String> {
    let address = context.function(name);
    if address.is_null() { Err(format!("the driver has no {name}")) } else { Ok(address) }
}

/// One image: a texture of wgpu (Vulkan) and a texture of OpenGL ES on the same memory.
struct Image {
    vulkan: wgpu::Texture,
    gl: glow::Texture,
    size: (u32, u32),
    format: wgpu::TextureFormat,
    /// The device that made the image.
    device: wgpu::Device,
    /// The sync object of the blit that read the image last; None before the first.
    read: Option<glow::Fence>,
}

/// How the copy in Vulkan comes before the blit in OpenGL ES (see the head of this file).
struct Fence {
    semaphore: vk::Semaphore,
    functions: ash::khr::external_semaphore_fd::Device,
    create_sync: EglCreateSync,
    wait_sync: EglWaitSync,
    destroy_sync: EglDestroySync,
    /// The device the semaphore belongs to; the semaphore is destroyed with the pool.
    device: wgpu::Device,
}

#[derive(Default)]
pub(crate) struct Pool {
    images: Vec<Image>,
    /// The image that took the last frame.
    last: Option<usize>,
    /// None: this thread waits for the GPU.  Said once.
    fence: Option<Fence>,
    fence_tried: bool,
}

/// Enough for a GPU that is three frames behind; then this thread waits for it.
const MOST_IMAGES: usize = 4;

impl Pool {
    /// With the OpenGL ES context current: deletes the images.
    fn clear(&mut self, gl: &glow::Context) {
        for image in self.images.drain(..) {
            // SAFETY: the context is current; the objects are the pool's.
            unsafe {
                gl.delete_texture(image.gl);
                if let Some(sync) = image.read {
                    gl.delete_sync(sync);
                }
            }
        }
        self.last = None;
    }

    /// With the OpenGL ES context current: deletes everything.
    pub(crate) fn release(&mut self, gl: &glow::Context) {
        self.clear(gl);
        if let Some(fence) = self.fence.take() {
            // SAFETY: the semaphore is the pool's.  No submission that signals it is
            // pending for long: wgpu waits for its submissions when the device goes.
            if let Some(device) = unsafe { fence.device.as_hal::<Vulkan>() } {
                unsafe {
                    let _ = device.raw_device().device_wait_idle();
                    device.raw_device().destroy_semaphore(fence.semaphore, None);
                }
            }
        }
    }

    /// After the blit that read the image of the last frame: remembers when it is done.
    pub(crate) fn read(&mut self, gl: &glow::Context) {
        let Some(image) = self.last.and_then(|index| self.images.get_mut(index)) else {
            return;
        };
        // SAFETY: the context is current.
        unsafe {
            if let Some(sync) = image.read.take() {
                gl.delete_sync(sync);
            }
            image.read = gl.fence_sync(glow::SYNC_GPU_COMMANDS_COMPLETE, 0).ok();
        }
    }

    /// An image of that size and format that OpenGL ES reads no longer.
    fn take(&mut self, gl: &glow::Context, context: &GlContext, device: &wgpu::Device, size: (u32, u32), format: wgpu::TextureFormat) -> Result<usize, String> {
        // The canvas has another device now: everything of the old one goes.
        if self.images.iter().any(|image| image.device != *device) || self.fence.as_ref().is_some_and(|fence| fence.device != *device) {
            self.release(gl);
            self.fence_tried = false;
        }
        // The canvas has another size or format now: the old images go.
        if self.images.iter().any(|image| image.size != size || image.format != format) {
            self.clear(gl);
        }
        // SAFETY: the context is current, for all of the following.
        let free = |image: &Image, wait: i32| image.read.is_none_or(|sync| unsafe { gl.client_wait_sync(sync, 0, wait) } != glow::TIMEOUT_EXPIRED);
        if let Some(index) = self.images.iter().position(|image| free(image, 0)) {
            return Ok(index);
        }
        if self.images.len() < MOST_IMAGES {
            self.images.push(create(gl, context, device, size, format)?);
            return Ok(self.images.len() - 1);
        }
        // The GPU is far behind: wait for the image that was read first.
        let oldest = (self.last.unwrap_or(0) + 1) % self.images.len();
        unsafe { gl.flush() };
        if free(&self.images[oldest], 1_000_000_000) { Ok(oldest) } else { Err("the GPU did not finish a frame within a second".into()) }
    }
}

/// With the OpenGL ES context current: copies the texture of a canvas into
/// an image of the pool, and gives the OpenGL ES texture of that image.
/// When this returns, OpenGL ES commands that follow read the finished copy.
///
/// Ok(None): the frame cannot be copied now (the device is lost).  An
/// error: frames of this page cannot go this way at all.
pub(crate) fn copy(presenter: &mut Presenter, context: &GlContext, device: &wgpu::Device, queue: &wgpu::Queue, texture: &wgpu::Texture) -> Result<Option<Source>, String> {
    let (gl, pool) = presenter.parts();
    let size = (texture.width(), texture.height());
    let index = pool.take(gl, context, device, size, texture.format())?;
    if !pool.fence_tried {
        pool.fence_tried = true;
        match fence(context, device) {
            Ok(fence) => pool.fence = Some(fence),
            Err(why) => eprintln!("ewgl: webgpu: the thread of the page waits for the GPU before it shows a frame: {why}"),
        }
    }
    let image = &pool.images[index];

    let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("ewgl: frame to the surface") });
    encoder.copy_texture_to_texture(texture.as_image_copy(), image.vulkan.as_image_copy(), wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 });
    match &pool.fence {
        Some(fence) => {
            // SAFETY: the queue is one of wgpu's Vulkan backend.
            let hal_queue = unsafe { queue.as_hal::<Vulkan>() }.ok_or("the queue is not a Vulkan queue")?;
            // The submission that follows signals the semaphore.
            hal_queue.add_signal_semaphore(fence.semaphore, None);
            queue.submit([encoder.finish()]);
            // wgpu did not submit (the device is lost): nothing will signal the semaphore.
            if hal_queue.remove_signal_semaphore(fence.semaphore) {
                return Ok(None);
            }
            fence.wait(context)?;
        }
        None => {
            // None: wgpu did not submit (the device is lost).
            let Some(submission) = queue.submit([encoder.finish()]) else {
                return Ok(None);
            };
            if device.poll(wgpu::PollType::Wait { submission_index: Some(submission), timeout: None }).is_err() {
                return Ok(None);
            }
        }
    }
    pool.last = Some(index);
    Ok(Some(Source::Texture(pool.images[index].gl)))
}

impl Fence {
    /// After the submission that signals the semaphore: OpenGL ES commands
    /// that follow run when the submission is finished.
    fn wait(&self, context: &GlContext) -> Result<(), String> {
        let info = vk::SemaphoreGetFdInfoKHR::default().semaphore(self.semaphore).handle_type(vk::ExternalSemaphoreHandleTypeFlags::SYNC_FD);
        // SAFETY: the semaphore has a signal pending, or is signaled.  Taking
        // its state as a sync file leaves it unsignaled, ready for the next frame.
        let fd = unsafe { self.functions.get_semaphore_fd(&info) }.map_err(|error| format!("vkGetSemaphoreFdKHR failed: {error}"))?;
        // -1: the submission is finished already, and there is nothing to wait for.
        if fd < 0 {
            return Ok(());
        }
        let attributes = [EGL_SYNC_NATIVE_FENCE_FD_ANDROID, fd, EGL_NONE];
        // SAFETY: the functions are the display's (fence()).  EGL owns the descriptor once the sync is made.
        unsafe {
            let sync = (self.create_sync)(context.display(), EGL_SYNC_NATIVE_FENCE_ANDROID, attributes.as_ptr());
            if sync.is_null() {
                drop(OwnedFd::from_raw_fd(fd));
                return Err("eglCreateSyncKHR (a sync file of Vulkan) failed".into());
            }
            let waited = (self.wait_sync)(context.display(), sync, 0);
            (self.destroy_sync)(context.display(), sync);
            if waited == 0 {
                return Err("eglWaitSyncKHR failed".into());
            }
        }
        Ok(())
    }
}

/// What it takes to let OpenGL ES wait for Vulkan on the GPU's side, or why that cannot be done.
fn fence(context: &GlContext, device: &wgpu::Device) -> Result<Fence, String> {
    let extensions = context.display_extensions();
    for name in ["EGL_ANDROID_native_fence_sync", "EGL_KHR_wait_sync", "EGL_KHR_fence_sync"] {
        if !has(&extensions, name) {
            return Err(format!("EGL has no {name}"));
        }
    }
    // SAFETY: the addresses are EGL's, of functions with these signatures (EGL_KHR_fence_sync, EGL_KHR_wait_sync).
    let (create_sync, wait_sync, destroy_sync) = unsafe {
        (
            std::mem::transmute::<*const c_void, EglCreateSync>(function(context, "eglCreateSyncKHR")?),
            std::mem::transmute::<*const c_void, EglWaitSync>(function(context, "eglWaitSyncKHR")?),
            std::mem::transmute::<*const c_void, EglDestroySync>(function(context, "eglDestroySyncKHR")?),
        )
    };

    // SAFETY: the device is one of wgpu's Vulkan backend; its handles are used while it lives.
    let hal_device = unsafe { device.as_hal::<Vulkan>() }.ok_or("the device is not a Vulkan device")?;
    if !hal_device.enabled_device_extensions().contains(&ash::khr::external_semaphore_fd::NAME) {
        return Err("the Vulkan device has no VK_KHR_external_semaphore_fd".into());
    }
    let instance = hal_device.shared_instance().raw_instance();
    let raw = hal_device.raw_device();
    // Whether a semaphore can give its state as a sync file.
    let query = vk::PhysicalDeviceExternalSemaphoreInfo::default().handle_type(vk::ExternalSemaphoreHandleTypeFlags::SYNC_FD);
    let mut properties = vk::ExternalSemaphoreProperties::default();
    // SAFETY: a plain query, and the creation of an object on a live device.
    unsafe { instance.get_physical_device_external_semaphore_properties(hal_device.raw_physical_device(), &query, &mut properties) };
    if !properties.external_semaphore_features.contains(vk::ExternalSemaphoreFeatureFlags::EXPORTABLE) {
        return Err("Vulkan cannot export a semaphore as a sync file".into());
    }
    let mut export = vk::ExportSemaphoreCreateInfo::default().handle_types(vk::ExternalSemaphoreHandleTypeFlags::SYNC_FD);
    let info = vk::SemaphoreCreateInfo::default().push_next(&mut export);
    let semaphore = unsafe { raw.create_semaphore(&info, None) }.map_err(|error| format!("vkCreateSemaphore failed: {error}"))?;
    let functions = ash::khr::external_semaphore_fd::Device::new(instance, raw);
    Ok(Fence { semaphore, functions, create_sync, wait_sync, destroy_sync, device: device.clone() })
}

/// The layouts of an image of `fourcc` that EGL imports as a 2D texture.
fn egl_modifiers(context: &GlContext, fourcc: u32) -> Result<Vec<u64>, String> {
    // SAFETY: the address is EGL's, of a function with this signature (EGL_EXT_image_dma_buf_import_modifiers).
    let query = unsafe { std::mem::transmute::<*const c_void, EglQueryDmaBufModifiers>(function(context, "eglQueryDmaBufModifiersEXT")?) };
    let mut count = 0;
    // SAFETY: the display is initialized; the arrays have `count` elements.
    unsafe {
        if query(context.display(), fourcc as i32, 0, std::ptr::null_mut(), std::ptr::null_mut(), &mut count) == 0 || count <= 0 {
            return Ok(Vec::new());
        }
        let mut modifiers = vec![0u64; count as usize];
        let mut external_only = vec![0u32; count as usize];
        if query(context.display(), fourcc as i32, count, modifiers.as_mut_ptr(), external_only.as_mut_ptr(), &mut count) == 0 {
            return Ok(Vec::new());
        }
        modifiers.truncate(count.max(0) as usize);
        // "External only" layouts cannot be a GL_TEXTURE_2D, which a framebuffer needs.
        Ok(modifiers.into_iter().zip(external_only).filter(|(_, external)| *external == 0).map(|(modifier, _)| modifier).collect())
    }
}

/// With the OpenGL ES context current: a new image.
fn create(gl: &glow::Context, context: &GlContext, device: &wgpu::Device, size: (u32, u32), format: wgpu::TextureFormat) -> Result<Image, String> {
    let (fourcc, vk_format) = formats(format).ok_or("the format of the canvas has no DRM name")?;
    let extensions = context.display_extensions();
    for name in ["EGL_EXT_image_dma_buf_import", "EGL_EXT_image_dma_buf_import_modifiers", "EGL_KHR_image_base"] {
        if !has(&extensions, name) {
            return Err(format!("EGL has no {name}"));
        }
    }
    if !gl.supported_extensions().contains("GL_OES_EGL_image") {
        return Err("OpenGL ES has no GL_OES_EGL_image".into());
    }
    // SAFETY: the addresses are EGL's, of functions with these signatures (EGL_KHR_image_base, GL_OES_EGL_image).
    let (create_image, destroy_image, image_target_texture) = unsafe {
        (
            std::mem::transmute::<*const c_void, EglCreateImage>(function(context, "eglCreateImageKHR")?),
            std::mem::transmute::<*const c_void, EglDestroyImage>(function(context, "eglDestroyImageKHR")?),
            std::mem::transmute::<*const c_void, GlImageTargetTexture>(function(context, "glEGLImageTargetTexture2DOES")?),
        )
    };

    // SAFETY: the device is one of wgpu's Vulkan backend; its handles are used while it lives.
    let hal_device = unsafe { device.as_hal::<Vulkan>() }.ok_or("the device is not a Vulkan device")?;
    let enabled = hal_device.enabled_device_extensions();
    for name in [ash::khr::external_memory_fd::NAME, ash::ext::external_memory_dma_buf::NAME, ash::ext::image_drm_format_modifier::NAME] {
        if !enabled.contains(&name) {
            return Err(format!("the Vulkan device has no {}", name.to_string_lossy()));
        }
    }
    let instance = hal_device.shared_instance().raw_instance();
    let physical = hal_device.raw_physical_device();
    let raw = hal_device.raw_device();
    // The image is only ever the destination of a copy.
    let usage = vk::ImageUsageFlags::TRANSFER_DST;

    // The layouts that both sides know, and that Vulkan can export.
    let wanted = egl_modifiers(context, fourcc)?;
    let mut list = vk::DrmFormatModifierPropertiesListEXT::default();
    // SAFETY: plain queries of the physical device; the second call fills an array of the size the first gave.
    let mut known = unsafe {
        let mut properties = vk::FormatProperties2::default().push_next(&mut list);
        instance.get_physical_device_format_properties2(physical, vk_format, &mut properties);
        vec![vk::DrmFormatModifierPropertiesEXT::default(); list.drm_format_modifier_count as usize]
    };
    let mut list = vk::DrmFormatModifierPropertiesListEXT::default().drm_format_modifier_properties(&mut known);
    unsafe {
        let mut properties = vk::FormatProperties2::default().push_next(&mut list);
        instance.get_physical_device_format_properties2(physical, vk_format, &mut properties);
    }
    let modifiers: Vec<u64> = known
        .iter()
        .filter(|layout| layout.drm_format_modifier_plane_count == 1 && layout.drm_format_modifier_tiling_features.contains(vk::FormatFeatureFlags::TRANSFER_DST))
        .map(|layout| layout.drm_format_modifier)
        .filter(|modifier| wanted.contains(modifier))
        .filter(|&modifier| {
            let mut layout = vk::PhysicalDeviceImageDrmFormatModifierInfoEXT::default().drm_format_modifier(modifier).sharing_mode(vk::SharingMode::EXCLUSIVE);
            let mut external = vk::PhysicalDeviceExternalImageFormatInfo::default().handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
            let info = vk::PhysicalDeviceImageFormatInfo2::default()
                .format(vk_format)
                .ty(vk::ImageType::TYPE_2D)
                .tiling(vk::ImageTiling::DRM_FORMAT_MODIFIER_EXT)
                .usage(usage)
                .push_next(&mut layout)
                .push_next(&mut external);
            let mut exported = vk::ExternalImageFormatProperties::default();
            let mut properties = vk::ImageFormatProperties2::default().push_next(&mut exported);
            // SAFETY: a plain query.
            let supported = unsafe { instance.get_physical_device_image_format_properties2(physical, &info, &mut properties) }.is_ok();
            supported && exported.external_memory_properties.external_memory_features.contains(vk::ExternalMemoryFeatureFlags::EXPORTABLE)
        })
        .collect();
    if modifiers.is_empty() {
        return Err(format!("Vulkan and EGL have no image layout (DRM format modifier) in common for {format:?}"));
    }

    // The image and its memory.  wgpu owns both once its texture is made; until then they are freed here.
    let mut external = vk::ExternalMemoryImageCreateInfo::default().handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
    let mut layouts = vk::ImageDrmFormatModifierListCreateInfoEXT::default().drm_format_modifiers(&modifiers);
    let info = vk::ImageCreateInfo::default()
        .image_type(vk::ImageType::TYPE_2D)
        .format(vk_format)
        .extent(vk::Extent3D { width: size.0, height: size.1, depth: 1 })
        .mip_levels(1)
        .array_layers(1)
        .samples(vk::SampleCountFlags::TYPE_1)
        .tiling(vk::ImageTiling::DRM_FORMAT_MODIFIER_EXT)
        .usage(usage)
        .sharing_mode(vk::SharingMode::EXCLUSIVE)
        .initial_layout(vk::ImageLayout::UNDEFINED)
        .push_next(&mut external)
        .push_next(&mut layouts);
    // SAFETY: Vulkan calls on a live device with the structures above; every failure frees what was made.
    let (image, memory, fd, modifier, plane) = unsafe {
        let image = raw.create_image(&info, None).map_err(|error| format!("vkCreateImage (a dma-buf image) failed: {error}"))?;
        let requirements = raw.get_image_memory_requirements(image);
        let types = instance.get_physical_device_memory_properties(physical);
        let memory_type = (0..types.memory_type_count).find(|&index| {
            requirements.memory_type_bits & (1 << index) != 0 && types.memory_types[index as usize].property_flags.contains(vk::MemoryPropertyFlags::DEVICE_LOCAL)
        });
        let Some(memory_type) = memory_type else {
            raw.destroy_image(image, None);
            return Err("Vulkan has no memory type for a dma-buf image".into());
        };
        let mut export = vk::ExportMemoryAllocateInfo::default().handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
        let mut dedicated = vk::MemoryDedicatedAllocateInfo::default().image(image);
        let allocate = vk::MemoryAllocateInfo::default().allocation_size(requirements.size).memory_type_index(memory_type).push_next(&mut export).push_next(&mut dedicated);
        let memory = match raw.allocate_memory(&allocate, None) {
            Ok(memory) => memory,
            Err(error) => {
                raw.destroy_image(image, None);
                return Err(format!("vkAllocateMemory (a dma-buf image) failed: {error}"));
            }
        };
        let fail = |what: &str, error: vk::Result| {
            raw.destroy_image(image, None);
            raw.free_memory(memory, None);
            format!("{what} failed: {error}")
        };
        raw.bind_image_memory(image, memory, 0).map_err(|error| fail("vkBindImageMemory", error))?;
        // The layout that the driver chose from the list, and where the rows are in the memory.
        let mut chosen = vk::ImageDrmFormatModifierPropertiesEXT::default();
        ash::ext::image_drm_format_modifier::Device::new(instance, raw)
            .get_image_drm_format_modifier_properties(image, &mut chosen)
            .map_err(|error| fail("vkGetImageDrmFormatModifierPropertiesEXT", error))?;
        let plane = raw.get_image_subresource_layout(image, vk::ImageSubresource { aspect_mask: vk::ImageAspectFlags::MEMORY_PLANE_0_EXT, mip_level: 0, array_layer: 0 });
        let get = vk::MemoryGetFdInfoKHR::default().memory(memory).handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
        let fd = ash::khr::external_memory_fd::Device::new(instance, raw).get_memory_fd(&get).map_err(|error| fail("vkGetMemoryFdKHR", error))?;
        // Ours: EGL takes a copy of the descriptor, and this one is closed when it goes out of scope.
        (image, memory, OwnedFd::from_raw_fd(fd), chosen.drm_format_modifier, plane)
    };

    // The texture of wgpu.  From here wgpu frees the image and its memory.
    let hal_descriptor = wgpu::hal::TextureDescriptor {
        label: Some("ewgl: frame to the surface"),
        size: wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUses::COPY_DST,
        memory_flags: wgpu::hal::MemoryFlags::empty(),
        texture_binding_view_dimension: None,
        view_formats: Vec::new(),
    };
    // SAFETY: the image was made as the descriptor says; wgpu-hal takes the image and its memory.
    let hal_texture = unsafe { hal_device.texture_from_raw(image, &hal_descriptor, None, wgpu::hal::vulkan::TextureMemory::Dedicated(memory)) };
    let descriptor = wgpu::TextureDescriptor {
        label: hal_descriptor.label,
        size: hal_descriptor.size,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::COPY_DST,
        texture_binding_view_dimension: None,
        view_formats: &[],
    };
    // "Cleared": wgpu cannot clear a texture from outside, and need not: every copy fills the whole image.
    // SAFETY: the texture is of this device and as the descriptor says.
    let vulkan = unsafe { device.create_texture_from_hal::<Vulkan>(hal_texture, &descriptor, wgpu::TextureUses::UNINITIALIZED, true) };

    // The same memory as a texture of OpenGL ES.
    let attributes = [
        EGL_WIDTH, size.0 as i32,
        EGL_HEIGHT, size.1 as i32,
        EGL_LINUX_DRM_FOURCC_EXT, fourcc as i32,
        EGL_DMA_BUF_PLANE0_FD_EXT, fd.as_raw_fd(),
        EGL_DMA_BUF_PLANE0_OFFSET_EXT, plane.offset as i32,
        EGL_DMA_BUF_PLANE0_PITCH_EXT, plane.row_pitch as i32,
        EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT, modifier as u32 as i32,
        EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT, (modifier >> 32) as u32 as i32,
        EGL_NONE,
    ];
    // SAFETY: the context is current.  The texture keeps the memory when the EGLImage is destroyed.
    let texture = unsafe {
        let egl_image = create_image(context.display(), std::ptr::null_mut(), EGL_LINUX_DMA_BUF_EXT, std::ptr::null_mut(), attributes.as_ptr());
        if egl_image.is_null() {
            return Err(format!("eglCreateImageKHR failed for a {format:?} dma-buf (layout 0x{modifier:016x})"));
        }
        while gl.get_error() != glow::NO_ERROR {}
        let texture = gl.create_texture();
        if let Ok(texture) = texture {
            gl.bind_texture(glow::TEXTURE_2D, Some(texture));
            image_target_texture(glow::TEXTURE_2D, egl_image);
            gl.bind_texture(glow::TEXTURE_2D, None);
        }
        destroy_image(context.display(), egl_image);
        let texture = texture?;
        let error = gl.get_error();
        if error != glow::NO_ERROR {
            gl.delete_texture(texture);
            return Err(format!("glEGLImageTargetTexture2DOES failed (OpenGL error 0x{error:04x})"));
        }
        texture
    };
    Ok(Image { vulkan, gl: texture, size, format, device: device.clone(), read: None })
}
