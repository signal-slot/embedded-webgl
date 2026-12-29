//! Frames of the page in images that Vulkan and OpenGL ES both use, so that
//! a frame is not copied through memory.
//!
//! The memory of an image is a dma-buf.  Slint's Vulkan device (wgpu) makes
//! the image and exports the memory as a file descriptor; EGL imports the
//! descriptor as an EGLImage, which becomes a texture of the view's OpenGL
//! ES context.  For each frame, OpenGL ES draws the page's texture into the
//! image (one blit on the GPU, which also turns the rows the way wgpu wants
//! them), and Slint samples the image as a wgpu texture.
//!
//! What it takes:
//!   Vulkan      VK_KHR_external_memory_fd, VK_EXT_external_memory_dma_buf,
//!               VK_EXT_image_drm_format_modifier (wgpu switches them on
//!               when the driver has them)
//!   EGL         EGL_EXT_image_dma_buf_import,
//!               EGL_EXT_image_dma_buf_import_modifiers, EGL_KHR_image_base
//!   OpenGL ES   GL_OES_EGL_image
//! and a layout of the image (a "DRM format modifier") that both sides know.
//! Where one of them is missing, `Shared::new` or `Shared::import` says so,
//! and the application copies the frame's pixels.
//!
//! The linear layout (rows of pixels, one after the other) is not used
//! unless PANEL_SHARE_LINEAR is set: every driver knows it, but a GPU can be
//! slow with it.  On a Verdin AM62P (PowerVR BXS-4-64), where it is the only
//! layout that Vulkan exports, Slint took 14 ms to draw a frame that reads a
//! linear image and 3 ms with a texture of its own; the copy costs 5 ms.
//! PANEL_SHARE_LOG prints what the drivers say about each layout.
//!
//! Order: Vulkan samples an image only after the GPU has drawn the frame
//! into it.  Nothing waits for that: a fence follows the blit, and the
//! image is given to Slint in the first call in which the fence has
//! signaled.  Until then Slint keeps the image of the frame before.  A page
//! that keeps the GPU busy for longer than the window's frame so no longer
//! holds the window back.  There are three images: the one that Slint
//! shows, the one it showed before (the GPU may still sample it for the
//! window's last frame), and one for the next frame.
//!
//! runtime/webgpu/src/share.rs of the repository shares images the other
//! way (Vulkan draws, OpenGL ES reads) in the same manner.

use ash::vk;
use embedded_webgl::slint::GpuFrame;
use glow::HasContext as _;
use slint::wgpu_31::wgpu;
use std::ffi::c_void;
use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
use wgpu::hal::api::Vulkan;

const EGL_EXTENSIONS: i32 = 0x3055;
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

type EglQueryString = unsafe extern "C" fn(*mut c_void, i32) -> *const std::ffi::c_char;
type EglQueryDmaBufModifiers = unsafe extern "C" fn(*mut c_void, i32, i32, *mut u64, *mut u32, *mut i32) -> u32;
type EglCreateImage = unsafe extern "C" fn(*mut c_void, *mut c_void, u32, *mut c_void, *const i32) -> *mut c_void;
type EglDestroyImage = unsafe extern "C" fn(*mut c_void, *mut c_void) -> u32;
type GlImageTargetTexture = unsafe extern "C" fn(u32, *mut c_void);

/// The page's frames are RGBA with 8 bits a channel: the DRM name of that
/// (the channels from the highest bits of a little-endian word down), and
/// its formats in Vulkan and wgpu.
const FOURCC: u32 = u32::from_le_bytes(*b"AB24");
const VK_FORMAT: vk::Format = vk::Format::R8G8B8A8_UNORM;
const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

/// The image that is shown, the one shown before it, and one for the next frame.
const IMAGES: usize = 3;

/// The linear layout (DRM_FORMAT_MOD_LINEAR).
const LINEAR: u64 = 0;

/// One image: a texture of wgpu (Vulkan) and a texture of OpenGL ES on the same memory.
struct Image {
    vulkan: wgpu::Texture,
    gl: glow::Texture,
    /// The layout of the memory (a DRM format modifier) that the driver chose.
    layout: u64,
}

/// The functions of EGL that are not in an OpenGL binding.
struct Egl {
    display: *mut c_void,
    query_modifiers: EglQueryDmaBufModifiers,
    create_image: EglCreateImage,
    destroy_image: EglDestroyImage,
    image_target_texture: GlImageTargetTexture,
}

