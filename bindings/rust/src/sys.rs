//! The C interface, as runtime/capi/ewgl.h declares it.  Keep the two in step.

#![allow(non_camel_case_types)]

use std::ffi::{c_char, c_double, c_int, c_uint, c_void};

#[repr(C)]
pub struct ewgl_view {
    _private: [u8; 0],
}

#[repr(C)]
pub struct ewgl_view_options {
    pub struct_size: usize,
    pub egl_display: *mut c_void,
    pub egl_context: *mut c_void,
    pub width: c_double,
    pub height: c_double,
    pub device_pixel_ratio: c_double,
    pub url: *const c_char,
    pub base_url: *const c_char,
    pub import_map: *const c_char,
    pub icu_data_file: *const c_char,
    pub user_data: *mut c_void,
    pub on_update: Option<unsafe extern "C" fn(*mut c_void)>,
    pub on_message: Option<unsafe extern "C" fn(*mut c_void, *const c_char)>,
    pub on_console: Option<unsafe extern "C" fn(*mut c_void, c_int, *const c_char)>,
    pub on_error: Option<unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char)>,
    pub egl_use_current: c_int,
    pub on_pointer_lock: Option<unsafe extern "C" fn(*mut c_void, c_int)>,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
pub struct ewgl_frame {
    pub texture: c_uint,
    pub width: c_int,
    pub height: c_int,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
pub struct ewgl_touch_point {
    pub id: c_int,
    pub x: c_double,
    pub y: c_double,
    pub radius_x: c_double,
    pub radius_y: c_double,
    pub force: c_double,
}

unsafe extern "C" {
    pub fn ewgl_view_create(options: *const ewgl_view_options, error: *mut *mut c_char) -> *mut ewgl_view;
    pub fn ewgl_view_destroy(view: *mut ewgl_view);
    pub fn ewgl_free(memory: *mut c_void);
    pub fn ewgl_view_run_script(view: *mut ewgl_view, source: *const c_char, name: *const c_char);
    pub fn ewgl_view_import_module(view: *mut ewgl_view, address: *const c_char, global_name: *const c_char);
    pub fn ewgl_view_load_page(view: *mut ewgl_view, address: *const c_char);
    pub fn ewgl_view_post_message(view: *mut ewgl_view, json: *const c_char);
    pub fn ewgl_view_take_frame(view: *mut ewgl_view, frame: *mut ewgl_frame) -> c_int;
    pub fn ewgl_view_scene_rendered(view: *mut ewgl_view);
    pub fn ewgl_view_grab(view: *mut ewgl_view, width: *mut c_int, height: *mut c_int) -> *mut u8;
    pub fn ewgl_view_mouse(view: *mut ewgl_view, kind: c_int, x: c_double, y: c_double, button: c_int, buttons: c_uint, modifiers: c_uint, click_count: c_int);
    pub fn ewgl_view_mouse_motion(view: *mut ewgl_view, delta_x: c_double, delta_y: c_double, buttons: c_uint, modifiers: c_uint);
    pub fn ewgl_view_pointer_lock_lost(view: *mut ewgl_view);
    pub fn ewgl_view_wheel(view: *mut ewgl_view, x: c_double, y: c_double, delta_x: c_double, delta_y: c_double, buttons: c_uint, modifiers: c_uint);
    pub fn ewgl_view_key(view: *mut ewgl_view, down: c_int, key: *const c_char, code: *const c_char, key_code: c_int, location: c_int, repeat: c_int, modifiers: c_uint);
    pub fn ewgl_view_touch(
        view: *mut ewgl_view,
        kind: c_int,
        changed: *const ewgl_touch_point,
        changed_count: usize,
        active: *const ewgl_touch_point,
        active_count: usize,
        modifiers: c_uint,
    );
    pub fn ewgl_view_resize(view: *mut ewgl_view, width: c_double, height: c_double, device_pixel_ratio: c_double);
    pub fn ewgl_view_set_focus(view: *mut ewgl_view, focused: c_int);
    pub fn ewgl_view_set_visible(view: *mut ewgl_view, visible: c_int);
}
