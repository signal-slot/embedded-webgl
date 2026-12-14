/* WebGPU through the C interface: a page draws on a canvas with WebGPU, and
 * the application reads the frame.  Usage: webgpu [ICU_DATA_FILE].  Exits
 * with 77 when the machine has no OpenGL ES 3 or no WebGPU adapter. */

#include "capi/ewgl.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t arrived = PTHREAD_COND_INITIALIZER;
static char message[256];
static int message_count;
static int failures;

static void on_message(void *user, const char *json)
{
    (void)user;
    pthread_mutex_lock(&mutex);
    snprintf(message, sizeof message, "%s", json);
    ++message_count;
    pthread_cond_broadcast(&arrived);
    pthread_mutex_unlock(&mutex);
}

static void on_error(void *user, const char *text, const char *stack)
{
    (void)user;
    (void)stack;
    printf("# error: %s\n", text);
    pthread_mutex_lock(&mutex);
    ++failures;
    pthread_mutex_unlock(&mutex);
}

/* Waits for the next message of the page and compares it; 30 seconds at most. */
static int next_message(int index, const char *expected)
{
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += 30;
    pthread_mutex_lock(&mutex);
    int ok = 1;
    while (message_count <= index && ok)
        ok = pthread_cond_timedwait(&arrived, &mutex, &until) == 0;
    ok = message_count > index && strcmp(message, expected) == 0;
    if (!ok)
        printf("# expected the message %s, got %s\n", expected, message_count > index ? message : "nothing");
    pthread_mutex_unlock(&mutex);
    return ok;
}

static void check(int ok, const char *what)
{
    printf("%s - %s\n", ok ? "ok" : "not ok", what);
    if (!ok)
        ++failures;
}

int main(int argc, char **argv)
{
    ewgl_view_options options;
    memset(&options, 0, sizeof options);
    options.struct_size = sizeof options;
    options.width = 32;
    options.height = 16;
    options.device_pixel_ratio = 1;
    options.icu_data_file = argc > 1 ? argv[1] : NULL;
    options.on_message = on_message;
    options.on_error = on_error;

    char *error = NULL;
    ewgl_view *view = ewgl_view_create(&options, &error);
    if (!view) {
        fprintf(stderr, "no view: %s\n", error ? error : "?");
        const int no_gl = error && strstr(error, "OpenGL ES") != NULL;
        ewgl_free(error);
        return no_gl ? 77 : 1;
    }

    ewgl_view_run_script(view, "embedder.postMessage(navigator.gpu ? 'gpu' : 'none');", "probe.js");
    if (!next_message(0, "\"gpu\"")) {
        fprintf(stderr, "no WebGPU adapter\n");
        ewgl_view_destroy(view);
        return 77;
    }

    /* Green, with a red rectangle in the top left quarter (the scissor of WebGPU counts from the top). */
    ewgl_view_run_script(view,
        "(async () => {\n"
        "    const canvas = document.createElement('canvas');\n"
        "    canvas.width = 32; canvas.height = 16;\n"
        "    document.body.appendChild(canvas);\n"
        "    const adapter = await navigator.gpu.requestAdapter();\n"
        "    const device = await adapter.requestDevice();\n"
        "    const format = navigator.gpu.getPreferredCanvasFormat();\n"
        "    const context = canvas.getContext('webgpu');\n"
        "    context.configure({device, format});\n"
        "    const module = device.createShaderModule({code: `\n"
        "        @vertex fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n"
        "            let corners = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));\n"
        "            return vec4f(corners[i], 0, 1);\n"
        "        }\n"
        "        @fragment fn fragment() -> @location(0) vec4f { return vec4f(1, 0, 0, 1); }`});\n"
        "    const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format}]}});\n"
        "    device.pushErrorScope('validation');\n"
        "    requestAnimationFrame(async () => {\n"
        "        const encoder = device.createCommandEncoder();\n"
        "        const pass = encoder.beginRenderPass({colorAttachments: [{view: context.getCurrentTexture().createView(),\n"
        "            loadOp: 'clear', storeOp: 'store', clearValue: [0, 1, 0, 1]}]});\n"
        "        pass.setPipeline(pipeline);\n"
        "        pass.setScissorRect(0, 0, 16, 8);\n"
        "        pass.draw(3);\n"
        "        pass.end();\n"
        "        device.queue.submit([encoder.finish()]);\n"
        "        const error = await device.popErrorScope();\n"
        "        requestAnimationFrame(() => embedder.postMessage(error ? error.message : 'drawn'));\n"
        "    });\n"
        "})().catch((error) => embedder.postMessage(String(error)));\n",
        "draw.js");
    check(next_message(1, "\"drawn\""), "the page drew a frame with WebGPU, without a validation error");

    int width = 0, height = 0;
    uint8_t *pixels = ewgl_view_grab(view, &width, &height);
    check(pixels && width == 32 && height == 16, "the frame has the size of the canvas");
    if (pixels && width == 32 && height == 16) {
        const uint8_t *top_left = pixels, *bottom_right = pixels + ((size_t)(height - 1) * (size_t)width + (size_t)(width - 1)) * 4;
        const uint8_t *beside = pixels + (8 * (size_t)width + 16) * 4;
        check(top_left[0] == 255 && top_left[1] == 0 && top_left[3] == 255, "the top left pixel is red: the first row is the top one");
        check(beside[0] == 0 && beside[1] == 255 && beside[3] == 255, "the pixel beside the rectangle is green");
        check(bottom_right[0] == 0 && bottom_right[1] == 255 && bottom_right[3] == 255, "the bottom right pixel is green");
    }
    ewgl_free(pixels);

    ewgl_view_destroy(view);
    printf("%s\n", failures ? "FAILED" : "all passed");
    return failures ? 1 : 0;
}
