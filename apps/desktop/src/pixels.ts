import { invoke } from '@tauri-apps/api/core'
import type { Assist } from './canon'
import type { Crop } from './model'
import { queue } from './loading'

export interface Spec {
  album: number
  id: number
  edge: number
  hdr: boolean
  crop?: Crop
}
export interface Frame {
  width: number
  height: number
  hdr: boolean
  backend: number
  assist?: { type: number; peak: number; lanes: number; device: number }
  pixels: Uint8ClampedArray<ArrayBuffer>
}
type Job = {
  key: string
  spec: Spec
  priority: number
  listeners: Map<(f: Frame | Error) => void, number>
  started: boolean
  large: boolean
  run: () => Promise<void>
}
const cache = new Map<string, Frame>()
const jobs = new Map<string, Job>()
let limit = 384 * 1024 * 1024
let memory = 0
let generation = 0
export function clearFrames() {
  generation++
  for (const cancel of pending.values()) cancel()
  pending.clear()
  cache.clear()
  memory = 0
}
export function resetFrames() {
  clearFrames()
  for (const j of jobs.values()) {
    if (j.started) continue
    queue.cancel(j)
    jobs.delete(j.key)
  }
}
function keyOf({ album, id, edge, hdr, crop }: Spec) {
  return [album, id, edge, Number(hdr), crop?.x, crop?.y, crop?.width, crop?.height].join('/')
}
export function cached(spec: Spec) {
  return cache.has(keyOf(spec))
}
export function setFrameBudget(mib: number) {
  limit = mib * 1024 * 1024
  evict(0)
}
function evict(needed: number) {
  while (memory + needed > limit && cache.size) {
    const k = cache.keys().next().value!
    memory -= cache.get(k)!.pixels.byteLength
    cache.delete(k)
  }
}
function remember(key: string, f: Frame) {
  if (f.pixels.byteLength > limit || cache.has(key)) return
  evict(f.pixels.byteLength)
  cache.set(key, f)
  memory += f.pixels.byteLength
}
async function decode(s: Spec): Promise<Frame> {
  const req = { edge: s.edge, hdr: Number(s.hdr), ...(s.crop ?? { x: 0, y: 0, width: 0, height: 0 }) }
  const b = await invoke<ArrayBuffer>('preview', { album: s.album, id: s.id, req })
  const header = new Uint32Array(b, 0, 4)
  const [width, height, fp, backend] = header
  if (!width || !height || b.byteLength !== 16 + width * height * (fp ? 8 : 4))
    throw new Error('预览尺寸无效')
  return { width, height, backend, hdr: !!fp, pixels: new Uint8ClampedArray(b, 16) }
}
async function run(job: Job) {
  job.started = true
  const version = generation
  const loaded = queue.measure(job.spec.edge)
  let result: Frame | Error
  try {
    result = await decode(job.spec)
    if (version === generation) {
      // Viewport patches are short lived. Keep the reusable previews in the LRU.
      if (!job.spec.crop) remember(job.key, result)
      if (job.listeners.size && result.backend < 0xfffffffe) loaded()
    }
  } catch (err) {
    result = new Error(String(err))
  }
  jobs.delete(job.key)
  for (const cb of job.listeners.keys()) cb(result)
}

export function request(spec: Spec, priority: number, cb: (result: Frame | Error) => void) {
  const key = keyOf(spec)
  const frame = cache.get(key)
  if (frame) {
    cache.delete(key)
    cache.set(key, frame)
    cb(frame)
    return () => {}
  }
  let job = jobs.get(key)
  if (!job) {
    job = {
      key,
      spec,
      priority,
      listeners: new Map(),
      started: false,
      large: !spec.edge || spec.edge > 1620,
      run() {
        return run(this)
      },
    }
    jobs.set(key, job)
    queue.add(job)
  }
  job.priority = Math.min(priority, job.priority)
  job.listeners.set(cb, priority)
  if (!job.started) queue.wake()
  return () => {
    job.listeners.delete(cb)
    if (!job.started && !job.listeners.size) {
      queue.cancel(job)
      if (jobs.get(key) === job) jobs.delete(key)
    } else if (!job.started) job.priority = Math.min(...job.listeners.values())
  }
}

// A second pass is only subscribed by a visible, already painted Picture.
// Scrolling invalidates queued and in-flight work even within the same row.
const pending = new Map<() => void, () => void>()
let nextTicket = 0
export function pauseAssist() {
  for (const postpone of pending.keys()) postpone()
}

