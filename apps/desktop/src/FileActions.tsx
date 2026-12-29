import { t, errorText } from './i18n'
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { Copy, FolderInput, Trash2, ArrowRight, Folder } from 'lucide-react'
import { Dialog, base, join } from './Panels'
import { pathKey, type Album, type Changes } from './model'
import type { Session } from './session'

type Action = 'copy' | 'move'
type Conflict = 'skip' | 'overwrite' | 'rename'
type Report = { completed: number; skipped: number; errors: string[]; paths: string[] }
type Target = { folder: string; action?: Action; paths?: string[]; create?: string }
type Intent =
  | { kind: 'transfer'; target: Target }
  | { kind: 'rename' | 'delete' | 'caption' }
  | { kind: 'folder'; parent: string; action?: Action }
  | { kind: 'report'; errors: string[] }
type Prompt = Intent & { album: Album; ids: number[] }
type Props = {
  album: Album | null
  session: Session | null
  ids: number[]
  busy: boolean
  refresh: (file?: string) => Promise<void>
  announce: (s: string) => void
  choose: (id: number) => void
}
type Drag = { album: Album; ids: number[]; until: number }
export function useFileActions({ album, session, ids, busy, refresh, announce, choose }: Props) {
  const [prompt, setPrompt] = useState<Prompt>()
  const [working, setWorking] = useState(false)
  const locked = useRef(false)
  const dragging = useRef<Drag | undefined>(undefined)
  const ignoreClick = useRef(false)
  const [refreshTree, updateTree] = useState(0)
  function ask(intent: Intent, selection = ids) {
    if (!album || busy || locked.current) return
    setPrompt({ ...intent, album, ids: selection })
  }
  async function run(task: () => Promise<void>, selection = ids) {
    if (locked.current || busy) return
    locked.current = true
    setWorking(true)
    try {
      await session?.whenSaved()
      const names = new Set(selection.map((id) => album?.entries[id].name))
      if (session?.failures.some((f) => names.has(f.name))) throw Error(t('请先处理所选文件的待确认写入'))
      await task()
    } catch (e) {
      announce(errorText(e))
    } finally {
      locked.current = false
      setWorking(false)
    }
  }
  async function revealFolder(path: string) {
    try {
      await invoke('open_folder_in_explorer', { path })
    } catch (e) {
      announce(errorText(e))
    }
  }
  function clipboard(cut: boolean) {
    if (!album || !ids.length) return
    void run(async () => {
      await invoke('copy_files', { album: album.id, ids, cut })
      announce(
        t(cut ? '已剪切 {n} 项，可在文件夹中粘贴' : '已复制 {n} 项，可在文件夹中粘贴', { n: ids.length }),
      )
    })
  }
  async function paste(folder = album?.root) {
    if (!folder) return
    try {
      const { paths, cut } = await invoke<{ paths: string[]; cut: boolean }>('clipboard_files')
      if (!paths.length) throw Error(t('剪贴板中没有文件'))
      ask({ kind: 'transfer', target: { folder, action: cut ? 'move' : 'copy', paths } }, [])
    } catch (e) {
      announce(errorText(e))
    }
  }
  async function destination(action: Action, dir?: string) {
    try {
      const folder =
        dir ?? (await open({ directory: true, title: action === 'copy' ? t('复制到') : t('移动到') }))
      if (folder) ask({ kind: 'transfer', target: { folder, action } })
    } catch (e) {
      announce(errorText(e))
    }
  }
  function submit(p: Prompt, value: { name: string; caption: Changes; action?: Action; conflict: Conflict }) {
    setPrompt(undefined)
    if (p.album.id !== album?.id) return
    const { name, caption, action, conflict } = value
    if (p.kind === 'caption') {
      if (Object.keys(caption).length) session?.change(p.ids, caption)
      return
    }
    if (p.kind === 'folder' && p.action) {
      setPrompt({
        ...p,
        kind: 'transfer',
        target: { folder: join(p.parent, name), action: p.action, create: name },
      })
      return
    }
    void run(async () => {
      const selection = { album: album.id, ids: p.ids }
      if (p.kind === 'folder') {
        await invoke('create_folder', { parent: p.parent, name })
        updateTree((n) => n + 1)
        await refresh()
        announce(t('文件夹已就绪 · {name}', { name }))
        return
      }
      if (p.kind === 'rename') {
        const path = await invoke<string>('rename_file', { album: album.id, id: p.ids[0], name })
        await refresh(path)
        return
      }
      let report: Report
      if (p.kind === 'delete') report = await invoke('recycle_files', selection)
      else if (p.kind === 'transfer' && action) {
        const { folder, paths, create } = p.target
        let destinationPath = folder
        if (create) {
          destinationPath = await invoke<string>('create_folder', { parent: album.root, name: create })
          updateTree((n) => n + 1)
        }
        report = await invoke('transfer_files', {
          ...selection,
          destination: destinationPath,
          action,
          conflict,
          paths,
        })
      } else return
      if (report.completed || report.errors.length) {
        const dest = p.kind === 'transfer' && pathKey(p.target.folder) === pathKey(album.root)
        await refresh(dest ? report.paths[0] : undefined)
      }
      if (report.errors.length) setPrompt({ ...p, kind: 'report', errors: report.errors })
      announce(
        t('已完成 {done} 项 · 跳过 {skip} 项', { done: report.completed, skip: report.skipped }) +
          (report.errors.length ? ' · ' + t('{n} 项异常', { n: report.errors.length }) : ''),
      )
    }, p.ids)
  }

  // Capture the pointer inside the workspace. Only hand off to Windows OLE
  // once the pointer crosses the window edge, while the button is still down.
  const cancelDrag = useRef<() => void>(() => {})
  useEffect(() => () => cancelDrag.current(), [album?.id])
  function startDrag(id: number, e: ReactPointerEvent<HTMLDivElement>) {
    ignoreClick.current = false
    if (e.button !== 0 || !album || busy || locked.current || prompt) return
    cancelDrag.current()
    const from = album
    const x = e.clientX,
      y = e.clientY,
      pointer = e.pointerId,
      tile = e.currentTarget
    const selected = ids.includes(id) ? ids : [id]
    let badge: HTMLDivElement | undefined,
      hovered: HTMLElement | null = null
    tile.setPointerCapture(pointer)
    const abort = new AbortController()
    const opts = { signal: abort.signal }
    function end() {
      abort.abort()
      if (tile.hasPointerCapture(pointer)) tile.releasePointerCapture(pointer)
      badge?.remove()
      hovered?.classList.remove('drop-target')
      cancelDrag.current = () => {}
    }
    cancelDrag.current = end
    function move(ev: PointerEvent) {
      if (ev.pointerId !== pointer) return
      const { clientX: cx, clientY: cy } = ev
      if (!(ev.buttons & 1)) {
        end()
        return
      }
      if (!badge) {
        if (Math.hypot(cx - x, cy - y) < 6) return
        ignoreClick.current = true
        if (!ids.includes(id)) choose(id)
        badge = document.createElement('div')
        badge.className = 'drag-badge'
        badge.textContent =
          selected.length === 1 ? from.entries[id].name : t('{n} 个文件', { n: selected.length })
        document.body.append(badge)
      }
      if (cx <= 3 || cy <= 3 || cx >= innerWidth - 4 || cy >= innerHeight - 4) {
        end()
        if (session?.pending) {
          announce(t('正在保存，请完成后再拖出'))
          return
        }
        if (session?.failures.some((f) => selected.some((i) => from.entries[i].name === f.name))) {
          announce(t('请先处理所选文件的待确认写入'))
          return
        }
        dragging.current = { album: from, ids: selected, until: Infinity }
        void run(async () => {
          try {
            const result = await invoke<string>('drag_files', { album: from.id, ids: selected })
            if (result === 'move') await refresh()
          } finally {
            if (dragging.current) dragging.current.until = performance.now() + 500
          }
        }, selected)
        return
      }
      const hit = document.elementFromPoint(cx, cy)?.closest<HTMLElement>('[data-folder]') ?? null
      if (hit !== hovered) {
        hovered?.classList.remove('drop-target')
        hovered = hit
        hovered?.classList.add('drop-target')
      }
      const panel = hit?.closest('.section-body')
      if (panel) {
        const b = panel.getBoundingClientRect()
        if (cy < b.top + 18 || cy > b.bottom - 18) panel.scrollBy(0, cy < b.top + 18 ? -15 : 15)
      }
      badge.style.left = Math.min(innerWidth - 150, cx + 15) + 'px'
      badge.style.top = Math.min(innerHeight - 42, cy + 15) + 'px'
    }
    function up(ev: PointerEvent) {
      if (ev.pointerId !== pointer) return
      const folder = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-folder]')
        ?.dataset.folder
      end()
      if (badge && folder) ask({ kind: 'transfer', target: { folder } }, selected)
    }
    window.addEventListener('pointermove', move, opts)
    window.addEventListener('pointerup', up, opts)
    window.addEventListener('pointercancel', end, opts)
    tile.addEventListener('lostpointercapture', end, opts)
    window.addEventListener('blur', end, opts)
    window.addEventListener(
      'keydown',
      (key) => {
        if (key.code === 'Escape') end()
      },
      opts,
    )
  }
  function handleDrop(paths: string[], x: number, y: number) {
    const drag = dragging.current
    if (!drag || drag.until < performance.now()) return false
    const incoming = new Set(paths.map(pathKey))
    if (!drag.ids.every((i) => incoming.has(pathKey(join(drag.album.root, drag.album.entries[i].name)))))
      return false
    const folder = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-folder]')?.dataset.folder
    if (folder && drag.album.id === album?.id)
      setPrompt({ album: drag.album, ids: drag.ids, kind: 'transfer', target: { folder } })
    dragging.current = undefined
    return true
  }
  const dialog = prompt && <FileDialog prompt={prompt} submit={submit} close={() => setPrompt(undefined)} />
  return {
    ask,
    revealFolder,
    clipboard,
    paste,
    destination,
    dialog,
    locked,
    working,
    refreshTree,
    startDrag,
    ignoreClick,
    handleDrop,
  }
}

