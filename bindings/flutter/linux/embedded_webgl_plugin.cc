// embedded-webgl for Flutter on Linux.
//
// A page (runtime/capi/ewgl.h: a JavaScript engine with WebGL, on a thread of
// its own) draws into OpenGL textures; Flutter shows them through a texture
// of its registry (FlTextureGL), without a copy.  The Dart side
// (lib/embedded_webgl.dart) talks to this file over the method channel
// "embedded_webgl".
//
// Threads:
//  - The methods of the channel arrive on the platform thread (GTK's main loop).
//  - Flutter calls populate() on its raster thread, with its OpenGL context
//    current.  The page is made there, at the first call, because it shares
//    its textures with the context that is current; what Dart asked for
//    before waits until then.
//  - The page's callbacks come from the page's threads; what they have for
//    Dart goes to the platform thread first.

#include "include/embedded_webgl/embedded_webgl_plugin.h"

#include <dlfcn.h>
#include <epoxy/gl.h>
#include <flutter_linux/flutter_linux.h>
#include <gtk/gtk.h>

#include <cstring>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "capi/ewgl.h"

namespace {

struct Page;

// The texture of one page in Flutter's registry.
G_DECLARE_FINAL_TYPE(EwglTexture, ewgl_texture, EWGL, TEXTURE, FlTextureGL)
struct _EwglTexture {
  FlTextureGL parent_instance;
  Page* page;  // null once the page is disposed of
};
G_DEFINE_TYPE(EwglTexture, ewgl_texture, fl_texture_gl_get_type())

// One page, from "create" to "dispose".
struct Page {
  int64_t id = 0;
  FlMethodChannel* channel = nullptr;       // not owned; lives as long as the plugin
  FlTextureRegistrar* registrar = nullptr;  // not owned
  EwglTexture* texture = nullptr;           // owned

  // What the page starts with ("create").
  double width = 0, height = 0, pixel_ratio = 1;
  std::string url, base_url, import_map, icu_data;
  bool has_url = false, has_import_map = false;

