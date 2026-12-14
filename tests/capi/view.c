/* The C interface, used from C: a view without a scene draws with WebGL,
 * talks with the application in both directions, takes input, and reports
 * errors; the page can lock the pointer; a view loads a page from its HTML
 * document.  Usage: view [ICU_DATA_FILE [PAGE_FILE]], with PAGE_FILE the
 * path of tests/page/order.html.  Exits with 77 when the machine has no
 * OpenGL ES 3. */

#include "capi/ewgl.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t arrived = PTHREAD_COND_INITIALIZER;
static char messages[32][256];
static int message_count;
static char last_error[256];
static int updates;
static int failures;
static int pointer_locked = -1; /* what on_pointer_lock last said */
static int pointer_lock_calls;

static void on_update(void *user)
{
    (void)user;
    pthread_mutex_lock(&mutex);
    ++updates;
    pthread_mutex_unlock(&mutex);
}

static void on_message(void *user, const char *json)
{
    (void)user;
    pthread_mutex_lock(&mutex);
    if (message_count < 32)
        snprintf(messages[message_count++], sizeof messages[0], "%s", json);
    pthread_cond_broadcast(&arrived);
    pthread_mutex_unlock(&mutex);
}

static void on_error(void *user, const char *message, const char *stack)
{
    (void)user;
    (void)stack;
    pthread_mutex_lock(&mutex);
    snprintf(last_error, sizeof last_error, "%s", message);
    printf("# error: %s\n", message);
    pthread_cond_broadcast(&arrived);
    pthread_mutex_unlock(&mutex);
}

static void on_pointer_lock(void *user, int locked)
{
    (void)user;
    pthread_mutex_lock(&mutex);
    pointer_locked = locked;
    ++pointer_lock_calls;
    pthread_mutex_unlock(&mutex);
}

/* Waits until there are `count` messages; 0 after ten seconds. */
static int wait_messages(int count)
{
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec += 10;
    pthread_mutex_lock(&mutex);
    int ok = 1;
    while (message_count < count && ok)
        ok = pthread_cond_timedwait(&arrived, &mutex, &until) == 0;
    ok = message_count >= count;
    pthread_mutex_unlock(&mutex);
    return ok;
}

static void check(int ok, const char *what)
{
    printf("%s - %s\n", ok ? "ok" : "not ok", what);
    if (!ok)
        ++failures;
}

static void expect_message(int index, const char *expected)
{
    char what[400];
    const int have = wait_messages(index + 1);
    snprintf(what, sizeof what, "message %d is %s%s%s", index, expected, have ? "" : ", got nothing", "");
    if (have && strcmp(messages[index], expected) != 0)
        snprintf(what, sizeof what, "message %d is %s, got %s", index, expected, messages[index]);
    check(have && strcmp(messages[index], expected) == 0, what);
}

