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
  Search,
} from 'lucide-react'
import { ancestors, pathKey, colorNames, extension, type Album, type Photo, type Details } from './model'
import { Dialog, base, join } from './Panels'
import { read, usePreference } from './session'
import { queue } from './loading'
import {
  captureSummary,
  defaultFields,
  exposureText,
  gpsText,
  metadataGroups,
  metadataValues,
  needsDetails,
  photoGps,
  upgradeFields,
  type Coordinates,
} from './metadataFields'
import './metadataFields.css'

type Props = {
  album: Album | null
  focus: number
  photo?: Photo
  details?: Details
  saved: string[]
  navigate: (path: string) => void
  menu: (path: string, e: MouseEvent) => void
  maps: (gps: Coordinates, e: MouseEvent) => void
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
function Tree({
  album,
  saved,
  navigate,
  menu,
  refresh,
}: Omit<Props, 'photo' | 'details' | 'focus' | 'maps'>) {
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
          style={{
            paddingLeft: favorite ? 8 : `min(${Math.min(66, depth * 13) + 1}px, ${Math.min(5, depth) * 5}%)`,
          }}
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

type Values = Record<string, string | undefined>
function FieldPicker({
  groups,
  values,
  selected,
  set,
  close,
  loading,
}: {
  groups: ReturnType<typeof metadataGroups>
  values: Values
  selected: Set<string>
  set: (ids: string[]) => void
  close: () => void
  loading: boolean
}) {
  const [search, setSearch] = useState('')
  const [present, setPresent] = useState(false)
  const query = search.trim().toLowerCase()
  const matches = groups
    .map(({ group, name, items }) => ({
      group,
      name,
      items: items.filter(
        ({ id, label, name: tag }) =>
          (!present || values[id]?.trim()) &&
          (!query || [name, id, tag, label, values[id]].join(' ').toLowerCase().includes(query)),
      ),
    }))
    .filter(({ items }) => items.length)
  function toggle(ids: string[], on: boolean) {
    const next = new Set(selected)
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    set([...next])
  }
  return (
    <Dialog title={t('自定义元数据显示')} close={close}>
      <div className="metadata-controls">
        <label className="metadata-search">
          <Search />
          <input
            type="text"
            aria-label={t('搜索元数据')}
            placeholder={t('搜索元数据')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {loading && <LoaderCircle className="spinning" />}
        </label>
        <label>
          <input type="checkbox" checked={present} onChange={(e) => setPresent(e.target.checked)} />
          {t('仅显示当前文件的字段')}
        </label>
      </div>
      <div className="metadata-groups" key={query + present}>
        {!matches.length && !loading && <p className="dim">{t('没有匹配的字段')}</p>}
        {matches.map(({ name, group, items }) => {
          const count = items.filter(({ id }) => selected.has(id)).length
          const all = count === items.length
          return (
            <details key={group} open={!!query || present || group === '常用'}>
              <summary>
                <ChevronRight className="caret" />
                <span>{name}</span>
                <small>
                  {count} / {items.length}
                </small>
                <button
                  onClick={(e) => {
                    e.preventDefault()
                    toggle(
                      items.map(({ id }) => id),
                      !all,
                    )
                  }}
                >
                  {all ? t('清除') : t('全选')}
                </button>
              </summary>
              <div className="field-list">
                {items.map(({ id, name: tag, label }) => (
                  <label key={id} title={[tag, id, values[id]].filter(Boolean).join(' · ')}>
                    <input
                      type="checkbox"
                      value={id}
                      checked={selected.has(id)}
                      onChange={(e) => toggle([id], e.target.checked)}
                    />
                    <span>{label}</span>
                    <small>{values[id] || '—'}</small>
                  </label>
                ))}
              </div>
            </details>
          )
        })}
      </div>
      <div className="actions">
        <small>{t('{n} 项已选', { n: selected.size })}</small>
        <button onClick={() => set(defaultFields)}>{t('恢复默认')}</button>
        <button className="button primary" onClick={close}>
          {t('完成')}
        </button>
      </div>
    </Dialog>
  )
}

function Exif({
  album,
  focus,
  photo: p,
  details: d,
  maps,
}: Pick<Props, 'photo' | 'details' | 'album' | 'focus' | 'maps'>) {
  const { locale } = useLanguage()
  const [customize, setCustomize] = useState(false)
  const initial = useMemo(() => {
    const hidden = read<string[]>('hidden-fields', [])
    return defaultFields.filter((id) => !hidden.includes(id))
  }, [])
  const [ids, setIds] = usePreference<string[]>('metadata-fields', initial, upgradeFields)
  const selected = new Set(ids)
  const [loaded, setLoaded] = useState<{ key: string; values: Record<string, string>; gps?: Coordinates }>()
  const albumId = album?.id
  const key =
    albumId !== undefined &&
    p &&
    (customize || ids.some((id) => needsDetails(id) && (id !== 'gps' || p.image)))
      ? [albumId, focus, p.revision].join(':')
      : ''
  const loading = !!key && loaded?.key !== key
  useEffect(() => {
    if (!loading) return
    let active = true
    const task = {
      priority: 2,
      run: async () => {
        const result = await invoke<{ fields: Record<string, string>; sidecar: string[] | null }>(
          'metadata_fields',
          {
            album: albumId,
            id: focus,
            sidecar: !!(p?.hasSidecar ?? p?.sidecar),
          },
        ).catch(() => undefined)
        if (active) {
          const values = metadataValues(result?.fields ?? {})
          setLoaded({ key, values, gps: photoGps(values, result?.sidecar) })
        }
      },
    }
    // Avoid opening intermediate files when quickly stepping through photos.
    const timer = setTimeout(() => queue.add(task), 75)
    return () => {
      active = false
      clearTimeout(timer)
      queue.cancel(task)
    }
  }, [albumId, focus, key, loading, p?.sidecar, p?.hasSidecar])
  const extra = loaded?.key === key ? loaded.values : undefined
  const gps = loaded?.key === key ? loaded.gps : undefined
  const groups = useMemo(
    () => metadataGroups([...ids, ...Object.keys(extra ?? {})], locale === 'zh-CN', caption),
    [extra, ids, locale],
  )
  const capture = captureSummary(d, extra)
  const data: Values = {
    ...extra,
    ...d,
    ...capture,
    gps: gps && gpsText(gps),
    settings: exposureText(capture),
    folder: album?.root,
    format: p && caption(extension(p.name)),
    rating: p?.image ? p.rating?.toString() : undefined,
    label: p?.label && (Object.hasOwn(colorNames, p.label) ? caption(colorNames[p.label]) : p.label),
    created: extra?.created && new Date(Number(extra.created)).toLocaleString(locale),
    modified: extra?.modified && new Date(Number(extra.modified)).toLocaleString(locale),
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
    <>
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
            {groups.map(({ group, name, items }) => {
              const visible = items.filter(({ id }) => selected.has(id))
              return visible.length ? (
                <dl key={group} aria-label={name}>
                  {group !== '常用' && <dt className="metadata-heading">{name}</dt>}
                  {visible.map(({ id, label, name: tag }) => (
                    <div key={id} data-field={id}>
                      <dt title={tag}>{label}</dt>
                      {id === 'gps' && gps ? (
                        <dd>
                          <button
                            className="gps-link"
                            aria-haspopup="menu"
                            title={t('复制坐标并选择地图') + ' · WGS-84 · ' + t('纬度，经度')}
                            onClick={(e) => maps(gps, e)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
                            }}
                          >
                            {data[id]}
                          </button>
                        </dd>
                      ) : data[id]?.trim() ? (
                        <dd title={data[id]}>{data[id]}</dd>
                      ) : (
                        <dd className="dim">{t('无数据')}</dd>
                      )}
                    </div>
                  ))}
                </dl>
              ) : null
            })}
          </>
        ) : (
          <small className="hint">{t('选择文件查看详细信息')}</small>
        )}
      </Section>
      {customize && (
        <FieldPicker
          groups={groups}
          values={data}
          selected={selected}
          set={setIds}
          close={() => setCustomize(false)}
          loading={loading}
        />
      )}
    </>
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
      <Exif
        album={props.album}
        focus={props.focus}
        photo={props.photo}
        details={props.details}
        maps={props.maps}
      />
    </aside>
  )
}
