/* embedded-webgl: the C interface.
 *
 * A view is one page: a JavaScript engine with the Web APIs and WebGL 2,
 * on a thread of its own.  The page draws with WebGL into textures; the
 * application shows them in its own scene (Slint, Flutter, ...).  This
 * interface is what the bindings for those toolkits are made of.
 *
 * Threads: every function may be called from any thread, with two rules.
 *  - ewgl_view_take_frame() is called on the thread that renders the scene,
 *    with the scene's context current.
 *  - ewgl_view_destroy() must not run at the same time as another call for
 *    the same view, and not from one of the view's callbacks.
 * The callbacks say which thread calls them.
 *
 * Text is UTF-8 and ends with a zero byte.  Text given to a function is
 * copied; text given to a callback is valid only during the call.
 */

#ifndef EWGL_H
#define EWGL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(_WIN32)
#  define EWGL_API
#else
#  define EWGL_API __attribute__((visibility("default")))
#endif

typedef struct ewgl_view ewgl_view;

enum ewgl_log_level { EWGL_LOG_DEBUG, EWGL_LOG_LOG, EWGL_LOG_INFO, EWGL_LOG_WARN, EWGL_LOG_ERROR };

typedef struct ewgl_view_options {
    /* sizeof(ewgl_view_options): tells the library which fields the caller
     * knows.  A caller that knows more fields than the library is refused:
     * the library would not do what those fields ask for. */
    size_t struct_size;

    /* The scene's EGL display (EGLDisplay) and context (EGLContext), which
     * must be an OpenGL ES context and outlive the view.  The view's frames
     * are textures this context can use.  Both null: the view shares with
     * nothing, and its frames can only be read with ewgl_view_grab(). */
    void *egl_display;
    void *egl_context;

    /* The size of the view in CSS pixels, and device pixels per CSS pixel
     * (0 means 1).  The page's canvas is usually width * device_pixel_ratio wide. */
    double width, height;
    double device_pixel_ratio;

    /* The page's address (location.href); null for "http://localhost/". */
    const char *url;
    /* The address that relative script names and module addresses are
     * resolved against: a "file:///.../" address of a directory, for
     * example.  Null for the current directory. */
    const char *base_url;
    /* An import map as JSON text ({"imports": {...}}), or null.  Its
     * relative addresses are resolved against base_url. */
    const char *import_map;
    /* The file with V8's ICU data (icudtl.dat).  Null: icudtl.dat in the
     * directory of this library, and without that file Intl has only the
     * root locale. */
    const char *icu_data_file;

    /* Passed to every callback. */
    void *user_data;

    /* The scene should render a frame: a new frame of the page is ready, or
     * the page waits for the scene's next frame to draw its own.  Called
     * from any thread; it must return quickly and must not call this
     * library.  Usually it asks the toolkit to redraw the window. */
    void (*on_update)(void *user_data);
    /* The page called embedder.postMessage(value); `json` is the value as
     * JSON text.  On the view's thread. */
    void (*on_message)(void *user_data, const char *json);
    /* console.log() and the like.  On the view's thread.  Null: written to stderr. */
    void (*on_console)(void *user_data, int level, const char *text);
    /* A script failed: an exception nobody caught, a promise rejected
     * without a handler, a script or module that could not be loaded.  On
     * the view's thread.  Null: written to stderr. */
    void (*on_error)(void *user_data, const char *message, const char *stack);

    /* Not zero: the scene's context is the EGL context that is current on
     * the thread that calls ewgl_view_create(); egl_display and egl_context
     * are not used.  Creating the view fails when no EGL context is current. */
    int egl_use_current;

    /* The page locked the pointer (Element.requestPointerLock: a game that
     * turns its camera with the mouse), locked != 0, or the lock ended.  On
     * the view's thread.  While the pointer is locked the application hides
     * it, keeps it over the view if the toolkit can, and sends the motion of
     * the mouse with ewgl_view_mouse_motion().  The lock does not wait for
     * the application: with this callback null, or when the application
     * goes on sending positions with ewgl_view_mouse(), the page still gets
     * its motion, computed from those positions.  May be null. */
    void (*on_pointer_lock)(void *user_data, int locked);

    /* Web Audio.  Zero: what the page plays with an AudioContext goes to the
     * system's default ALSA device ("default", or the one that the
     * environment variable EWGL_ALSA_DEVICE names).  A system without ALSA
     * or without a device is not an error: the page runs and is not heard.
     * Not zero: the view opens no audio device.  The page still gets a
     * working AudioContext whose time advances; nothing is heard.  The
     * environment variable EWGL_AUDIO=null does the same for every view of
     * the process. */
    int audio_disabled;
} ewgl_view_options;

/* Makes a view and starts its thread.  Returns null when that fails, with
 * the reason in *error if `error` is not null; free it with ewgl_free(). */
EWGL_API ewgl_view *ewgl_view_create(const ewgl_view_options *options, char **error);
/* Ends the page, waits for its thread, and frees the view and its textures.
 * Destroy every view before the process exits (exit(), or a return from
 * main): a page draws on threads of its own, and an OpenGL driver that is
 * unloaded under them crashes. */
EWGL_API void ewgl_view_destroy(ewgl_view *view);
EWGL_API void ewgl_free(void *memory);

/* Runs a classic script.  `name` is what stack traces call it.  The script
 * runs later, on the view's thread; scripts run in the order of the calls. */
EWGL_API void ewgl_view_run_script(ewgl_view *view, const char *source, const char *name);
/* Imports an ES module, as import(address) in a script at base_url does: a
 * full address ("file:///app/main.mjs"), one relative to base_url
 * ("./main.mjs"), or a name the import map knows ("three").  With
 * `global_name` not null, the module's namespace becomes that global
 * variable before the next script runs. */