/// The images and what draws into them.  It belongs to the view's OpenGL ES
/// context and is used while that context is current (in the importer).
pub struct Shared {
    gl: glow::Context,
    egl: Egl,
    /// Framebuffers for the blit: the page's texture, and the image.
    from: glow::Framebuffer,
    to: glow::Framebuffer,
    images: Vec<Image>,
    size: (u32, u32),
    /// The image that the GPU is drawing a frame into, and the fence after the blit.
    drawing: Option<(usize, glow::Fence)>,
    /// The image that Slint shows, and the one it showed before.
    shown: Option<usize>,
    before: Option<usize>,
    /// The frame that was last drawn into an image.
    drawn: Option<embedded_webgl::Frame>,
    /// The layout of the images has been said on the error output.
    told: bool,
}

fn has(list: &str, name: &str) -> bool {
    list.split_ascii_whitespace().any(|extension| extension == name)
}

impl Shared {
    /// With the view's context current (in the importer): what the context
    /// needs to share images, or what it lacks.
    pub fn new(frame: &GpuFrame) -> Result<Shared, String> {
        let function = |name: &std::ffi::CStr| {
            let address = frame.function(name);
            if address.is_null() { Err(format!("the driver has no {}", name.to_string_lossy())) } else { Ok(address) }
        };
        let display = frame.egl_display();
        // SAFETY: the addresses are EGL's, of functions with these signatures
        // (EGL 1.5, EGL_EXT_image_dma_buf_import_modifiers, EGL_KHR_image_base, GL_OES_EGL_image).
        let query_string = unsafe { std::mem::transmute::<*const c_void, EglQueryString>(function(c"eglQueryString")?) };
        let extensions = unsafe {
            let extensions = query_string(display, EGL_EXTENSIONS);
            if extensions.is_null() { String::new() } else { std::ffi::CStr::from_ptr(extensions).to_string_lossy().into_owned() }
        };
        for name in ["EGL_EXT_image_dma_buf_import", "EGL_EXT_image_dma_buf_import_modifiers", "EGL_KHR_image_base"] {
            if !has(&extensions, name) {
                return Err(format!("EGL has no {name}"));
            }
        }
        let egl = unsafe {
            Egl {
                display,
                query_modifiers: std::mem::transmute::<*const c_void, EglQueryDmaBufModifiers>(function(c"eglQueryDmaBufModifiersEXT")?),
                create_image: std::mem::transmute::<*const c_void, EglCreateImage>(function(c"eglCreateImageKHR")?),
                destroy_image: std::mem::transmute::<*const c_void, EglDestroyImage>(function(c"eglDestroyImageKHR")?),
                image_target_texture: std::mem::transmute::<*const c_void, GlImageTargetTexture>(function(c"glEGLImageTargetTexture2DOES")?),
            }
        };
        // SAFETY: the context is current, and the loader gives its functions.
        let gl = unsafe { glow::Context::from_loader_function_cstr(|name| frame.function(name)) };
        if !gl.supported_extensions().contains("GL_OES_EGL_image") {
            return Err("OpenGL ES has no GL_OES_EGL_image".into());
        }
        // SAFETY: the context is current.
        let (from, to) = unsafe { (gl.create_framebuffer()?, gl.create_framebuffer()?) };
        Ok(Shared { gl, egl, from, to, images: Vec::new(), size: (0, 0), drawing: None, shown: None, before: None, drawn: None, told: false })
    }

