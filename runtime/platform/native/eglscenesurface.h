// ewgl::Surface for a page that is a part of a scene (Slint, Qt, ...) which is
// drawn with OpenGL ES on the same thread as the page.  EglSurface does the
// same with a thread of its own for the page's OpenGL ES calls; this one is
// for drivers that take the calls of one thread only (YakoGL), and for
// applications without threads to spare.
//
//  - The page draws each frame into a texture of the surface, in a context of
//    its own that shares the textures of the scene's.
//  - The application draws the scene between enterScene(), which makes the
//    scene's context current and gives the page's newest frame, and
//    leaveScene().
//  - runPageFrame() runs the page's animation frame.  onUpdate says when the
//    application should do all this again.
//
//      page.runPageFrame();
//      const auto frame = page.enterScene(window);
//      ... draw the scene with frame.texture, swap ...
//      page.leaveScene();
//
// Only the order of the GPU's work is given (glWaitSync); no function here
// waits for the GPU.  A driver may do so when the context changes.

#pragma once

#include "platform/surface.h"

#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace ewgl {

class EglSceneSurface : public Surface {
public:
    // The scene's EGL objects, which must outlive the surface.  The
    // configuration must allow pbuffers.
    struct Scene {
        void *display = nullptr; // EGLDisplay
        void *config = nullptr;  // EGLConfig
        void *context = nullptr; // EGLContext, OpenGL ES 3
    };
    // A texture with its origin at the bottom left and premultiplied alpha; 0
    // before the page's first frame.
    struct Frame {
        unsigned texture = 0;
        int width = 0, height = 0;
    };

    explicit EglSceneSurface(Scene scene);
    ~EglSceneSurface() override;

    bool createGlContext() override;
    void destroyGlContext() override;
    void activate() override;
    void *glFunction(const char *name) override;
    void present(unsigned texture, int width, int height) override;
    unsigned drawingTexture(int width, int height, bool alpha) override;
    void requestFrame(std::function<void()> callback) override;

    // Runs the page's animation frame, if it asked for one.
    void runPageFrame();
    // Makes the scene's context current on `surface` (an EGLSurface).  The
    // frame it gives stays as it is until the next enterScene().
    Frame enterScene(void *surface);
    // The scene has been drawn: its commands are in the scene's context, which
    // is still current.
    void leaveScene();

    // The scene should be drawn again: the page has a new frame, or waits for
    // its animation frame.  Called from within the page's work: only take note.
    std::function<void()> onUpdate;

    // Why the last of the functions above failed.
    const std::string &error() const { return m_error; }
    // The frames the page presented so far.
    unsigned frames() const { return m_frames; }

private:
    struct Gl; // the OpenGL ES functions the surface itself calls
    struct Buffer {
        unsigned texture = 0;
        int width = 0, height = 0;
        bool alpha = true;
    };
    static constexpr int none = -1;

    void waitFor(void *&sync);
    void deleteBuffer(Buffer &buffer);
    void update() const { if (onUpdate) onUpdate(); }

    const Scene m_scene;
    std::unique_ptr<Gl> m_gl;
    void *m_context = nullptr; // EGLContext of the page
    void *m_pbuffer = nullptr; // EGLSurface: contexts need one, nothing is drawn on it
    // One is shown by the scene, one is the page's newest frame, one is being
    // drawn.
    Buffer m_buffers[3];
    int m_shown = none, m_newest = none, m_drawing = none;
    Buffer m_orphan;           // shown by the scene, of a context that is gone
    void *m_pageDone = nullptr;  // GLsync: the page's newest frame is drawn
    void *m_sceneDone = nullptr; // GLsync: the scene no longer reads older frames
    std::function<void()> m_callback;
    unsigned m_frames = 0;
    std::string m_error;
};

} // namespace ewgl
