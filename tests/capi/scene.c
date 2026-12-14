/* The C interface with a scene: this program's own EGL context plays the
 * scene.  The page draws frames; the scene takes each as a texture and reads
 * it in its own context, as a renderer that samples it would.
 * Usage: scene [ICU_DATA_FILE [webgpu]].  With "webgpu" the page draws with
 * WebGPU instead of WebGL.  Exits with 77 when the machine has no OpenGL ES 3
 * without a window system. */

#include "capi/ewgl.h"

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t arrived = PTHREAD_COND_INITIALIZER;
static int updates;
static int failures;

static void on_update(void *user)
{
    (void)user;
    pthread_mutex_lock(&mutex);
    ++updates;
    pthread_cond_broadcast(&arrived);
    pthread_mutex_unlock(&mutex);
}

/* Waits for the next on_update, half a second at most. */
static void wait_update(void)
{
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_nsec += 500000000;
    if (until.tv_nsec >= 1000000000) {
        until.tv_nsec -= 1000000000;
        ++until.tv_sec;
    }
    pthread_mutex_lock(&mutex);
    const int seen = updates;
    while (updates == seen && pthread_cond_timedwait(&arrived, &mutex, &until) == 0) {
    }
    pthread_mutex_unlock(&mutex);
}

static void check(int ok, const char *what)
{
    printf("%s - %s\n", ok ? "ok" : "not ok", what);
    if (!ok)
        ++failures;
}

int main(int argc, char **argv)
{
    const int webgpu = argc > 2 && strcmp(argv[2], "webgpu") == 0;
    /* The scene's context. */
    EGLDisplay display = EGL_NO_DISPLAY;
    const char *client = eglQueryString(EGL_NO_DISPLAY, EGL_EXTENSIONS);
    if (client && strstr(client, "EGL_MESA_platform_surfaceless"))
        display = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
    if (display == EGL_NO_DISPLAY || !eglInitialize(display, NULL, NULL) || !eglBindAPI(EGL_OPENGL_ES_API)) {
        fprintf(stderr, "no EGL display without a window system\n");
        return 77;
    }
    const EGLint wanted[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_RED_SIZE, 8, EGL_ALPHA_SIZE, 8, EGL_NONE};
    EGLConfig config;
    EGLint count = 0;
    const EGLint version[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
    EGLContext context = EGL_NO_CONTEXT;
    if (eglChooseConfig(display, wanted, &config, 1, &count) && count == 1)
        context = eglCreateContext(display, config, EGL_NO_CONTEXT, version);
    if (context == EGL_NO_CONTEXT || !eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, context)) {
        fprintf(stderr, "no OpenGL ES 3 context without a surface\n");
        return 77;
    }
    /* A scene has textures of its own; the page's must not get their names. */
    GLuint own[2];
    glGenTextures(2, own);
    glBindTexture(GL_TEXTURE_2D, own[0]);
    glBindTexture(GL_TEXTURE_2D, own[1]);

    ewgl_view_options options;
    memset(&options, 0, sizeof options);
    options.struct_size = sizeof options;
    options.width = 64;
    options.height = 32;
    options.icu_data_file = argc > 1 ? argv[1] : NULL;
    options.on_update = on_update;
    options.egl_use_current = 1;
    char *error = NULL;
    ewgl_view *view = ewgl_view_create(&options, &error);
    if (!view) {
        fprintf(stderr, "no view: %s\n", error ? error : "?");
        ewgl_free(error);
        return 1;
    }

    /* Each frame has another colour: red is the number of the frame.  The
     * canvas gets its size after the context was made, as three.js does it. */
    if (!webgpu) {
        ewgl_view_run_script(view,
            "const canvas = document.createElement('canvas');\n"
            "document.body.appendChild(canvas);\n"
            "const gl = canvas.getContext('webgl2');\n"
            "canvas.width = innerWidth; canvas.height = innerHeight;\n"
            "let frame = 0;\n"
            "(function draw() {\n"
            "    ++frame;\n"
            "    gl.viewport(0, 0, canvas.width, canvas.height);\n"
            "    gl.clearColor(frame / 255, 0.5, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);\n"
            "    if (frame < 40) requestAnimationFrame(draw);\n"
            "})();\n",
            "draw.js");
    } else {
        /* The same with WebGPU.  Without an adapter nothing is drawn, and the test fails. */
        ewgl_view_run_script(view,
            "(async () => {\n"
            "    const canvas = document.createElement('canvas');\n"
            "    document.body.appendChild(canvas);\n"
            "    const context = canvas.getContext('webgpu');\n"
            "    canvas.width = innerWidth; canvas.height = innerHeight;\n"
            "    const device = await (await navigator.gpu.requestAdapter()).requestDevice();\n"
            "    context.configure({device, format: navigator.gpu.getPreferredCanvasFormat()});\n"
            "    let frame = 0;\n"
            "    (function draw() {\n"
            "        ++frame;\n"
            "        const encoder = device.createCommandEncoder();\n"
            "        encoder.beginRenderPass({colorAttachments: [{view: context.getCurrentTexture().createView(),\n"
            "            loadOp: 'clear', storeOp: 'store', clearValue: [frame / 255, 0.5, 0, 1]}]}).end();\n"
            "        device.queue.submit([encoder.finish()]);\n"
            "        if (frame < 40) requestAnimationFrame(draw);\n"
            "    })();\n"
            "})();\n",
            "draw.js");
    }

    /* The scene's frames: take the page's, read it, say that the scene rendered. */
    GLuint framebuffer;
    glGenFramebuffers(1, &framebuffer);
    int taken = 0, complete = 0, sized = 0, coloured = 0, in_order = 1, clash = 0, last_red = 0;
    for (int i = 0; i < 400 && last_red < 40; ++i) {
        ewgl_frame frame;
        if (ewgl_view_take_frame(view, &frame)) {
            ++taken;
            if (frame.texture == own[0] || frame.texture == own[1])
                ++clash;
            glBindFramebuffer(GL_FRAMEBUFFER, framebuffer);
            glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, frame.texture, 0);
            if (glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE) {
                ++complete;
                unsigned char pixel[4] = {0, 0, 0, 0};
                glReadPixels(frame.width / 2, frame.height / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
                if (pixel[0] >= 1 && pixel[1] >= 126 && pixel[1] <= 129 && pixel[3] == 255)
                    ++coloured;
                if (pixel[0] < last_red)
                    in_order = 0;
                last_red = pixel[0];
            }
            glBindFramebuffer(GL_FRAMEBUFFER, 0);
            if (frame.width == 64 && frame.height == 32)
                ++sized;
        }
        ewgl_view_scene_rendered(view);
        wait_update();
    }
    printf("# %d frames taken, %d complete, %d with the page's colour, the last was frame %d\n", taken, complete, coloured, last_red);
    check(taken >= 10, "the scene took frames");
    check(clash == 0, "the page's textures have names of the scene's share group");
    check(complete == taken, "every frame is a complete texture in the scene's context");
    /* The first frames may still have the canvas's first size. */
    check(sized >= taken - 2, "the frames have the size of the canvas");
    check(coloured == complete, "every frame has what the page drew");
    check(in_order, "the frames come in the order the page drew them");
    check(last_red == 40, "the page's last frame arrived");

    ewgl_view_destroy(view);
    check(glGetError() == GL_NO_ERROR, "no OpenGL error in the scene's context");
    eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
    eglDestroyContext(display, context);
    printf("%s\n", failures ? "FAILED" : "all passed");
    return failures ? 1 : 0;
}
