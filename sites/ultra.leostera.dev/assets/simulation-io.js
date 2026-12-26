// Browser services for the four optional device and file interfaces.
// The examples own every pixel, audio sample, input trace and comparison.
export function connect(root, sim, reset, refresh) {
  const field = root.querySelector('fieldset')
  function add(label, action) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    button.addEventListener('click', action)
    field.insertBefore(button, field.querySelector('output'))
    return button
  }
  const note = document.createElement('p')
  note.className = 'sim-message'
  note.role = 'status'
  root.append(note)
  function fileButton(label, accept, onPick) {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.hidden = true
    field.append(input)
    const button = add(label, () => input.click())
    input.addEventListener('change', async () => {
      const file = input.files[0]
      if (!file) return
      input.value = ''
      button.disabled = true
      try {
        await onPick(file, button)
      } catch (e) {
        note.textContent = 'Could not open this file. ' + e.message
      } finally {
        button.disabled = false
      }
    })
  }
  let session = 0
  reset.addEventListener('click', () => { session++; note.textContent = '' })

  if (sim.web_input) {
    fileButton('Open audio', 'audio/*', async file => {
      const request = ++session
      if (file.size > 32 * 1024 * 1024) throw Error('Choose audio under 32 MiB.')
      const audio = new OfflineAudioContext(1, 1, 44100)
      const buffer = await audio.decodeAudioData(await file.arrayBuffer())
      if (request !== session) return
      const channel = buffer.getChannelData(0)
      const count = Math.min(channel.length, Number(sim.web_capacity()))
      new Float32Array(sim.memory.buffer, Number(sim.web_input()), count).set(channel.subarray(0, count))
      if (!sim.web_load(BigInt(count), BigInt(buffer.sampleRate))) throw Error('Need at least 512 samples.')
      note.textContent = file.name + ' · channel 1 · ' + (count < channel.length ? 'first ' : '') +
        (count / buffer.sampleRate).toFixed(2) + ' s · processed locally'
      refresh()
    })
  }

  if (sim.web_sheet) {
    function save(name, blob) {
      const a = document.createElement('a')
      a.download = name
      a.href = URL.createObjectURL(blob)
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    }
    add('Sprite sheet', () => {
      const canvas = document.createElement('canvas')
      const w = canvas.width = Number(sim.web_sheet_width())
      const h = canvas.height = Number(sim.web_sheet_height())
      const bytes = new Uint8ClampedArray(sim.memory.buffer, Number(sim.web_sheet()), 4*w*h)
      canvas.getContext('2d').putImageData(new ImageData(bytes, w, h), 0, 0)
      canvas.toBlob(blob => save('ultrapixel.png', blob))
    })
    add('Timing JSON', () => {
      const frames = Number(sim.web_frames())
      const metadata = {image:'ultrapixel.png', frames, fps:Number(sim.web_fps()),
        frameWidth:Number(sim.web_sheet_width()) / frames, frameHeight:Number(sim.web_sheet_height())}
      save('ultrapixel.json', new Blob([JSON.stringify(metadata, null, 2)], {type:'application/json'}))
    })
  }

  if (sim.web_trace) {
    const builds = []
    const describe = () => {
      note.textContent = builds.map((file, i) => 'AB'[i] + ' · ' + file.name).join('   /   ')
    }
    for (const [i, label] of ['Build A', 'Build B'].entries()) {
      fileButton(label, '.wasm', file => {
        if (file.size > 16*1024*1024) throw Error('Choose a build under 16 MiB.')
        builds[i] = file
        describe()
        compare.disabled = !builds[0] || !builds[1]
      })
    }
    const compare = add('Compare', async () => {
      const revision = sim.web_revision()
      const request = ++session
      const trace = new Int32Array(sim.memory.buffer, Number(sim.web_trace()), 480).slice()
      const worker = new Worker(new URL('./replay-worker.js', import.meta.url), {type:'module'})
      compare.disabled = true
      note.textContent = 'Replaying both builds locally…'
      const timeout = setTimeout(() => finish({error:'Comparison timed out.'}), 30000)
      function finish({error, results}) {
        clearTimeout(timeout)
        worker.terminate()
        compare.disabled = false
        if (request !== session) return
        if (error) { note.textContent = error; return }
        if (sim.web_revision() !== revision) {
          note.textContent = 'Recording changed. Compare again to use the new recording.'
          return
        }
        new BigInt64Array(sim.memory.buffer, Number(sim.web_results()), 480).set(results)
        const first = Number(sim.web_compare())
        describe()
        note.textContent += first < 0 ? ' · all 240 checksums match' : ' · first change at frame ' + (first+1)
        refresh()
      }
      worker.onmessage = ({data}) => finish(data)
      worker.onerror = () => finish({error:'Unable to run these builds.'})
      worker.postMessage({builds, trace})
    })
    compare.disabled = true
  }

  if (!sim.web_audio) return
  let context, next = 0
  const sound = add('Sound off', async () => {
    if (context) {
      context.close()
      context = null
      next = 0
      sound.textContent = 'Sound off'
      return
    }
    context = new AudioContext()
    await context.resume()
    sound.textContent = 'Sound on'
  })
  return () => {
    if (!context || context.state !== 'running') return
    const buffer = context.createBuffer(1, 800, 48000)
    const channel = buffer.getChannelData(0)
    const block = new Int16Array(sim.memory.buffer, Number(sim.web_audio()), 800)
    for (let i=0; i<800; i++) channel[i] = block[i] / 32768
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    if (next < context.currentTime) next = context.currentTime + 0.04
    source.start(next)
    next += buffer.duration
  }
}
