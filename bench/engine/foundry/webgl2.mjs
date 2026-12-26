// A dedicated WebGL2 context, created with antialias: false. The host
// runs the Ultra update before draw() and chooses when to present.
export function createDevice(gl, api, shadowSize = 2048) {
  if (!gl || gl.isContextLost() || gl.getContextAttributes()?.antialias) throw new Error('Expected live single-sample WebGL2')
  if (!Number.isInteger(shadowSize) || shadowSize < 1 || shadowSize > gl.getParameter(gl.MAX_TEXTURE_SIZE)) {
    throw new RangeError('Invalid shadow size')
  }
  const address = i => Number(api.studio_buffer(BigInt(i)))
  const size = i => Number(api.studio_size(BigInt(i)))
  const bytes = (offset, length) => new Uint8Array(api.memory.buffer, offset, length)
  const decoder = new TextDecoder()
  const stats = { bytes: 0, uploads: 0, calls: 0 }
  const slots = new Array(size(0))
  const instances = gl.createBuffer()

  function program(start) {
    const p = gl.createProgram()
    for (const type of [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER]) {
      const shader = gl.createShader(type)
      gl.shaderSource(shader, decoder.decode(bytes(address(start), size(start))))
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader))
      gl.attachShader(p, shader)
      gl.deleteShader(shader)
      start++
    }
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p))
    return p
  }
  const main = program(3), shadow = program(5)
  const uView = gl.getUniformLocation(main, 'uView')
  const uLight = gl.getUniformLocation(main, 'uLight')
  const uEye = gl.getUniformLocation(main, 'uEye')
  const uSun = gl.getUniformLocation(main, 'uSun')
  const uAir = gl.getUniformLocation(main, 'uAir')
  const uRange = gl.getUniformLocation(main, 'uRange')
  const uShadowLight = gl.getUniformLocation(shadow, 'uLight')
  gl.useProgram(main)
  gl.uniform1i(gl.getUniformLocation(main, 'uColor'), 0)
  gl.uniform1i(gl.getUniformLocation(main, 'uShadow'), 1)

  const texture = gl.TEXTURE_2D
  function filters(min, wrap) {
    gl.texParameteri(texture, gl.TEXTURE_MIN_FILTER, min)
    gl.texParameteri(texture, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(texture, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(texture, gl.TEXTURE_WRAP_T, wrap)
  }
  function colorMap(map, w, h, pixels) {
    gl.bindTexture(texture, map)
    gl.texImage2D(texture, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    filters(gl.LINEAR_MIPMAP_LINEAR, gl.REPEAT)
    gl.generateMipmap(texture)
  }
  function checkTarget() {
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Incomplete framebuffer')
    }
  }
  gl.activeTexture(gl.TEXTURE0)
  const white = gl.createTexture()
  colorMap(white, 1, 1, new Uint8Array([255, 255, 255, 255]))
  const shadowTarget = gl.createFramebuffer(), depth = gl.createTexture()
  gl.bindFramebuffer(gl.FRAMEBUFFER, shadowTarget)
  gl.bindTexture(texture, depth)
  gl.texStorage2D(texture, 1, gl.DEPTH_COMPONENT24, shadowSize, shadowSize)
  filters(gl.LINEAR, gl.CLAMP_TO_EDGE)
  gl.texParameteri(texture, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE)
  gl.texParameteri(texture, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, depth, 0)
  gl.drawBuffers([gl.NONE])
  gl.readBuffer(gl.NONE)
  gl.bindTexture(texture, null)
  checkTarget()

  const target = gl.createFramebuffer()
  const attachments = [
    [gl.COLOR_ATTACHMENT0, gl.RGBA8, gl.createRenderbuffer()],
    [gl.COLOR_ATTACHMENT1, gl.R32I, gl.createRenderbuffer()],
    [gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24, gl.createRenderbuffer()]
  ]
  let width = 0, height = 0
  function resize() {
    width = gl.drawingBufferWidth
    height = gl.drawingBufferHeight
    gl.bindFramebuffer(gl.FRAMEBUFFER, target)
    for (const [slot, format, buffer] of attachments) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, buffer)
      gl.renderbufferStorage(gl.RENDERBUFFER, format, width, height)
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, slot, gl.RENDERBUFFER, buffer)
    }
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
    checkTarget()
  }
  resize()

  // Each slot retains the static mesh. The instance range can move even
  // when the mesh does not, so keep the two binding decisions separate.
  function createSlot() {
    const vao = gl.createVertexArray(), points = gl.createBuffer(), indices = gl.createBuffer()
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, points)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 36, 0)
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 36, 12)
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 36, 24)
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, 36, 32)
    for (let i = 0; i < 9; i++) gl.enableVertexAttribArray(i)
    for (let i = 4; i < 9; i++) gl.vertexAttribDivisor(i, 1)
    return { vao, points, indices, map: null, first: -1 }
  }
  function prepare(table, count, light) {
    gl.bindBuffer(gl.ARRAY_BUFFER, instances)
    gl.bufferData(gl.ARRAY_BUFFER, bytes(address(1), count * 64), gl.STREAM_DRAW)
    stats.bytes += count * 64
    for (let i = 0; i < slots.length; i++) {
      const at = i * 12
      if (!table[at + 11] && !light?.[i * 2 + 1]) continue
      const slot = slots[i] ??= createSlot()
      gl.bindVertexArray(slot.vao)
      if (slot.id !== table[at + 8] || slot.revision !== table[at + 7]) {
        const points = bytes(table[at], table[at + 1] * 36)
        const indices = bytes(table[at + 2], table[at + 3] * 4)
        gl.bindBuffer(gl.ARRAY_BUFFER, slot.points)
        gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
        stats.bytes += points.byteLength + indices.byteLength
        if (table[at + 4]) {
          const w = table[at + 5], h = table[at + 6]
          slot.map ??= gl.createTexture()
          colorMap(slot.map, w, h, bytes(table[at + 4], w * h * 4))
          stats.bytes += w * h * 4
        } else if (slot.map) {
          gl.deleteTexture(slot.map)
          slot.map = null
        }
        slot.id = table[at + 8]
        slot.revision = table[at + 7]
        stats.uploads++
      }
    }
  }
  function submit(table, shadows, light) {
    for (let i = 0; i < slots.length; i++) {
      const at = i * 12, n = light ? light[i * 2 + 1] : table[at + 11]
      if (!n || (shadows && table[at + 9] !== 1)) continue
      const slot = slots[i]
      if (!shadows) gl.bindTexture(texture, slot.map ?? white)
      gl.bindVertexArray(slot.vao)
      const first = light ? light[i * 2] : table[at + 10]
      if (slot.first !== first) {
        slot.first = first
        const offset = slot.first * 64
        gl.bindBuffer(gl.ARRAY_BUFFER, instances)
        for (let k = 0; k < 3; k++) gl.vertexAttribPointer(k + 4, 4, gl.FLOAT, false, 64, offset + k * 16)
        gl.vertexAttribPointer(7, 3, gl.FLOAT, false, 64, offset + 48)
        gl.vertexAttribIPointer(8, 1, gl.INT, 64, offset + 60)
      }
      gl.drawElementsInstanced(gl.TRIANGLES, table[at + 3], gl.UNSIGNED_INT, 0, n)
      stats.calls++
    }
  }

  const sky = new Float32Array([9/255, 13/255, 19/255, 1])
  const empty = new Int32Array([-1, 0, 0, 0]), hit = new Int32Array(1)
  gl.disable(gl.BLEND)
  gl.disable(gl.CULL_FACE)
  gl.disable(gl.DITHER)
  gl.enable(gl.DEPTH_TEST)
  gl.depthFunc(gl.LESS)
  gl.clearDepth(1)
  // GL handles never survive loss. The host recreates this device after
  // restoration, using the same Ultra world and retained CPU resources.
  let retired = false, rendered = false
  function retire() {
    retired = true
    rendered = false
  }
  gl.canvas.addEventListener('webglcontextlost', retire, { once: true })
  function draw() {
    rendered = false
    stats.bytes = stats.uploads = stats.calls = 0
    if (retired || gl.isContextLost()) return
    if (width !== gl.drawingBufferWidth || height !== gl.drawingBufferHeight) resize()
    const count = size(1)
    if (count < 0 || size(0) !== slots.length || size(2) !== 48) throw new Error('Invalid device frame')
    const table = new Uint32Array(api.memory.buffer, address(0), slots.length * 12)
    const view = new Float32Array(api.memory.buffer, address(2), 48)
    // The depth texture was sampled by the previous frame. Unbind it
    // before attaching its framebuffer for the next shadow pass.
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(texture, null)
    gl.activeTexture(gl.TEXTURE0)
    // A filtered scene supplies distinct draw ranges for the light.
    // The compact path uses the camera list for both passes.
    const offset = Number(api.studio_light_ranges?.() ?? 0)
    const light = offset ? new Uint32Array(api.memory.buffer, offset, slots.length * 2) : null
    prepare(table, count, light)
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadowTarget)
    gl.viewport(0, 0, shadowSize, shadowSize)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.POLYGON_OFFSET_FILL)
    gl.polygonOffset(1.5, 2)
    gl.useProgram(shadow)
    gl.uniformMatrix4fv(uShadowLight, false, view, 16, 16)
    submit(table, true, light)
    gl.disable(gl.POLYGON_OFFSET_FILL)

    gl.bindFramebuffer(gl.FRAMEBUFFER, target)
    gl.viewport(0, 0, width, height)
    gl.clearBufferfv(gl.COLOR, 0, sky)
    gl.clearBufferiv(gl.COLOR, 1, empty)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(texture, depth)
    gl.activeTexture(gl.TEXTURE0)
    gl.useProgram(main)
    gl.uniformMatrix4fv(uView, false, view, 0, 16)
    gl.uniformMatrix4fv(uLight, false, view, 16, 16)
    gl.uniform4fv(uEye, view, 32, 4)
    gl.uniform4fv(uSun, view, 36, 4)
    gl.uniform4fv(uAir, view, 40, 4)
    gl.uniform4fv(uRange, view, 44, 4)
    stats.bytes += view.byteLength + 64
    submit(table, false)
    rendered = true
  }

  function present() {
    if (!rendered || gl.isContextLost()) return
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    gl.blitFramebuffer(0, 0, width, height, 0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight,
      gl.COLOR_BUFFER_BIT, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }
  function pick(x, y) {
    if (!rendered || gl.isContextLost()) return -1
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) return -1
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target)
    gl.readBuffer(gl.COLOR_ATTACHMENT1)
    hit[0] = -1
    gl.readPixels(x, height - 1 - y, 1, 1, gl.RED_INTEGER, gl.INT, hit)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    return hit[0]
  }
  function dispose() {
    gl.canvas.removeEventListener('webglcontextlost', retire)
    if (retired) return
    retire()
    if (gl.isContextLost()) return
    for (const slot of slots) {
      if (!slot) continue
      gl.deleteVertexArray(slot.vao)
      gl.deleteBuffer(slot.points)
      gl.deleteBuffer(slot.indices)
      if (slot.map) gl.deleteTexture(slot.map)
    }
    gl.deleteBuffer(instances)
    for (const [, , buffer] of attachments) gl.deleteRenderbuffer(buffer)
    gl.deleteFramebuffer(target)
    gl.deleteFramebuffer(shadowTarget)
    gl.deleteTexture(depth)
    gl.deleteTexture(white)
    gl.useProgram(null)
    gl.deleteProgram(shadow)
    gl.deleteProgram(main)
  }
  return { draw, present, pick, dispose, stats }
}
