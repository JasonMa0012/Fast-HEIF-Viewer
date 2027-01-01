import { t, errorText } from './i18n'
import { invoke } from '@tauri-apps/api/core'
import { useEffect, useState } from 'react'
import {
  canImport,
  rotated,
  type Album,
  type Summary,
  type Photo,
  type Changes,
  type Rotation,
} from './model'
import { resetFrames } from './pixels'
import { queue } from './loading'

export type WriteMode = 'original' | 'sidecar'
type ReadSummary = Summary & {
  originalRating?: number
  sidecarValues?: Changes & { rating?: number }
}
type Edit = {
  id: number
  mode: WriteMode
  wasCleared?: boolean
  rating: number | null
  sequence: number
  changes?: Changes
  tags?: Record<string, string>
  before: Changes & { rating: number }
  undo?: Edit
  failed?: boolean
}
type Failure = {
  name: string
  mode?: WriteMode
  changes?: Changes
  rating: number | null
  reason: string
  revision?: string
  advanced?: boolean
  undo?: boolean
}
type Update = (album: Album) => void

export function read<T>(key: string, otherwise: T): T {
  try {
    const v = localStorage.getItem('fhv.' + key)
    return v === null ? otherwise : JSON.parse(v)
  } catch {
    return otherwise
  }
}
export function persist(key: string, value: unknown) {
  localStorage.setItem('fhv.' + key, JSON.stringify(value))
}
export function usePreference<T>(key: string, initial: T, migrate?: (value: T) => T) {
  const [value, set] = useState<T>(() => {
    const saved = read(key, initial)
    return migrate ? migrate(saved) : saved
  })
  useEffect(() => {
    persist(key, value)
  }, [value, key])
  return [value, set] as const
}

