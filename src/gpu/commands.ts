// The commands of the ring (ring.ts): their ops, and how their arguments go. One list for both ends: the GPU worker
// decodes by it (gles.ts, egl.ts), and tools/gen-gles.mjs writes the C library's half of it from it
// (tools/toolchain/gles/commands.h, checked to be up to date by tests/unit/gpu.test.ts). An op, once given, keeps
// its number: a program built against an older list still runs (the ring's version changes only if a command
// changes how it goes).
//
// Arguments, one letter each, one word each:
//   i int, u unsigned, f float, z boolean (GLboolean); names of objects, which the process gives (glGen* and
//   glCreate* are the library's own): B buffer, T texture, P program, S shader, F framebuffer, R renderbuffer,
//   V vertex array, M sampler, Q query, X transform feedback, Y sync; L a uniform's location (as
//   glGetUniformLocation gave it).
// `c`: the C parameters, for a command whose GL function the generator writes whole (it only puts the command in
// the ring); without it, the library has its own function for it (state it keeps, data, an answer), and the worker
// has its own handler for it unless it is all words.
// `answers`: the process waits for the worker to carry it out (it answers in RESULT, or writes to the process's memory).
// `data`: after the arguments, how its data goes (DATA_*): none; inline, its length in bytes and then the bytes,
// padded; or by pointer, the pointer and the length, and then the command answers (once the worker has read it).
// A command of words alone (no data, no answer) is carried out by src/gpu/dispatch.ts, which tools/gen-gles.mjs
// writes from this list too: WebGL's function of its name, with its names made objects; `special`: the method of
// GlesContext (gles.ts) of its name instead, with its words as numbers (it does more than call WebGL's function).

export interface CommandSpec {
  op: number;
  name: string;
  args: string;
  c?: string;
  answers?: boolean;
  data?: boolean;
  special?: boolean;
}

const cmd = (op: number, name: string, args: string, c?: string, answers?: boolean): CommandSpec => ({ op, name, args, ...(c ? { c } : {}), ...(answers ? { answers } : {}) });
/** A command with data after its arguments. */
const withData = (op: number, name: string, args: string, answers?: boolean): CommandSpec => ({ ...cmd(op, name, args, undefined, answers), data: true });
/** A command of words that a method of GlesContext carries out. */
const special = (op: number, name: string, args: string, c?: string): CommandSpec => ({ ...cmd(op, name, args, c), special: true });
/** Whether dispatch.ts carries command `c` out: words alone, no data, no answer. */
export const isPlain = (c: CommandSpec): boolean => !c.data && !c.answers;

/** EGL and the worker's own: contexts, surfaces, frames. */
export const CONTROL: CommandSpec[] = [
  // A no-op that answers: the process waits for everything before it (glFinish, a change of thread).
  cmd(1, 'h5Sync', '', undefined, true),
  // (context, client version 2 or 3, CONTEXT_* bits, samples): a WebGL context, made when it is first made current.
  cmd(2, 'h5CreateContext', 'iiii'),
  cmd(3, 'h5DestroyContext', 'i'),
  // (surface, SURFACE_*, width, height): a window's canvas comes from the display (or is the worker's own).
  cmd(4, 'h5CreateSurface', 'iiii'),
  cmd(5, 'h5DestroySurface', 'i'),
  // (surface, width, height): the window's size changed (wl_egl_window_resize), for the frames from now on.
  cmd(6, 'h5ResizeSurface', 'iii'),
  // (context, draw surface, read surface): answers an EGL error (0: none).
  cmd(7, 'h5MakeCurrent', 'iii', undefined, true),
  // (surface): the frame drawn is done (eglSwapBuffers).
  cmd(8, 'h5Swap', 'i'),
  // The thread's ring goes (the thread ends): nothing more is read from it.
  cmd(9, 'h5CloseRing', ''),
  // (index, size, type, normalized, stride) + the array from its first element on: a client's vertex array (one not
  // in a buffer) for the draw that follows, which the worker puts into a buffer of its own for it.
  withData(10, 'h5ClientArray', 'uiuzi'),
  // (what: STRING_*, pointer, room): a string of the context's into the process's memory; answers its length.
  cmd(11, 'h5String', 'iii', undefined, true),
];

