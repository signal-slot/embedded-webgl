/* A view that names no ICU data file has the data that is beside the
 * library (icudtl.dat in the directory of libembedded-webgl.so): Intl knows
 * locales other than the root one.  Exits with 77 when the machine has no
 * OpenGL ES 3. */

#include "capi/ewgl.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t arrived = PTHREAD_COND_INITIALIZER;
static char message[256];
static int have_message;

static void on_message(void *user, const char *json)
{
    (void)user;
    pthread_mutex_lock(&mutex);
    snprintf(message, sizeof message, "%s", json);
    have_message = 1;
    pthread_cond_broadcast(&arrived);
    pthread_mutex_unlock(&mutex);
}

int main(void)
{
    ewgl_view_options options;
    memset(&options, 0, sizeof options);
    options.struct_size = sizeof options;
    options.width = 16;
    options.height = 16;
    options.device_pixel_ratio = 1;
    options.on_message = on_message;

    char *error = NULL;
    ewgl_view *view = ewgl_view_create(&options, &error);
    if (!view) {
        fprintf(stderr, "no view: %s\n", error ? error : "?");
        const int no_gl = error && strstr(error, "OpenGL ES") != NULL;
        ewgl_free(error);
        return no_gl ? 77 : 1;
    }
    /* German groups thousands with a point and has a decimal comma.  Without
     * the data V8 formats as the root locale does: 1,234,567.5. */
    ewgl_view_run_script(view, "embedder.postMessage(new Intl.NumberFormat('de-DE').format(1234567.5));", "intl.js");

    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += 10;
    pthread_mutex_lock(&mutex);
    while (!have_message && pthread_cond_timedwait(&arrived, &mutex, &until) == 0) {
    }
    const int ok = have_message && strcmp(message, "\"1.234.567,5\"") == 0;
    printf("%s - Intl has the data beside the library: got %s\n", ok ? "ok" : "not ok", have_message ? message : "nothing");
    pthread_mutex_unlock(&mutex);
    ewgl_view_destroy(view);
    return ok ? 0 : 1;
}
