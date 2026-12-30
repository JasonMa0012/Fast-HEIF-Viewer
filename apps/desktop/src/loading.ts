export type Medium = 'fixed' | 'network' | 'removable'

// [default, minimum, maximum]. Keep persisted settings and the numeric controls in sync.
export const ranges = {
  parallel: [4, 1, 32],
  maximum: [8, 1, 32],
  indexers: [2, 1, 8],
  network: [4, 1, 32],
  removable: [3, 1, 32],
  grid: [60, 0, 500],
  loupe: [3, 0, 30],
  memory: [384, 64, 4096],
  disk: [2048, 16, 1048576],
  days: [30, 0, 3650],
} as const
export type Limits = { -readonly [K in keyof typeof ranges]: number } & { location: string; auto: boolean }
export function limits(value?: Partial<Limits> | null): Limits {
  const result = {
    location: typeof value?.location === 'string' ? value.location : '',
    auto: value?.auto !== false,
  } as Limits
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const [initial, min, max] = ranges[key]
    const n = value?.[key]
    result[key] = n !== undefined && Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : initial
  }
  result.parallel = Math.min(result.parallel, result.maximum)
  return result
}

type Work = {
  priority: number
  large?: boolean
  assist?: boolean
  run: () => Promise<void>
}

type LoadingPlan = {
  parallel: number
  grid: number
  loupe: number
  thumbnailsFirst: number
}

// Measure thumbnails separately from larger previews. A burst of small disk
// cache hits must not be mistaken for a speedup in full preview decoding.
class Timings {
  samples: number[] = []
  previous?: { ms: number; slots: number }
  ms: number
  constructor(initial: number) {
    this.ms = initial
  }
  add(duration: number, slots: number) {
    this.samples.push(Math.max(1, Math.min(2000, duration)))
    if (this.samples.length < 6) return
    // Discard one outlier on each side, then smooth successive batches.
    const batch = this.samples.sort((a, b) => a - b).slice(1, -1)
    const ms = batch.reduce((sum, n) => sum + n, 0) / batch.length
    const last = this.previous
    this.ms = last ? this.ms * 0.6 + ms * 0.4 : ms
    this.previous = { ms, slots }
    this.samples = []
    // More simultaneous reads but no gain in completed previews per second.
    return { saturated: last && slots > last.slots && ms / slots >= last.ms / last.slots }
  }
}

export class PreviewTuner {
  private thumb = new Timings(20)
  private preview = new Timings(45)
  private cooldown = 0
  private speed = 0
  private options: Limits
  readonly maximum: number
  plan: LoadingPlan

