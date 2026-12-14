//
//  Generated file. Do not edit.
//

// clang-format off

#include "generated_plugin_registrant.h"

#include <embedded_webgl/embedded_webgl_plugin.h>

void fl_register_plugins(FlPluginRegistry* registry) {
  g_autoptr(FlPluginRegistrar) embedded_webgl_registrar =
      fl_plugin_registry_get_registrar_for_plugin(registry, "EmbeddedWebglPlugin");
  embedded_webgl_plugin_register_with_registrar(embedded_webgl_registrar);
}