/** CreateContext's attribute bits. */
export const CONTEXT_ALPHA = 1;
export const CONTEXT_DEPTH = 2;
export const CONTEXT_STENCIL = 4;
export const CONTEXT_ANTIALIAS = 8;
export const CONTEXT_PRESERVE = 16;
/** CreateSurface's kinds. */
export const SURFACE_WINDOW = 1;
export const SURFACE_PBUFFER = 2;

/** OpenGL ES 2.0, and what ES 3.0 adds that the library has. */
export const GLES: CommandSpec[] = [
  cmd(64, 'glActiveTexture', 'u'),
  cmd(65, 'glAttachShader', 'PS', 'GLuint program, GLuint shader'),
  withData(66, 'glBindAttribLocation', 'Pu'), // the name
  cmd(67, 'glBindBuffer', 'uB'),
  special(68, 'glBindFramebuffer', 'uF', 'GLenum target, GLuint framebuffer'),
  cmd(69, 'glBindRenderbuffer', 'uR', 'GLenum target, GLuint renderbuffer'),
  cmd(70, 'glBindTexture', 'uT', 'GLenum target, GLuint texture'),
  cmd(71, 'glBlendColor', 'ffff', 'GLfloat red, GLfloat green, GLfloat blue, GLfloat alpha'),
  cmd(72, 'glBlendEquation', 'u', 'GLenum mode'),
  cmd(73, 'glBlendEquationSeparate', 'uu', 'GLenum modeRGB, GLenum modeAlpha'),
  cmd(74, 'glBlendFunc', 'uu', 'GLenum sfactor, GLenum dfactor'),
  cmd(75, 'glBlendFuncSeparate', 'uuuu', 'GLenum sfactorRGB, GLenum dfactorRGB, GLenum sfactorAlpha, GLenum dfactorAlpha'),
  withData(76, 'glBufferData', 'uiu'), // (target, size, usage)
  withData(77, 'glBufferSubData', 'ui'), // (target, offset)
  cmd(78, 'glCheckFramebufferStatus', 'u', undefined, true),
  cmd(79, 'glClear', 'u', 'GLbitfield mask'),
  cmd(80, 'glClearColor', 'ffff', 'GLfloat red, GLfloat green, GLfloat blue, GLfloat alpha'),
  cmd(81, 'glClearDepthf', 'f', 'GLfloat d'),
  cmd(82, 'glClearStencil', 'i', 'GLint s'),
  cmd(83, 'glColorMask', 'zzzz', 'GLboolean red, GLboolean green, GLboolean blue, GLboolean alpha'),
  cmd(84, 'glCompileShader', 'S', 'GLuint shader'),
  withData(85, 'glCompressedTexImage2D', 'uiuiii'),
  withData(86, 'glCompressedTexSubImage2D', 'uiiiiiu'),
  cmd(87, 'glCopyTexImage2D', 'uiuiiiii', 'GLenum target, GLint level, GLenum internalformat, GLint x, GLint y, GLsizei width, GLsizei height, GLint border'),
  cmd(88, 'glCopyTexSubImage2D', 'uiiiiiii', 'GLenum target, GLint level, GLint xoffset, GLint yoffset, GLint x, GLint y, GLsizei width, GLsizei height'),
  special(89, 'glCreateProgram', 'P'),
  special(90, 'glCreateShader', 'Su'),
  cmd(91, 'glCullFace', 'u', 'GLenum mode'),
  // The names: one command for each kind of object.
  withData(92, 'glDeleteBuffers', ''),
  withData(93, 'glDeleteFramebuffers', ''),
  special(94, 'glDeleteProgram', 'P', 'GLuint program'),
  withData(95, 'glDeleteRenderbuffers', ''),
  special(96, 'glDeleteShader', 'S', 'GLuint shader'),
  withData(97, 'glDeleteTextures', ''),
  cmd(98, 'glDepthFunc', 'u', 'GLenum func'),
  cmd(99, 'glDepthMask', 'z', 'GLboolean flag'),
  cmd(100, 'glDepthRangef', 'ff', 'GLfloat n, GLfloat f'),
  cmd(101, 'glDetachShader', 'PS', 'GLuint program, GLuint shader'),
  cmd(102, 'glDisable', 'u', 'GLenum cap'),
  cmd(103, 'glDisableVertexAttribArray', 'u'),
  cmd(104, 'glDrawArrays', 'uii'),
  // (mode, count, type, offset in the element array buffer) + the indices, where no buffer holds them
  withData(105, 'glDrawElements', 'uiui'),
  cmd(106, 'glEnable', 'u', 'GLenum cap'),
  cmd(107, 'glEnableVertexAttribArray', 'u'),
  cmd(108, 'glFlush', ''),
  special(109, 'glFramebufferRenderbuffer', 'uuuR', 'GLenum target, GLenum attachment, GLenum renderbuffertarget, GLuint renderbuffer'),
  special(110, 'glFramebufferTexture2D', 'uuuTi', 'GLenum target, GLenum attachment, GLenum textarget, GLuint texture, GLint level'),
  cmd(111, 'glFrontFace', 'u', 'GLenum mode'),
  cmd(112, 'glGenerateMipmap', 'u', 'GLenum target'),
  // (program, index, room for the name, pointer to its length, to the size, to the type, to the name): answers whether there is one.
  cmd(113, 'glGetActiveAttrib', 'Piiiiii', undefined, true),
  cmd(114, 'glGetActiveUniform', 'Piiiiii', undefined, true),
  // (program, room, pointer to the count, to the names)
  cmd(115, 'glGetAttachedShaders', 'Piii', undefined, true),
  withData(116, 'glGetAttribLocation', 'P', true), // the name
  // (pname, GET_*, pointer): pname's values, written as the type says; answers how many.
  cmd(117, 'glGet', 'uii', undefined, true),
  cmd(118, 'glGetBufferParameteriv', 'uui', undefined, true),
  cmd(119, 'glGetError', '', undefined, true),
  cmd(120, 'glGetFramebufferAttachmentParameteriv', 'uuui', undefined, true),
  cmd(121, 'glGetProgramiv', 'Pui', undefined, true),
  // (object, room, pointer to the length, to the text)
  cmd(122, 'glGetProgramInfoLog', 'Piii', undefined, true),
  cmd(123, 'glGetRenderbufferParameteriv', 'uui', undefined, true),
  cmd(124, 'glGetShaderiv', 'Sui', undefined, true),
  cmd(125, 'glGetShaderInfoLog', 'Siii', undefined, true),
  cmd(126, 'glGetShaderPrecisionFormat', 'uuii', undefined, true),
  cmd(127, 'glGetShaderSource', 'Siii', undefined, true),
  // (target, pname, GET_*, pointer)
  cmd(128, 'glGetTexParameter', 'uuii', undefined, true),
  // (program, location, GET_*, pointer)
  cmd(129, 'glGetUniform', 'PLii', undefined, true),
  withData(130, 'glGetUniformLocation', 'P', true), // the name
  // (index, pname, GET_*, pointer)
  cmd(131, 'glGetVertexAttrib', 'uuii', undefined, true),
  cmd(132, 'glHint', 'uu', 'GLenum target, GLenum mode'),
  // (IS_*, name): answers whether it names one.
  cmd(133, 'glIs', 'ii', undefined, true),
  cmd(134, 'glLineWidth', 'f', 'GLfloat width'),
  special(135, 'glLinkProgram', 'P', 'GLuint program'),
  cmd(136, 'glPixelStorei', 'ui'),
  cmd(137, 'glPolygonOffset', 'ff', 'GLfloat factor, GLfloat units'),
  // (x, y, width, height, format, type, pointer, bytes)
  cmd(138, 'glReadPixels', 'iiiiuuii', undefined, true),
  cmd(139, 'glRenderbufferStorage', 'uuii', 'GLenum target, GLenum internalformat, GLsizei width, GLsizei height'),
  cmd(140, 'glSampleCoverage', 'fz', 'GLfloat value, GLboolean invert'),
  cmd(141, 'glScissor', 'iiii', 'GLint x, GLint y, GLsizei width, GLsizei height'),
  withData(142, 'glShaderSource', 'S'), // the text
  cmd(143, 'glStencilFunc', 'uiu', 'GLenum func, GLint ref, GLuint mask'),
  cmd(144, 'glStencilFuncSeparate', 'uuiu', 'GLenum face, GLenum func, GLint ref, GLuint mask'),
  cmd(145, 'glStencilMask', 'u', 'GLuint mask'),
  cmd(146, 'glStencilMaskSeparate', 'uu', 'GLenum face, GLuint mask'),
  cmd(147, 'glStencilOp', 'uuu', 'GLenum fail, GLenum zfail, GLenum zpass'),
  cmd(148, 'glStencilOpSeparate', 'uuuu', 'GLenum face, GLenum sfail, GLenum dpfail, GLenum dppass'),
  // (target, level, internalformat, width, height, border, format, type) + the pixels
  withData(149, 'glTexImage2D', 'uiiiiiuu'),
  cmd(150, 'glTexParameterf', 'uuf', 'GLenum target, GLenum pname, GLfloat param'),
  cmd(151, 'glTexParameteri', 'uui', 'GLenum target, GLenum pname, GLint param'),
  withData(152, 'glTexSubImage2D', 'uiiiiiuu'),
  cmd(153, 'glUniform1f', 'Lf', 'GLint location, GLfloat v0'),
  cmd(154, 'glUniform2f', 'Lff', 'GLint location, GLfloat v0, GLfloat v1'),
  cmd(155, 'glUniform3f', 'Lfff', 'GLint location, GLfloat v0, GLfloat v1, GLfloat v2'),
  cmd(156, 'glUniform4f', 'Lffff', 'GLint location, GLfloat v0, GLfloat v1, GLfloat v2, GLfloat v3'),
  cmd(157, 'glUniform1i', 'Li', 'GLint location, GLint v0'),
  cmd(158, 'glUniform2i', 'Lii', 'GLint location, GLint v0, GLint v1'),
  cmd(159, 'glUniform3i', 'Liii', 'GLint location, GLint v0, GLint v1, GLint v2'),
  cmd(160, 'glUniform4i', 'Liiii', 'GLint location, GLint v0, GLint v1, GLint v2, GLint v3'),
  // (kind: UNIFORM_KINDS' index, location, count, transpose) + the values
  withData(161, 'glUniformv', 'iLiz'),
  special(162, 'glUseProgram', 'P', 'GLuint program'),
  cmd(163, 'glValidateProgram', 'P', 'GLuint program'),
  cmd(164, 'glVertexAttrib4f', 'uffff'),
  // (index, size, type, normalized, stride, offset in the array buffer)
  cmd(165, 'glVertexAttribPointer', 'uiuzii'),
  cmd(166, 'glViewport', 'iiii', 'GLint x, GLint y, GLsizei width, GLsizei height'),
  // OpenGL ES 3.0 (WebGL 2), as far as the library goes.
  cmd(192, 'glBindVertexArray', 'V'),
  withData(193, 'glDeleteVertexArrays', ''),
  cmd(194, 'glDrawArraysInstanced', 'uiii'),
  withData(195, 'glDrawElementsInstanced', 'uiuii'),
  cmd(196, 'glVertexAttribDivisor', 'uu', 'GLuint index, GLuint divisor'),
  withData(197, 'glDrawBuffers', ''),
  special(198, 'glReadBuffer', 'u', 'GLenum src'),
  cmd(199, 'glBlitFramebuffer', 'iiiiiiiiuu', 'GLint srcX0, GLint srcY0, GLint srcX1, GLint srcY1, GLint dstX0, GLint dstY0, GLint dstX1, GLint dstY1, GLbitfield mask, GLenum filter'),
  cmd(200, 'glRenderbufferStorageMultisample', 'uiuii', 'GLenum target, GLsizei samples, GLenum internalformat, GLsizei width, GLsizei height'),
  cmd(201, 'glTexStorage2D', 'uiuii', 'GLenum target, GLsizei levels, GLenum internalformat, GLsizei width, GLsizei height'),
  cmd(202, 'glVertexAttribIPointer', 'uiuii'),
  withData(203, 'glDrawRangeElements', 'uuuiui'),
  cmd(204, 'glBindBufferBase', 'uuB'),
  cmd(205, 'glBindBufferRange', 'uuBii'),
  withData(206, 'glGetUniformBlockIndex', 'P', true), // the name
  cmd(207, 'glUniformBlockBinding', 'Puu', 'GLuint program, GLuint uniformBlockIndex, GLuint uniformBlockBinding'),
  cmd(208, 'glCopyBufferSubData', 'uuiii', 'GLenum readTarget, GLenum writeTarget, GLintptr readOffset, GLintptr writeOffset, GLsizeiptr size'),
  withData(209, 'glClearBufferfv', 'ui'), // the values
  withData(210, 'glClearBufferiv', 'ui'),
  withData(211, 'glClearBufferuiv', 'ui'),
  cmd(212, 'glClearBufferfi', 'uifi', 'GLenum buffer, GLint drawbuffer, GLfloat depth, GLint stencil'),
  withData(213, 'glInvalidateFramebuffer', 'u'), // the attachments
  cmd(214, 'glUniform1ui', 'Lu', 'GLint location, GLuint v0'),
  cmd(215, 'glUniform2ui', 'Luu', 'GLint location, GLuint v0, GLuint v1'),
  cmd(216, 'glUniform3ui', 'Luuu', 'GLint location, GLuint v0, GLuint v1, GLuint v2'),
  cmd(217, 'glUniform4ui', 'Luuuu', 'GLint location, GLuint v0, GLuint v1, GLuint v2, GLuint v3'),
  // The rest of OpenGL ES 3.0, as far as WebGL 2 goes (docs/gui.md 3.1 has what it does not). Samplers:
  cmd(218, 'glBindSampler', 'uM', 'GLuint unit, GLuint sampler'),
  withData(219, 'glDeleteSamplers', ''),
  cmd(220, 'glSamplerParameteri', 'Mui', 'GLuint sampler, GLenum pname, GLint param'),
  cmd(221, 'glSamplerParameterf', 'Muf', 'GLuint sampler, GLenum pname, GLfloat param'),
  // (sampler, pname, GET_*, pointer)
  cmd(222, 'glGetSamplerParameter', 'Muii', undefined, true),
  // Queries. glGetQueryObjectuiv's GL_QUERY_RESULT waits for it: the worker lets the browser have turns meanwhile.
  withData(223, 'glDeleteQueries', ''),
  cmd(224, 'glBeginQuery', 'uQ', 'GLenum target, GLuint id'),
  cmd(225, 'glEndQuery', 'u', 'GLenum target'),
  // (target, pname, pointer); (query, pname, pointer)
  cmd(226, 'glGetQueryiv', 'uui', undefined, true),
  cmd(227, 'glGetQueryObjectuiv', 'Qui', undefined, true),
  // Syncs: the library names them (a GLsync is the name). (sync, condition, flags)
  special(228, 'glFenceSync', 'Yuu'),
  special(229, 'glDeleteSync', 'Y'),
  // (sync, flags): the timeout is GL_TIMEOUT_IGNORED, as WebGL has it.
  special(230, 'glWaitSync', 'Yu'),
  // (sync, flags, the timeout in ns: its low and high words): answers GL's result; waits as GL_QUERY_RESULT does.
  cmd(231, 'glClientWaitSync', 'Yuuu', undefined, true),
  // (sync, pname, room, pointer to the length, to the values)
  cmd(232, 'glGetSynciv', 'Yuiii', undefined, true),
  // (target, offset, pointer, length): the bound buffer's bytes into the process's memory (glMapBufferRange is the
  // library's: it gives them to the program, and back by glBufferSubData); answers 1, or 0 for a range not the buffer's.
  cmd(233, 'h5GetBufferSubData', 'uiii', undefined, true),
  // 3D and array textures: (target, level, internalformat, width, height, depth, border, format, type) + the pixels
  withData(234, 'glTexImage3D', 'uiiiiiiuu'),
  // (target, level, x, y, z, width, height, depth, format, type) + the pixels
  withData(235, 'glTexSubImage3D', 'uiiiiiiiuu'),
  cmd(236, 'glCopyTexSubImage3D', 'uiiiiiiii', 'GLenum target, GLint level, GLint xoffset, GLint yoffset, GLint zoffset, GLint x, GLint y, GLsizei width, GLsizei height'),
  // (target, level, internalformat, width, height, depth, border) + the data
  withData(237, 'glCompressedTexImage3D', 'uiuiiii'),
  // (target, level, x, y, z, width, height, depth, format) + the data
  withData(238, 'glCompressedTexSubImage3D', 'uiiiiiiiu'),
  cmd(239, 'glTexStorage3D', 'uiuiii', 'GLenum target, GLsizei levels, GLenum internalformat, GLsizei width, GLsizei height, GLsizei depth'),
  special(240, 'glFramebufferTextureLayer', 'uuTii', 'GLenum target, GLenum attachment, GLuint texture, GLint level, GLint layer'),
  // Transform feedback.
  cmd(241, 'glBindTransformFeedback', 'uX', 'GLenum target, GLuint id'),
  withData(242, 'glDeleteTransformFeedbacks', ''),
  cmd(243, 'glBeginTransformFeedback', 'u', 'GLenum primitiveMode'),
  cmd(244, 'glEndTransformFeedback', ''),
  cmd(245, 'glPauseTransformFeedback', ''),
  cmd(246, 'glResumeTransformFeedback', ''),
  // (program, bufferMode) + the names, each NUL-ended
  withData(247, 'glTransformFeedbackVaryings', 'Pu'),
  // (program, index, room for the name, pointer to its length, to the size, to the type, to the name)
  cmd(248, 'glGetTransformFeedbackVarying', 'Piiiiii', undefined, true),
  // A program's uniforms and blocks: (program, pointer to the indices) + the names, each NUL-ended;
  // (program, pname, pointer) + the indices; (program, block, pname, pointer); (program, block, room, pointers to the length, to the name)
  withData(249, 'glGetUniformIndices', 'Pi', true),
  withData(250, 'glGetActiveUniformsiv', 'Pui', true),
  cmd(251, 'glGetActiveUniformBlockiv', 'Puui', undefined, true),
  cmd(252, 'glGetActiveUniformBlockName', 'Puiii', undefined, true),
  withData(253, 'glGetFragDataLocation', 'P', true), // the name
  // (program, pname, value): only GL_PROGRAM_BINARY_RETRIEVABLE_HINT, kept (there are no program binaries).
  special(254, 'glProgramParameteri', 'Puu', 'GLuint program, GLenum pname, GLint value'),
  cmd(255, 'glVertexAttribI4i', 'uiiii', 'GLuint index, GLint v0, GLint v1, GLint v2, GLint v3'),
  cmd(256, 'glVertexAttribI4ui', 'uuuuu', 'GLuint index, GLuint v0, GLuint v1, GLuint v2, GLuint v3'),
  // (target, index, GET_*, pointer): glGetIntegeri_v, glGetInteger64i_v
  cmd(257, 'glGetIndexed', 'uuii', undefined, true),
  // (target, internalformat, pname, room, pointer)
  cmd(258, 'glGetInternalformativ', 'uuuii', undefined, true),
  // (target, x, y, width, height) + the attachments
  withData(259, 'glInvalidateSubFramebuffer', 'uiiii'),
  // (x, y, width, height, format, type, offset): glReadPixels into the bound pixel pack buffer.
  special(260, 'h5ReadPixelsToBuffer', 'iiiiuui'),
  // (pointer): SNAPSHOT's values into the process's memory, words as glGetIntegerv writes them, in its order.
  cmd(261, 'h5Snapshot', 'i', undefined, true),
];

