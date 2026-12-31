import { t, caption } from './i18n'
import { useLayoutEffect, useRef, useState, type ReactNode, type KeyboardEvent } from 'react'
import {
  ChevronRight,
  MapPin,
  FolderOpen,
  FolderHeart,
  FolderPlus,
  FolderInput,
  Copy,
  Scissors,
  ClipboardPaste,
  Trash2,
  TextCursorInput,
  ExternalLink,
  Info,
  RefreshCw,
  Palette,
  RotateCw,
  Settings2,
  Undo2,
  FilePenLine,
  Files,
  FolderX,
  FolderCheck,
  FileOutput,
} from 'lucide-react'
import { pathKey, type Editor, type Album, type Rotation, type Changes } from './model'
import { base, join, type SettingsTab } from './Panels'
import { explorer, runPlugins, type RunPlugin } from './runPlugins'
import type { useFileActions } from './FileActions'
import type { Coordinates } from './metadataFields'

type MenuPosition = {
  x: number
  y: number
  dir?: string
}
export type Popup = MenuPosition &
  ({ kind: 'app' | 'actions' | 'folder' | 'background' } | { kind: 'maps'; gps: Coordinates })
type Item = {
  text: string
  icon?: ReactNode
  key?: string
  action?: string
  exe?: string
  disabled?: boolean
  run?: () => void
  items?: Items
}
type Items = (Item | null)[]
type Props = {
  popup: Popup
  close: () => void
  album: Album | null
  ids: number[]
  editable: boolean
  canEmbed: boolean
  saved: string[]
  toggle: (p: string) => void
  files: ReturnType<typeof useFileActions>
  editors: Editor[]
  launch: (e: Editor | RunPlugin) => void
  settings: (tab: SettingsTab) => void
  navigate: (p: string) => void
  pick: () => void
  openMap: (provider: string, gps: Coordinates) => void
  editTags: (gps: boolean) => void
  reload: () => void
  undo: () => void
  change: (v: Rotation | Changes) => void
  importNow: () => void
  convert: (dir?: string) => void
  convertLocked: boolean
}