    /// With the view's context current (in the importer): starts the drawing
    /// of the frame into an image, and gives Slint the image of the newest
    /// frame that the GPU has finished, when that is not the one Slint has.
    /// It does not wait for the GPU, except for the first frame.
    pub fn import(&mut self, frame: &mut GpuFrame, device: &wgpu::Device) -> Result<Option<slint::Image>, String> {
        let page = frame.frame();
        let size = (page.width, page.height);
        if size.0 == 0 || size.1 == 0 {
            return Err("the frame is empty".into());
        }
        if size != self.size {
            // The view has another size now: the old images go.
            if let Some((_, fence)) = self.drawing.take() {
                // SAFETY: the context is current; the fence is this object's.
                unsafe { self.gl.delete_sync(fence) };
            }
            for image in self.images.drain(..) {
                // SAFETY: the context is current; the texture is this object's.
                unsafe { self.gl.delete_texture(image.gl) };
            }
            self.size = size;
            (self.shown, self.before, self.drawn) = (None, None, None);
        }

        // Has the GPU finished the frame that is on its way?
        let mut finished = false;
        if let Some((index, fence)) = self.drawing {
            // The first frame is waited for (a second at most): there is nothing else to show.
            let (flags, timeout) = if self.shown.is_none() { (glow::SYNC_FLUSH_COMMANDS_BIT, 1_000_000_000) } else { (0, 0) };
            // SAFETY: the context is current; the fence is this object's.
            let state = unsafe { self.gl.client_wait_sync(fence, flags, timeout) };
            if state == glow::ALREADY_SIGNALED || state == glow::CONDITION_SATISFIED {
                // SAFETY: as above.
                unsafe { self.gl.delete_sync(fence) };
                self.drawing = None;
                self.before = self.shown.replace(index);
                finished = true;
            }
        }

        // Start the next one, when the GPU is not still drawing one.
        if self.drawing.is_none() && self.drawn != Some(page) {
            let index = (0..IMAGES).find(|&index| Some(index) != self.shown && Some(index) != self.before).expect("three images, two in use");
            while self.images.len() <= index {
                self.images.push(self.create(device, size)?);
                if !self.told {
                    self.told = true;
                    eprintln!("the page's frames are shared with Vulkan as dma-bufs (layout 0x{:016x})", self.images[0].layout);
                }
            }
            let fence = self.draw(page, index)?;
            self.drawing = Some((index, fence));
            self.drawn = Some(page);
            if self.shown.is_none() {
                // The first frame: this call waits for it above.
                return self.import(frame, device);
            }
        }
        // Called again for the frame that is on its way, or for a frame of
        // the page that had to wait for it.
        if self.drawing.is_some() || self.drawn != Some(page) {
            frame.again();
        }
        match self.shown {
            Some(index) if finished => slint::Image::try_from(self.images[index].vulkan.clone())
                .map(Some)
                .map_err(|error| format!("Slint does not take the shared image: {error}")),
            _ => Ok(None),
        }
    }

    /// Draws the page's frame into the image at `index`, without waiting:
    /// the fence signals when the GPU has done it.
    fn draw(&self, page: embedded_webgl::Frame, index: usize) -> Result<glow::Fence, String> {
        let gl = &self.gl;
        let image = &self.images[index];
        let (width, height) = (page.width as i32, page.height as i32);
        // SAFETY: the context is current; the objects are the context's.
        unsafe {
            gl.bind_framebuffer(glow::READ_FRAMEBUFFER, Some(self.from));
            gl.framebuffer_texture_2d(glow::READ_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, Some(glow::NativeTexture(page.texture)), 0);
            gl.bind_framebuffer(glow::DRAW_FRAMEBUFFER, Some(self.to));
            gl.framebuffer_texture_2d(glow::DRAW_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, Some(image.gl), 0);
            let complete = gl.check_framebuffer_status(glow::READ_FRAMEBUFFER) == glow::FRAMEBUFFER_COMPLETE
                && gl.check_framebuffer_status(glow::DRAW_FRAMEBUFFER) == glow::FRAMEBUFFER_COMPLETE;
            let mut fence = Err("OpenGL ES cannot draw into the shared image (the framebuffer is not complete)".to_string());
            if complete {
                gl.disable(glow::SCISSOR_TEST);
                // The page's first row is at the bottom, wgpu's at the top.
                gl.blit_framebuffer(0, 0, width, height, 0, height, width, 0, glow::COLOR_BUFFER_BIT, glow::NEAREST);
                fence = gl.fence_sync(glow::SYNC_GPU_COMMANDS_COMPLETE, 0).map_err(|error| format!("glFenceSync failed: {error}"));
                // The blit and the fence go to the GPU now.
                gl.flush();
            }
            // The page's texture is the page's again after the next frame is taken.
            gl.framebuffer_texture_2d(glow::READ_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, None, 0);
            gl.framebuffer_texture_2d(glow::DRAW_FRAMEBUFFER, glow::COLOR_ATTACHMENT0, glow::TEXTURE_2D, None, 0);
            gl.bind_framebuffer(glow::FRAMEBUFFER, None);
            fence
        }
    }


    /// The layouts of an image of FOURCC that EGL imports as a 2D texture.
    fn egl_modifiers(&self) -> Vec<u64> {
        let mut count = 0;
        // SAFETY: the display is initialized; the arrays have `count` elements.
        unsafe {
            if (self.egl.query_modifiers)(self.egl.display, FOURCC as i32, 0, std::ptr::null_mut(), std::ptr::null_mut(), &mut count) == 0 || count <= 0 {
                return Vec::new();
            }
            let mut modifiers = vec![0u64; count as usize];
            let mut external_only = vec![0u32; count as usize];
            if (self.egl.query_modifiers)(self.egl.display, FOURCC as i32, count, modifiers.as_mut_ptr(), external_only.as_mut_ptr(), &mut count) == 0 {
                return Vec::new();
            }
            modifiers.truncate(count.max(0) as usize);
            // "External only" layouts cannot be a GL_TEXTURE_2D, which a framebuffer needs.
            modifiers.into_iter().zip(external_only).filter(|(_, external)| *external == 0).map(|(modifier, _)| modifier).collect()
        }
    }

