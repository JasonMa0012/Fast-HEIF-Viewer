import { t, caption, errorText, numberText, useLanguage } from './i18n'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import {
  ChevronRight,
  FolderHeart,
  Folder,
  FolderOpen,
  Camera,
  HardDrive,
  Settings2,
  FolderTree,
  LoaderCircle,
} from 'lucide-react'
import { ancestors, pathKey, type Album, type Photo, type Details } from './model'
import { Dialog, base, join } from './Panels'
import { usePreference } from './session'

type Props = {
  album: Album | null
  photo?: Photo
  details?: Details
  saved: string[]
  navigate: (path: string) => void
  menu: (path: string, e: MouseEvent) => void
  refresh: number
}

export function Section({
  name,
  icon,
  action,
  children,
  className = '',
}: {
  name: string
  icon: ReactNode
  action?: ReactNode
  children: ReactNode
  className?: string
}) {
  const [collapsed, set] = usePreference('collapsed.' + name, false)
  return (
    <section className={'section ' + className} data-collapsed={collapsed}>
      <div className="section-caption">
        <button aria-expanded={!collapsed} onClick={() => set(!collapsed)}>
          {icon}
          <span>{caption(name)}</span>
          <ChevronRight className="caret" />
        </button>
        {action}
      </div>
      <div className="section-body" hidden={collapsed}>
        {children}
      </div>
    </section>
  )
}