function entries(p: Props): Items {
  const { popup, editors, album, ids, saved, files, editable } = p
  if (popup.kind === 'maps') {
    return [
      ['google', t('谷歌地图')],
      ['amap', t('高德地图')],
      ['baidu', t('百度地图')],
      ['osm', 'OpenStreetMap'],
    ].map(([provider, text]) => ({
      text,
      icon: <MapPin />,
      action: 'map-' + provider,
      run: () => p.openMap(provider, popup.gps),
    }))
  }
  const dir = popup.dir ?? album?.root
  const favorite = dir && saved.some((v) => pathKey(v) === pathKey(dir))
  const reveal = {
    text: t('在资源管理器中查看'),
    action: 'reveal',
    icon: explorer.icon,
    disabled: files.working || (popup.kind === 'actions' ? !album || !ids.length : !dir),
    run: () => {
      if (popup.kind === 'actions') p.launch(explorer)
      else if (dir) void files.revealFolder(dir)
    },
  }
  const tools: Items = [
    ...runPlugins.map((plugin) => ({
      text: caption(plugin.name),
      action: plugin.id,
      icon: plugin.icon,
      disabled:
        !album || !ids.length || files.working || !ids.every((id) => plugin.accepts(album.entries[id])),
      run: () => p.launch(plugin),
    })),
    null,
    ...editors.map((e, i) => ({
      text: e.name,
      exe: e.path,
      key: i ? '' : 'R',
      icon: <ExternalLink />,
      run: () => p.launch(e),
      disabled: !ids.length,
    })),
    ...(editors.length ? [null] : []),
    { text: t('设置外部程序…'), icon: <Settings2 />, run: () => p.settings('editors') },
  ]
  const paste = {
    text: t('粘贴'),
    icon: <ClipboardPaste />,
    key: 'Ctrl V',
    disabled: !album,
    run: () => files.paste(dir),
  }
  const reload = { text: t('重新载入'), icon: <RefreshCw />, key: 'F5', run: p.reload, disabled: !album }
  const add = {
    text: favorite ? t('取消收藏') : t('添加到收藏夹'),
    icon: <FolderHeart />,
    run: () => dir && p.toggle(dir),
  }
  const folder = {
    text: t('新建子文件夹…'),
    icon: <FolderPlus />,
    disabled: !album,
    run: () => dir && files.ask({ kind: 'folder', parent: dir }),
  }
  const undo = { text: t('撤销元数据编辑'), icon: <Undo2 />, key: 'Ctrl Z', run: p.undo, disabled: !album }
  const importItem = {
    text: t('导入 XMP 到源文件'),
    icon: <FilePenLine />,
    action: 'import',
    disabled: !p.canEmbed,
    run: p.importNow,
  }
  const selection = {
    text: t('格式转换…'),
    icon: <FileOutput />,
    action: 'convert',
    disabled: p.convertLocked || !ids.some((i) => album?.entries[i]?.image),
    run: () => p.convert(),
  }
  const directory = {
    text: t('转换文件夹中的照片…'),
    icon: <FileOutput />,
    action: 'convert-folder',
    disabled: p.convertLocked || !dir,
    run: () => p.convert(dir),
  }
  switch (popup.kind) {
    case 'app':
      return [
        { text: t('打开文件夹…'), icon: <FolderOpen />, key: 'Ctrl O', run: p.pick },
        reload,
        selection,
        directory,
        null,
        importItem,
        undo,
        null,
        { text: t('外观与设置'), icon: <Palette />, key: 'Ctrl ,', run: () => p.settings('general') },
        { text: t('设置外部程序…'), icon: <Settings2 />, run: () => p.settings('editors') },
        { text: t('关于'), icon: <Info />, action: 'about', run: () => p.settings('about') },
      ]
    case 'folder':
      return [
        { text: t('打开文件夹'), icon: <FolderOpen />, run: () => dir && p.navigate(dir) },
        reveal,
        directory,
        add,
        null,
        folder,
        paste,
      ]
    case 'background':
      return [reveal, directory, add, folder, paste, null, reload]
  }
  function destinations(action: 'copy' | 'move'): Items {
    return [
      { text: t('选择文件夹…'), icon: <FolderOpen />, run: () => files.destination(action) },
      {
        text: t('新建子文件夹…'),
        icon: <FolderPlus />,
        run: () => album && files.ask({ kind: 'folder', parent: album.root, action }),
      },
      ...['_Selected', '_Rejected'].map((name) => ({
        text: name,
        icon: name === '_Selected' ? <FolderCheck /> : <FolderX />,
        disabled: !album || base(album.root).toLowerCase() === name.toLowerCase(),
        run: () =>
          album &&
          files.ask({
            kind: 'transfer',
            target: { folder: join(album.root, name), action, create: name },
          }),
      })),
      ...(saved.length
        ? [
            null,
            { text: t('收藏夹'), disabled: true },
            ...saved.map((d) => ({
              text: d,
              icon: <FolderHeart />,
              run: () => files.destination(action, d),
            })),
          ]
        : []),
    ]
  }
  const rotations: Record<Rotation, string> = {
    ccw: t('逆时针旋转 90°'),
    cw: t('顺时针旋转 90°'),
    half: t('旋转 180°'),
    flipY: t('垂直翻转'),
    flipX: t('水平翻转'),
    reset: t('恢复原方向'),
  }
  return [
    reveal,
    selection,
    {
      text: t('旋转与翻转'),
      icon: <RotateCw />,
      disabled: !editable,
      items: (Object.keys(rotations) as Rotation[]).map((v) => ({
        text: rotations[v],
        action: v,
        run: () => p.change(v),
      })),
    },
    {
      text: t('编辑元数据…'),
      action: 'metadata',
      icon: <FilePenLine />,
      disabled: !editable || p.convertLocked,
      run: () => p.editTags(false),
    },
    {
      text: t('导入 GPS 数据…'),
      action: 'gps',
      icon: <MapPin />,
      disabled: !editable || p.convertLocked,
      run: () => p.editTags(true),
    },
    importItem,
    undo,
    null,
    { text: t('移动到'), icon: <FolderInput />, items: destinations('move') },
    { text: t('复制到'), icon: <Files />, items: destinations('copy') },
    {
      text: t('重命名…'),
      icon: <TextCursorInput />,
      key: 'F2',
      disabled: ids.length !== 1,
      run: () => files.ask({ kind: 'rename' }),
    },
    reload,
    { text: t('运行'), icon: <ExternalLink />, items: tools },
    null,
    { text: t('复制'), key: 'Ctrl C', icon: <Copy />, run: () => files.clipboard(false) },
    { text: t('剪切'), key: 'Ctrl X', icon: <Scissors />, run: () => files.clipboard(true) },
    paste,
    { text: t('移到回收站…'), key: 'Del', icon: <Trash2 />, run: () => files.ask({ kind: 'delete' }) },
  ]
}