  // Guards what follows: the platform thread and the raster thread use it.
  std::mutex mutex;
  ewgl_view* view = nullptr;
  bool failed = false;  // the page could not be made
  bool disposed = false;
  // What was asked for before the page existed.
  std::vector<std::function<void(ewgl_view*)>> queued;
  // Shown before the page's first frame: one transparent pixel.
  GLuint placeholder = 0;
};

// The directory of this plugin's library: the bundle's lib/, which also has
// V8's ICU data (linux/CMakeLists.txt).
std::string plugin_directory() {
  Dl_info info;
  if (!dladdr(reinterpret_cast<void*>(&plugin_directory), &info) || !info.dli_fname)
    return std::string();
  const std::string path = info.dli_fname;
  const size_t slash = path.rfind('/');
  return slash == std::string::npos ? std::string() : path.substr(0, slash);
}

// Runs `task` on the platform thread.
void on_platform_thread(std::function<void()> task) {
  auto* boxed = new std::function<void()>(std::move(task));
  g_main_context_invoke_full(
      nullptr, G_PRIORITY_DEFAULT,
      [](gpointer data) -> gboolean {
        (*static_cast<std::function<void()>*>(data))();
        return G_SOURCE_REMOVE;
      },
      boxed, [](gpointer data) { delete static_cast<std::function<void()>*>(data); });
}

// The pages that exist, by id.  The platform thread only.
std::map<int64_t, std::unique_ptr<Page>>& pages() {
  static std::map<int64_t, std::unique_ptr<Page>> all;
  return all;
}

// Tells Dart something about a page: {"id": ..., name: text, ...}.  Any thread.
void notify(int64_t id, const char* method, std::vector<std::pair<std::string, std::string>> values) {
  on_platform_thread([id, method, values = std::move(values)] {
    const auto found = pages().find(id);
    if (found == pages().end())
      return;  // disposed of meanwhile
    g_autoptr(FlValue) arguments = fl_value_new_map();
    fl_value_set_string_take(arguments, "id", fl_value_new_int(id));
    for (const auto& [name, value] : values)
      fl_value_set_string_take(arguments, name.c_str(), fl_value_new_string(value.c_str()));
    fl_method_channel_invoke_method(found->second->channel, method, arguments, nullptr, nullptr, nullptr);
  });
}

// The page's callbacks, on the page's threads.  `user` is the Page: it lives
// until ewgl_view_destroy() has returned, and no callback comes after that.
// They read only what never changes after "create".
void on_update(void* user) {
  Page* page = static_cast<Page*>(user);
  fl_texture_registrar_mark_texture_frame_available(page->registrar, FL_TEXTURE(page->texture));
}
void on_message(void* user, const char* json) {
  notify(static_cast<Page*>(user)->id, "message", {{"json", json}});
}
void on_error(void* user, const char* message, const char* stack) {
  g_warning("embedded_webgl: %s\n%s", message, stack);
  notify(static_cast<Page*>(user)->id, "error", {{"message", message}, {"stack", stack}});
}

void on_pointer_lock(void* user, int locked) {
  // Dart hides the cursor of the view (lib/embedded_webgl.dart).
  notify(static_cast<Page*>(user)->id, "pointerLock", {{"locked", locked ? "true" : "false"}});
}

// On the raster thread, with Flutter's context current and the mutex held.
void make_view(Page* page) {
  ewgl_view_options options;
  memset(&options, 0, sizeof options);
  options.struct_size = sizeof options;
  options.egl_use_current = 1;
  options.width = page->width;
  options.height = page->height;
  options.device_pixel_ratio = page->pixel_ratio;
  options.url = page->has_url ? page->url.c_str() : nullptr;
  options.base_url = page->base_url.empty() ? nullptr : page->base_url.c_str();
  options.import_map = page->has_import_map ? page->import_map.c_str() : nullptr;
  options.icu_data_file = page->icu_data.empty() ? nullptr : page->icu_data.c_str();
  options.user_data = page;
  options.on_update = on_update;
  options.on_message = on_message;
  options.on_error = on_error;
  options.on_pointer_lock = on_pointer_lock;
  char* error = nullptr;
  page->view = ewgl_view_create(&options, &error);
  if (!page->view) {
    page->failed = true;
    page->queued.clear();
    const std::string reason = error ? error : "the page could not be made";
    ewgl_free(error);
    g_warning("embedded_webgl: %s", reason.c_str());
    notify(page->id, "error", {{"message", reason}, {"stack", ""}});
    return;
  }
  for (const auto& task : page->queued)
    task(page->view);
  page->queued.clear();
}

gboolean ewgl_texture_populate(FlTextureGL* texture, uint32_t* target, uint32_t* name, uint32_t* width, uint32_t* height, GError** error) {
  Page* page = EWGL_TEXTURE(texture)->page;
  if (!page) {
    g_set_error_literal(error, G_IO_ERROR, G_IO_ERROR_CLOSED, "the page was disposed of");
    return FALSE;
  }
  std::lock_guard<std::mutex> lock(page->mutex);
  if (!page->view && !page->failed && !page->disposed)
    make_view(page);
  ewgl_frame frame = {0, 0, 0};
  if (page->view && ewgl_view_take_frame(page->view, &frame)) {
    *target = GL_TEXTURE_2D;
    *name = frame.texture;
    *width = uint32_t(frame.width);
    *height = uint32_t(frame.height);
  } else {
    // No frame yet (or no page): nothing to see, but not an error.
    if (!page->placeholder) {
      GLint bound = 0;
      glGetIntegerv(GL_TEXTURE_BINDING_2D, &bound);
      glGenTextures(1, &page->placeholder);
      glBindTexture(GL_TEXTURE_2D, page->placeholder);
      const uint8_t pixel[4] = {0, 0, 0, 0};
      glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, 1, 1, 0, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
      glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
      glBindTexture(GL_TEXTURE_2D, GLuint(bound));
    }
    *target = GL_TEXTURE_2D;
    *name = page->placeholder;
    *width = 1;
    *height = 1;
  }
  // Flutter draws its frame now: the page's next animation frame can run.
  if (page->view)
    ewgl_view_scene_rendered(page->view);
  return TRUE;
}

void ewgl_texture_class_init(EwglTextureClass* klass) {
  // G_DEFINE_TYPE makes this variable; nothing here chains up to the parent.
  (void)ewgl_texture_parent_class;
  FL_TEXTURE_GL_CLASS(klass)->populate = ewgl_texture_populate;
}
void ewgl_texture_init(EwglTexture*) {}

// Runs `task` with the page's view, now or when the view is made.
void with_view(Page* page, std::function<void(ewgl_view*)> task) {
  std::lock_guard<std::mutex> lock(page->mutex);
  if (page->view)
    task(page->view);
  else if (!page->failed)
    page->queued.push_back(std::move(task));
}

// The arguments of a method call, a map.
double number(FlValue* map, const char* key, double fallback = 0) {
  FlValue* value = fl_value_lookup_string(map, key);
  if (!value)
    return fallback;
  if (fl_value_get_type(value) == FL_VALUE_TYPE_FLOAT)
    return fl_value_get_float(value);
  if (fl_value_get_type(value) == FL_VALUE_TYPE_INT)
    return double(fl_value_get_int(value));
  if (fl_value_get_type(value) == FL_VALUE_TYPE_BOOL)
    return fl_value_get_bool(value) ? 1 : 0;
  return fallback;
}
bool has_text(FlValue* map, const char* key) {
  FlValue* value = fl_value_lookup_string(map, key);
  return value && fl_value_get_type(value) == FL_VALUE_TYPE_STRING;
}
std::string text(FlValue* map, const char* key) {
  return has_text(map, key) ? fl_value_get_string(fl_value_lookup_string(map, key)) : std::string();
}

}  // namespace

