import { t, caption, initializeLanguage, numberText, useLanguage, errorText } from './i18n'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open } from '@tauri-apps/plugin-dialog'
import {
  Aperture,
  FolderOpen,
  ChevronDown,
  PanelLeft,
  PanelRight,
  Settings2,
  Minus,
  Copy,
  Square,
  X,
  Grid2X2,
  Monitor,
  Check,
  Image as ImageIcon,
  AlertTriangle,
  LoaderCircle,
  MousePointer2,
  Keyboard,
  FileOutput,
} from 'lucide-react'
import {
  all,
  labels,
  pathKey,
  tally,
  canImport,
  ratingKey,
  selection,
  gridSelection,
  defaultLoupeTone,
  loupeTonePreference,
  visibleIndices,
  type PhotoSelection,
  type Row,
  type Album,
  type Editor,
  type Theme,
  type Quality,
  type Filter,
} from './model'
import { Grid, Loupe } from './Viewer'
import { gridHeightRange, type WheelMode } from './zoom'
import { AssistStatus, type Applied } from './Picture'
import { gpsText, type Coordinates } from './metadataFields'
import { pluginSettings, pluginEnabled, togglePlugin, type PluginSettings } from './plugins'
import { textScalePreference, textScaleShortcut, uiScalePreference } from './textScale'
import { canonOptions, canonSettings, defaultCanon } from './canon'
import { Settings, Failures, type SettingsTab } from './Panels'
import { UpdateNotice, useUpdates } from './Updates'
import { Folders } from './Folders'
import { Inspector } from './Inspector'
import { Converter, type Selection } from './Converter'
import { Menus, type Popup } from './Menus'
import { ConfirmConversion, type Conversion, type RunPlugin } from './runPlugins'
import { useFileActions } from './FileActions'
import { TagDialog } from './TagDialog'
import { Session, read, persist, usePreference, type WriteMode } from './session'
import { clearFrames, setFrameBudget } from './pixels'
import { limits, queue, type Limits } from './loading'
import './index.css'

const app = getCurrentWindow()

function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    const sync = () => void app.isMaximized().then(setMaximized)
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [])
  return (
    <div className="system-buttons">
      <button title={t('最小化')} onClick={() => app.minimize()}>
        <Minus />
      </button>
      <button title={maximized ? t('还原') : t('最大化')} onClick={() => app.toggleMaximize()}>
        {maximized ? <Copy /> : <Square />}
      </button>
      <button title={t('关闭')} onClick={() => app.close()}>
        <X />
      </button>
    </div>
  )
}