/**
 * The pnames whose glGet the library answers itself (docs/gui.md 二期第 2 步): values that are whole numbers (enums,
 * names, booleans, sizes), how many each has, and whether it is one of the context's limits (they never change).
 * One h5Snapshot gives them all: the limits are kept, the rest until a command that may change state is put in
 * (any but a query). A program asks for many in a row (Dear ImGui each frame), and each would be a round trip.
 */
export const SNAPSHOT: readonly (readonly [pname: number, count: number, limit: boolean])[] = [
  // State: bindings, the viewport and scissor, blending, the capabilities, faces and masks, pixel storage.
  [0x84e0, 1, false], // GL_ACTIVE_TEXTURE
  [0x8b8d, 1, false], // GL_CURRENT_PROGRAM
  [0x8069, 1, false], // GL_TEXTURE_BINDING_2D
  [0x8514, 1, false], // GL_TEXTURE_BINDING_CUBE_MAP
  [0x806a, 1, false], // GL_TEXTURE_BINDING_3D
  [0x8c1d, 1, false], // GL_TEXTURE_BINDING_2D_ARRAY
  [0x8919, 1, false], // GL_SAMPLER_BINDING
  [0x8894, 1, false], // GL_ARRAY_BUFFER_BINDING
  [0x8895, 1, false], // GL_ELEMENT_ARRAY_BUFFER_BINDING
  [0x85b5, 1, false], // GL_VERTEX_ARRAY_BINDING
  [0x8ca6, 1, false], // GL_FRAMEBUFFER_BINDING (draw)
  [0x8caa, 1, false], // GL_READ_FRAMEBUFFER_BINDING
  [0x8ca7, 1, false], // GL_RENDERBUFFER_BINDING
  [0x88ed, 1, false], // GL_PIXEL_PACK_BUFFER_BINDING
  [0x88ef, 1, false], // GL_PIXEL_UNPACK_BUFFER_BINDING
  [0x8a28, 1, false], // GL_UNIFORM_BUFFER_BINDING
  [0x0ba2, 4, false], // GL_VIEWPORT
  [0x0c10, 4, false], // GL_SCISSOR_BOX
  [0x80c9, 1, false], // GL_BLEND_SRC_RGB
  [0x80c8, 1, false], // GL_BLEND_DST_RGB
  [0x80cb, 1, false], // GL_BLEND_SRC_ALPHA
  [0x80ca, 1, false], // GL_BLEND_DST_ALPHA
  [0x8009, 1, false], // GL_BLEND_EQUATION_RGB
  [0x883d, 1, false], // GL_BLEND_EQUATION_ALPHA
  [0x0be2, 1, false], // GL_BLEND
  [0x0b44, 1, false], // GL_CULL_FACE
  [0x0b71, 1, false], // GL_DEPTH_TEST
  [0x0b90, 1, false], // GL_STENCIL_TEST
  [0x0c11, 1, false], // GL_SCISSOR_TEST
  [0x0bd0, 1, false], // GL_DITHER
  [0x8037, 1, false], // GL_POLYGON_OFFSET_FILL
  [0x8c89, 1, false], // GL_RASTERIZER_DISCARD
  [0x0b45, 1, false], // GL_CULL_FACE_MODE
  [0x0b46, 1, false], // GL_FRONT_FACE
  [0x0b74, 1, false], // GL_DEPTH_FUNC
  [0x0b72, 1, false], // GL_DEPTH_WRITEMASK
  [0x0c23, 4, false], // GL_COLOR_WRITEMASK
  [0x0cf5, 1, false], // GL_UNPACK_ALIGNMENT
  [0x0d05, 1, false], // GL_PACK_ALIGNMENT
  [0x0cf2, 1, false], // GL_UNPACK_ROW_LENGTH
  // Limits.
  [0x0d33, 1, true], // GL_MAX_TEXTURE_SIZE
  [0x851c, 1, true], // GL_MAX_CUBE_MAP_TEXTURE_SIZE
  [0x84e8, 1, true], // GL_MAX_RENDERBUFFER_SIZE
  [0x0d3a, 2, true], // GL_MAX_VIEWPORT_DIMS
  [0x8869, 1, true], // GL_MAX_VERTEX_ATTRIBS
  [0x8dfb, 1, true], // GL_MAX_VERTEX_UNIFORM_VECTORS
  [0x8dfc, 1, true], // GL_MAX_VARYING_VECTORS
  [0x8dfd, 1, true], // GL_MAX_FRAGMENT_UNIFORM_VECTORS
  [0x8872, 1, true], // GL_MAX_TEXTURE_IMAGE_UNITS
  [0x8b4c, 1, true], // GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS
  [0x8b4d, 1, true], // GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS
  [0x8073, 1, true], // GL_MAX_3D_TEXTURE_SIZE
  [0x88ff, 1, true], // GL_MAX_ARRAY_TEXTURE_LAYERS
  [0x8cdf, 1, true], // GL_MAX_COLOR_ATTACHMENTS
  [0x8824, 1, true], // GL_MAX_DRAW_BUFFERS
  [0x8d57, 1, true], // GL_MAX_SAMPLES
  [0x8a2f, 1, true], // GL_MAX_UNIFORM_BUFFER_BINDINGS
  [0x8a30, 1, true], // GL_MAX_UNIFORM_BLOCK_SIZE
  [0x8a34, 1, true], // GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT
  [0x0d50, 1, true], // GL_SUBPIXEL_BITS
  [0x821b, 1, true], // GL_MAJOR_VERSION
  [0x821c, 1, true], // GL_MINOR_VERSION
  [0x821d, 1, true], // GL_NUM_EXTENSIONS
  [0x86a2, 1, true], // GL_NUM_COMPRESSED_TEXTURE_FORMATS
  [0x8df9, 1, true], // GL_NUM_SHADER_BINARY_FORMATS
  [0x87fe, 1, true], // GL_NUM_PROGRAM_BINARY_FORMATS
  [0x8dfa, 1, true], // GL_SHADER_COMPILER
];