#define EMBEDDED_WEBGL_PLUGIN(obj) (G_TYPE_CHECK_INSTANCE_CAST((obj), embedded_webgl_plugin_get_type(), EmbeddedWebglPlugin))

struct _EmbeddedWebglPlugin {
  GObject parent_instance;
  FlMethodChannel* channel;
  FlTextureRegistrar* registrar;
};

G_DEFINE_TYPE(EmbeddedWebglPlugin, embedded_webgl_plugin, g_object_get_type())

// "create": registers a texture and returns its id, which is the page's id.
static FlMethodResponse* create_page(EmbeddedWebglPlugin* self, FlValue* arguments) {
  auto page = std::make_unique<Page>();
  page->channel = self->channel;
  page->registrar = self->registrar;
  page->width = number(arguments, "width", 800);
  page->height = number(arguments, "height", 600);
  page->pixel_ratio = number(arguments, "pixelRatio", 1);
  page->has_url = has_text(arguments, "url");
  page->url = text(arguments, "url");
  page->base_url = text(arguments, "baseUrl");
  page->has_import_map = has_text(arguments, "importMap");
  page->import_map = text(arguments, "importMap");
  const std::string icu = plugin_directory() + "/ewgl_icudtl.dat";
  if (g_file_test(icu.c_str(), G_FILE_TEST_EXISTS))
    page->icu_data = icu;
  page->texture = EWGL_TEXTURE(g_object_new(ewgl_texture_get_type(), nullptr));
  page->texture->page = page.get();
  if (!fl_texture_registrar_register_texture(self->registrar, FL_TEXTURE(page->texture))) {
    g_object_unref(page->texture);
    return FL_METHOD_RESPONSE(fl_method_error_response_new("texture", "the texture could not be registered", nullptr));
  }
  page->id = fl_texture_get_id(FL_TEXTURE(page->texture));
  const int64_t id = page->id;
  pages()[id] = std::move(page);
  return FL_METHOD_RESPONSE(fl_method_success_response_new(fl_value_new_int(id)));
}

