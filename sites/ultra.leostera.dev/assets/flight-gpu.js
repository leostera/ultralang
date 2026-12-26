// The Ultra stream owns positions, materials, images, lighting and all shader
// source. WebGL consumes one packet without advancing the simulation clock.
const width = 3840, height = 2160

export function flightGPU(sim, canvas) {
  if (!sim.web_gpu_draw || !sim.web_gpu_shader || !sim.web_gpu_length) return null
  canvas.width = width
  canvas.height = height
  const gl = canvas.getContext('webgl2', {
    alpha:false, antialias:false, depth:false, stencil:false, preserveDrawingBuffer:false
  })
  if (!gl) return null
  const lose = gl.getExtension('WEBGL_lose_context')
  const cleanup = []
  let closed = false
  function dispose() {
    if (closed) return
    closed = true
    for (const release of cleanup.reverse()) release()
    cleanup.length = 0
    if (!gl.isContextLost()) lose?.loseContext()
  }
  function own(resource, drop) {
    if (!resource) throw Error('WebGL allocation failed')
    cleanup.push(() => drop.call(gl, resource))
    return resource
  }
  function checkAllocation() {
    const error = gl.getError()
    if (error !== gl.NO_ERROR) throw Error('WebGL resource error ' + error)
  }

  const decoder = new TextDecoder()
  const shaders = []
  function shader(index, type) {
    if (shaders[index]) return shaders[index]
    const ptr = Number(sim.web_gpu_shader(BigInt(index)))
    const length = Number(sim.web_gpu_length(BigInt(index)))
    if (!ptr || !length) throw Error('Missing GPU shader ' + index)
    const source = new Uint8Array(sim.memory.buffer, ptr, length)
    const handle = own(gl.createShader(type), gl.deleteShader)
    gl.shaderSource(handle, decoder.decode(source))
    gl.compileShader(handle)
    if (!gl.getShaderParameter(handle, gl.COMPILE_STATUS)) {
      throw Error('Shader ' + index + ' failed: ' + gl.getShaderInfoLog(handle))
    }
    return shaders[index] = handle
  }
  // Each texture keeps a distinct unit. Each pass binds samplers only for
  // its inputs, so no active sampler can read from a current output.
  const maps = ['colorMap', 'tagMap', 'depthMap', 'shaftsMap', 'sceneMap',
    'brightMap', 'bloomMap', 'skyMap', 'grainMap', 'overlayMap']
  function program(vertex, fragment) {
    const handle = own(gl.createProgram(), gl.deleteProgram)
    gl.attachShader(handle, shader(vertex, gl.VERTEX_SHADER))
    gl.attachShader(handle, shader(fragment, gl.FRAGMENT_SHADER))
    gl.linkProgram(handle)
    if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
      throw Error('Program ' + vertex + '/' + fragment + ' failed: ' + gl.getProgramInfoLog(handle))
    }
    gl.useProgram(handle)
    gl.uniform2f(gl.getUniformLocation(handle, 'size'), width, height)
    for (const [unit, name] of maps.entries()) {
      const location = gl.getUniformLocation(handle, name)
      if (location !== null) gl.uniform1i(location, unit)
    }
    return {handle, uniforms:gl.getUniformLocation(handle, 'u[0]')}
  }
  function texture(name, filter, wrap = gl.CLAMP_TO_EDGE) {
    const unit = gl.TEXTURE0 + maps.indexOf(name)
    const handle = own(gl.createTexture(), gl.deleteTexture)
    gl.activeTexture(unit)
    gl.bindTexture(gl.TEXTURE_2D, handle)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap)
    return {handle, unit}
  }
  function target(w, h, names, depth = false) {
    const fbo = own(gl.createFramebuffer(), gl.deleteFramebuffer)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    function attach(name, attachment, format, filter) {
      const {handle} = texture(name, filter)
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, handle, 0)
    }
    const colors = names.map((name, i) => {
      const slot = gl.COLOR_ATTACHMENT0 + i
      attach(name, slot, gl.RGBA8, depth ? gl.NEAREST : gl.LINEAR)
      return slot
    })
    gl.drawBuffers(colors)
    if (depth) attach('depthMap', gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24, gl.NEAREST)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw Error('Incomplete framebuffer for ' + names.join(', '))
    }
    return {fbo, w, h}
  }

  // Upload slices of the current Wasm buffer. No JS copies of geometry
  // or images, and no reallocation until a stream outgrows its storage.
  let bytes, frame, params
  const uniforms = new Float32Array(64)
  const transparent = new Uint8Array(4)
  function image(name, filter, single = false) {
    const {unit} = texture(name, filter, single ? gl.REPEAT : gl.CLAMP_TO_EDGE)
    let last = -1, allocatedW = 0, allocatedH = 0
    return (ptr, w, h, dynamic = false) => {
      if (w < 1 || h < 1 || ptr < 0 || ptr + w*h*(single ? 1 : 4) > bytes.length) {
        throw Error('Invalid image for ' + name)
      }
      const resize = allocatedW !== w || allocatedH !== h
      if (!resize && last === ptr && !dynamic) return
      gl.activeTexture(unit)
      if (resize) {
        gl.texImage2D(gl.TEXTURE_2D, 0, single ? gl.R8 : gl.RGBA8, w, h, 0,
          single ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, null)
        allocatedW = w
        allocatedH = h
      }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, single ? gl.RED : gl.RGBA,
        gl.UNSIGNED_BYTE, ptr ? bytes : transparent, ptr)
      if (resize) checkAllocation()
      last = ptr
    }
  }
  function stream(a, b, divisor) {
    const stride = (a+b)*4
    const vao = own(gl.createVertexArray(), gl.deleteVertexArray)
    const buffer = own(gl.createBuffer(), gl.deleteBuffer)
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.vertexAttribIPointer(0, a, gl.INT, stride, 0)
    gl.vertexAttribIPointer(1, b, gl.INT, stride, a*4)
    for (const slot of [0, 1]) {
      gl.enableVertexAttribArray(slot)
      gl.vertexAttribDivisor(slot, divisor)
    }
    let capacity = 0
    return (ptr, count) => {
      const size = count*stride
      if (ptr <= 0 || size <= 0 || ptr + size > bytes.length) throw Error('Invalid GPU stream')
      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      if (capacity < size) {
        capacity = 2 ** Math.ceil(Math.log2(size))
        gl.bufferData(gl.ARRAY_BUFFER, capacity, gl.STREAM_DRAW)
        checkAllocation()
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, bytes, ptr, size)
    }
  }
  function bind(pass, output) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, output.fbo)
    gl.viewport(0, 0, output.w, output.h)
    gl.useProgram(pass.handle)
    if (pass.uniforms !== null) gl.uniform4fv(pass.uniforms, uniforms)
  }
  function fullscreen(pass, output) {
    bind(pass, output)
    gl.bindVertexArray(null)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  try {
    const debug = gl.getExtension('WEBGL_debug_renderer_info')
    const renderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : ''
    if (/swiftshader|llvmpipe|softpipe|lavapipe|software|basic render driver|swrast/i.test(renderer) ||
        gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) {
      dispose()
      return null
    }
    gl.disable(gl.DITHER)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.clearColor(0, 0, 0, 0)
    gl.clearDepth(0)
    gl.depthFunc(gl.GREATER)
    gl.blendFunc(gl.ONE, gl.ONE)
    const opaque = program(0, 1)
    const shade = program(2, 4)
    const shafts = gl.getUniformLocation(shade.handle, 'shaftsMap') !== null ? program(2, 3) : null
    const lights = program(5, 6)
    const extract = program(2, 7)
    const blur = program(2, 8)
    const resolve = program(2, 9)
    const geometry = target(width, height, ['colorMap', 'tagMap'], true)
    const rays = shafts && target(161, 91, ['shaftsMap'])
    const scene = target(width, height, ['sceneMap'])
    const bright = target(240, 135, ['brightMap'])
    const bloom = target(240, 135, ['bloomMap'])
    const screen = {fbo:null, w:width, h:height}
    const sky = image('skyMap', gl.LINEAR)
    const grain = image('grainMap', gl.NEAREST, true)
    const overlay = image('overlayMap', gl.NEAREST)
    const vertices = stream(3, 2, 0)
    const instances = stream(4, 4, 1)
    checkAllocation()

    function draw() {
      if (closed || gl.isContextLost()) return false
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
        if (gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height) return false
      }
      const address = Number(sim.web_gpu_draw())
      const memory = sim.memory.buffer
      if (!address || address % 4 || address + 320 > memory.byteLength) return false
      if (bytes?.buffer !== memory || frame.byteOffset !== address) {
        bytes = new Uint8Array(memory)
        frame = new Int32Array(memory, address, 80)
        params = frame.subarray(16)
      }
      if (frame[0] !== 1 || frame[1] !== width || frame[2] !== height ||
          frame[4] % 3 || !frame[7] || !frame[10]) return false
      uniforms.set(params)
      sky(frame[7], frame[8], frame[9])
      grain(frame[10], frame[11], frame[11])
      if (frame[12]) overlay(frame[12], frame[13], frame[14], true)
      else overlay(0, 1, 1)

      bind(opaque, geometry)
      gl.enable(gl.DEPTH_TEST)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      if (frame[4]) {
        vertices(frame[3], frame[4])
        gl.drawArrays(gl.TRIANGLES, 0, frame[4])
      }
      gl.disable(gl.DEPTH_TEST)
      if (shafts) fullscreen(shafts, rays)
      fullscreen(shade, scene)
      if (frame[6]) {
        bind(lights, scene)
        instances(frame[5], frame[6])
        gl.enable(gl.BLEND)
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, frame[6])
        gl.disable(gl.BLEND)
      }
      fullscreen(extract, bright)
      fullscreen(blur, bloom)
      fullscreen(resolve, screen)
      return true
    }
    return {gl, draw, dispose}
  } catch (error) {
    dispose()
    console.warn('4K WebGL setup failed.', error)
    return null
  }
}