export function Menus(p: Props) {
  const root = useRef<HTMLDivElement>(null)
  const child = useRef<HTMLDivElement>(null)
  const timer = useRef(0)
  const [sub, setSub] = useState(-1)
  const items = entries(p)
  const group = items[sub]?.items
  const { x, y, kind, dir } = p.popup
  const title =
    dir ??
    (kind === 'maps'
      ? t('在地图中打开')
      : kind === 'actions'
        ? p.ids.length > 1
          ? t('{n} 个文件', { n: p.ids.length })
          : p.album?.entries[p.ids[0]]?.name
        : undefined)
  const button = (i: number) => root.current?.querySelector<HTMLButtonElement>('[data-row="' + i + '"]')
  useLayoutEffect(() => {
    const el = root.current!
    el.style.left = Math.max(5, Math.min(x, innerWidth - el.offsetWidth - 5)) + 'px'
    el.style.top = Math.max(5, Math.min(y, innerHeight - el.offsetHeight - 5)) + 'px'
    el.focus()
    return () => clearTimeout(timer.current)
  }, [x, y])
  useLayoutEffect(() => {
    const el = child.current,
      b = button(sub)?.getBoundingClientRect()
    if (!el || !b) return
    el.style.left =
      Math.max(4, b.right + el.offsetWidth + 4 > innerWidth ? b.left - el.offsetWidth - 4 : b.right + 4) +
      'px'
    el.style.top = Math.max(4, Math.min(b.top - 4, innerHeight - el.offsetHeight - 5)) + 'px'
  }, [sub])
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      buttons[(i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + buttons.length) % buttons.length]?.focus()
    } else if (e.key === 'ArrowRight' && buttons[i]?.hasAttribute('aria-expanded')) {
      buttons[i].click()
      requestAnimationFrame(() => child.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus())
    } else if (e.key === 'ArrowLeft' && sub >= 0) {
      button(sub)?.focus()
      setSub(-1)
    } else return
    e.preventDefault()
  }
  function rows(list: Items, nested = false) {
    return list.map((m, i) =>
      m ? (
        <button
          role="menuitem"
          key={i}
          data-row={i}
          data-action={m.action}
          data-exe={m.exe}
          disabled={m.disabled}
          title={m.text}
          aria-expanded={m.items ? sub === i : undefined}
          onMouseEnter={() => {
            clearTimeout(timer.current)
            if (!nested) timer.current = window.setTimeout(() => setSub(m.items ? i : -1), 115)
          }}
          onClick={() => {
            clearTimeout(timer.current)
            if (m.items) setSub(i)
            else {
              p.close()
              m.run?.()
            }
          }}
        >
          <span className="menu-icon">{m.icon}</span>
          <span className="truncate">{m.text}</span>
          {m.key && <kbd>{m.key}</kbd>}
          {m.items && <ChevronRight className="sub-arrow" />}
        </button>
      ) : (
        <hr key={i} />
      ),
    )
  }
  return (
    <>
      <div
        className="popup"
        role="menu"
        tabIndex={-1}
        ref={root}
        onKeyDown={keys}
        onScroll={() => setSub(-1)}
      >
        {title && (
          <div className="menu-title truncate" title={title}>
            {title}
          </div>
        )}
        {rows(items)}
      </div>
      {group && (
        <div
          className="popup submenu"
          role="menu"
          ref={child}
          onMouseEnter={() => clearTimeout(timer.current)}
          onKeyDown={keys}
        >
          {rows(group, true)}
        </div>
      )}
    </>
  )
}