// "dispose": ends the page.  Flutter may still be in populate() on its raster
// thread, so the texture loses its page under the page's mutex first.
static void dispose_page(std::unique_ptr<Page> page) {
  ewgl_view* view = nullptr;
  {
    std::lock_guard<std::mutex> lock(page->mutex);
    page->disposed = true;
    view = page->view;
    page->view = nullptr;
    page->queued.clear();
  }
  // Ends the page's threads: no callback of the page comes after this.
  ewgl_view_destroy(view);
  // The registry may hold the texture a little longer; it has no page then.
  // The placeholder, a texture of Flutter's context, goes with that context.
  page->texture->page = nullptr;
  fl_texture_registrar_unregister_texture(page->registrar, FL_TEXTURE(page->texture));
  g_object_unref(page->texture);
}

static void embedded_webgl_plugin_handle_method_call(EmbeddedWebglPlugin* self, FlMethodCall* method_call) {
  const gchar* method = fl_method_call_get_name(method_call);
  FlValue* a = fl_method_call_get_args(method_call);
  g_autoptr(FlMethodResponse) response = nullptr;
  if (!a || fl_value_get_type(a) != FL_VALUE_TYPE_MAP) {
    response = FL_METHOD_RESPONSE(fl_method_error_response_new("arguments", "a map is expected", nullptr));
    fl_method_call_respond(method_call, response, nullptr);
    return;
  }
  if (strcmp(method, "create") == 0) {
    response = create_page(self, a);
    fl_method_call_respond(method_call, response, nullptr);
    return;
  }
  const auto found = pages().find(int64_t(number(a, "id", -1)));
  if (found == pages().end()) {
    response = FL_METHOD_RESPONSE(fl_method_error_response_new("page", "there is no page with this id", nullptr));
    fl_method_call_respond(method_call, response, nullptr);
    return;
  }
  Page* page = found->second.get();
  bool known = true;
  if (strcmp(method, "dispose") == 0) {
    std::unique_ptr<Page> owned = std::move(found->second);
    pages().erase(found);
    dispose_page(std::move(owned));
  } else if (strcmp(method, "runScript") == 0) {
    with_view(page, [source = text(a, "source"), name = text(a, "name")](ewgl_view* view) { ewgl_view_run_script(view, source.c_str(), name.c_str()); });
  } else if (strcmp(method, "importModule") == 0) {
    with_view(page, [address = text(a, "address"), global = text(a, "global"), named = has_text(a, "global")](ewgl_view* view) {
      ewgl_view_import_module(view, address.c_str(), named ? global.c_str() : nullptr);
    });
  } else if (strcmp(method, "loadPage") == 0) {
    with_view(page, [address = text(a, "address")](ewgl_view* view) { ewgl_view_load_page(view, address.c_str()); });
  } else if (strcmp(method, "pointerLockLost") == 0) {
    with_view(page, [](ewgl_view* view) { ewgl_view_pointer_lock_lost(view); });
  } else if (strcmp(method, "postMessage") == 0) {
    with_view(page, [json = text(a, "json")](ewgl_view* view) { ewgl_view_post_message(view, json.c_str()); });
  } else if (strcmp(method, "mouse") == 0) {
    const int type = int(number(a, "type")), button = int(number(a, "button")), clicks = int(number(a, "clickCount", 1));
    const unsigned buttons = unsigned(number(a, "buttons")), modifiers = unsigned(number(a, "modifiers"));
    const double x = number(a, "x"), y = number(a, "y");
    with_view(page, [=](ewgl_view* view) { ewgl_view_mouse(view, type, x, y, button, buttons, modifiers, clicks); });
  } else if (strcmp(method, "wheel") == 0) {
    const double x = number(a, "x"), y = number(a, "y"), dx = number(a, "deltaX"), dy = number(a, "deltaY");
    const unsigned buttons = unsigned(number(a, "buttons")), modifiers = unsigned(number(a, "modifiers"));
    with_view(page, [=](ewgl_view* view) { ewgl_view_wheel(view, x, y, dx, dy, buttons, modifiers); });
  } else if (strcmp(method, "key") == 0) {
    const int down = int(number(a, "down")), key_code = int(number(a, "keyCode")), location = int(number(a, "location")), repeat = int(number(a, "repeat"));
    const unsigned modifiers = unsigned(number(a, "modifiers"));
    with_view(page, [=, key = text(a, "key"), code = text(a, "code")](ewgl_view* view) {
      ewgl_view_key(view, down, key.c_str(), code.c_str(), key_code, location, repeat, modifiers);
    });
  } else if (strcmp(method, "resize") == 0) {
    const double width = number(a, "width"), height = number(a, "height"), ratio = number(a, "pixelRatio", 1);
    std::lock_guard<std::mutex> lock(page->mutex);
    if (page->view) {
      ewgl_view_resize(page->view, width, height, ratio);
    } else {
      // The page is not made yet: it starts with this size.
      page->width = width;
      page->height = height;
      page->pixel_ratio = ratio;
    }
  } else if (strcmp(method, "focus") == 0) {
    const int focused = int(number(a, "focused"));
    with_view(page, [=](ewgl_view* view) { ewgl_view_set_focus(view, focused); });
  } else if (strcmp(method, "visible") == 0) {
    const int visible = int(number(a, "visible"));
    with_view(page, [=](ewgl_view* view) { ewgl_view_set_visible(view, visible); });
  } else {
    known = false;
  }
  response = known ? FL_METHOD_RESPONSE(fl_method_success_response_new(nullptr)) : FL_METHOD_RESPONSE(fl_method_not_implemented_response_new());
  fl_method_call_respond(method_call, response, nullptr);
}