int main(int argc, char **argv)
{
    ewgl_view_options options;
    memset(&options, 0, sizeof options);
    options.struct_size = sizeof options;
    options.width = 64;
    options.height = 48;
    options.device_pixel_ratio = 2;
    options.icu_data_file = argc > 1 ? argv[1] : NULL;
    options.import_map = "{\"imports\": {\"answer\": \"data:text/javascript,export default 42;\"}}";
    options.on_update = on_update;
    options.on_message = on_message;
    options.on_error = on_error;
    options.on_pointer_lock = on_pointer_lock;

    char *error = NULL;
    ewgl_view *view = ewgl_view_create(&options, &error);
    if (!view) {
        fprintf(stderr, "no view: %s\n", error ? error : "?");
        const int no_gl = error && strstr(error, "OpenGL ES") != NULL;
        ewgl_free(error);
        return no_gl ? 77 : 1;
    }

    /* The size and the pixel ratio reach the page. */
    ewgl_view_run_script(view, "embedder.postMessage([innerWidth, innerHeight, devicePixelRatio]);", "size.js");
    expect_message(0, "[64,48,2]");

    /* A module from the import map becomes a global before the next script runs. */
    ewgl_view_import_module(view, "answer", "answer");
    ewgl_view_run_script(view, "embedder.postMessage(answer.default);", "module.js");
    expect_message(1, "42");

    /* From the application to the page and back. */
    ewgl_view_run_script(view, "addEventListener('message', (event) => embedder.postMessage({echo: event.data}));", "echo.js");
    ewgl_view_post_message(view, "{\"n\": [1, 2, \"\\u3042\"]}");
    expect_message(2, "{\"echo\":{\"n\":[1,2,\"\xe3\x81\x82\"]}}");

    /* Input becomes DOM events.  Pointer events go to the canvas the page draws on with WebGL. */
    ewgl_view_run_script(view,
        "const canvas = document.createElement('canvas');\n"
        "canvas.width = innerWidth * devicePixelRatio; canvas.height = innerHeight * devicePixelRatio;\n"
        "document.body.appendChild(canvas);\n"
        "const gl = canvas.getContext('webgl2');\n"
        "canvas.addEventListener('pointerdown', (e) => embedder.postMessage(['pointerdown', e.clientX, e.clientY, e.button]), {once: true});\n"
        "addEventListener('keydown', (e) => embedder.postMessage(['keydown', e.key, e.code, e.shiftKey]));\n"
        "addEventListener('wheel', (e) => embedder.postMessage(['wheel', e.deltaY]));\n"
        "addEventListener('resize', () => embedder.postMessage(['resize', innerWidth, innerHeight, devicePixelRatio]));\n",
        "input.js");
    ewgl_view_mouse(view, EWGL_MOUSE_MOVE, 10, 20, 0, 0, 0, 1);
    ewgl_view_mouse(view, EWGL_MOUSE_DOWN, 10, 20, 0, 1, 0, 1);
    expect_message(3, "[\"pointerdown\",10,20,0]");
    ewgl_view_mouse(view, EWGL_MOUSE_UP, 10, 20, 0, 0, 0, 1);
    ewgl_view_key(view, 1, "A", "KeyA", 65, 0, 0, EWGL_SHIFT);
    expect_message(4, "[\"keydown\",\"A\",\"KeyA\",true]");
    ewgl_view_wheel(view, 10, 20, 0, 100, 0, 0);
    expect_message(5, "[\"wheel\",100]");
    ewgl_view_resize(view, 32, 16, 1);
    expect_message(6, "[\"resize\",32,16,1]");

    /* WebGL: a frame can be read back.  Without a scene there is no texture to take. */
    ewgl_view_run_script(view,
        "canvas.width = 32; canvas.height = 16;\n"
        "requestAnimationFrame(() => {\n"
        "    gl.clearColor(0, 1, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);\n"
        "    gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 8, 16, 8);\n" /* the top left quarter */
        "    gl.clearColor(1, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);\n"
        "    requestAnimationFrame(() => embedder.postMessage('drawn'));\n"
        "});\n",
        "draw.js");
    expect_message(7, "\"drawn\"");
    int width = 0, height = 0;
    uint8_t *pixels = ewgl_view_grab(view, &width, &height);
    check(pixels && width == 32 && height == 16, "the frame has the size of the canvas");
    if (pixels && width == 32 && height == 16) {
        const uint8_t *top_left = pixels, *bottom_right = pixels + ((size_t)(height - 1) * (size_t)width + (size_t)(width - 1)) * 4;
        check(top_left[0] == 255 && top_left[1] == 0 && top_left[3] == 255, "the top left pixel is red: the first row is the top one");
        check(bottom_right[0] == 0 && bottom_right[1] == 255 && bottom_right[3] == 255, "the bottom right pixel is green");
    }
    ewgl_free(pixels);
    pthread_mutex_lock(&mutex);
    check(updates > 0, "on_update was called for the frame");
    pthread_mutex_unlock(&mutex);

    /* Errors arrive, and the view goes on. */
    ewgl_view_run_script(view, "throw new RangeError('expected by the test');", "throw.js");
    ewgl_view_import_module(view, "nowhere", NULL);
    ewgl_view_run_script(view, "embedder.postMessage('after the errors');", "after.js");
    expect_message(8, "\"after the errors\"");
    pthread_mutex_lock(&mutex);
    check(strstr(last_error, "nowhere") != NULL, "a module that cannot be found is reported");
    pthread_mutex_unlock(&mutex);

    /* Canvas 2D and image files: text is drawn (Latin and Japanese), the canvas is written as a PNG
     * file, and a worker decodes the bytes of that file.  The message has the number of inked pixels of each
     * text as "true" when there are more than 100, and the size of the decoded image. */
    ewgl_view_run_script(view,
        "(async () => {\n"
        "    const inked = (text) => {\n"
        "        const ctx = new OffscreenCanvas(64, 64).getContext('2d');\n"
        "        ctx.font = '48px sans-serif';\n"
        "        ctx.fillText(text, 4, 52);\n"
        "        return ctx.getImageData(0, 0, 64, 64).data.filter((v, i) => i % 4 === 3 && v === 255).length > 100;\n"
        "    };\n"
        "    const canvas = new OffscreenCanvas(5, 3);\n"
        "    canvas.getContext('2d').fillRect(0, 0, 5, 3);\n"
        "    const file = await canvas.convertToBlob();\n"
        "    const source = 'onmessage = async (e) => { const b = await createImageBitmap(new Blob([e.data])); postMessage([b.width, b.height]); };';\n"
        "    const worker = new Worker(URL.createObjectURL(new Blob([source], {type: 'text/javascript'})));\n"
        "    worker.onmessage = (e) => { embedder.postMessage([inked('A'), inked('\\u6771'), file.type, ...e.data]); worker.terminate(); };\n"
        "    worker.postMessage(await file.arrayBuffer());\n"
        "})();\n",
        "canvas2d.js");
    expect_message(9, "[true,true,\"image/png\",5,3]");

    /* Pointer lock: the page asks in a pointerdown listener, the application is told, and the
     * motion it sends arrives as movementX and movementY at the position where the lock began. */
    ewgl_view_run_script(view,
        "addEventListener('pointerdown', () => canvas.requestPointerLock().catch((error) => embedder.postMessage(['refused', error.name])), {once: true});\n"
        "document.addEventListener('pointerlockchange', () => embedder.postMessage(['lock', document.pointerLockElement === canvas]));\n"
        "addEventListener('mousemove', (e) => { if (document.pointerLockElement) embedder.postMessage(['move', e.target === canvas, e.movementX, e.movementY, e.clientX, e.clientY]); });\n",
        "lock.js");
    ewgl_view_mouse(view, EWGL_MOUSE_DOWN, 12, 9, 0, 1, 0, 1);
    ewgl_view_mouse(view, EWGL_MOUSE_UP, 12, 9, 0, 0, 0, 1);
    expect_message(10, "[\"lock\",true]");
    pthread_mutex_lock(&mutex);
    check(pointer_locked == 1 && pointer_lock_calls == 1, "on_pointer_lock was called with 1");
    pthread_mutex_unlock(&mutex);
    ewgl_view_mouse_motion(view, 7, -2.5, 0, 0);
    expect_message(11, "[\"move\",true,7,-2.5,12,9]");
    /* An application that cannot send motion sends positions: the motion is counted from them. */
    ewgl_view_mouse(view, EWGL_MOUSE_MOVE, 20, 4, 0, 0, 0, 1);
    expect_message(12, "[\"move\",true,8,-5,12,9]");
    ewgl_view_pointer_lock_lost(view);
    expect_message(13, "[\"lock\",false]");
    pthread_mutex_lock(&mutex);
    check(pointer_locked == 0 && pointer_lock_calls == 2, "on_pointer_lock was called with 0 when the application took the pointer back");
    pthread_mutex_unlock(&mutex);
    /* Motion that is still on its way when the lock has ended is dropped. */
    ewgl_view_mouse_motion(view, 100, 100, 0, 0);
    /* Escape ends a lock too, and so does the loss of the focus. */
    ewgl_view_run_script(view, "canvas.requestPointerLock();", "lock-again.js");
    expect_message(14, "[\"lock\",true]");
    ewgl_view_key(view, 1, "Escape", "Escape", 27, 0, 0, 0);
    ewgl_view_key(view, 0, "Escape", "Escape", 27, 0, 0, 0);
    expect_message(15, "[\"lock\",false]");
    ewgl_view_run_script(view, "canvas.requestPointerLock();", "lock-third.js");
    expect_message(16, "[\"lock\",true]");
    ewgl_view_set_focus(view, 0);
    expect_message(17, "[\"lock\",false]");
    ewgl_view_set_focus(view, 1);
    pthread_mutex_lock(&mutex);
    check(pointer_locked == 0 && pointer_lock_calls == 6, "on_pointer_lock was called for each change");
    pthread_mutex_unlock(&mutex);

    /* Destroying a view that still animates and has timers. */
    ewgl_view_run_script(view, "(function tick() { requestAnimationFrame(tick); })(); setInterval(() => {}, 1);", "busy.js");
    ewgl_view_destroy(view);
    check(1, "the view was destroyed");

    /* A second view in the same process. */
    options.on_message = on_message;
    view = ewgl_view_create(&options, NULL);
    check(view != NULL, "a second view can be made");
    if (view) {
        ewgl_view_run_script(view, "embedder.postMessage('second');", "second.js");
        expect_message(18, "\"second\"");

        /* A page from its HTML document.  The script before the call runs in the document the view
         * starts with; the one after it runs when the page is loaded. */
        ewgl_view_run_script(view, "embedder.postMessage(['before', document.readyState, document.title]);", "before.js");
        ewgl_view_load_page(view, "data:text/html,<!doctype html><title>From data</title><body class=made>"
                                  "<script>addEventListener('load', () => embedder.postMessage(['load', document.readyState]));"
                                  "embedder.postMessage(['script', document.readyState, document.body.className, document.currentScript.localName]);</script>"
                                  "<script type=module>embedder.postMessage(['module', document.readyState]);</script>"
                                  "<p id=p>text");
        ewgl_view_run_script(view, "embedder.postMessage(['after', document.readyState, document.title, document.getElementById('p').textContent,"
                                   " location.protocol]);", "after.js");
        expect_message(19, "[\"before\",\"complete\",\"\"]");
        expect_message(20, "[\"script\",\"loading\",\"made\",\"script\"]");
        expect_message(21, "[\"module\",\"interactive\"]");
        expect_message(22, "[\"load\",\"complete\"]");
        expect_message(23, "[\"after\",\"complete\",\"From data\",\"text\",\"data:\"]");
        /* A view loads one page. */
        pthread_mutex_lock(&mutex);
        last_error[0] = 0;
        pthread_mutex_unlock(&mutex);
        ewgl_view_load_page(view, "data:text/html,<title>Another</title>");
        ewgl_view_run_script(view, "embedder.postMessage(document.title);", "title.js");
        expect_message(24, "\"From data\"");
        pthread_mutex_lock(&mutex);
        check(strstr(last_error, "loaded a page already") != NULL, "a second page in the same view is refused and reported");
        pthread_mutex_unlock(&mutex);
        ewgl_view_destroy(view);
    }

    /* A page from a file, and a document that does not exist. */
    view = ewgl_view_create(&options, NULL);
    check(view != NULL, "a third view can be made");
    if (view) {
        pthread_mutex_lock(&mutex);
        last_error[0] = 0;
        pthread_mutex_unlock(&mutex);
        ewgl_view_load_page(view, "file:///no/such/directory/page.html");
        ewgl_view_run_script(view, "embedder.postMessage('after the page that does not exist');", "missing.js");
        expect_message(25, "\"after the page that does not exist\"");
        pthread_mutex_lock(&mutex);
        check(strstr(last_error, "Failed to load the page file:///no/such/directory/page.html") != NULL, "a document that cannot be read is reported");
        pthread_mutex_unlock(&mutex);
        if (argc > 2) {
            /* That failure loaded nothing: the view can still load its page. */
            char address[1024];
            snprintf(address, sizeof address, "file://%s", argv[2]);
            ewgl_view_load_page(view, address);
            ewgl_view_run_script(view, "embedder.postMessage([location.protocol, document.title, log[0], log[log.length - 1]]);", "file.js");
            expect_message(26, "[\"file:\",\"The order of scripts\",\"inline 1\",\"load\"]");
        }
        ewgl_view_destroy(view);
    }

    printf("%s\n", failures ? "FAILED" : "all passed");
    return failures ? 1 : 0;
}
