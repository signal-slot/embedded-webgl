#include "my_application.h"

#include <glib.h>

int main(int argc, char** argv) {
  // embedded_webgl shares its textures with Flutter's OpenGL context, and
  // that works between OpenGL ES contexts only.  Where a driver offers both,
  // GTK takes desktop OpenGL unless it is told otherwise, before it starts.
  g_setenv("GDK_GL", "gles", FALSE);
  g_autoptr(MyApplication) app = my_application_new();
  return g_application_run(G_APPLICATION(app), argc, argv);
}