static void embedded_webgl_plugin_dispose(GObject* object) {
  EmbeddedWebglPlugin* self = EMBEDDED_WEBGL_PLUGIN(object);
  // The pages use the channel and the registry.
  while (!pages().empty()) {
    std::unique_ptr<Page> page = std::move(pages().begin()->second);
    pages().erase(pages().begin());
    dispose_page(std::move(page));
  }
  g_clear_object(&self->channel);
  g_clear_object(&self->registrar);
  G_OBJECT_CLASS(embedded_webgl_plugin_parent_class)->dispose(object);
}

static void embedded_webgl_plugin_class_init(EmbeddedWebglPluginClass* klass) {
  G_OBJECT_CLASS(klass)->dispose = embedded_webgl_plugin_dispose;
}

static void embedded_webgl_plugin_init(EmbeddedWebglPlugin*) {}

static void method_call_cb(FlMethodChannel*, FlMethodCall* method_call, gpointer user_data) {
  embedded_webgl_plugin_handle_method_call(EMBEDDED_WEBGL_PLUGIN(user_data), method_call);
}

void embedded_webgl_plugin_register_with_registrar(FlPluginRegistrar* registrar) {
  EmbeddedWebglPlugin* plugin = EMBEDDED_WEBGL_PLUGIN(g_object_new(embedded_webgl_plugin_get_type(), nullptr));
  g_autoptr(FlStandardMethodCodec) codec = fl_standard_method_codec_new();
  plugin->channel = fl_method_channel_new(fl_plugin_registrar_get_messenger(registrar), "embedded_webgl", FL_METHOD_CODEC(codec));
  plugin->registrar = FL_TEXTURE_REGISTRAR(g_object_ref(fl_plugin_registrar_get_texture_registrar(registrar)));
  fl_method_channel_set_method_call_handler(plugin->channel, method_call_cb, g_object_ref(plugin), g_object_unref);
  g_object_unref(plugin);
}
