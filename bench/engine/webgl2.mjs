// Give this pass a WebGL2 context created with antialias: false. The host
// owns the canvas, scheduling and context. Each draw binds its render state
// and leaves the offscreen target current for optional synchronous reads.
export function createWebGL2(gl, width, height, clearRGBA = [0, 0, 0, 255]) {
  function check(ok, reason) {
    if (!ok) throw new Error(reason)
  }
  check(gl && !gl.getContextAttributes()?.antialias, 'Expected non-multisampled WebGL2')
  const program = gl.createProgram()
  function shader(type, source) {
    const stage = gl.createShader(type)
    gl.shaderSource(stage, source)
    gl.compileShader(stage)
    check(gl.getShaderParameter(stage, gl.COMPILE_STATUS), gl.getShaderInfoLog(stage))
    gl.attachShader(program, stage)
    gl.deleteShader(stage)
  }
  shader(gl.VERTEX_SHADER, `#version 300 es
    layout(location=0) in vec3 position;
    layout(location=1) in vec4 color;
    layout(location=2) in highp int entity;
    flat out highp vec4 rgba;
    flat out highp int id;
    void main() { gl_Position = vec4(position, 1.0); rgba = color; id = entity; }`)
  shader(gl.FRAGMENT_SHADER, `#version 300 es
    flat in highp vec4 rgba;
    flat in highp int id;
    layout(location=0) out highp vec4 pixel;
    layout(location=1) out highp int pick;
    void main() { pixel = rgba; pick = id; }`)
  gl.linkProgram(program)
  check(gl.getProgramParameter(program, gl.LINK_STATUS), gl.getProgramInfoLog(program))
  const vao = gl.createVertexArray(), vertices = gl.createBuffer()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, vertices)
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0)
  gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 20, 12)
  gl.vertexAttribIPointer(2, 1, gl.INT, 20, 16)
  for (const index of [0, 1, 2]) gl.enableVertexAttribArray(index)

  const target = gl.createFramebuffer(), attachments = []
  gl.bindFramebuffer(gl.FRAMEBUFFER, target)
  function attach(slot, format) {
    const buffer = gl.createRenderbuffer()
    attachments.push(buffer)
    gl.bindRenderbuffer(gl.RENDERBUFFER, buffer)
    gl.renderbufferStorage(gl.RENDERBUFFER, format, width, height)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, slot, gl.RENDERBUFFER, buffer)
  }
  attach(gl.COLOR_ATTACHMENT0, gl.RGBA8)
  attach(gl.COLOR_ATTACHMENT1, gl.R32I)
  attach(gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24)
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
  check(gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE, 'Incomplete targets')
  const clear = Float32Array.from(clearRGBA, channel => channel / 255)
  const empty = new Int32Array([-1, 0, 0, 0]), hit = new Int32Array(1)

  // The packet is the live byte range of an UltraEngine GpuStream.
  function draw(packet) {
    check(packet instanceof Uint8Array && packet.length % 60 === 0, 'Expected complete triangles')
    gl.bindFramebuffer(gl.FRAMEBUFFER, target)
    gl.viewport(0, 0, width, height)
    gl.disable(gl.BLEND)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.DITHER)
    gl.disable(gl.SCISSOR_TEST)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.GREATER)
    gl.depthMask(true)
    gl.colorMask(true, true, true, true)
    gl.clearDepth(0)
    gl.clearBufferfv(gl.COLOR, 0, clear)
    gl.clearBufferiv(gl.COLOR, 1, empty)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.useProgram(program)
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices)
    gl.bufferData(gl.ARRAY_BUFFER, packet, gl.STREAM_DRAW)
    gl.drawArrays(gl.TRIANGLES, 0, packet.length / 20)
  }

  // Target pixel coordinates start at the top left. Ultra emits row zero
  // into GL row zero, so only the final presentation needs a vertical flip.
  function pick(x, y) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) return -1
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target)
    gl.readBuffer(gl.COLOR_ATTACHMENT1)
    gl.readPixels(x, y, 1, 1, gl.RED_INTEGER, gl.INT, hit)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    return hit[0]
  }
  function present() {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    gl.disable(gl.SCISSOR_TEST)
    gl.blitFramebuffer(0, 0, width, height, 0, gl.drawingBufferHeight, gl.drawingBufferWidth, 0,
      gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }
  function dispose() {
    gl.deleteVertexArray(vao)
    gl.deleteBuffer(vertices)
    gl.deleteFramebuffer(target)
    for (const buffer of attachments) gl.deleteRenderbuffer(buffer)
    if (gl.getParameter(gl.CURRENT_PROGRAM) === program) gl.useProgram(null)
    gl.deleteProgram(program)
  }
  return { draw, pick, present, dispose }
}
