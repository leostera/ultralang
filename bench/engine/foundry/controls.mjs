// DOM input, frame scheduling and file transport. The Wasm module owns
// the scene, selection IDs, pose format, animation, materials and edits.
const $ = id => document.getElementById(id)
const canvas = $('viewport')
const gl = canvas.getContext('webgl2', {antialias:false, preserveDrawingBuffer:true})
const names = ['Enamel globe','Meridian','Inner hoop','Outer hoop','Brass rail','Orbit','Base rail','Iron base','Bronze step','Hub','Brass column','Axle','Fine mark','Hour mark','Copper moon','Joint','Stud','Slate floor','Pillar','Wall light','Index','Blue moon','Equator','Clasp']
const labels = ['X','Y','Z','Yaw']
const big = value => BigInt(Math.round(value))
const number = n => Number(n).toLocaleString('en-US')
const degrees = angle => Math.round(Number(angle)*360/4096)+'°'
let device,api,playing=false,anchor=0,start=24,tick=24,selected=-1n,drag=null,unavailable=true
let yaw=-378,pitch=-220,distance=4640,timer
function message(text,permanent=false) {
  clearTimeout(timer)
  $('notice').textContent=text
  if(!permanent) timer=setTimeout(()=>$('notice').textContent='',3100)
}
function play(on) {
  anchor=performance.now()
  start=tick
  playing=on&&!unavailable
  $('play').textContent=playing?'Pause':'Play'
}
function updateInspector(){
  const get = key => api.studio_selection(selected,BigInt(key))
  const key = Number(get(0))
  $('selection').textContent=names[key]??'Select a part'
  $('selectedId').textContent=key>=0?'#'+selected:''
  $('info').textContent=key>=0?'Local transform relative to the parent.':'Click a part to pause and edit its local position or rotation.'
  labels.forEach((label,i)=>{
    $('value'+i).textContent=key<0?'—':i===3?degrees(get(4)):String(get(i+1))
  })
  for(const button of $('axes').querySelectorAll('button')) button.disabled=key<0||unavailable
  $('undo').disabled=!get(5)||unavailable
  $('redo').disabled=!get(6)||unavailable
}
function draw(){
  if(unavailable)return
  const count = api.studio_frame(BigInt(tick),big(canvas.width),big(canvas.height))
  if(count<0n)throw new Error('The renderer could not build a complete frame.')
  device.draw()
  device.present()
  $('frame').textContent=String(tick).padStart(4,'0')+' / 4095'
  $('time').value=tick
  $('hud').textContent=canvas.width+' × '+canvas.height+'   /   '+number(api.studio_faces())+' triangles'
  $('stats').textContent=number(count)+' instances   ·   '+device.stats.calls+' draws   ·   '+number(device.stats.bytes)+' bytes uploaded'
}
function resize(){
  const scale=Number($('size').value)/720
  canvas.width=1280*scale
  canvas.height=720*scale
  draw()
}
function seek(to){
  play(false)
  tick=(to+4096)%4096
  draw()
}
function edit(action){
  if(unavailable)return
  play(false)
  if(action()===1n) draw()
  else message('No change was applied.')
  updateInspector()
}
function light(){
  if(unavailable)return
  const sun=Number($('sun').value), power=Number($('light').value)
  $('degrees').textContent=degrees(sun)
  $('power').textContent=(power/1024).toFixed(1)
  api.studio_light(big(sun),big(power))
  api.studio_shadows($('shadow').checked?1n:0n)
  draw()
}
function aim(){
  if(unavailable)return
  api.studio_camera(big(yaw),big(pitch),big(distance))
  draw()
}
function bind(){
  labels.forEach((label,i)=>{
    const line=document.createElement('div')
    line.className='axis'
    line.innerHTML='<span>'+label+'</span><button aria-label="Decrease '+label+'">−</button><output id="value'+i+'"></output><button aria-label="Increase '+label+'">+</button>'
    line.querySelectorAll('button').forEach((btn,index)=>{
      btn.onclick=()=>{
        const v=[0n,0n,0n,0n]
        v[i]=(index?1n:-1n)*(i===3?64n:40n)
        edit(()=>api.studio_edit(selected,...v))
      }
    })
    $('axes').append(line)
  })
  $('play').onclick=()=>play(!playing)
  $('time').oninput=e=>seek(+e.target.value)
  $('prev').onclick=()=>seek(tick-1)
  $('next').onclick=()=>seek(tick+1)
  $('size').onchange=resize
  $('undo').onclick=()=>edit(()=>api.studio_undo())
  $('redo').onclick=()=>edit(()=>api.studio_redo())
  $('reset').onclick=()=>{yaw=-378;pitch=-220;distance=4640;aim()}
  $('sun').oninput=$('light').oninput=$('shadow').onchange=light
  $('relight').onclick=()=>{$('sun').value=423;$('light').value=6100;$('shadow').checked=true;light()}
  $('full').hidden=!document.fullscreenEnabled
  $('full').onclick=()=>$('screen').requestFullscreen()
  canvas.onpointerdown=e=>{
    if(unavailable||!e.isPrimary)return
    canvas.setPointerCapture(e.pointerId)
    drag={x:e.clientX,y:e.clientY,yaw,pitch,moved:false}
  }
  canvas.onpointermove=e=>{
    if(!drag||unavailable||!e.isPrimary)return
    const dx=e.clientX-drag.x,dy=e.clientY-drag.y
    if(!drag.moved&&Math.hypot(dx,dy)<4)return
    drag.moved=true
    yaw=drag.yaw-2.6*dx
    pitch=Math.min(32,Math.max(-950,drag.pitch+2.2*dy))
    aim()
  }
  canvas.onpointercancel=()=>{drag=null}
  canvas.onpointerup=e=>{
    if(!drag||!e.isPrimary||unavailable)return
    const moved=drag.moved
    drag=null
    if(moved)return
    const b=canvas.getBoundingClientRect()
    const s=Math.min(b.width/canvas.width,b.height/canvas.height)
    const x=(e.clientX-b.left-b.width/2)/s+canvas.width/2
    const y=(e.clientY-b.top-b.height/2)/s+canvas.height/2
    play(false)
    selected=BigInt(device.pick(Math.floor(x),Math.floor(y)))
    updateInspector()
    if(document.fullscreenElement)document.exitFullscreen()
  }
  canvas.addEventListener('wheel',e=>{
    if(unavailable)return
    e.preventDefault()
    distance=Math.max(2000,Math.min(6400,distance+e.deltaY*2))
    aim()
  },{passive:false})
  document.addEventListener('keydown',e=>{
    if(e.target.tagName==='INPUT'||e.target.tagName==='SELECT'||unavailable)return
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'){
      e.preventDefault()
      $(e.shiftKey?'redo':'undo').click()
    }else if(e.code==='Space'&&e.target.tagName!=='BUTTON'){
      e.preventDefault()
      play(!playing)
    }else if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
      e.preventDefault()
      seek(tick+(e.key==='ArrowLeft'?-1:1))
    }
  })
  document.addEventListener('visibilitychange',()=>{if(document.hidden)play(false)})
  $('save').onclick=()=>{
    if(unavailable)return
    const size=Number(api.studio_save())
    if(!size){message('These transforms cannot be saved.');return}
    const snapshot=new Uint8Array(api.memory.buffer,Number(api.studio_storage()),size)
    const a=document.createElement('a')
    a.download='observatory.uesn'
    a.href=URL.createObjectURL(new Blob([snapshot],{type:'application/octet-stream'}))
    a.click()
    setTimeout(()=>URL.revokeObjectURL(a.href),5000)
  }
  $('load').onclick=()=>{if(!unavailable)$('file').click()}
  $('file').onchange=async e=>{
    const file=e.target.files[0]
    e.target.value=''
    if(!file||unavailable)return
    play(false)
    try {
      if(file.size>Number(api.studio_capacity()))throw new Error()
      const data=new Uint8Array(await file.arrayBuffer())
      if(unavailable)return
      new Uint8Array(api.memory.buffer,Number(api.studio_storage()),data.length).set(data)
      if(!api.studio_load(big(data.length)))throw new Error()
    }catch{message('Incompatible pose. Your current edits are intact.');return}
    draw()
    updateInspector()
    message('Pose restored. Edit history cleared.')
  }
  canvas.addEventListener('webglcontextlost',e=>{
    e.preventDefault()
    unavailable=true
    drag=null
    selected=-1n
    play(false)
    updateInspector()
    message('GPU disconnected. Waiting to restore the scene…',true)
  })
  canvas.addEventListener('webglcontextrestored',()=>{
    try{
      device=createDevice(gl,api)
      unavailable=false
      draw()
      updateInspector()
      message('Scene restored. Playback paused.')
    }catch(error){fail(error)}
  })
}
function animate(now){
  if(playing&&document.visibilityState!=='hidden'){
    const n=(start+Math.floor(Math.max(0,now-anchor)*.042))%4096
    if(tick!==n){tick=n;draw()}
  }
  requestAnimationFrame(animate)
}
function fail(error){
  unavailable=true
  play(false)
  message(error.message,true)
  $('hud').textContent='Renderer unavailable'
  console.error(error)
}
try{
  if(!gl)throw new Error('WebGL2 is required. Open the scene in a hardware-accelerated browser.')
  const code=Uint8Array.from(atob('__WASM__'),x=>x.charCodeAt(0))
  api=new WebAssembly.Instance(new WebAssembly.Module(code)).exports
  if(api.studio_init()!==1n)throw new Error('Unable to build the scene.')
  const maximum=Math.min(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),gl.getParameter(gl.MAX_TEXTURE_SIZE))
  for(const option of $('size').options)option.disabled=Number(option.value)*16/9>maximum
  $('size').value=maximum>=3840&&innerWidth>900?'2160':maximum>=1920?'1080':'720'
  resize()
  device=createDevice(gl,api,Math.min(maximum,2048))
  bind()
  unavailable=false
  light()
  updateInspector()
  play(!matchMedia('(prefers-reduced-motion: reduce)').matches)
  requestAnimationFrame(animate)
}catch(error){fail(error)}