export function requestCanon(
  spec: Spec,
  assist: Assist,
  priority: number,
  show: (frame: Frame) => void,
  finished?: () => void,
) {
  const { backend, options } = assist
  const key = 'canon/' + keyOf(spec) + '/' + JSON.stringify(assist)
  const version = generation
  let timer = 0
  let ticket = 0
  const job = {
    priority: spec.crop ? 1 : priority === 0 ? 3 : 3.5,
    large: !spec.edge || spec.edge > 1620,
    assist: true,
    async run() {
      const mine = ++nextTicket
      ticket = mine
      try {
        if (version !== generation) return
        const existing = cache.get(key)
        if (existing) return show(existing)
        const req = { edge: spec.edge, hdr: 0, ...(spec.crop ?? { x: 0, y: 0, width: 0, height: 0 }) }
        const b = await invoke<ArrayBuffer>('canon_preview', {
          album: spec.album,
          id: spec.id,
          options,
          req,
          ticket: mine,
        })
        if (mine !== ticket || version !== generation || b.byteLength < 32) return
        const [width, height, fp, source] = new Uint32Array(b, 0, 4)
        if (!width || !height || fp || backend !== source || b.byteLength !== 32 + width * height * 4) return
        const [type, peak, lanes, device] = new Uint32Array(b, b.byteLength - 16, 4)
        const frame = {
          backend,
          width,
          height,
          hdr: false,
          assist: { type, peak, lanes, device },
          pixels: new Uint8ClampedArray(b, 16, b.byteLength - 32),
        }
        if (!spec.crop) remember(key, frame)
        show(frame)
      } catch {
        // The original frame stays on screen for unsupported files or missing codecs.
      } finally {
        if (ticket === mine) {
          ticket = 0
          pending.delete(postpone)
          finished?.()
        }
      }
    },
  }
  function stop() {
    window.clearTimeout(timer)
    queue.cancel(job)
    if (ticket) {
      void invoke('cancel_canon', { ticket }).catch(() => {})
      ticket = 0
    }
  }
  function postpone() {
    stop()
    timer = window.setTimeout(() => queue.add(job), priority === 0 ? 180 : 250)
  }
  const existing = cache.get(key)
  if (existing) {
    cache.delete(key)
    cache.set(key, existing)
    show(existing)
    finished?.()
  } else {
    pending.set(postpone, stop)
    // The loupe already waited for the gesture to settle.
    if (spec.crop) queue.add(job)
    else postpone()
  }
  return () => {
    pending.delete(postpone)
    stop()
  }
}

let gpu: Promise<GPUDevice> | null = null
let pipeline: GPURenderPipeline | null = null
const wgsl = `
@group(0) @binding(0) var photo:texture_2d<f32>;
@group(0) @binding(1) var<uniform> scale:f32;
@vertex fn vertex(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
  return vec4f(p[i],0,1);
}
@fragment fn fragment(@builtin(position) xy:vec4f) -> @location(0) vec4f {
  // Preserve super-white and negative wide-gamut components through WebView2.
  let rgb=textureLoad(photo,vec2i(xy.xy),0).rgb*scale;
  let a=abs(rgb);
  let srgb=select(1.055*pow(a,vec3f(1./2.4))-0.055,12.92*a,a<=vec3f(0.0031308));
  return vec4f(sign(rgb)*srgb,1.);
}`
async function device() {
  if (!gpu)
    gpu = (async () => {
      const adapter = await navigator.gpu?.requestAdapter()
      if (!adapter) throw new Error('WebGPU 不可用')
      const d = await adapter.requestDevice()
      d.lost.then(() => {
        gpu = null
        pipeline = null
      })
      const module = d.createShaderModule({ code: wgsl })
      pipeline = await d.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module, entryPoint: 'vertex' },
        fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
      })
      return d
    })()
  return gpu
}
export async function paint(canvas: HTMLCanvasElement, frame: Frame, white: number) {
  const { width, height, pixels, hdr } = frame
  canvas.width = width
  canvas.height = height
  if (!hdr) {
    const ctx = canvas.getContext('2d', { alpha: frame.backend >= 0xfffffffe })
    if (!ctx) throw new Error('无法创建画布')
    ctx.putImageData(new ImageData(pixels, width, height), 0, 0)
    return
  }
  const d = await device(),
    pipe = pipeline
  const ctx = canvas.getContext('webgpu')
  if (!ctx || !pipe) throw new Error('无法启用 HDR 画布')
  ctx.configure({
    device: d,
    format: 'rgba16float',
    colorSpace: 'srgb',
    toneMapping: { mode: 'extended' },
    alphaMode: 'opaque',
  })
  if (ctx.getConfiguration?.()?.toneMapping?.mode !== 'extended') throw new Error('系统浏览器不支持扩展亮度')
  const texture = d.createTexture({
    size: [width, height],
    format: 'rgba16float',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
  })
  const scale = d.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM })
  try {
    d.queue.writeTexture({ texture }, pixels, { bytesPerRow: width * 8 }, [width, height])
    d.queue.writeBuffer(scale, 0, new Float32Array([80 / Math.max(80, white)]))
    const group = d.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: texture.createView() },
        { binding: 1, resource: { buffer: scale } },
      ],
    })
    const encoder = d.createCommandEncoder()
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }],
    })
    pass.setPipeline(pipe)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
    d.queue.submit([encoder.finish()])
  } finally {
    texture.destroy()
    scale.destroy()
  }
}
