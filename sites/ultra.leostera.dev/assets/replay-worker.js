// The worker only adapts pointer coordinates and transfers framebuffer
// checksums. No host functions, file access or imports are given to a module.
self.onmessage = async ({data:{builds, trace}}) => {
  try {
    const results = new BigInt64Array(480)
    for (const [index, file] of builds.entries()) {
      const module = await WebAssembly.compile(await file.arrayBuffer())
      if (WebAssembly.Module.imports(module).length) throw Error('Choose standalone modules without imports.')
      const w = new WebAssembly.Instance(module).exports
      for (const fn of ['web_start','web_width','web_height','web_frame','web_checksum']) {
        if (typeof w[fn] !== 'function') throw Error(file.name + ' is missing ' + fn + '.')
      }
      const pixels = w.web_start()
      const width = w.web_width(), height = w.web_height()
      for (let i=0; i<240; i++) {
        const x = BigInt(trace[i*2])*width/340n
        const y = BigInt(trace[i*2+1])*height/192n
        w.web_frame(pixels, x, y, 1n)
        results[index*240+i] = w.web_checksum()
      }
    }
    self.postMessage({results}, [results.buffer])
  } catch (e) {
    self.postMessage({error:e.message})
  }
}