/** All commands, by op (an array: the worker looks one up for each command). */
export const COMMANDS: readonly (CommandSpec | undefined)[] = [...CONTROL, ...GLES].reduce<CommandSpec[]>((t, c) => ((t[c.op] = c), t), []);
/** By name. */
export const OPS: Readonly<Record<string, number>> = Object.fromEntries([...CONTROL, ...GLES].map((c) => [c.name, c.op]));

/** h5String's strings. */
export const STRING_VENDOR = 1;
export const STRING_RENDERER = 2;
export const STRING_VERSION = 3;
export const STRING_GLSL = 4;
export const STRING_EXTENSIONS = 5;
/** What a glGet-like command writes pname's values as in the process's memory. */
export const GET_BOOLEAN = 1;
export const GET_INTEGER = 2;
export const GET_FLOAT = 3;
/** 64-bit integers (glGetInteger64v and the like). */
export const GET_INTEGER64 = 4;
/** glIs's kinds. */
export const IS_BUFFER = 1;
export const IS_FRAMEBUFFER = 2;
export const IS_PROGRAM = 3;
export const IS_RENDERBUFFER = 4;
export const IS_SHADER = 5;
export const IS_TEXTURE = 6;
export const IS_VERTEX_ARRAY = 7;
export const IS_SAMPLER = 8;
export const IS_QUERY = 9;
export const IS_TRANSFORM_FEEDBACK = 10;
export const IS_SYNC = 11;
/** glUniformv's kinds: 1fv–4fv, 1iv–4iv, Matrix2fv–4fv, 1uiv–4uiv, then the non-square matrices. */
export const UNIFORM_KINDS = ['1f', '2f', '3f', '4f', '1i', '2i', '3i', '4i', 'Matrix2f', 'Matrix3f', 'Matrix4f', '1ui', '2ui', '3ui', '4ui', 'Matrix2x3f', 'Matrix3x2f', 'Matrix2x4f', 'Matrix4x2f', 'Matrix3x4f', 'Matrix4x3f'] as const;
/**
 * How a command's data goes (CommandSpec.data): none (null), inline after its arguments, at a pointer in the
 * process's memory (it answers once read), or at an offset in the bound pixel buffer (the offset, then the length).
 */
export const DATA_NONE = 0;
export const DATA_INLINE = 1;
export const DATA_POINTER = 2;
export const DATA_OFFSET = 3;
/** Data longer than this goes by pointer (the library's choice; the worker takes either). */
export const INLINE_MAX = 32 << 10;
