import { t, caption, errorText, numberText } from './i18n'
import { useEffect, useMemo, useState } from 'react'
import {
  ChartNoAxesCombined,
  Star,
  FileImage,
  X,
  SlidersHorizontal,
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Search,
  RotateCcw,
  Check,
} from 'lucide-react'
import { Section } from './Folders'
import { request } from './pixels'
import { Stars } from './Viewer'
import {
  all,
  labels,
  colorNames,
  facets,
  facetKeys,
  compareNames,
  toggleFacet,
  type Album,
  type Photo,
  type Filter,
  type Facet,
  type tally,
} from './model'
import { usePreference } from './session'

function distribution(pixels: Uint8ClampedArray) {
  const bins = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)]
  let under = 0,
    over = 0
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i],
      g = pixels[i + 1],
      b = pixels[i + 2]
    bins[0][r]++
    bins[1][g]++
    bins[2][b]++
    if (Math.max(r, g, b) === 0) under++
    if (Math.max(r, g, b) === 255) over++
  }
  const percent = (n: number) => (400 * n) / pixels.length
  return { bins, black: percent(under), white: percent(over) }
}
function Histogram({ album, focus }: { album: number; focus: number }) {
  const [data, set] = useState<ReturnType<typeof distribution>>()
  const [log, setLog] = usePreference('histogram-log', true)
  const [cursor, at] = useState<number>()
  useEffect(() => {
    set(undefined)
    if (focus < 0) return
    return request({ album, id: focus, edge: 320, hdr: false }, 1, (frame) => {
      if (!(frame instanceof Error) && !frame.hdr && frame.backend !== 0xffffffff)
        set(distribution(frame.pixels))
    })
  }, [album, focus])
  const lines = useMemo(() => {
    if (!data) return []
    const scale = log ? Math.log1p : (n: number) => n
    const max = scale(Math.max(...data.bins.flatMap((a) => Array.from(a))))
    return data.bins.map((b) =>
      Array.from(b, (n, x) => x + ',' + (99 - (96 * scale(n)) / max).toFixed(2)).join(' '),
    )
  }, [data, log])
  return (
    <Section
      className="hist"
      icon={<ChartNoAxesCombined />}
      name="RGB 直方图"
      action={
        <button className="scale-switch" title={t('切换纵轴刻度')} onClick={() => setLog(!log)}>
          {log ? t('对数') : t('线性')}
        </button>
      }
    >
      <div
        className="chart"
        title={t('SDR 预览 · 320 px 采样')}
        onMouseLeave={() => at(undefined)}
        onMouseMove={(e) => {
          const b = e.currentTarget.getBoundingClientRect()
          at(Math.max(0, Math.min(255, Math.round(((e.clientX - b.x) * 255) / b.width))))
        }}
      >
        <svg viewBox="0 0 255 100" preserveAspectRatio="none" aria-label={t('SDR 预览 RGB 分布')}>
          {[1, 2, 3].map((n) => (
            <path
              key={n}
              d={'M' + n * 63.75 + ' 0v100 M0 ' + n * 25 + 'h255'}
              stroke="#ffffff20"
              strokeWidth=".8"
            />
          ))}
          {lines.map((line, i) => (
            <g key={i} style={{ color: ['#ff6268', '#47df95', '#639bff'][i] }}>
              <polygon points={'0,100 ' + line + ' 255,100'} fill="currentColor" opacity=".13" />
              <polyline
                points={line}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.15"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
          {data && cursor !== undefined && (
            <path d={'M' + cursor + ' 0v100'} stroke="#fffd" strokeWidth="1" />
          )}
        </svg>
        {!data && <small>{focus < 0 ? t('未选择照片') : t('暂无预览数据')}</small>}
      </div>
      <div className="hist-stats">
        {cursor !== undefined && data ? (
          <>
            {cursor}
            {data.bins.map((b, i) => (
              <span key={i}>
                {'RGB'[i]} {b[cursor]}
              </span>
            ))}
          </>
        ) : (
          <>
            <span title={t('三个通道均为 0 的像素比例')}>
              {t('全黑 {value}', { value: data ? numberText(data.black, 2) + '%' : '—' })}
            </span>
            <span>{t('SDR 预览')}</span>
            <span title={t('任一通道达到 255 的像素比例')}>
              {t('高光 {value}', { value: data ? numberText(data.white, 2) + '%' : '—' })}
            </span>
          </>
        )}
      </div>
    </Section>
  )
}

type Props = {
  album: Album
  focus: number
  photo?: Photo
  count: number
  editable: boolean
  canEmbed: boolean
  rate: (n: number) => void
  label: (v: string) => void
  importNow: () => void
  stats: ReturnType<typeof tally>
  filter: Filter
  change: (f: Filter) => void
  visible: number
}
const source: Record<string, string> = {
  sidecar: 'XMP 旁车',
  embedded: '内嵌 XMP',
  windows: 'Windows',
  none: '未评级',
  conflict: '需确认',
  unknown: '未知',
}
function Rating({ photo: p, count, editable, canEmbed, rate, label, importNow }: Props) {
  return (
    <Section
      name="评分与色标"
      icon={<Star />}
      action={
        <span className="meta-source">
          {count > 1
            ? t('{n} 项已选', { n: count })
            : !p?.image
              ? ''
              : caption(source[p.source ?? ''] ?? '正在读取')}
        </span>
      }
    >
      <div className="rate-body">
        <Stars value={p?.rating} rate={rate} disabled={!editable} />
        <div className="colors">
          {Object.entries(labels).map(([name, c]) => (
            <button
              key={name}
              disabled={!editable}
              data-label={name}
              aria-pressed={p?.label === name}
              title={caption(colorNames[name])}
              onClick={() => label(name)}
            >
              <i style={{ background: c }}>{p?.label === name && <Check />}</i>
            </button>
          ))}
          <button title={t('清除色标')} data-label="" onClick={() => label('')} disabled={!editable}>
            <X />
          </button>
        </div>
        {(p?.problem || p?.error) && <small className="warning">{errorText(p.problem || p.error)}</small>}
        <button
          className="button wide"
          data-action="embed"
          disabled={!canEmbed}
          onClick={importNow}
          title={t('将已有旁车的星级和色标写入所选 HEIF / JPEG 原片')}
        >
          <FileImage />
          {t('写入所选元数据')}
        </button>
      </div>
    </Section>
  )
}

// Filter values stay stable between languages. Keep camera, lens and custom labels verbatim.
function facetLabel(k: Facet, v: string) {
  if (k === 'rating') return v === '0' ? t('未评级') : t('{n} 星', { n: v })
  if (k === 'label') {
    if (v === '无色标') return t('无色标')
    return Object.hasOwn(colorNames, v) ? caption(colorNames[v]) : v
  }
  if (
    k === 'direction' ||
    k === 'period' ||
    k === 'category' ||
    (k === 'format' && v === '无扩展名') ||
    v === '未知'
  )
    return caption(v)
  return v
}
function Filters({ album, stats: { counts, unread }, filter: f, change, visible }: Props) {
  const active = Object.keys(f.chosen).length + Number(!!f.search)
  return (
    <Section
      name="排序与筛选"
      className="filters"
      icon={<SlidersHorizontal />}
      action={
        <button
          title={t('重置排序与筛选')}
          className="clear-filter"
          data-filter="-1"
          onClick={() => change(all)}
        >
          <RotateCcw />
          {active ? t('重置 {n}', { n: active }) : t('全部')}
        </button>
      }
    >
      <div className="filter-tools">
        <label>
          <Search />
          <input
            aria-label={t('搜索文件名')}
            placeholder={t('文件名')}
            type="search"
            value={f.search}
            onChange={(e) => change({ ...f, search: e.target.value })}
          />
        </label>
        <select
          title={t('排序依据')}
          value={f.sort}
          onChange={(e) => {
            change({ ...f, sort: e.target.value as Filter['sort'] })
            e.target.blur()
          }}
        >
          <option value="name">{t('名称')}</option>
          <option value="date">{t('拍摄时间')}</option>
          <option value="rating">{t('星级')}</option>
          <option value="format">{t('格式')}</option>
          <option value="bytes">{t('大小')}</option>
        </select>
        <button
          className="icon"
          title={f.reverse ? t('降序，点击切换') : t('升序，点击切换')}
          onClick={() => change({ ...f, reverse: !f.reverse })}
        >
          {f.reverse ? <ArrowDownWideNarrow /> : <ArrowUpNarrowWide />}
        </button>
      </div>
      <div className="totals">
        <span>
          {t('显示 {n} /', { n: visible })} <b data-total>{album.entries.length}</b>
        </span>
        <span>{t('待读 {n}', { n: unread })}</span>
      </div>
      {facetKeys.map((k) => {
        const selected = f.chosen[k] ?? []
        const items = [...counts[k].keys()]
        for (const v of selected) if (!counts[k].has(v)) items.push(v)
        if (k !== 'rating' && k !== 'label' && k !== 'period') items.sort(compareNames)
        if (k === 'date') items.reverse()
        return (
          <details key={k} data-group={k} open={['rating', 'label', 'format'].includes(k) || undefined}>
            <summary>
              {caption(facets[k])}
              {!!selected.length && <em>{selected.length}</em>}
              {k === 'rating' && (
                <button
                  className={'minimum' + (f.minimum ? ' on' : '')}
                  onClick={(e) => {
                    e.preventDefault()
                    change({
                      ...f,
                      minimum: !f.minimum,
                      chosen: selected.length ? { ...f.chosen, rating: [selected.at(-1)!] } : f.chosen,
                    })
                  }}
                >
                  {f.minimum ? t('≥ 至少') : t('= 等于')}
                </button>
              )}
            </summary>
            <div
              className={
                'facet-values' +
                (k === 'rating' || k === 'label'
                  ? ' quick-list'
                  : ['format', 'direction', 'category', 'period'].includes(k)
                    ? ' compact'
                    : '')
              }
            >
              {items.map((v) => {
                const name = facetLabel(k, v)
                return (
                  <button
                    key={v}
                    title={name}
                    data-value={v}
                    data-filter={k === 'rating' ? v : undefined}
                    aria-pressed={selected.includes(v)}
                    onClick={() => change(toggleFacet(f, k, v))}
                  >
                    <i className="tick">{selected.includes(v) && <Check />}</i>
                    {k === 'label' && labels[v] && (
                      <i className="label-chip" style={{ background: labels[v] }} />
                    )}
                    {k === 'rating' && v !== '0' ? (
                      <span className="rating-glyphs" role="img" aria-label={name}>
                        {'★'.repeat(Number(v))}
                      </span>
                    ) : (
                      <span className="truncate">{name}</span>
                    )}
                    <small>{counts[k].get(v) ?? 0}</small>
                  </button>
                )
              })}
              {!items.length && <small>{t('暂无数据')}</small>}
            </div>
          </details>
        )
      })}
    </Section>
  )
}
export function Inspector(props: Props) {
  return (
    <aside className="inspector">
      <Histogram album={props.album.id} focus={props.photo?.image ? props.focus : -1} />
      <Rating {...props} />
      <Filters {...props} />
    </aside>
  )
}
