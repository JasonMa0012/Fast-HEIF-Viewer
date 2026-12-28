import { invoke } from '@tauri-apps/api/core'
import type { Crop } from './model'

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
  pixels: Uint8ClampedArray<ArrayBuffer>
}
type Job = {
  key: string
  spec: Spec
  priority: number
  listeners: Set<(f: Frame | Error) => void>
  started: boolean
}
const cache = new Map<string, Frame>()
const jobs = new Map<string, Job>()
const limit = 240 * 1024 * 1024
let memory = 0,
  running = 0
let generation = 0
export function resetFrames() {
  generation++
  cache.clear()
  memory = 0
  for (const j of jobs.values()) if (!j.started) jobs.delete(j.key)
}
function keyOf({ album, id, edge, hdr, crop }: Spec) {
  return [album, id, edge, Number(hdr), crop?.x, crop?.y, crop?.width, crop?.height].join('/')
}
export function cached(spec: Spec) {
  return cache.has(keyOf(spec))
}
function remember(key: string, f: Frame) {
  if (f.pixels.byteLength > limit) return
  while (memory + f.pixels.byteLength > limit && cache.size) {
    const k = cache.keys().next().value!
    memory -= cache.get(k)!.pixels.byteLength
    cache.delete(k)
  }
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
function schedule() {
  while (running < 3) {
    const next = [...jobs.values()]
      .filter((j) => !j.started && j.listeners.size)
      .sort((a, b) => a.priority - b.priority)[0]
    if (!next) return
    // Large source frames can consume hundreds of MiB. Serialize them.
    if (
      (!next.spec.edge || next.spec.edge > 1620) &&
      [...jobs.values()].some((j) => j.started && (!j.spec.edge || j.spec.edge > 1620))
    )
      return
    next.started = true
    running++
    const version = generation
    decode(next.spec)
      .then(
        (frame) => {
          if (version === generation) remember(next.key, frame)
          for (const cb of next.listeners) cb(frame)
        },
        (err) => {
          for (const cb of next.listeners) cb(new Error(String(err)))
        },
      )
      .finally(() => {
        jobs.delete(next.key)
        running--
        schedule()
      })
  }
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
    job = { key, spec, priority, listeners: new Set(), started: false }
    jobs.set(key, job)
  }
  job.priority = Math.min(priority, job.priority)
  job.listeners.add(cb)
  queueMicrotask(schedule)
  return () => {
    job.listeners.delete(cb)
    if (!job.listeners.size && !job.started) jobs.delete(key)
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
