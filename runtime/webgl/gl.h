// The OpenGL ES 3.0 functions the WebGL layer calls, as a table of pointers
// that the platform fills in (Surface::glFunction).  The runtime does not
// link against an OpenGL library itself.

#pragma once

#include <GLES3/gl3.h>

namespace ewgl {

// clang-format off
#define EWGL_GL_FUNCTIONS(X) \
    X(void, ActiveTexture, (GLenum)) \
    X(void, AttachShader, (GLuint, GLuint)) \
    X(void, BindAttribLocation, (GLuint, GLuint, const GLchar *)) \
    X(void, BindBuffer, (GLenum, GLuint)) \
    X(void, BindBufferBase, (GLenum, GLuint, GLuint)) \
    X(void, BindBufferRange, (GLenum, GLuint, GLuint, GLintptr, GLsizeiptr)) \
    X(void, BindFramebuffer, (GLenum, GLuint)) \
    X(void, BindRenderbuffer, (GLenum, GLuint)) \
    X(void, BindTexture, (GLenum, GLuint)) \
    X(void, BindVertexArray, (GLuint)) \
    X(void, BlendColor, (GLfloat, GLfloat, GLfloat, GLfloat)) \
    X(void, BlendEquation, (GLenum)) \
    X(void, BlendEquationSeparate, (GLenum, GLenum)) \
    X(void, BlendFunc, (GLenum, GLenum)) \
    X(void, BlendFuncSeparate, (GLenum, GLenum, GLenum, GLenum)) \
    X(void, BlitFramebuffer, (GLint, GLint, GLint, GLint, GLint, GLint, GLint, GLint, GLbitfield, GLenum)) \
    X(void, BufferData, (GLenum, GLsizeiptr, const void *, GLenum)) \
    X(void, BufferSubData, (GLenum, GLintptr, GLsizeiptr, const void *)) \
    X(GLenum, CheckFramebufferStatus, (GLenum)) \
    X(void, Clear, (GLbitfield)) \
    X(void, ClearBufferfi, (GLenum, GLint, GLfloat, GLint)) \
    X(void, ClearBufferfv, (GLenum, GLint, const GLfloat *)) \
    X(void, ClearBufferiv, (GLenum, GLint, const GLint *)) \
    X(void, ClearBufferuiv, (GLenum, GLint, const GLuint *)) \
    X(void, ClearColor, (GLfloat, GLfloat, GLfloat, GLfloat)) \
    X(void, ClearDepthf, (GLfloat)) \
    X(void, ClearStencil, (GLint)) \
    X(GLenum, ClientWaitSync, (GLsync, GLbitfield, GLuint64)) \
    X(void, ColorMask, (GLboolean, GLboolean, GLboolean, GLboolean)) \
    X(void, CompileShader, (GLuint)) \
    X(void, CompressedTexImage2D, (GLenum, GLint, GLenum, GLsizei, GLsizei, GLint, GLsizei, const void *)) \
    X(void, CompressedTexImage3D, (GLenum, GLint, GLenum, GLsizei, GLsizei, GLsizei, GLint, GLsizei, const void *)) \
    X(void, CompressedTexSubImage2D, (GLenum, GLint, GLint, GLint, GLsizei, GLsizei, GLenum, GLsizei, const void *)) \
    X(void, CompressedTexSubImage3D, (GLenum, GLint, GLint, GLint, GLint, GLsizei, GLsizei, GLsizei, GLenum, GLsizei, const void *)) \
    X(void, CopyTexImage2D, (GLenum, GLint, GLenum, GLint, GLint, GLsizei, GLsizei, GLint)) \
    X(void, CopyTexSubImage2D, (GLenum, GLint, GLint, GLint, GLint, GLint, GLsizei, GLsizei)) \
    X(void, CopyTexSubImage3D, (GLenum, GLint, GLint, GLint, GLint, GLint, GLint, GLsizei, GLsizei)) \
    X(void, CopyBufferSubData, (GLenum, GLenum, GLintptr, GLintptr, GLsizeiptr)) \
    X(GLuint, CreateProgram, ()) \
    X(GLuint, CreateShader, (GLenum)) \
    X(void, CullFace, (GLenum)) \
    X(void, DeleteBuffers, (GLsizei, const GLuint *)) \
    X(void, DeleteFramebuffers, (GLsizei, const GLuint *)) \
    X(void, DeleteProgram, (GLuint)) \
    X(void, DeleteRenderbuffers, (GLsizei, const GLuint *)) \
    X(void, DeleteShader, (GLuint)) \
    X(void, DeleteSync, (GLsync)) \
    X(void, DeleteTextures, (GLsizei, const GLuint *)) \
    X(void, DeleteVertexArrays, (GLsizei, const GLuint *)) \
    X(void, DepthFunc, (GLenum)) \
    X(void, DepthMask, (GLboolean)) \
    X(void, DepthRangef, (GLfloat, GLfloat)) \
    X(void, DetachShader, (GLuint, GLuint)) \
    X(void, Disable, (GLenum)) \
    X(void, DisableVertexAttribArray, (GLuint)) \
    X(void, DrawArrays, (GLenum, GLint, GLsizei)) \
    X(void, DrawArraysInstanced, (GLenum, GLint, GLsizei, GLsizei)) \
    X(void, DrawBuffers, (GLsizei, const GLenum *)) \
    X(void, DrawElements, (GLenum, GLsizei, GLenum, const void *)) \
    X(void, DrawElementsInstanced, (GLenum, GLsizei, GLenum, const void *, GLsizei)) \
    X(void, Enable, (GLenum)) \
    X(void, EnableVertexAttribArray, (GLuint)) \
    X(GLsync, FenceSync, (GLenum, GLbitfield)) \
    X(void, Finish, ()) \
    X(void, Flush, ()) \
    X(void, FramebufferRenderbuffer, (GLenum, GLenum, GLenum, GLuint)) \
    X(void, FramebufferTexture2D, (GLenum, GLenum, GLenum, GLuint, GLint)) \
    X(void, FramebufferTextureLayer, (GLenum, GLenum, GLuint, GLint, GLint)) \
    X(void, FrontFace, (GLenum)) \
    X(void, GenBuffers, (GLsizei, GLuint *)) \
    X(void, GenFramebuffers, (GLsizei, GLuint *)) \
    X(void, GenRenderbuffers, (GLsizei, GLuint *)) \
    X(void, GenTextures, (GLsizei, GLuint *)) \
    X(void, GenVertexArrays, (GLsizei, GLuint *)) \
    X(void, GenSamplers, (GLsizei, GLuint *)) \
    X(void, GenQueries, (GLsizei, GLuint *)) \
    X(void, GenTransformFeedbacks, (GLsizei, GLuint *)) \
    X(void, DeleteTransformFeedbacks, (GLsizei, const GLuint *)) \
    X(void, BindTransformFeedback, (GLenum, GLuint)) \
    X(void, BeginTransformFeedback, (GLenum)) \
    X(void, EndTransformFeedback, ()) \
    X(void, PauseTransformFeedback, ()) \
    X(void, ResumeTransformFeedback, ()) \
    X(void, TransformFeedbackVaryings, (GLuint, GLsizei, const GLchar *const *, GLenum)) \
    X(void, GetTransformFeedbackVarying, (GLuint, GLuint, GLsizei, GLsizei *, GLsizei *, GLenum *, GLchar *)) \
    X(void, DeleteQueries, (GLsizei, const GLuint *)) \
    X(void, BeginQuery, (GLenum, GLuint)) \
    X(void, EndQuery, (GLenum)) \
    X(void, GetQueryObjectuiv, (GLuint, GLenum, GLuint *)) \
    X(void, DeleteSamplers, (GLsizei, const GLuint *)) \
    X(void, BindSampler, (GLuint, GLuint)) \
    X(void, SamplerParameteri, (GLuint, GLenum, GLint)) \
    X(void, SamplerParameterf, (GLuint, GLenum, GLfloat)) \
    X(void, GetSamplerParameteriv, (GLuint, GLenum, GLint *)) \
    X(void, GetSamplerParameterfv, (GLuint, GLenum, GLfloat *)) \
    X(void, GenerateMipmap, (GLenum)) \
    X(void, GetActiveAttrib, (GLuint, GLuint, GLsizei, GLsizei *, GLint *, GLenum *, GLchar *)) \
    X(void, GetActiveUniform, (GLuint, GLuint, GLsizei, GLsizei *, GLint *, GLenum *, GLchar *)) \
    X(void, GetActiveUniformBlockiv, (GLuint, GLuint, GLenum, GLint *)) \
    X(void, GetActiveUniformBlockName, (GLuint, GLuint, GLsizei, GLsizei *, GLchar *)) \
    X(void, GetActiveUniformsiv, (GLuint, GLsizei, const GLuint *, GLenum, GLint *)) \
    X(void, GetAttachedShaders, (GLuint, GLsizei, GLsizei *, GLuint *)) \
    X(GLint, GetAttribLocation, (GLuint, const GLchar *)) \
    X(void, GetBooleanv, (GLenum, GLboolean *)) \
    X(GLenum, GetError, ()) \
    X(void, GetFloatv, (GLenum, GLfloat *)) \
    X(void, GetFramebufferAttachmentParameteriv, (GLenum, GLenum, GLenum, GLint *)) \
    X(void, GetInteger64i_v, (GLenum, GLuint, GLint64 *)) \
    X(void, GetIntegeri_v, (GLenum, GLuint, GLint *)) \
    X(void, GetInternalformativ, (GLenum, GLenum, GLenum, GLsizei, GLint *)) \
    X(void, GetIntegerv, (GLenum, GLint *)) \
    X(void, GetProgramInfoLog, (GLuint, GLsizei, GLsizei *, GLchar *)) \
    X(void, GetProgramiv, (GLuint, GLenum, GLint *)) \
    X(void, GetShaderInfoLog, (GLuint, GLsizei, GLsizei *, GLchar *)) \
    X(void, GetShaderPrecisionFormat, (GLenum, GLenum, GLint *, GLint *)) \
    X(void, GetShaderiv, (GLuint, GLenum, GLint *)) \
    X(const GLubyte *, GetString, (GLenum)) \
    X(const GLubyte *, GetStringi, (GLenum, GLuint)) \
    X(void, GetSynciv, (GLsync, GLenum, GLsizei, GLsizei *, GLint *)) \
    X(GLuint, GetUniformBlockIndex, (GLuint, const GLchar *)) \
    X(void, GetRenderbufferParameteriv, (GLenum, GLenum, GLint *)) \
    X(void, GetTexParameterfv, (GLenum, GLenum, GLfloat *)) \
    X(void, GetTexParameteriv, (GLenum, GLenum, GLint *)) \
    X(void, GetUniformfv, (GLuint, GLint, GLfloat *)) \
    X(void, GetUniformiv, (GLuint, GLint, GLint *)) \
    X(void, GetUniformuiv, (GLuint, GLint, GLuint *)) \
    X(void, GetVertexAttribiv, (GLuint, GLenum, GLint *)) \
    X(void, GetUniformIndices, (GLuint, GLsizei, const GLchar *const *, GLuint *)) \
    X(GLint, GetFragDataLocation, (GLuint, const GLchar *)) \
    X(GLboolean, IsBuffer, (GLuint)) \
    X(GLboolean, IsFramebuffer, (GLuint)) \
    X(GLboolean, IsProgram, (GLuint)) \
    X(GLboolean, IsRenderbuffer, (GLuint)) \
    X(GLboolean, IsShader, (GLuint)) \
    X(GLboolean, IsTexture, (GLuint)) \
    X(GLboolean, IsVertexArray, (GLuint)) \
    X(GLboolean, IsSampler, (GLuint)) \
    X(GLboolean, IsQuery, (GLuint)) \
    X(GLboolean, IsTransformFeedback, (GLuint)) \
    X(GLint, GetUniformLocation, (GLuint, const GLchar *)) \
    X(void, Hint, (GLenum, GLenum)) \
    X(void, InvalidateFramebuffer, (GLenum, GLsizei, const GLenum *)) \
    X(void, InvalidateSubFramebuffer, (GLenum, GLsizei, const GLenum *, GLint, GLint, GLsizei, GLsizei)) \
    X(GLboolean, IsEnabled, (GLenum)) \
    X(void, LineWidth, (GLfloat)) \
    X(void, LinkProgram, (GLuint)) \
    X(void *, MapBufferRange, (GLenum, GLintptr, GLsizeiptr, GLbitfield)) \
    X(void, PixelStorei, (GLenum, GLint)) \
    X(void, PolygonOffset, (GLfloat, GLfloat)) \
    X(void, ReadBuffer, (GLenum)) \
    X(void, ReadPixels, (GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, void *)) \
    X(void, RenderbufferStorage, (GLenum, GLenum, GLsizei, GLsizei)) \
    X(void, RenderbufferStorageMultisample, (GLenum, GLsizei, GLenum, GLsizei, GLsizei)) \
    X(void, SampleCoverage, (GLfloat, GLboolean)) \
    X(void, Scissor, (GLint, GLint, GLsizei, GLsizei)) \
    X(void, ShaderSource, (GLuint, GLsizei, const GLchar *const *, const GLint *)) \
    X(void, StencilFunc, (GLenum, GLint, GLuint)) \
    X(void, StencilFuncSeparate, (GLenum, GLenum, GLint, GLuint)) \
    X(void, StencilMask, (GLuint)) \
    X(void, StencilMaskSeparate, (GLenum, GLuint)) \
    X(void, StencilOp, (GLenum, GLenum, GLenum)) \
    X(void, StencilOpSeparate, (GLenum, GLenum, GLenum, GLenum)) \
    X(void, TexImage2D, (GLenum, GLint, GLint, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *)) \
    X(void, TexImage3D, (GLenum, GLint, GLint, GLsizei, GLsizei, GLsizei, GLint, GLenum, GLenum, const void *)) \
    X(void, TexParameterf, (GLenum, GLenum, GLfloat)) \
    X(void, TexParameteri, (GLenum, GLenum, GLint)) \
    X(void, TexStorage2D, (GLenum, GLsizei, GLenum, GLsizei, GLsizei)) \
    X(void, TexStorage3D, (GLenum, GLsizei, GLenum, GLsizei, GLsizei, GLsizei)) \
    X(void, TexSubImage2D, (GLenum, GLint, GLint, GLint, GLsizei, GLsizei, GLenum, GLenum, const void *)) \
    X(void, TexSubImage3D, (GLenum, GLint, GLint, GLint, GLint, GLsizei, GLsizei, GLsizei, GLenum, GLenum, const void *)) \
    X(void, Uniform1f, (GLint, GLfloat)) \
    X(void, Uniform2f, (GLint, GLfloat, GLfloat)) \
    X(void, Uniform3f, (GLint, GLfloat, GLfloat, GLfloat)) \
    X(void, Uniform4f, (GLint, GLfloat, GLfloat, GLfloat, GLfloat)) \
    X(void, Uniform1i, (GLint, GLint)) \
    X(void, Uniform2i, (GLint, GLint, GLint)) \
    X(void, Uniform3i, (GLint, GLint, GLint, GLint)) \
    X(void, Uniform4i, (GLint, GLint, GLint, GLint, GLint)) \
    X(void, Uniform1ui, (GLint, GLuint)) \
    X(void, Uniform2ui, (GLint, GLuint, GLuint)) \
    X(void, Uniform3ui, (GLint, GLuint, GLuint, GLuint)) \
    X(void, Uniform4ui, (GLint, GLuint, GLuint, GLuint, GLuint)) \
    X(void, Uniform1fv, (GLint, GLsizei, const GLfloat *)) \
    X(void, Uniform2fv, (GLint, GLsizei, const GLfloat *)) \
    X(void, Uniform3fv, (GLint, GLsizei, const GLfloat *)) \
    X(void, Uniform4fv, (GLint, GLsizei, const GLfloat *)) \
    X(void, Uniform1iv, (GLint, GLsizei, const GLint *)) \
    X(void, Uniform2iv, (GLint, GLsizei, const GLint *)) \
    X(void, Uniform3iv, (GLint, GLsizei, const GLint *)) \
    X(void, Uniform4iv, (GLint, GLsizei, const GLint *)) \
    X(void, Uniform1uiv, (GLint, GLsizei, const GLuint *)) \
    X(void, Uniform2uiv, (GLint, GLsizei, const GLuint *)) \
    X(void, Uniform3uiv, (GLint, GLsizei, const GLuint *)) \
    X(void, Uniform4uiv, (GLint, GLsizei, const GLuint *)) \
    X(void, UniformBlockBinding, (GLuint, GLuint, GLuint)) \
    X(void, UniformMatrix2fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix3fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix4fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix2x3fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix2x4fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix3x2fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix3x4fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix4x2fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, UniformMatrix4x3fv, (GLint, GLsizei, GLboolean, const GLfloat *)) \
    X(void, ValidateProgram, (GLuint)) \
    X(GLboolean, UnmapBuffer, (GLenum)) \
    X(void, UseProgram, (GLuint)) \
    X(void, VertexAttrib1f, (GLuint, GLfloat)) \
    X(void, VertexAttrib2f, (GLuint, GLfloat, GLfloat)) \
    X(void, VertexAttrib3f, (GLuint, GLfloat, GLfloat, GLfloat)) \
    X(void, VertexAttrib4f, (GLuint, GLfloat, GLfloat, GLfloat, GLfloat)) \
    X(void, VertexAttribDivisor, (GLuint, GLuint)) \
    X(void, VertexAttribI4i, (GLuint, GLint, GLint, GLint, GLint)) \
    X(void, VertexAttribI4ui, (GLuint, GLuint, GLuint, GLuint, GLuint)) \
    X(void, VertexAttribIPointer, (GLuint, GLint, GLenum, GLsizei, const void *)) \
    X(void, VertexAttribPointer, (GLuint, GLint, GLenum, GLboolean, GLsizei, const void *)) \
    X(void, Viewport, (GLint, GLint, GLsizei, GLsizei)) \
    X(void, WaitSync, (GLsync, GLbitfield, GLuint64))

// Functions of extensions.  A driver without the extension lacks them: the
// pointer is null then, and the WebGL layer does not offer what needs it.
#define EWGL_GL_OPTIONAL_FUNCTIONS(X) \
    X(void, ClipControlEXT, (GLenum, GLenum))
// clang-format on

// bufferData of at least this many bytes is checked by the runtime on its own
// thread even when the calls are queued; a smaller one that the driver
// refuses loses the context (docs/glthread.md, 2.4).
constexpr unsigned long long glQueueCheckedBufferBytes = 16ull * 1024 * 1024;

// A buffer of at most this many bytes that the page changes often
// (DYNAMIC_DRAW, STREAM_DRAW) has a copy of its contents in the WebGL layer,
// so that a change of a part of it can give it new storage (bufferSubData).
constexpr unsigned long long replacedBufferBytes = 64 * 1024;

struct Gl {
#define X(result, name, args) result (*name) args = nullptr;
    EWGL_GL_FUNCTIONS(X)
    EWGL_GL_OPTIONAL_FUNCTIONS(X)
#undef X
    // Set when the functions queue the calls for another thread (GlQueue,
    // docs/glthread.md): true once that thread has refused a call, and the
    // context is to be lost.  Null for the driver's own functions.
    bool (*queueFailed)() = nullptr;
    // Hands what is queued to that thread (GlQueue::flush()).  For the end
    // of a frame that showed nothing: no call of the surface does it then.
    void (*queueFlush)() = nullptr;
    // Makes that thread run calls again.  For what ends a context whose
    // thread has failed: its objects are still to be deleted.
    void (*queueResume)() = nullptr;

    // Fills the table.  Returns the name of the first function that is
    // missing, or null when all were found; a function of an extension may
    // be missing.
    template <class Resolve>
    const char *load(Resolve resolve)
    {
#define X(result, name, args)                                         \
    name = reinterpret_cast<result (*) args>(resolve("gl" #name));    \
    if (!name)                                                        \
        return "gl" #name;
        EWGL_GL_FUNCTIONS(X)
#undef X
#define X(result, name, args) name = reinterpret_cast<result (*) args>(resolve("gl" #name));
        EWGL_GL_OPTIONAL_FUNCTIONS(X)
#undef X
        queueFailed = reinterpret_cast<bool (*)()>(resolve("ewglQueueFailed"));
        queueFlush = reinterpret_cast<void (*)()>(resolve("ewglQueueFlush"));
        queueResume = reinterpret_cast<void (*)()>(resolve("ewglQueueResume"));
        return nullptr;
    }
};

} // namespace ewgl