type Listing = { paths?: string[]; error?: string }
function Tree({ album, saved, navigate, menu, refresh }: Omit<Props, 'photo' | 'details'>) {
  useLanguage()
  const [expanded, setExpanded] = useState(new Set<string>())
  const [cache, setCache] = useState<Record<string, Listing>>({})
  const [roots, setRoots] = useState<string[]>([])
  const target = useRef<HTMLButtonElement>(null)
  const current = pathKey(album?.root ?? '')
  const ticket = useRef(new Map<string, number>())
  function load(path: string) {
    const k = pathKey(path)
    const n = (ticket.current.get(k) ?? 0) + 1
    ticket.current.set(k, n)
    const store = (v: Listing) => {
      if (ticket.current.get(k) === n) setCache((old) => ({ ...old, [k]: v }))
    }
    store({})
    invoke<string[]>('list_folders', { path }).then(
      (paths) => store({ paths }),
      (e) => store({ error: String(e) }),
    )
  }
  useEffect(() => {
    let alive = true
    invoke<string[]>('list_folders', { path: null }).then(
      (v) => {
        if (alive) setRoots(v)
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [refresh])
  const chain = ancestors(album?.root ?? '')
  const lastRefresh = useRef(refresh)
  useEffect(() => {
    if (!album) return
    setExpanded((old) => new Set([...old, ...chain.map(pathKey)]))
    // The current directory is already listed. Independent requests for ancestors
    // keep siblings and other open branches in the tree while navigating.
    ticket.current.set(current, (ticket.current.get(current) ?? 0) + 1)
    setCache((old) => ({ ...old, [current]: { paths: album.folders.map((n) => join(album.root, n)) } }))
    for (const dir of chain.slice(0, -1))
      if (!cache[pathKey(dir)]?.paths || refresh !== lastRefresh.current) load(dir)
    lastRefresh.current = refresh
  }, [album?.id, refresh])
  const ready = chain.every((dir) => cache[pathKey(dir)]?.paths || cache[pathKey(dir)]?.error)
  useLayoutEffect(() => {
    const node = target.current,
      panel = node?.closest('.section-body')
    if (!node || !panel) return
    const rect = node.getBoundingClientRect(),
      b = panel.getBoundingClientRect()
    if (rect.top < b.top || rect.bottom > b.bottom)
      panel.scrollTop += rect.top - b.top - panel.clientHeight * 0.42
  }, [current, roots, ready])
  const item = (dir: string, depth: number, favorite = false): ReactNode => {
    const key = pathKey(dir)
    const active = key === current
    const data = cache[key]
    const open = !favorite && expanded.has(key)
    const list = data?.paths ?? []
    const child = chain[depth + 1]
    const forced = child && key === pathKey(chain[depth]) && !list.some((p) => pathKey(p) === pathKey(child))
    const empty = !forced && data?.paths?.length === 0
    const Icon = favorite ? FolderHeart : depth === 0 ? HardDrive : active || open ? FolderOpen : Folder
    const toggle = () => {
      const next = new Set(expanded)
      if (open) next.delete(key)
      else {
        next.add(key)
        load(dir)
      }
      setExpanded(next)
    }
    return (
      <div key={key}>
        <div
          className={'nav-item' + (active ? ' active' : '')}
          style={{ paddingLeft: favorite ? 8 : Math.min(66, depth * 13) + 1 }}
          data-folder={dir}
          onContextMenu={(e) => menu(dir, e)}
        >
          {!favorite && (
            <button
              className="tree-toggle"
              disabled={empty}
              onClick={toggle}
              aria-label={t(open ? '折叠' : '展开') + ' ' + dir}
              aria-expanded={open}
            >
              {open && data && !data.paths && !data.error ? (
                <LoaderCircle className="spinning" />
              ) : (
                <ChevronRight className="caret" />
              )}
            </button>
          )}
          <button
            ref={active && !favorite ? target : null}
            className="tree-name"
            onClick={() => navigate(dir)}
            title={dir}
          >
            <Icon />
            <span>{depth === 0 && !favorite ? dir : base(dir)}</span>
          </button>
        </div>
        {open && (
          <>
            {forced && item(child, depth + 1)}
            {list.map((v) => item(v, depth + 1))}
            {data?.error && (
              <button className="tree-error" title={errorText(data.error)} onClick={() => load(dir)}>
                {t('无法读取，重试')}
              </button>
            )}
          </>
        )}
      </div>
    )
  }
  const showRoot = chain[0] && !roots.some((v) => pathKey(v) === pathKey(chain[0]))
  return (
    <>
      <Section className="favorites" name="收藏夹" icon={<FolderHeart />}>
        {saved.length ? (
          saved.map((dir) => item(dir, 0, true))
        ) : (
          <small className="hint">{t('右键文件夹即可收藏')}</small>
        )}
      </Section>
      <Section className="tree" name="文件夹" icon={<FolderTree />}>
        {showRoot && item(chain[0], 0)}
        {roots.map((dir) => item(dir, 0))}
      </Section>
    </>
  )
}

const fields = {
  title: '标题',
  description: '说明',
  camera: '相机',
  lens: '镜头',
  focal: '焦距',
  date: '拍摄时间',
  exposure: '快门',
  aperture: '光圈',
  iso: 'ISO',
  size: '尺寸',
  bytes: '大小',
  backend: '解码',
  color: '色彩',
}
const keys = Object.keys(fields) as (keyof typeof fields)[]
function Exif({ photo: p, details: d }: Pick<Props, 'photo' | 'details'>) {
  const [customize, setCustomize] = useState(false)
  const [hidden, setHidden] = usePreference<string[]>('hidden-fields', [])
  const data = {
    ...d,
    title: p?.title,
    description: p?.description,
    size: p?.width ? p.width + ' × ' + p.height : '',
    bytes: p
      ? p.bytes < 1048576
        ? numberText(p.bytes / 1024, 1) + ' KB'
        : numberText(p.bytes / 1048576, 1) + ' MB'
      : '',
    backend: p?.backend,
    color: p?.pq ? 'BT.2020 · PQ' : '',
  }
  return (
    <Section
      className="exif"
      name="EXIF 元数据"
      icon={<Camera />}
      action={
        <button className="icon" title={t('自定义元数据显示')} onClick={() => setCustomize(true)}>
          <Settings2 />
        </button>
      }
    >
      {p ? (
        <>
          <div className="detail-title" title={p.name}>
            {p.name}
          </div>
          <dl>
            {keys.map((k) =>
              !hidden.includes(k) && data[k] ? (
                <div key={k}>
                  <dt>{caption(fields[k])}</dt>
                  <dd title={data[k]}>{data[k]}</dd>
                </div>
              ) : null,
            )}
          </dl>
        </>
      ) : (
        <small className="hint">{t('选择文件查看详细信息')}</small>
      )}
      {customize && (
        <Dialog title={t('自定义元数据显示')} close={() => setCustomize(false)}>
          <div className="field-list">
            {keys.map((k) => (
              <label key={k}>
                {caption(fields[k])}
                <input
                  type="checkbox"
                  checked={!hidden.includes(k)}
                  onChange={() => setHidden((a) => (a.includes(k) ? a.filter((n) => n !== k) : [...a, k]))}
                />
              </label>
            ))}
          </div>
          <div className="actions">
            <button onClick={() => setHidden([])}>{t('恢复默认')}</button>
            <button className="button primary" onClick={() => setCustomize(false)}>
              {t('完成')}
            </button>
          </div>
        </Dialog>
      )}
    </Section>
  )
}
export function Folders(props: Props) {
  // Album scans replace the entry list in batches. They never change directory nodes.
  const latest = useRef(props)
  latest.current = props
  const tree = useMemo(
    () => (
      <Tree
        album={props.album}
        saved={props.saved}
        refresh={props.refresh}
        menu={(path, event) => latest.current.menu(path, event)}
        navigate={(path) => latest.current.navigate(path)}
      />
    ),
    [props.album?.id, props.saved, props.refresh],
  )
  return (
    <aside className="folders">
      {tree}
      <Exif photo={props.photo} details={props.details} />
    </aside>
  )
}