EWGL_API void ewgl_view_import_module(ewgl_view *view, const char *address, const char *global_name);
/* Loads the HTML document at `address` into the view, as a browser does
 * when it goes to that address: http:, https:, file: or data:, or an
 * address relative to base_url.  The document becomes the page's document,
 * location its address, and its scripts run by the rules of HTML (classic,
 * defer, async, modules, import maps).  Scripts and modules given before
 * this call run first, in the document the view starts with; those given
 * after it run when the page's "load" event has been dispatched.  A view
 * loads one page; for another page make another view.  A document that
 * cannot be read, and each of its scripts that cannot, is reported with
 * on_error. */
EWGL_API void ewgl_view_load_page(ewgl_view *view, const char *address);
/* Dispatches a "message" event on the page's window; event.data is the
 * value of the JSON text. */
EWGL_API void ewgl_view_post_message(ewgl_view *view, const char *json);

/* A frame of the page: an OpenGL texture (GL_TEXTURE_2D, RGBA, premultiplied
 * alpha, first row at the bottom) that the scene's context can sample. */
typedef struct ewgl_frame {
    unsigned texture;
    int width, height; /* pixels */
} ewgl_frame;
/* What the scene shows from now on.  Call it once for each frame the scene
 * renders, on the scene's render thread, before the scene draws.  The
 * texture stays as it is until the next call; after that the page may draw
 * into it again.  Returns 0, and no texture, before the page has drawn its
 * first frame. */
EWGL_API int ewgl_view_take_frame(ewgl_view *view, ewgl_frame *frame);
/* The scene has rendered a frame: the page's requestAnimationFrame callbacks
 * run once for each call, so the page animates at the scene's rate.  Without
 * these calls the page still animates, slowly, on a timer. */
EWGL_API void ewgl_view_scene_rendered(ewgl_view *view);
/* The newest complete frame as pixels: RGBA, premultiplied, first row at the
 * top, width * height * 4 bytes; free them with ewgl_free().  Returns null
 * before the first frame.  It waits for the GPU; for tests and screenshots. */
EWGL_API uint8_t *ewgl_view_grab(ewgl_view *view, int *width, int *height);

/* Input.  Positions are in CSS pixels from the top left of the view.
 * buttons: 1 left, 2 right, 4 middle (as MouseEvent.buttons). */
enum ewgl_modifier { EWGL_SHIFT = 1, EWGL_CONTROL = 2, EWGL_ALT = 4, EWGL_META = 8 };
enum ewgl_mouse_type { EWGL_MOUSE_MOVE, EWGL_MOUSE_DOWN, EWGL_MOUSE_UP, EWGL_MOUSE_LEAVE };
/* button, of DOWN and UP: 0 left, 1 middle, 2 right.  click_count: 2 for
 * the second press of a double click, else 1. */
EWGL_API void ewgl_view_mouse(ewgl_view *view, int type, double x, double y, int button, unsigned buttons, unsigned modifiers, int click_count);
/* The mouse moved by (delta_x, delta_y) CSS pixels while the page has the
 * pointer locked (on_pointer_lock): the page gets mousemove and pointermove
 * with movementX and movementY, at the position where the lock began.
 * Ignored when the pointer is not locked.  A function of its own because
 * there is no position to give: buttons that go down and up while the
 * pointer is locked are still sent with ewgl_view_mouse(), whose position
 * the page does not see then. */
EWGL_API void ewgl_view_mouse_motion(ewgl_view *view, double delta_x, double delta_y, unsigned buttons, unsigned modifiers);
/* The application no longer keeps the pointer for the page: its user asked
 * for the pointer back, or the system took it.  The page gets
 * "pointerlockchange", and on_pointer_lock is called with 0.  Not needed
 * for the two cases the view sees itself: the Escape key (ewgl_view_key)
 * and the loss of focus (ewgl_view_set_focus). */
EWGL_API void ewgl_view_pointer_lock_lost(ewgl_view *view);
/* delta_x, delta_y: pixels; positive scrolls right and down.  One notch of
 * a mouse wheel is about 100. */
EWGL_API void ewgl_view_wheel(ewgl_view *view, double x, double y, double delta_x, double delta_y, unsigned buttons, unsigned modifiers);
/* key: KeyboardEvent.key ("a", "ArrowLeft").  code: KeyboardEvent.code
 * ("KeyA"), may be null.  key_code: the old KeyboardEvent.keyCode. */
EWGL_API void ewgl_view_key(ewgl_view *view, int down, const char *key, const char *code, int key_code, int location, int repeat, unsigned modifiers);
enum ewgl_touch_type { EWGL_TOUCH_START, EWGL_TOUCH_MOVE, EWGL_TOUCH_END, EWGL_TOUCH_CANCEL };
typedef struct ewgl_touch_point {
    int id;
    double x, y;
    double radius_x, radius_y;
    double force;
} ewgl_touch_point;
/* changed: the points this event is about.  active: every point on the view
 * after the event. */
EWGL_API void ewgl_view_touch(ewgl_view *view, int type, const ewgl_touch_point *changed, size_t changed_count,
                              const ewgl_touch_point *active, size_t active_count, unsigned modifiers);
/* The view has a new size or pixel ratio: the page gets a "resize" event. */
EWGL_API void ewgl_view_resize(ewgl_view *view, double width, double height, double device_pixel_ratio);
EWGL_API void ewgl_view_set_focus(ewgl_view *view, int focused);
/* Whether the scene shows the view (document.visibilityState).  A hidden
 * view animates slowly. */
EWGL_API void ewgl_view_set_visible(ewgl_view *view, int visible);

#ifdef __cplusplus
}
#endif

#endif