    /// A new image of that size.
    fn create(&self, device: &wgpu::Device, size: (u32, u32)) -> Result<Image, String> {
        // SAFETY: the device is one of wgpu's Vulkan backend; its handles are used while it lives.
        let hal_device = unsafe { device.as_hal::<Vulkan>() }.ok_or("Slint's wgpu device is not a Vulkan device")?;
        let enabled = hal_device.enabled_device_extensions();
        for name in [ash::khr::external_memory_fd::NAME, ash::ext::external_memory_dma_buf::NAME, ash::ext::image_drm_format_modifier::NAME] {
            if !enabled.contains(&name) {
                return Err(format!("the Vulkan device has no {}", name.to_string_lossy()));
            }
        }
        let instance = hal_device.shared_instance().raw_instance();
        let physical = hal_device.raw_physical_device();
        let raw = hal_device.raw_device();
        // Slint samples the image; its Image type also asks for a texture that can be drawn into.
        let usage = vk::ImageUsageFlags::SAMPLED | vk::ImageUsageFlags::COLOR_ATTACHMENT;
        let features = vk::FormatFeatureFlags::SAMPLED_IMAGE | vk::FormatFeatureFlags::COLOR_ATTACHMENT;

        // The layouts that both sides know, and that Vulkan can export.
        let wanted = self.egl_modifiers();
        let mut list = vk::DrmFormatModifierPropertiesListEXT::default();
        // SAFETY: plain queries of the physical device; the second call fills an array of the size the first gave.
        let mut known = unsafe {
            let mut properties = vk::FormatProperties2::default().push_next(&mut list);
            instance.get_physical_device_format_properties2(physical, VK_FORMAT, &mut properties);
            vec![vk::DrmFormatModifierPropertiesEXT::default(); list.drm_format_modifier_count as usize]
        };
        let mut list = vk::DrmFormatModifierPropertiesListEXT::default().drm_format_modifier_properties(&mut known);
        unsafe {
            let mut properties = vk::FormatProperties2::default().push_next(&mut list);
            instance.get_physical_device_format_properties2(physical, VK_FORMAT, &mut properties);
        }
        // Vulkan can make an image of that layout for that use and export its memory.
        let external = |modifier: u64, usage: vk::ImageUsageFlags| {
                let mut layout = vk::PhysicalDeviceImageDrmFormatModifierInfoEXT::default().drm_format_modifier(modifier).sharing_mode(vk::SharingMode::EXCLUSIVE);
                let mut external = vk::PhysicalDeviceExternalImageFormatInfo::default().handle_type(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
                let info = vk::PhysicalDeviceImageFormatInfo2::default()
                    .format(VK_FORMAT)
                    .ty(vk::ImageType::TYPE_2D)
                    .tiling(vk::ImageTiling::DRM_FORMAT_MODIFIER_EXT)
                    .usage(usage)
                    .push_next(&mut layout)
                    .push_next(&mut external);
                let mut exported = vk::ExternalImageFormatProperties::default();
                let mut properties = vk::ImageFormatProperties2::default().push_next(&mut exported);
                // SAFETY: a plain query.
                let supported = unsafe { instance.get_physical_device_image_format_properties2(physical, &info, &mut properties) }.is_ok();
                supported.then_some(exported.external_memory_properties.external_memory_features)
        };
        let exportable = |modifier: u64, usage: vk::ImageUsageFlags| external(modifier, usage).is_some_and(|features| features.contains(vk::ExternalMemoryFeatureFlags::EXPORTABLE));
        let linear = std::env::var_os("PANEL_SHARE_LINEAR").is_some();
        let common: Vec<u64> = known
            .iter()
            .filter(|layout| layout.drm_format_modifier_plane_count == 1 && layout.drm_format_modifier_tiling_features.contains(features))
            .map(|layout| layout.drm_format_modifier)
            .filter(|modifier| wanted.contains(modifier))
            .filter(|&modifier| exportable(modifier, usage))
            .collect();
        let modifiers: Vec<u64> = common.iter().copied().filter(|&modifier| linear || modifier != LINEAR).collect();
        if std::env::var_os("PANEL_SHARE_LOG").is_some() {
            eprintln!("layouts of EGL {wanted:x?}, in common {common:x?}, used {modifiers:x?}");
            for layout in &known {
                eprintln!(
                    "Vulkan layout 0x{:016x}: {} planes, {:?}, as a dma-buf for sampling {:?}, for sampling and drawing {:?}",
                    layout.drm_format_modifier,
                    layout.drm_format_modifier_plane_count,
                    layout.drm_format_modifier_tiling_features,
                    external(layout.drm_format_modifier, vk::ImageUsageFlags::SAMPLED),
                    external(layout.drm_format_modifier, usage),
                );
            }
        }
        if modifiers.is_empty() {
            return Err(if common.is_empty() {
                "Vulkan and EGL have no image layout (DRM format modifier) in common for RGBA".into()
            } else {
                "Vulkan and EGL have only the linear image layout in common, which a GPU can be slow with (PANEL_SHARE_LINEAR shares it all the same)".into()
            });
        }

        // The image and its memory.  wgpu owns both once its texture is made; until then they are freed here.
        let mut external = vk::ExternalMemoryImageCreateInfo::default().handle_types(vk::ExternalMemoryHandleTypeFlags::DMA_BUF_EXT);
        let mut layouts = vk::ImageDrmFormatModifierListCreateInfoEXT::default().drm_format_modifiers(&modifiers);
        let info = vk::ImageCreateInfo::default()
            .image_type(vk::ImageType::TYPE_2D)
            .format(VK_FORMAT)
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
        let extent = wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 };
        let hal_descriptor = wgpu::hal::TextureDescriptor {
            label: Some("page frame (shared with OpenGL ES)"),
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: FORMAT,
            usage: wgpu::TextureUses::RESOURCE | wgpu::TextureUses::COLOR_TARGET,
            memory_flags: wgpu::hal::MemoryFlags::empty(),
            texture_binding_view_dimension: None,
            view_formats: Vec::new(),
        };
        // SAFETY: the image was made as the descriptor says; wgpu-hal takes the image and its memory.
        let hal_texture = unsafe { hal_device.texture_from_raw(image, &hal_descriptor, None, wgpu::hal::vulkan::TextureMemory::Dedicated(memory)) };
        let descriptor = wgpu::TextureDescriptor {
            label: hal_descriptor.label,
            size: extent,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: FORMAT,
            // What slint::Image asks of a texture.
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            texture_binding_view_dimension: None,
            view_formats: &[],
        };
        // "Cleared": wgpu must not clear the image, which OpenGL ES fills before every use.
        // SAFETY: the texture is of this device and as the descriptor says.
        let vulkan = unsafe { device.create_texture_from_hal::<Vulkan>(hal_texture, &descriptor, wgpu::TextureUses::UNINITIALIZED, true) };

        // The same memory as a texture of OpenGL ES.
        #[rustfmt::skip]
        let attributes = [
            EGL_WIDTH, size.0 as i32,
            EGL_HEIGHT, size.1 as i32,
            EGL_LINUX_DRM_FOURCC_EXT, FOURCC as i32,
            EGL_DMA_BUF_PLANE0_FD_EXT, fd.as_raw_fd(),
            EGL_DMA_BUF_PLANE0_OFFSET_EXT, plane.offset as i32,
            EGL_DMA_BUF_PLANE0_PITCH_EXT, plane.row_pitch as i32,
            EGL_DMA_BUF_PLANE0_MODIFIER_LO_EXT, modifier as u32 as i32,
            EGL_DMA_BUF_PLANE0_MODIFIER_HI_EXT, (modifier >> 32) as u32 as i32,
            EGL_NONE,
        ];
        let gl = &self.gl;
        // SAFETY: the context is current.  The texture keeps the memory when the EGLImage is destroyed.
        let texture = unsafe {
            let egl_image = (self.egl.create_image)(self.egl.display, std::ptr::null_mut(), EGL_LINUX_DMA_BUF_EXT, std::ptr::null_mut(), attributes.as_ptr());
            if egl_image.is_null() {
                return Err(format!("eglCreateImageKHR failed for an RGBA dma-buf (layout 0x{modifier:016x})"));
            }
            while gl.get_error() != glow::NO_ERROR {}
            let texture = gl.create_texture();
            if let Ok(texture) = texture {
                gl.bind_texture(glow::TEXTURE_2D, Some(texture));
                (self.egl.image_target_texture)(glow::TEXTURE_2D, egl_image);
                gl.bind_texture(glow::TEXTURE_2D, None);
            }
            (self.egl.destroy_image)(self.egl.display, egl_image);
            let texture = texture?;
            let error = gl.get_error();
            if error != glow::NO_ERROR {
                gl.delete_texture(texture);
                return Err(format!("glEGLImageTargetTexture2DOES failed (OpenGL error 0x{error:04x})"));
            }
            texture
        };
        Ok(Image { vulkan, gl: texture, layout: modifier })
    }
}