function FileDialog({
  prompt: p,
  submit,
  close,
}: {
  prompt: Prompt
  submit: (p: Prompt, value: { name: string; caption: Changes; action?: Action; conflict: Conflict }) => void
  close: () => void
}) {
  const first = p.album.entries[p.ids[0]]
  const [name, setName] = useState(p.kind === 'rename' ? first.name : '')
  const [caption, setCaption] = useState<Changes>({})
  const [conflict, setConflict] = useState<Conflict>('rename')
  const dest = p.kind === 'transfer' ? p.target : undefined
  const count = dest?.paths?.length ?? p.ids.length
  const title = {
    transfer:
      dest?.action === 'move' ? t('移动到') : dest?.action === 'copy' ? t('复制到') : t('如何处理这些文件？'),
    rename: t('重命名文件'),
    delete: t('移到回收站'),
    caption: t('编辑标题和说明'),
    folder: t('新建子文件夹'),
    report: t('部分文件未完成'),
  }[p.kind]
  const apply = (action?: Action) => submit(p, { name, caption, action, conflict })
  const list = dest?.paths?.map(base) ?? p.ids.map((id) => p.album.entries[id].name)
  return (
    <Dialog title={title} close={close}>
      {p.kind === 'report' ? (
        <div className="report">
          {p.errors.map((s, i) => (
            <p className="warning" key={i}>
              {errorText(s)}
            </p>
          ))}
        </div>
      ) : (
        <form
          className="file-dialog"
          onSubmit={(e) => {
            e.preventDefault()
            if (!dest) apply()
          }}
        >
          {(dest || p.kind === 'delete' || p.kind === 'caption') && (
            <p className="chosen-files">
              {list.slice(0, 3).join(', ')}
              {count > 3 ? ' ' + t('等 {n} 项', { n: count }) : ''}
            </p>
          )}
          {dest && (
            <>
              <div className="destination">
                <ArrowRight />
                <Folder />
                <span>{dest.folder}</span>
              </div>
              <fieldset>
                <legend>{t('遇到同名文件时')}</legend>
                {(['rename', 'skip', 'overwrite'] as Conflict[]).map((v, i) => (
                  <label key={v}>
                    <input
                      type="radio"
                      name="conflict"
                      value={v}
                      checked={conflict === v}
                      onChange={() => setConflict(v)}
                    />
                    {[t('自动重命名'), t('跳过'), t('覆盖')][i]}
                  </label>
                ))}
              </fieldset>
              {conflict === 'overwrite' && <p className="warning">{t('目标中已有的同名文件将被替换。')}</p>}
              <small>{t('从本软件选取的照片会连同明确配对的 XMP 旁车一起处理。')}</small>
            </>
          )}
          {p.kind === 'delete' && (
            <p>
              {t('将选中的 {n} 个文件移入 Windows 回收站。未选中的旁车将保留。无法回收时会停止。', {
                n: count,
              })}
            </p>
          )}
          {(p.kind === 'rename' || p.kind === 'folder') && (
            <label>
              {p.kind === 'folder' ? p.parent : t('文件名（含扩展名）')}
              <input
                type="text"
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                onFocus={(e) =>
                  e.target.setSelectionRange(
                    0,
                    name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length,
                  )
                }
              />
            </label>
          )}
          {p.kind === 'caption' && (
            <>
              <label>
                {t('标题')}
                <input
                  type="text"
                  autoFocus
                  value={caption.title ?? (count === 1 ? (first.title ?? '') : '')}
                  placeholder={count > 1 ? t('未编辑的字段保持不变') : ''}
                  onChange={(e) => setCaption({ ...caption, title: e.target.value })}
                />
              </label>
              <label>
                {t('说明')}
                <textarea
                  rows={4}
                  value={caption.description ?? (count === 1 ? (first.description ?? '') : '')}
                  onChange={(e) => setCaption({ ...caption, description: e.target.value })}
                />
              </label>
              <small>{t('保存为 XMP 元数据，应用于所选的 {n} 张照片。', { n: count })}</small>
            </>
          )}
          <div className="actions">
            <button type="button" className="button" onClick={close}>
              {t('取消')}
            </button>
            {dest ? (
              <>
                {dest.action !== 'move' && (
                  <button
                    type="button"
                    data-transfer="copy"
                    className="button primary"
                    onClick={() => apply('copy')}
                  >
                    <Copy />
                    {t('复制到此处')}
                  </button>
                )}
                {dest.action !== 'copy' && (
                  <button
                    type="button"
                    data-transfer="move"
                    className={'button' + (dest.action ? ' primary' : '')}
                    onClick={() => apply('move')}
                  >
                    <FolderInput />
                    {t('移动到此处')}
                  </button>
                )}
              </>
            ) : (
              <button type="submit" className="button primary">
                {p.kind === 'delete' ? (
                  <>
                    <Trash2 />
                    {t('移到回收站')}
                  </>
                ) : p.kind === 'folder' && p.action ? (
                  t('下一步')
                ) : (
                  t('确定')
                )}
              </button>
            )}
          </div>
        </form>
      )}
    </Dialog>
  )
}