type Startup = {
  canon?: number | null
  plugins: string[]
  errors: string[]
  path?: string
  acr?: string
  skipAutoUpdate: boolean
  storeManaged: boolean
}
const empty: Startup = { plugins: [], errors: [], skipAutoUpdate: true, storeManaged: false }
const qualities: Record<Quality, string> = {
  auto: '自动',
  '320': '320 px',
  '800': '800 px',
  '1620': '1620 px',
  fit: '适屏高清',
  original: '原尺寸',
}
const noSelection: PhotoSelection = { picked: [], focus: -1, anchor: -1 }
const one = (n: number) => (n < 0 ? noSelection : { picked: [n], focus: n, anchor: n })
function App() {
  useLanguage()
  const [theme, setTheme] = usePreference<Theme>('theme', 'system')
  const [storedTone, setTone] = usePreference<string>('loupe-tone', defaultLoupeTone.id)
  const tone = loupeTonePreference(storedTone)
  const [storedScale, setTextScale] = usePreference('text-scale', 100)
  const textScale = textScalePreference(storedScale)
  const [storedUI, setUIScale] = usePreference('ui-scale', 100)
  const uiScale = uiScalePreference(storedUI)
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--text-scale', String(textScale / 100))
  }, [textScale])
  useLayoutEffect(() => {
    // WebView zoom keeps pointer coordinates, media queries and devicePixelRatio
    // in sync. The photo viewer uses that pixel ratio for 1:1 crops.
    let active = true
    void getCurrentWebview()
      .setZoom(uiScale / 100)
      .catch((error) => {
        if (active && uiScale !== 100) {
          setUIScale(100)
          announce(errorText(error))
        }
      })
    return () => {
      active = false
    }
  }, [uiScale])
  const [wheelPreference, setWheel] = usePreference<WheelMode | null>('loupe-wheel', null)
  const wheel = wheelPreference === 'page' || wheelPreference === 'zoom' ? wheelPreference : null
  const [quality, setQuality] = usePreference<Quality>('quality', 'auto')
  const [height, setHeight] = usePreference('row-height', 234)
  const [storedPlugins, setPlugins] = usePreference<boolean | PluginSettings>('plugins', true)
  const plugins = useMemo(() => pluginSettings(storedPlugins), [storedPlugins])
  const [left, showLeft] = usePreference('left', true)
  const [right, showRight] = usePreference('right', true)
  const [advance, setAdvance] = usePreference('advance', false)
  const [names, setNames] = usePreference('names', false)
  const [writeMode, setWriteMode] = usePreference<WriteMode>('write-mode', 'original')
  const [loading, setLoading] = useState(() => limits(read('loading', null)))
  const [cachePath, setCachePath] = useState('')
  const loadOptions = useRef(loading)
  const [saved, setSaved] = usePreference<string[]>('favorites', [])
  const [lastPath, setLastPath] = usePreference('last-path', read<string[]>('recent', [])[0] ?? '')
  const [editors, setEditors] = usePreference<Editor[] | null>('editors', null)
  const [boot, setBoot] = useState<Startup>(empty)
  const [screen, setDisplay] = useState({ hdr: false, white: 80 })
  const [storedCanon, setCanon] = usePreference('canon', defaultCanon)
  const canon = useMemo(() => canonSettings(storedCanon), [storedCanon])
  const [applied, report] = useState<Applied>()
  const canonId = boot.canon && pluginEnabled(plugins, boot.plugins[boot.canon - 1]) ? boot.canon : undefined
  const display = useMemo(
    () => ({ ...screen, report, assist: canonOptions(canon, screen.hdr, canonId) }),
    [screen, canon, canonId],
  )
  const [album, setAlbum] = useState<Album | null>(null)
  const [busy, setBusy] = useState(false)
  const [settings, showSettings] = useState<SettingsTab | null>(null)
  const [errors, showErrors] = useState(false)
  const [popup, setPopup] = useState<Popup | null>(null)
  const [filter, setFilter] = useState<Filter>(all)
  const [chosen, setChosen] = useState(noSelection)
  const gridRows = useRef<Row[]>(null)
  const [loupe, setLoupe] = useState(false)
  const [goTo, scrollToFocus] = useState(0)
  const [tagEdit, setTagEdit] = useState<{ gps: boolean; ids: number[] }>()
  const [exportSource, setExportSource] = useState<Selection>()
  const [conversion, confirmConversion] = useState<Conversion | null>(null)
  const [launches, setLaunches] = useState(0)
  const [notice, setNotice] = useState('')
  const ref = useRef<Session | null>(null),
    serial = useRef(0),
    timer = useRef(0)
  const external = editors ?? (boot.acr ? [{ name: 'HIFtoACR', path: boot.acr }] : [])
  const photos = album?.entries
  const order = useMemo(() => (photos ? visibleIndices(photos, filter) : []), [photos, filter])
  const stats = useMemo(() => tally(photos ?? []), [photos])
  const { unread } = stats
  const focus = chosen.focus,
    selected = chosen.picked
  const photo = photos?.[focus],
    session = ref.current
  const pending = session?.pending ?? 0
  const failed = session?.failures.length ?? 0
  const editable = !!selected.length && selected.every((id) => photos?.[id]?.image) && !busy
  const canEmbed =
    writeMode === 'original' && editable && selected.some((id) => canImport(photos![id])) && !pending
  const files = useFileActions({
    album,
    session,
    ids: selected,
    busy,
    announce,
    choose: (id) => setChosen(one(id)),
    refresh: async (file) => {
      if (album) await navigate(file ?? album.root, plugins, true)
    },
  })
  const convertLocked = busy || !!pending || files.working || !!launches
  function convert(dir?: string) {
    if (convertLocked || files.locked.current || (!dir && !album)) return
    setExportSource({
      album: album?.id,
      ids: dir ? [] : selected,
      dir,
      enabled: !!canonId,
      root: dir ?? album!.root,
    })
  }
  const updates = useUpdates(boot, () => {
    if (ref.current?.failures.length) return t('请先处理待确认的元数据写入')
    if (busy || launches || files.working || files.locked.current || ref.current?.pending)
      return t('请等待文件操作完成后再更新')
    return ''
  })
  function announce(s: string) {
    clearTimeout(timer.current)
    setNotice(s)
    timer.current = window.setTimeout(() => setNotice(''), 4200)
  }
  function closeMenu() {
    setPopup(null)
  }
  async function configure(options: Limits) {
    const path = await invoke<string>('configure_cache', { settings: options })
    setCachePath(path)
    loadOptions.current = options
    setFrameBudget(options.memory)
    queue.configure(options, ref.current?.album.medium ?? 'fixed')
    ref.current?.setIndexers(options.indexers)
  }
  function view(on: boolean, target = focus) {
    if (on && !order.includes(target)) return
    if (on) setChosen(one(target))
    setLoupe(on)
    void app.setFullscreen(on).catch((e) => announce(errorText(e)))
    if (!on) scrollToFocus((x) => x + 1)
  }
  async function navigate(path: string, plugin = plugins, refresh = false) {
    if (files.locked.current && !refresh) return
    if (ref.current?.pending) {
      announce(t('正在写入，请稍后再切换目录'))
      return
    }
    const ticket = ++serial.current
    setBusy(true)
    closeMenu()
    try {
      const next = await invoke<Album>('open_album', {
        path,
        plugins: plugin.defaultEnabled,
        pluginExceptions: plugin.exceptions,
      })
      if (ticket !== serial.current) return
      if (plugin !== plugins) setPlugins(plugin)
      ref.current?.stop()
      queue.configure(loadOptions.current, next.medium)
      const s = new Session(next, setAlbum, announce, writeMode)
      ref.current = s
      setAlbum(next)
      const keep = refresh && album && pathKey(album.root) === pathKey(next.root)
      if (!keep) setFilter(all)
      const last = keep && path === album?.root ? next.entries.findIndex((v) => v.name === photo?.name) : -1
      setChosen(
        one(
          next.entries.length
            ? last >= 0
              ? last
              : keep && path === album?.root
                ? Math.min(Math.max(focus, 0), next.entries.length - 1)
                : next.focus
            : -1,
        ),
      )
      setLastPath(next.root)
      if (loupe) view(false)
      scrollToFocus((x) => x + 1)
      s.start(loadOptions.current.indexers)
    } catch (e) {
      if (ticket === serial.current) announce(errorText(e))
    } finally {
      if (ticket === serial.current) setBusy(false)
    }
  }
  async function pick() {
    closeMenu()
    const dir = await open({ directory: true, title: t('打开照片文件夹') })
    if (dir) void navigate(dir)
  }
  function toggleSaved(path: string) {
    setSaved((prev) =>
      prev.some((p) => pathKey(p) === pathKey(path))
        ? prev.filter((p) => pathKey(p) !== pathKey(path))
        : [path, ...prev],
    )
  }
  function changeFilter(f: Filter) {
    const next = visibleIndices(photos ?? [], f)
    setFilter(f)
    setChosen(one(next.includes(focus) ? focus : (next[0] ?? -1)))
    scrollToFocus((x) => x + 1)
  }
  function step(dir: number) {
    const pos = order.indexOf(focus)
    const id = order[Math.min(order.length - 1, Math.max(0, pos + dir))]
    if (id === undefined) return
    setChosen(one(id))
    scrollToFocus((x) => x + 1)
  }
  function choose(id: number, e: MouseEvent) {
    if (files.ignoreClick.current || files.locked.current) return
    closeMenu()
    setChosen(selection(order, selected, chosen.anchor, id, e.shiftKey, e.ctrlKey || e.metaKey))
  }
  function rate(n: number) {
    if (!session || !selected.length || busy || files.locked.current) return
    if (session.rate(selected, n) && advance && selected.length === 1 && n > 0) step(1)
  }
  function importNow() {
    if (pending || busy || files.locked.current) {
      announce(t('正在处理照片，请稍后再试'))
      return
    }
    session?.importSelected(selected)
  }
  async function launch(editor: Editor | RunPlugin = external[0], convertHif = false) {
    if (!editor) {
      showSettings('editors')
      announce(t('请先添加外部程序'))
      return
    }
    if (!album || !selected.length || files.locked.current) return
    const selection = { album: album.id, ids: selected }
    const plugin = 'id' in editor ? editor : undefined
    if (plugin?.id === 'cameraRaw' && !convertHif) {
      const count = selected.filter((id) => /\.hif$/i.test(album.entries[id].name)).length
      if (count) {
        confirmConversion({ count, proceed: () => void launch(plugin, true) })
        return
      }
    }
    setLaunches((n) => n + 1)
    try {
      if (plugin?.id === 'explorer') {
        await plugin.run(selection, false)
        return
      }
      if (session?.pending) announce(t('正在保存元数据，完成后继续打开'))
      await session?.whenSaved()
      if (session?.failures.some((f) => selected.some((id) => photos?.[id].name === f.name))) {
        announce(t('请先解决所选照片的写入错误'))
        return
      }
      if ('path' in editor) {
        await invoke('external', { ...selection, exe: editor.path })
        announce(t('已将 {n} 个文件交给 {app}', { n: selected.length, app: editor.name }))
      } else {
        announce(convertHif ? t('正在准备 JXL 工作副本…') : t('正在连接 Photoshop…'))
        const finished = await editor.run(selection, convertHif)
        announce(
          finished === false
            ? t('已取消，停止打开后续文件')
            : t('已将 {n} 个文件交给 {app}', { n: selected.length, app: 'Photoshop' }),
        )
      }
    } catch (e) {
      announce(errorText(e))
    } finally {
      setLaunches((n) => n - 1)
    }
  }
  async function maps(gps: Coordinates, e: MouseEvent) {
    const r = e.currentTarget.getBoundingClientRect()
    setPopup({ kind: 'maps', gps, x: r.left, y: r.bottom + 4 })
    try {
      await navigator.clipboard.writeText(gpsText(gps))
      announce(t('已复制坐标'))
    } catch {
      announce(t('复制坐标失败'))
    }
  }
  function menu(kind: Exclude<Popup['kind'], 'maps'>, x: number, y: number) {
    setPopup({ kind, x, y })
  }
  function menuAt(kind: Exclude<Popup['kind'], 'maps'>, e: MouseEvent) {
    const r = e.currentTarget.getBoundingClientRect()
    if (popup?.kind === kind) closeMenu()
    else menu(kind, r.left, r.bottom + 5)
  }
  function context(id: number, e: MouseEvent) {
    e.preventDefault()
    if (files.locked.current || busy) return
    if (!selected.includes(id)) setChosen(one(id))
    else if (id !== focus) setChosen({ ...chosen, focus: id, column: undefined })
    menu('actions', e.clientX, e.clientY)
  }
  const previous = useRef<number[]>([])
  useEffect(() => {
    if (!order.includes(focus)) {
      const pos = Math.max(0, previous.current.indexOf(focus))
      if (order.length) setChosen(one(order[Math.min(order.length - 1, pos)]))
      else if (focus !== -1) {
        setChosen(noSelection)
        if (loupe) view(false)
      }
    } else if (selected.length && order.length !== (photos?.length ?? 0)) {
      const visible = new Set(order)
      if (selected.some((id) => !visible.has(id)))
        setChosen((prev) => ({ ...prev, picked: prev.picked.filter((id) => visible.has(id)) }))
    }
    previous.current = order
  }, [order])
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)')
    const update = () => {
      document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme
    }
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [theme])
  useEffect(() => {
    setFrameBudget(loading.memory)
    configure(loading)
      .catch((error) => announce(t('缓存目录不可用') + ' · ' + errorText(error)))
      .then(() => invoke<Startup>('startup'))
      .then((data) => {
        setBoot(data)
        const path = data.path || lastPath
        if (path && serial.current === 0) void navigate(path)
      })
      .catch((e) => announce(errorText(e)))
    async function refresh() {
      const [hdr, white] = await invoke<[boolean, number]>('display_info')
      setDisplay((prev) => (prev.hdr === hdr && prev.white === white ? prev : { hdr, white }))
    }
    void refresh()
    const interval = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 2500)
    const moved = app.onMoved(() => void refresh())
    const closing = app.onCloseRequested((e) => {
      if (updates.locked()) {
        e.preventDefault()
        return
      }
      if (ref.current?.pending || files.locked.current) {
        e.preventDefault()
        announce(t('正在处理文件，完成后即可关闭'))
      }
    })
    return () => {
      clearInterval(interval)
      void moved.then((f) => f())
      void closing.then((f) => f())
    }
  }, [])
  const onDrop = useRef<(paths: string[], x: number, y: number) => void>(() => {})
  onDrop.current = (paths, x, y) => {
    if (updates.locked()) return
    if (document.querySelector('dialog[open]')) return
    if (files.handleDrop(paths, x / devicePixelRatio, y / devicePixelRatio)) return
    if (paths[0]) void navigate(paths[0])
  }
  useEffect(() => {
    const drop = app.onDragDropEvent((e) => {
      if (e.payload.type === 'drop')
        onDrop.current(e.payload.paths, e.payload.position.x, e.payload.position.y)
    })
    return () => {
      void drop.then((f) => f())
    }
  }, [])
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      const scale = textScaleShortcut(e, textScale)
      if (scale !== undefined) {
        e.preventDefault()
        if (popup) closeMenu()
        setTextScale(scale)
        return
      }
      if (document.querySelector('dialog[open]')) return
      if (e.code === 'Escape') {
        if (popup) closeMenu()
        else if (loupe) view(false)
        return
      }
      if (
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        settings !== null ||
        files.working ||
        errors ||
        popup ||
        e.altKey
      )
        return
      if (e.ctrlKey && e.code === 'KeyO') {
        e.preventDefault()
        void pick()
        return
      }
      if (e.ctrlKey && e.code === 'Comma') {
        e.preventDefault()
        showSettings('general')
        return
      }
      if (!album || busy) return
      if (e.ctrlKey && ['KeyC', 'KeyX', 'KeyV'].includes(e.code)) {
        if (e.code === 'KeyC' && window.getSelection()?.toString()) return
        e.preventDefault()
        if (!e.repeat) {
          if (e.code === 'KeyV') void files.paste()
          else files.clipboard(e.code === 'KeyX')
        }
        return
      }
      if (e.ctrlKey && e.code === 'KeyZ') {
        e.preventDefault()
        session?.undo()
        return
      }
      if (e.ctrlKey && e.code === 'KeyA' && !loupe) {
        e.preventDefault()
        setChosen({ ...chosen, picked: order })
        return
      }
      if (
        !loupe &&
        !e.metaKey &&
        (!e.ctrlKey || e.shiftKey) &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.code)
      ) {
        e.preventDefault()
        const rows = gridRows.current ?? []
        setChosen((prev) => gridSelection(order, rows, prev, e.code, e.shiftKey, e.ctrlKey))
        scrollToFocus((x) => x + 1)
        return
      }
      if (e.ctrlKey || e.metaKey) return
      const rating = ratingKey(e.code)
      if (rating !== null) {
        e.preventDefault()
        if (!e.repeat) rate(rating)
        return
      }
      if (/^Digit[6-9]$/.test(e.code)) {
        if (!e.repeat) session?.change(selected, { label: Object.keys(labels)[+e.code.at(-1)! - 6] })
        e.preventDefault()
        return
      }
      switch (e.code) {
        case 'F2':
          if (selected.length === 1 && !e.repeat) files.ask({ kind: 'rename' })
          break
        case 'Delete':
          if (selected.length && !e.repeat) files.ask({ kind: 'delete' })
          break
        case 'ContextMenu':
          if (selected.length) menu('actions', innerWidth / 2, innerHeight / 3)
          break
        case 'Space':
        case 'Enter':
          if (!e.repeat) view(!loupe)
          break
        case 'ArrowRight':
        case 'ArrowDown':
          step(1)
          break
        case 'ArrowLeft':
        case 'ArrowUp':
          step(-1)
          break
        case 'KeyR':
          if (!e.repeat) void launch()
          break
        case 'Home':
          step(-order.length)
          break
        case 'End':
          step(order.length)
          break
        case 'F5':
          if (!e.repeat) void navigate(album.root, plugins, true)
          break
        case 'Tab':
          if (!loupe) {
            const on = !left && !right
            showLeft(on)
            showRight(on)
          }
          break
        default:
          return
      }
      e.preventDefault()
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  })
  const active =
    applied && applied.album === album?.id && applied.id === focus && display.assist ? applied : undefined
  const recognized = !!(
    photo?.pq &&
    photo.image &&
    !photo.raw &&
    ((boot.canon && photo.backend === boot.plugins[boot.canon - 1]) ||
      (/^canon\b/i.test(photo.details?.camera ?? '') && /\.(hif|heif|heic)$/i.test(photo.name)))
  )
  const controls = { album: album!, order, focus, quality, display, loading }
  return (
    <main
      className="app"
      data-view={loupe ? 'loupe' : 'grid'}
      data-pending={pending}
      data-album={album?.id}
      data-unread={unread}
      data-root={album?.root}
      onPointerDown={(e) => {
        if (popup && !(e.target as HTMLElement).closest('.popup,.menu-trigger')) closeMenu()
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <header className="titlebar" data-tauri-drag-region>
        <button className="brand menu-trigger" onClick={(e) => menuAt('app', e)} title={t('主菜单')}>
          <span className="logo">
            <Aperture size={18} />
          </span>
          <b>FASTHEIF</b>
          <ChevronDown size={14} />
        </button>
        <button
          className={'icon side' + (left ? ' active' : '')}
          title={t('文件夹面板')}
          onClick={() => showLeft(!left)}
        >
          <PanelLeft />
        </button>
        <div className="drag" data-tauri-drag-region />
        <button
          className="icon"
          data-action="converter"
          title={t('格式转换')}
          disabled={
            !album || convertLocked || (selected.length > 0 && !selected.some((i) => photos?.[i]?.image))
          }
          onClick={() => convert(selected.length ? undefined : album?.root)}
        >
          <FileOutput />
        </button>
        <UpdateNotice updates={updates} show={() => showSettings('about')} />
        <button
          className="icon"
          title={t('设置')}
          data-action="settings"
          onClick={() => showSettings('general')}
        >
          <Settings2 />
        </button>
        <button
          className={'icon side' + (right ? ' active' : '')}
          title={t('信息面板')}
          onClick={() => showRight(!right)}
        >
          <PanelRight />
        </button>
        <i className="divider" />
        <WindowControls />
      </header>
      <div className="workspace">
        {left && (
          <Folders
            album={album}
            focus={focus}
            photo={photo}
            details={photo?.details}
            maps={maps}
            saved={saved}
            navigate={navigate}
            refresh={files.refreshTree}
            menu={(dir, e) => {
              e.preventDefault()
              if (!files.working && !busy) setPopup({ kind: 'folder', x: e.clientX, y: e.clientY, dir })
            }}
          />
        )}
        <section
          className="center"
          onContextMenu={(e) => {
            if (album && !(e.target as HTMLElement).closest('.tile')) menu('background', e.clientX, e.clientY)
          }}
        >
          {album && session ? (
            <Grid
              {...controls}
              rowsRef={gridRows}
              key={album.id}
              selected={selected}
              height={height}
              setHeight={setHeight}
              session={session}
              showNames={names}
              hidden={loupe}
              choose={choose}
              startDrag={files.startDrag}
              open={(id) => view(true, id)}
              menu={context}
              reset={() => changeFilter(all)}
              goTo={goTo}
            />
          ) : (
            <Welcome pick={pick} />
          )}
        </section>
        {right && album && (
          <Inspector
            album={album}
            displayHdr={display.hdr}
            focus={focus}
            photo={photo}
            count={selected.length}
            editable={editable && !files.working}
            writeMode={writeMode}
            locked={!!pending || busy || files.working}
            setWriteMode={(mode) => {
              if (session?.pending) return
              session?.setWriteMode(mode)
              setWriteMode(mode)
            }}
            rate={rate}
            label={(label) => session?.change(selected, { label })}
            stats={stats}
            filter={filter}
            change={changeFilter}
            visible={order.length}
          />
        )}
      </div>
      <footer>
        {busy || files.working ? (
          <span>
            <LoaderCircle className="spinning" />
            {busy ? t('正在打开…') : t('正在处理文件…')}
          </span>
        ) : album ? (
          <>
            <span>
              <MousePointer2 />
              {t(editable ? '{n} 张已选' : '{n} 项已选', { n: selected.length })}
            </span>
            <span className="truncate status-name">{photo?.name}</span>
            <span title={album.root}>{t('{n} 项', { n: numberText(order.length) })}</span>
            {!!unread && <span className="dim">{t('{n} 待读', { n: unread })}</span>}
          </>
        ) : (
          <span>{t('就绪')}</span>
        )}
        <span className="spacer" />
        {!!pending && (
          <span data-action="writing">
            <LoaderCircle className="spinning" />
            {t('写入中 {n}', { n: pending })}
          </span>
        )}
        {!!failed && (
          <button className="warning" data-action="failures" onClick={() => showErrors(true)}>
            <AlertTriangle />
            {t('{n} 项待确认', { n: failed })}
          </button>
        )}
        <label className="size" title={t('网格行高（在网格中使用 Ctrl + 滚轮）')}>
          <Grid2X2 />
          <input
            type="range"
            aria-label={t('网格大小')}
            min={gridHeightRange.min}
            max={gridHeightRange.max}
            value={height}
            onChange={(e) => setHeight(+e.target.value)}
            onPointerUp={(e) => e.currentTarget.blur()}
          />
          <span>{height}</span>
        </label>
        <i className="divider" />
        <label className="quality" title={t('网格最高 1620 px，适屏高清和原尺寸在单图中生效')}>
          <ImageIcon />
          {t('预览')}
          <select
            aria-label={t('预览分辨率')}
            value={quality}
            onChange={(e) => {
              setQuality(e.target.value as Quality)
              e.target.blur()
            }}
          >
            {(['auto', '320', '800', '1620', 'fit', 'original'] as Quality[]).map((k) => (
              <option key={k} value={k}>
                {caption(qualities[k])}
              </option>
            ))}
          </select>
        </label>
        {!loupe && <AssistStatus active={active} recognized={recognized} />}
        <span className="mode" data-display={display.hdr ? 'hdr' : 'sdr'} title={t('自动跟随当前屏幕')}>
          <Monitor />
          {display.hdr ? 'HDR' : 'SDR'}
        </span>
      </footer>
      {loupe && !!photo && album && (
        <Loupe
          tone={tone}
          active={active}
          recognized={recognized}
          wheel={wheel}
          setWheel={setWheel}
          editable={editable && !files.working}
          label={(label) => session?.change([focus], { label })}
          {...controls}
          change={step}
          photo={photo}
          rate={rate}
          pending={pending}
          failed={failed}
          errors={() => showErrors(true)}
          exit={() => view(false)}
          showMenu={(e) => context(focus, e)}
        />
      )}
      {popup && (
        <Menus
          key={popup.kind + popup.x + ',' + popup.y}
          popup={popup}
          close={closeMenu}
          album={album}
          ids={selected}
          editable={editable && !files.working}
          canEmbed={canEmbed && !files.working}
          saved={saved}
          toggle={toggleSaved}
          files={files}
          editors={external}
          launch={launch}
          settings={showSettings}
          navigate={navigate}
          pick={pick}
          openMap={(provider, gps) => {
            void invoke('open_map', { provider, ...gps }).catch(() => announce(t('无法打开地图')))
          }}
          editTags={(gps) => {
            files.locked.current = true
            setTagEdit({ gps, ids: selected })
          }}
          reload={() => album && navigate(album.root, plugins, true)}
          undo={() => session?.undo()}
          change={(v) => session?.change(selected, v)}
          convert={convert}
          convertLocked={convertLocked}
          importNow={importNow}
        />
      )}
      {tagEdit && session && (
        <TagDialog
          {...tagEdit}
          session={session}
          mode={writeMode}
          close={() => {
            files.locked.current = false
            setTagEdit(undefined)
          }}
        />
      )}
      {exportSource && (
        <Converter
          source={exportSource}
          lock={(value) => {
            files.locked.current = value
          }}
          close={(output) => {
            setExportSource(undefined)
            if (output && album && pathKey(output) === pathKey(album.root))
              void navigate(album.root, plugins, true)
          }}
        />
      )}
      {files.dialog}
      {conversion && <ConfirmConversion request={conversion} close={() => confirmConversion(null)} />}
      {settings !== null && (
        <Settings
          tone={tone}
          setTone={setTone}
          wheel={wheel ?? 'zoom'}
          setWheel={setWheel}
          initialTab={settings}
          loading={loading}
          cachePath={cachePath}
          apply={async (next) => {
            await configure(next)
            persist('loading', next)
            setLoading(next)
            showSettings(null)
          }}
          updates={updates}
          theme={theme}
          setTheme={setTheme}
          textScale={textScale}
          setTextScale={setTextScale}
          uiScale={uiScale}
          setUIScale={setUIScale}
          plugins={boot.plugins}
          canonId={boot.canon}
          canon={canon}
          setCanon={setCanon}
          errors={boot.errors}
          pluginSettings={plugins}
          pluginLocked={!!pending || busy || files.working}
          togglePlugin={(name) => {
            if (pending || busy || files.locked.current) return
            const next = togglePlugin(plugins, name)
            if (album) void navigate(album.root, next, true)
            else setPlugins(next)
          }}
          editors={external}
          setEditors={setEditors}
          close={() => showSettings(null)}
          advance={advance}
          setAdvance={setAdvance}
          showNames={names}
          setNames={setNames}
          clear={async () => {
            clearFrames()
            await invoke('clear_cache')
          }}
        />
      )}
      {errors && session && <Failures session={session} close={() => showErrors(false)} />}
      {notice && (
        <div className="toast" role="status">
          <Check size={16} />
          {notice}
        </div>
      )}
    </main>
  )
}

function Welcome({ pick }: { pick: () => void }) {
  return (
    <div className="welcome centered">
      <div className="welcome-logo">
        <Aperture size={46} strokeWidth={1.55} />
      </div>
      <h1>FastHeifViewer</h1>
      <p>{t('拖入照片或文件夹，开始选片')}</p>
      <button className="button primary" onClick={pick}>
        <FolderOpen />
        {t('打开照片文件夹')}
      </button>
      <div className="keys">
        <Keyboard />
        <kbd>Space</kbd> {t('全屏')} <kbd>1 – 5</kbd> {t('打星')} <kbd>{String.fromCharCode(96)}</kbd>{' '}
        {t('清除')} <kbd>R</kbd> {t('外部编辑')}
      </div>
    </div>
  )
}

void initializeLanguage().then(() => createRoot(document.getElementById('root')!).render(<App />))