export class Session {
  album: Album
  private update: Update
  private announce: (s: string) => void
  private remaining: Set<number>
  private priority: number[] = []
  private edits: Edit[] = []
  private sequence = 0
  private writing = new Set<Edit>()
  private completed = 0
  private verified = 0
  private usedTool = false
  private active = false
  private undoStack: Edit[][] = []
  private version = new Map<number, number>()
  private stopped = false
  private settled: (() => void)[] = []
  private pendingKey: string
  private mode: WriteMode
  private paired = new Map<number, ReadSummary>()
  private clearedKey: string
  private cleared: Map<string, string>
  failures: Failure[]
  constructor(album: Album, update: Update, announce: (s: string) => void, mode: WriteMode = 'original') {
    this.album = album
    this.update = update
    this.announce = announce
    this.mode = mode
    this.clearedKey = 'cleared-ratings.' + album.root
    this.cleared = new Map(Object.entries(read<Record<string, string>>(this.clearedKey, {}) ?? {}))
    this.pendingKey = 'unfinished.' + album.root
    this.failures = read<Failure[]>(this.pendingKey, [])
    this.remaining = new Set(album.entries.map((_, i) => i))
    resetFrames()
  }
  get pending() {
    return this.edits.length + this.writing.size
  }
  get writeProgress() {
    return this.pending ? { done: this.completed, total: this.completed + this.pending } : null
  }
  setWriteMode(mode: WriteMode) {
    if (this.mode === mode || this.pending) return
    this.mode = mode
    this.undoStack = []
    for (const item of this.paired.values()) this.receive(item)
    this.emit()
  }
  async whenSaved() {
    if (this.pending) await new Promise<void>((resolve) => this.settled.push(resolve))
    if (this.stopped) throw new Error(t('相册已切换'))
  }
  private emit() {
    if (this.stopped) return
    this.album = { ...this.album, entries: this.album.entries.slice() }
    this.update(this.album)
  }
  private remember() {
    const todo = new Map(this.failures.map((f) => [f.name, f]))
    for (const item of [...this.writing, ...this.edits]) {
      const { name, revision } = this.album.entries[item.id]
      todo.set(name, {
        name,
        mode: item.mode,
        revision,
        advanced: !!item.tags,
        undo: !!item.undo,
        rating: item.rating,
        changes: item.changes,
        reason: '上次写入未确认，请检查原片后再重试。',
      })
    }
    if (todo.size) persist(this.pendingKey, [...todo.values()])
    else localStorage.removeItem('fhv.' + this.pendingKey)
  }
  private scanning = 0
  private indexers = 2
  start(indexers: number) {
    const ids = this.album.entries.map((_, i) => i)
    this.prioritize([
      this.album.focus,
      ...ids.slice(0, 12),
      ...ids.filter((i) => this.album.entries[i].sidecar),
    ])
    this.setIndexers(indexers)
  }
  setIndexers(indexers: number) {
    this.indexers = indexers
    this.fillScans(3)
  }
  private fillScans(size: number) {
    while (!this.stopped && this.remaining.size && this.scanning < this.indexers) {
      this.scanning++
      queue.add({
        priority: size === 3 ? 3 : 7,
        run: async () => {
          if (this.scanning <= this.indexers && this.remaining.size && !this.stopped)
            await this.scan(queue.maximum === 1 ? 1 : size)
          this.scanning--
          this.fillScans(12)
        },
      })
    }
  }
  prioritize(ids: number[]) {
    this.priority = [...new Set([...ids, ...this.priority].filter((id) => this.remaining.has(id)))]
  }
  stop() {
    this.stopped = true
  }
  private async scan(size: number) {
    const ids: number[] = []
    while (ids.length < size && this.remaining.size) {
      const id = this.priority.shift() ?? this.remaining.values().next().value!
      if (this.remaining.delete(id)) ids.push(id)
    }
    const versions = ids.map((i) => this.version.get(i))
    try {
      const batch = await invoke<Summary[]>('inspect', { album: this.album.id, ids })
      if (this.stopped) return
      for (const [index, item] of batch.entries()) {
        if (this.version.get(item.id) !== versions[index]) continue
        this.receive(item)
      }
      this.emit()
    } catch (e) {
      if (!this.stopped) this.announce(errorText(e))
      return
    }
  }
  private apply(job: Edit) {
    const p = this.album.entries[job.id]
    this.album.entries[job.id] = { ...p, ...job.changes, rating: job.rating ?? p.rating }
  }
  private receive(item: ReadSummary) {
    const p = this.album.entries[item.id]
    // Migrate v0.2 display preferences only. Retries always require the full revision.
    const legacy = this.cleared.get(p.name)
    if (legacy?.length === 64 && item.revision?.startsWith(legacy + '.')) {
      this.cleared.set(p.name, item.revision)
      persist(this.clearedKey, Object.fromEntries(this.cleared))
    }
    const side = item.sidecarValues
    if (side) this.paired.set(item.id, item)
    else this.paired.delete(item.id)
    let display = item
    if (side && this.mode === 'sidecar') {
      display = {
        ...item,
        source: 'sidecar',
        rating: side.rating ?? item.originalRating ?? item.rating,
        label: side.label ?? item.label,
        title: side.title ?? item.title,
        description: side.description ?? item.description,
        transform: side.transform ?? item.transform,
      }
    } else if (item.originalRating === 0 && this.cleared.get(p.name) === item.revision) {
      display = { ...item, rating: 0, source: 'none' }
    }
    this.album.entries[item.id] = { ...p, ...display }
    for (const job of this.edits) if (job.id === item.id) this.apply(job)
  }
  // Camera files commonly start at zero; keep showing an existing external
  // rating until the user explicitly clears it. Pin that choice only to this
  // exact pair of versions, without stamping the original or its sidecar.
  private rememberClear(job: Edit, result: ReadSummary, name: string) {
    const cleared = job.undo
      ? job.undo.wasCleared
      : job.mode === 'original' && job.rating !== null
        ? job.rating === 0
        : job.wasCleared
    if (cleared && result.originalRating === 0 && result.sidecarValues?.rating) {
      this.cleared.set(name, result.revision)
    } else if (!this.cleared.delete(name)) return
    if (this.cleared.size) persist(this.clearedKey, Object.fromEntries(this.cleared))
    else localStorage.removeItem('fhv.' + this.clearedKey)
  }
  private ready(ids: number[]) {
    if (!ids.length || this.stopped) return false
    if (ids.some((i) => !this.album.entries[i].image)) {
      this.announce(t('选择中包含非图像文件，请先按格式筛选照片'))
      return false
    }
    const unread = ids.filter((i) => !this.album.entries[i].revision)
    if (!unread.length) return true
    this.prioritize(unread)
    this.announce(t('所选照片还有 {n} 张元数据未读完或无法读取，本次未写入', { n: unread.length }))
    return false
  }
  private job(id: number, rating: number | null, undo?: Edit, changes?: Changes): Edit {
    const {
      rating: previous = 0,
      label = '',
      transform = 0,
      title = '',
      description = '',
    } = this.album.entries[id]
    return {
      id,
      mode: undo?.mode ?? this.mode,
      rating,
      undo,
      changes,
      sequence: ++this.sequence,
      before: {
        rating: previous,
        label: label ?? '',
        title: title ?? '',
        description: description ?? '',
        transform,
      },
    }
  }
  change(ids: number[], change: Changes | Rotation) {
    if (!this.ready(ids)) return
    const jobs: Edit[] = []
    for (const id of ids) {
      const p: Photo = this.album.entries[id]
      const fields = typeof change === 'string' ? { transform: rotated(p.transform ?? 0, change) } : change
      const changes = Object.fromEntries(
        Object.entries(fields).filter(
          ([key, value]) => value !== (p[key as keyof Changes] ?? (key === 'transform' ? 0 : '')),
        ),
      )
      if (Object.keys(changes).length) jobs.push(this.job(id, null, undefined, changes))
    }
    this.commit(jobs)
  }
  editTags(changes: Map<number, Record<string, string>>) {
    if (!this.ready([...changes.keys()])) return false
    this.commit([...changes].map(([id, tags]) => ({ ...this.job(id, null), tags })))
    return true
  }
  private commit(jobs: Edit[]) {
    if (!jobs.length) return
    this.undoStack.push(jobs)
    if (this.undoStack.length > 40) this.undoStack.shift()
    this.enqueue(jobs)
  }
  rate(ids: number[], rating: number) {
    if (!this.ready(ids)) return false
    ids = ids.filter((id) => this.album.entries[id].rating !== rating)
    if (!ids.length) return true
    const last = this.undoStack.at(-1)
    // Rapid corrections made before the first write form a single undo step.
    if (
      last?.length === 1 &&
      last[0].rating !== null &&
      ids.length === 1 &&
      last[0].id === ids[0] &&
      this.edits.at(-1) === last[0]
    ) {
      if (last[0].before.rating === rating) {
        this.undoStack.pop()
        this.edits.pop()
      } else last[0].rating = rating
      this.album.entries[ids[0]] = { ...this.album.entries[ids[0]], rating }
      this.remember()
      this.emit()
      return true
    }
    this.commit(ids.map((id) => this.job(id, rating)))
    return true
  }
  undo() {
    const previous = this.undoStack.pop()
    if (!previous) return
    const queued = new Set(this.edits)
    const cancel = new Set(previous)
    this.edits = this.edits.filter((j) => !cancel.has(j))
    const restore: Edit[] = []
    for (const item of previous) {
      if (item.failed) continue
      if (!queued.has(item)) {
        // The native side stores separate original and sidecar values for this edit.
        const { rating, ...changes } = item.before
        restore.push(this.job(item.id, rating, item, changes))
      } else {
        this.album.entries[item.id] = { ...this.album.entries[item.id], ...item.before }
      }
    }
    this.enqueue(restore)
  }
  importSelected(ids: number[]) {
    if (this.mode !== 'original' || !this.ready(ids)) return
    const list = ids.filter((i) => canImport(this.album.entries[i]))
    if (!list.length) {
      this.announce(t('没有可导入旁车的 HEIF 或 JPEG 照片'))
      return
    }
    this.undoStack = []
    this.enqueue(list.map((id) => this.job(id, null)))
  }
  retry() {
    if (this.pending) return
    const jobs: Edit[] = []
    for (const f of this.failures) {
      const id = this.album.entries.findIndex((p) => p.name === f.name)
      if (
        id < 0 ||
        f.advanced ||
        f.undo ||
        f.mode !== this.mode ||
        !f.revision ||
        this.album.entries[id].revision !== f.revision
      )
        continue
      jobs.push(this.job(id, f.rating, undefined, f.changes))
    }
    if (!jobs.length) {
      this.announce(t('文件缺失、待读或版本已变，无法重试。请核对后重新选择并操作'))
      return
    }
    this.undoStack = []
    this.enqueue(jobs)
  }
  dismissFailures() {
    this.failures = []
    this.remember()
    this.emit()
  }
  private enqueue(jobs: Edit[]) {
    const names = new Set(jobs.map((j) => this.album.entries[j.id].name))
    this.failures = this.failures.filter((f) => !names.has(f.name))
    for (const job of jobs) {
      this.edits.push(job)
      this.apply(job)
    }
    this.remember()
    this.emit()
    if (!this.active && this.pending) {
      this.active = true
      setTimeout(() => this.drain(), 140)
    } else if (this.writing.size) this.drain()
  }
  private drain() {
    // Both name.xmp and name.ext.xmp may belong to a photo. Only run
    // disjoint pairs together, including during undo or a failed write's rescan.
    const keys = (job: Edit) => {
      const name = this.album.entries[job.id].name.toLowerCase()
      return [name, name.replace(/\.[^.]*$/, '')]
    }
    const busy = new Set([...this.writing].flatMap(keys))
    const limit = this.album.medium === 'fixed' ? 4 : 2
    while (this.edits.length && this.writing.size < limit) {
      const index = this.edits.findIndex((job) => keys(job).every((key) => !busy.has(key)))
      if (index < 0) break
      const [job] = this.edits.splice(index, 1)
      this.writing.add(job)
      for (const key of keys(job)) busy.add(key)
      if (job.tags) this.usedTool = true
      void this.save(job)
    }
    if (this.pending) return
    if (this.usedTool) {
      this.usedTool = false
      void invoke('release_metadata_workers').catch(() => {})
    }
    this.active = false
    const count = this.verified
    this.completed = this.verified = 0
    for (const done of this.settled.splice(0)) done()
    this.announce(
      this.failures.length
        ? t('部分写入未完成，点击底部提示查看')
        : count > 1
          ? t('已核验 {n} 张照片', { n: count })
          : count
            ? t('元数据已核验')
            : t('已取消写入'),
    )
  }
  private async save(job: Edit) {
    const { id, rating } = job
    const { name, revision } = this.album.entries[id]
    try {
      if (!revision) throw new Error(t('文件版本未知，已取消保存'))
      job.wasCleared = this.cleared.get(name) === revision
      const result = await invoke<ReadSummary>('save_metadata', {
        album: this.album.id,
        id,
        edit: {
          mode: job.mode,
          revision,
          rating,
          changes: job.undo ? undefined : job.changes,
          tags: job.tags,
          sequence: job.sequence,
          undo: job.undo?.sequence ?? null,
        },
      })
      this.version.set(id, (this.version.get(id) ?? 0) + 1)
      this.rememberClear(job, result, name)
      this.receive(result)
      this.failures = this.failures.filter((f) => f.name !== name)
      this.verified++
    } catch (e) {
      job.failed = true
      this.edits = this.edits.filter((j) => j.undo !== job)
      this.failures = this.failures.filter((f) => f.name !== name)
      this.failures.push({
        name,
        mode: job.mode,
        rating,
        changes: job.changes,
        revision,
        advanced: !!job.tags,
        undo: !!job.undo,
        reason: String(e),
      })
      try {
        const [actual] = await invoke<Summary[]>('inspect', { album: this.album.id, ids: [id] })
        this.receive(actual)
      } catch {
        /* leave it in the unresolved queue */
      }
    }
    this.writing.delete(job)
    this.completed++
    this.remember()
    this.emit()
    this.drain()
  }
}