  constructor(options: Limits, medium: Medium) {
    this.options = options
    this.maximum = Math.min(options.maximum, medium === 'fixed' ? Infinity : options[medium])
    this.plan = this.suggest(Math.min(options.auto ? 4 : options.parallel, this.maximum))
  }
  get foreground() {
    // Leave a slot for a visible image when background work is already busy.
    return this.options.auto ? Math.min(this.maximum, this.plan.parallel + 1) : this.maximum
  }
  private suggest(parallel: number): LoadingPlan {
    const { grid, loupe } = this.options
    if (!this.options.auto) return { parallel, grid, loupe, thumbnailsFirst: 0 }
    // Keep about a second of runway plus time for several rounds of I/O.
    // Allow for the quarter of the window that covers reverse scrolling.
    const rate = Math.max(20, (this.speed * 4) / 3)
    const seconds = (this.thumb.ms + this.preview.ms) / 1000
    return {
      parallel,
      grid: Math.min(grid, 4 * Math.ceil((rate * (1 + 3 * seconds)) / 4)),
      loupe: Math.min(loupe, 2 + Math.round(this.preview.ms / 80)),
      thumbnailsFirst: 4 * Math.ceil((rate * (0.25 + (2 * this.thumb.ms) / 1000)) / 4),
    }
  }
  private update(parallel: number) {
    const next = this.suggest(parallel)
    const p = this.plan
    if (p.parallel !== parallel) {
      this.thumb.samples = []
      this.preview.samples = []
    }
    if (
      p.parallel !== parallel ||
      p.grid !== next.grid ||
      p.loupe !== next.loupe ||
      p.thumbnailsFirst !== next.thumbnailsFirst
    )
      this.plan = next
  }
  scroll(imagesPerSecond: number) {
    if (!this.options.auto) return
    this.speed = Math.min(150, Math.max(0, imagesPerSecond))
    this.update(this.plan.parallel)
  }
  sample(edge: number, duration: number, slots: number) {
    if (!this.options.auto || slots !== this.plan.parallel || edge <= 0 || edge > 1620) return
    const batch = (edge <= 320 ? this.thumb : this.preview).add(duration, slots)
    if (!batch) return
    let parallel = slots
    if (batch.saturated) {
      parallel = Math.max(1, slots - 1)
      this.cooldown = 4
    } else if (this.cooldown) {
      this.cooldown--
    } else {
      // A grid cell typically needs a thumbnail and an upgrade. Allow one
      // further slot for indexing, increasing by at most one per batch.
      const ms = this.thumb.ms + this.preview.ms
      const demand = Math.max(24, this.speed * 1.5)
      const target = Math.min(this.maximum, Math.max(2, 1 + Math.ceil((demand * ms) / 1000)))
      parallel += Math.sign(target - slots)
    }
    this.update(parallel)
  }
}

// Visible previews use spare slots up to the hard cap. Speculative work and
// background indexing share the normal budget, even on mapped network drives.
export class LoadQueue {
  private waiting = new Set<Work>()
  private active = 0
  private large = false
  private converting = false
  private scheduled = false
  private tuner = new PreviewTuner(limits(), 'fixed')
  private listeners = new Set<() => void>()
  get maximum() {
    return this.tuner.maximum
  }
  snapshot = () => this.tuner.plan
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private publish() {
    for (const listener of this.listeners) listener()
    this.wake()
  }
  configure(options: Limits, medium: Medium) {
    this.tuner = new PreviewTuner(options, medium)
    this.publish()
  }
  scroll(imagesPerSecond: number) {
    const old = this.tuner.plan
    this.tuner.scroll(imagesPerSecond)
    if (this.tuner.plan !== old) this.publish()
  }
  measure(edge: number) {
    const tuner = this.tuner
    const slots = tuner.plan.parallel
    const start = performance.now()
    return () => {
      if (tuner !== this.tuner) return
      const old = tuner.plan
      tuner.sample(edge, performance.now() - start, slots)
      if (tuner.plan !== old) this.publish()
    }
  }
  add(task: Work) {
    this.waiting.add(task)
    this.wake()
  }
  cancel(task: Work) {
    this.waiting.delete(task)
  }
  wake() {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      while (this.active < this.tuner.foreground) {
        let next: Work | undefined
        for (const item of this.waiting) {
          if (item.large && this.large) continue
          if (item.assist && this.converting) continue
          if (this.active >= this.tuner.plan.parallel && item.priority >= 3) continue
          if (!next || item.priority < next.priority) next = item
        }
        if (!next) return
        this.waiting.delete(next)
        this.active++
        if (next.large) this.large = true
        if (next.assist) this.converting = true
        void next.run().finally(() => {
          this.active--
          if (next.large) this.large = false
          if (next.assist) this.converting = false
          this.wake()
        })
      }
    })
  }
}

export const queue = new LoadQueue()

// Bias the window towards the direction of travel. Fill it from the opposite
// side when near either end of the filtered order.
export function neighbors(order: number[], first: number, last: number, direction: number, depth: number) {
  const result: number[] = []
  let before = first - 1,
    after = last + 1
  while (result.length < depth && (before >= 0 || after < order.length)) {
    const forward = result.length % 4 === 1 ? direction < 0 : direction > 0
    result.push(order[before < 0 || (forward && after < order.length) ? after++ : before--])
  }
  return result
}
