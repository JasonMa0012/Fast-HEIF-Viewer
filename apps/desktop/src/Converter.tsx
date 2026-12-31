import { useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { Camera, FolderOpen, ImageIcon, SlidersHorizontal, CircleCheck, TriangleAlert } from 'lucide-react'
import { Dialog } from './Panels'
import { t, errorText } from './i18n'
import {
  type Input,
  type Target,
  choices,
  normalized,
  changeFormat,
  defaultTarget,
  sampleName,
} from './convert'
import './converter.css'

export type Selection = { album?: number; ids: number[]; dir?: string; enabled: boolean; root: string }
type Result = { path: string; fallback: boolean }
type Progress = {
  remaining: number
  done: number
  saved: number
  warnings: string[]
  last?: string
  finished?: boolean
}
let serial = 0
let capabilities: Promise<number> | undefined

function CanonModule({
  enabled,
  change,
  count,
  hdr,
}: {
  enabled: boolean
  change: (v: boolean) => void
  count: number
  hdr: boolean
}) {
  return (
    <details className="export-plugin" open>
      <summary>
        <Camera /> {t('佳能 HDR 查看帮助')}
        <span className="spacer" />
        <b data-canon-count={count}>{t('待处理 {n} 张', { n: count })}</b>
      </summary>
      <label>
        <input
          type="checkbox"
          data-export="canon"
          checked={enabled}
          disabled={hdr}
          onChange={(e) => change(e.target.checked)}
        />
        {t('还原机内 HDR 查看帮助的颜色')}
      </label>
      <small>
        Canon HDR HEIF → SDR · {t('自动识别拍摄机型')} · {t('已优化')} · {t('自动')} CPU / GPU
      </small>
    </details>
  )
}

export function Converter({
  source,
  close,
  lock,
}: {
  source: Selection
  close: (output?: string) => void
  lock: (value: boolean) => void
}) {
  const [ticket] = useState(() => ++serial)
  const [inputs, setInputs] = useState<Input[]>()
  const [plugin, setPlugin] = useState(false)
  const [assist, setAssist] = useState(true)
  const [keepMetadata, setKeepMetadata] = useState(true)
  const [error, setError] = useState('')
  const [target, setTarget] = useState(defaultTarget)
  const [mask, setMask] = useState<number>()
  const [custom, setCustom] = useState(false)
  const [folder, setFolder] = useState('')
  const [template, setTemplate] = useState('{name}_{n}')
  const [progress, setProgress] = useState<Progress>()
  const stop = useRef(false)
  const [stopping, setStopping] = useState(false)
  useEffect(() => {
    let alive = true
    invoke<[Input[], boolean]>('prepare_export', { ...source, ticket })
      .then(([files, available]) => {
        if (alive) {
          setInputs(files)
          setPlugin(available)
        }
      })
      .catch((e) => {
        if (alive) setError(errorText(e))
      })
    return () => {
      alive = false
      void invoke('cancel_export', { ticket })
    }
  }, [source, ticket])
  const { format, space } = target
  const heif = format === 2,
    hdr = space === 2
  useEffect(() => {
    if (!heif) return
    capabilities ??= invoke<number>('heif_caps').catch(() => 0)
    void capabilities.then(setMask)
  }, [heif])
  const options = choices(format, space, mask ?? 0)
  const settings = normalized(target, mask ?? 0)
  const sampling = options.find((x) => x.bits === settings?.bits)?.sampling ?? []
  const waiting = heif && mask === undefined
  const running = !!progress && !progress.finished
  const files = inputs ?? []

  const eligible = useMemo(() => inputs?.filter((x) => x.canon).length ?? 0, [inputs])
  const count = assist && !hdr ? (progress?.remaining ?? eligible) : 0
  const example = sampleName(template, files[0]?.name ?? 'IMG_0001.HIF', format)
  const destination = custom ? folder : source.root
  const patch = (delta: Partial<Target>) => setTarget({ ...(settings ?? target), ...delta })
  const dismiss = () => close(progress?.saved ? destination : undefined)
  async function choose() {
    try {
      const chosen = await open({ directory: true, multiple: false, defaultPath: folder || source.root })
      if (chosen) {
        setFolder(chosen)
        setCustom(true)
        setError('')
      }
    } catch (e) {
      setError(errorText(e))
    }
  }
  async function run() {
    if (!settings || !destination || !example || !files.length || progress) return
    const status: Progress = { remaining: eligible, done: 0, saved: 0, warnings: [] }
    lock(true)
    setProgress({ ...status })
    try {
      for (const [index, item] of files.entries()) {
        if (stop.current) break
        try {
          const result = await invoke<Result>('export_photo', {
            request: {
              ticket,
              index,
              settings,
              template,
              destination: custom ? folder : null,
              assist,
              keep_metadata: keepMetadata,
            },
          })
          status.saved++
          status.last = result.path
          if (result.fallback)
            status.warnings.push(item.name + ' · ' + t('佳能转换失败，已使用 Windows 颜色'))
        } catch (e) {
          if (stop.current) break
          status.warnings.push(item.name + ' · ' + errorText(e))
        }
        if (item.canon) status.remaining--
        status.done++
        setProgress({ ...status })
      }
    } finally {
      setProgress({ ...status, remaining: 0, finished: true })
      lock(false)
    }
  }
  const feedback = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (progress) feedback.current?.scrollIntoView({ block: 'nearest' })
  }, [progress])
  function cancel() {
    stop.current = true
    setStopping(true)
    void invoke('cancel_export', { ticket })
  }
  return (
    <Dialog title={t('格式转换')} locked={running} close={dismiss}>
      <div className="converter">
        <div className="export-source">
          {source.dir ? <FolderOpen /> : <ImageIcon />}
          <span className="truncate" title={source.dir || source.root}>
            {source.dir ?? (files.length === 1 ? files[0].name : t('所选照片'))}
          </span>
          <span className="spacer" />
          <b>{inputs ? t('{n} 个文件', { n: files.length }) : error ? '' : t('正在读取')}</b>
        </div>
        <fieldset disabled={!!progress}>
          <div className="export-grid">
            <label>
              {t('文件格式')}
              <select
                data-initial-focus
                data-export="format"
                value={format}
                onChange={(e) => setTarget(changeFormat(target, +e.target.value))}
              >
                <option value="0">JPEG</option>
                <option value="1">PNG</option>
                <option value="2">HEIF · HEVC</option>
              </select>
            </label>
            <label>
              {t('动态范围')}
              <select
                data-export="range"
                value={hdr ? 'hdr' : 'sdr'}
                onChange={(e) =>
                  e.target.value === 'hdr'
                    ? setTarget({ ...changeFormat(target, 2), space: 2 })
                    : patch({ space: 0 })
                }
              >
                <option value="sdr">SDR</option>
                <option value="hdr">HDR PQ · HEIF</option>
              </select>
            </label>
            <label>
              {t('颜色空间')}
              <select
                data-export="space"
                value={space}
                disabled={hdr}
                onChange={(e) => patch({ space: +e.target.value })}
              >
                {hdr ? (
                  <option value="2">BT.2020 · PQ</option>
                ) : (
                  <>
                    <option value="0">sRGB</option>
                    <option value="1">Display P3</option>
                  </>
                )}
              </select>
            </label>
            <label>
              {t('位深')}
              <select
                data-export="bits"
                disabled={options.length <= 1}
                value={settings?.bits ?? ''}
                onChange={(e) => patch({ bits: +e.target.value })}
              >
                {options.map((x) => (
                  <option key={x.bits} value={x.bits}>
                    {x.bits} bit
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('色度采样')}
              <select
                data-export="chroma"
                disabled={sampling.length <= 1}
                value={settings?.chroma ?? ''}
                onChange={(e) => patch({ chroma: +e.target.value })}
              >
                {sampling.map((c) => (
                  <option key={c} value={c}>
                    {c ? 'YCbCr ' + String(c).split('').join(':') : 'RGB'}
                  </option>
                ))}
              </select>
            </label>
            {format !== 1 && (
              <label>
                {t('质量')}
                {heif ? (
                  <select
                    data-export="quality"
                    value={target.quality}
                    onChange={(e) => patch({ quality: +e.target.value })}
                  >
                    {[80, 94, 100].map((v, i) => (
                      <option value={i} key={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="export-quality">
                    <input
                      type="range"
                      min={1}
                      max={100}
                      value={target.quality}
                      onChange={(e) => patch({ quality: +e.target.value })}
                    />
                    {target.quality}
                  </span>
                )}
              </label>
            )}
          </div>
          {heif && !settings && (
            <p role="status" className={waiting ? 'dim' : 'warning'}>
              {waiting ? t('正在检测 HEVC 编码器…') : t('本机没有支持此输出的 HEVC 编码器')}
            </p>
          )}
          <div className="export-line" />
          <div className="export-output">
            <label>
              {t('输出位置')}
              <select
                data-export="location"
                value={Number(custom)}
                onChange={(e) => setCustom(e.target.value === '1')}
              >
                <option value="0">{t('原文件旁边')}</option>
                <option value="1">{t('指定文件夹')}</option>
              </select>
            </label>
            <label>
              {t('文件名模板')}
              <input
                type="text"
                data-export="template"
                value={template}
                onChange={(e) => setTemplate(e.target.value)}
                maxLength={240}
                spellCheck={false}
              />
            </label>
          </div>
          {custom && (
            <div className="export-path">
              <input
                type="text"
                data-export="folder"
                aria-label={t('指定文件夹')}
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                spellCheck={false}
              />
              <button onClick={choose}>
                <FolderOpen />
                {t('选择文件夹…')}
              </button>
            </div>
          )}
          <div className="export-example">
            <span className="truncate" title={example}>
              {example || t('请输入有效的 Windows 文件名，不包含路径或保留名称')}
            </span>
            {['{name}', '{ext}', '{n}'].map((token) => (
              <button
                key={token}
                title={sampleName(token, files[0]?.name ?? 'IMG_0001.HIF', format)}
                onClick={() => setTemplate(template + token)}
              >
                {token}
              </button>
            ))}
          </div>

          <small>{t('同名自动编号。')}</small>
          <label className="export-metadata">
            <input
              type="checkbox"
              data-export="metadata"
              checked={keepMetadata}
              onChange={(e) => setKeepMetadata(e.target.checked)}
            />
            {t('保留元数据（可能含 GPS）')}
          </label>

          {plugin && (
            <>
              <div className="export-label">
                <SlidersHorizontal />
                {t('图像插件')}
              </div>
              <CanonModule enabled={assist} change={setAssist} count={count} hdr={hdr} />
            </>
          )}
        </fieldset>
        {error && <p className="warning">{error}</p>}
        {inputs && !inputs.length && <p className="warning">{t('未选择照片')}</p>}
        {progress && (
          <div ref={feedback} className="export-progress" data-finished={!!progress.finished} role="status">
            <progress max={files.length} value={progress.done} />
            <div>
              {progress.finished ? (
                progress.warnings.length || stopping ? (
                  <TriangleAlert />
                ) : (
                  <CircleCheck />
                )
              ) : null}
              {stopping && t('已取消')}{' '}
              {t('已导出 {n} / {total}', { n: progress.saved, total: files.length })}
              <span className="truncate" title={progress.last}>
                {running ? files[progress.done]?.name : progress.last}
              </span>
            </div>
            {!!progress.warnings.length && (
              <div className="export-errors">
                {progress.warnings.map((x, i) => (
                  <div key={i}>{x}</div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="actions">
          {progress?.finished ? (
            <>
              {!!progress.saved && (
                <button
                  onClick={() =>
                    void invoke('open_folder_in_explorer', { path: destination }).catch((e) =>
                      setError(errorText(e)),
                    )
                  }
                >
                  <FolderOpen />
                  {t('打开文件夹')}
                </button>
              )}
              <button className="primary" onClick={dismiss}>
                {t('完成')}
              </button>
            </>
          ) : running ? (
            <button disabled={stopping} onClick={cancel}>
              {t('取消')}
            </button>
          ) : (
            <>
              <button onClick={dismiss}>{t('取消')}</button>
              <button
                data-action="export"
                className="primary"
                disabled={!files.length || !settings || !example || !destination}
                onClick={run}
              >
                {t('开始转换')}
              </button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  )
}
