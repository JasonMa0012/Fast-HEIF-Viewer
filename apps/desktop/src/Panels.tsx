import { t, setLanguage, useLanguage, errorText } from './i18n'
import { canonSettings, defaultCanon, models, peaks, type CanonSettings } from './canon'
import { pluginEnabled, type PluginSettings } from './plugins'
import type { WheelMode } from './zoom'
import { languages } from './locale'
import { textScales, uiScales } from './textScale'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { open } from '@tauri-apps/plugin-dialog'
import {
  Aperture,
  Trash2,
  Plus,
  ExternalLink,
  Puzzle,
  ChevronRight,
  SlidersHorizontal,
  Sun,
  Moon,
  Monitor,
  Check,
  X,
  ArrowUp,
  AlertTriangle,
  RotateCw,
  Gauge,
  HardDrive,
  FolderOpen,
  RotateCcw,
} from 'lucide-react'
import { loupeTones, type Editor, type LoupeTone, type Theme } from './model'
import type { Session } from './session'
import { AboutSettings, type Updates } from './Updates'
import { limits, queue, ranges, type Limits } from './loading'
export function base(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}
export function join(dir: string, child: string) {
  return dir.replace(/[\\/]+$/, '') + '\\' + child
}
export function IconHeader({ children, icon }: { children: ReactNode; icon: ReactNode }) {
  return (
    <h3>
      <span className="icon-tag">{icon}</span>
      {children}
    </h3>
  )
}
export function Dialog({
  title,
  close,
  locked = false,
  children,
}: {
  title: string
  close: () => void
  locked?: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    const input = el.querySelector<HTMLElement>('input[type=text], [data-initial-focus]')
    input?.focus()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault()
        if (!locked) close()
      }}
      className="backdrop"
      onClick={(e) => {
        if (!locked && e.target === e.currentTarget) close()
      }}
    >
      <section role="dialog" className="dialog" aria-label={title}>
        <div className="dialog-title">
          {title}
          <button className="icon" aria-label={t('关闭')} disabled={locked} onClick={close}>
            <X />
          </button>
        </div>
        <div className="dialog-body">{children}</div>
      </section>
    </dialog>
  )
}
export function Failures({ session, close }: { session: Session; close: () => void }) {
  return (
    <Dialog title={t('待确认的写入')} close={close}>
      {session.failures.map((f) => (
        <p className="warning" key={f.name}>
          <AlertTriangle size={15} /> {f.name} ·{' '}
          {f.undo
            ? t('撤销元数据编辑')
            : f.changes
              ? t('编辑元数据')
              : f.rating === null
                ? t('导入 XMP')
                : t('{n} 星', { n: f.rating })}
          <br />
          {errorText(f.reason)}
        </p>
      ))}
      <div className="settings-row">
        <button
          className="button"
          onClick={() => {
            session.dismissFailures()
            close()
          }}
        >
          {t('移除待办记录')}
        </button>
        <button
          className="button primary"
          onClick={() => {
            session.retry()
            close()
          }}
        >
          <RotateCw />
          {t('重试')}
        </button>
      </div>
    </Dialog>
  )
}
export function WheelChoice({ mode, change }: { mode: WheelMode; change: (v: WheelMode) => void }) {
  return (
    <div className="segmented" role="group" aria-label={t('全屏滚轮操作')}>
      {(['zoom', 'page'] as const).map((key) => (
        <button
          type="button"
          key={key}
          data-wheel={key}
          aria-pressed={mode === key}
          className={mode === key ? 'selected' : ''}
          onClick={() => change(key)}
        >
          {key === 'zoom' ? t('缩放') : t('翻页')}
        </button>
      ))}
    </div>
  )
}

export function WheelDialog({ close }: { close: (value?: WheelMode) => void }) {
  const [selection, select] = useState<WheelMode>('zoom')
  return (
    <Dialog title={t('全屏滚轮操作')} close={() => close()}>
      <div className="wheel-choice">
        <WheelChoice mode={selection} change={select} />
        <p className="muted">{t('可在「设置 → 通用」中更改。')}</p>
        <button
          className="button primary"
          type="button"
          data-initial-focus
          data-action="confirm-wheel"
          onClick={() => close(selection)}
        >
          {t('确定')}
        </button>
      </div>
    </Dialog>
  )
}

const settingsTabs = [
  ['general', '通用'],
  ['editors', '外部程序'],
  ['plugins', '图像插件'],
  ['performance', '性能与缓存'],
  ['about', '关于'],
] as const
export type SettingsTab = (typeof settingsTabs)[number][0]

type SettingsProps = {
  tone: LoupeTone
  setTone: (id: LoupeTone['id']) => void
  wheel: WheelMode
  setWheel: (mode: WheelMode) => void
  initialTab: SettingsTab
  loading: Limits
  cachePath: string
  apply: (options: Limits) => Promise<void>
  updates: Updates
  theme: Theme
  setTheme: (v: Theme) => void
  textScale: number
  setTextScale: (v: number) => void
  uiScale: number
  setUIScale: (v: number) => void
  pluginSettings: PluginSettings
  pluginLocked: boolean
  togglePlugin: (name: string) => void
  plugins: string[]
  canonId?: number | null
  canon: CanonSettings
  setCanon: (value: CanonSettings) => void
  errors: string[]
  editors: Editor[]
  setEditors: (e: Editor[]) => void
  close: () => void
  clear: () => Promise<void>
  advance: boolean
  setAdvance: (v: boolean) => void
  showNames: boolean
  setNames: (v: boolean) => void
}
export function Settings(p: SettingsProps) {
  const { preference, locale } = useLanguage()
  const [tab, select] = useState(p.initialTab)
  const [saving, setSaving] = useState(false)
  async function add() {
    const path = await open({
      filters: [{ name: t('Windows 程序'), extensions: ['exe'] }],
      title: t('添加外部程序'),
    })
    if (!path || p.editors.some((e) => e.path.toLowerCase() === path.toLowerCase())) return
    p.setEditors([...p.editors, { name: base(path).replace(/\.exe$/i, ''), path }])
  }
  return (
    <Dialog title={t('设置')} close={p.close} locked={p.updates.installing || saving}>
      <div className="settings-tabs">
        {settingsTabs.map(([id, label]) => (
          <button
            key={id}
            className={id === tab ? 'tab selected' : 'tab'}
            data-action={id === 'about' ? 'updates' : id}
            disabled={p.updates.installing || saving}
            onClick={() => select(id)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      {tab === 'general' && (
        <>
          <IconHeader icon={<SlidersHorizontal />}>{t('界面与选片')}</IconHeader>
          <label className="settings-row">
            <span>{t('界面语言')}</span>
            <select data-setting="language" value={preference} onChange={(e) => setLanguage(e.target.value)}>
              <option value="system">
                {t('跟随系统')}
                {preference === 'system' && ' · ' + languages[locale]}
              </option>
              {Object.entries(languages).map(([tag, name]) => (
                <option key={tag} value={tag} lang={tag}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <div className="settings-row">
            <span>{t('外观')}</span>
            <div className="segmented">
              {(['system', 'light', 'dark'] as Theme[]).map((mode, i) => (
                <button
                  data-theme-choice={mode}
                  key={mode}
                  onClick={() => p.setTheme(mode)}
                  className={p.theme === mode ? 'selected' : ''}
                >
                  {[<Monitor />, <Sun />, <Moon />][i]}
                  {[t('跟随系统'), t('亮色'), t('暗色')][i]}
                </button>
              ))}
            </div>
          </div>
          <label className="settings-row">
            <span>{t('界面缩放')}</span>
            <select
              data-setting="ui-scale"
              aria-label={t('界面缩放')}
              value={p.uiScale}
              onChange={(e) => p.setUIScale(Number(e.target.value))}
            >
              {uiScales.map((scale) => (
                <option key={scale} value={scale}>
                  {scale}%
                </option>
              ))}
            </select>
          </label>
          <label className="settings-row">
            <span>
              {t('文字大小')} <kbd>Ctrl +</kbd> <kbd>Ctrl −</kbd> <kbd>Ctrl 0</kbd>
            </span>
            <select
              data-setting="text-scale"
              aria-label={t('文字大小')}
              value={p.textScale}
              onChange={(e) => p.setTextScale(Number(e.target.value))}
            >
              {textScales.map((scale) => (
                <option key={scale} value={scale}>
                  {scale}%
                </option>
              ))}
            </select>
          </label>
          <div className="settings-row tone-setting">
            <span>
              {t('全屏背景')}
              <small>{t(p.tone.name)}</small>
            </span>
            <div className="tone-options" role="group" aria-label={t('全屏背景')}>
              {loupeTones.map(({ id, name }) => (
                <button
                  type="button"
                  key={id}
                  aria-label={t(name)}
                  title={t(name)}
                  aria-pressed={p.tone.id === id}
                  data-loupe-tone={id}
                  onClick={() => p.setTone(id)}
                >
                  <span className="tone-sample">{p.tone.id === id && <Check />}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="settings-row">
            <span>{t('全屏滚轮操作')}</span>
            <WheelChoice mode={p.wheel} change={p.setWheel} />
          </div>
          <label className="settings-row">
            {t('网格始终显示文件名')}
            <input type="checkbox" checked={p.showNames} onChange={(e) => p.setNames(e.target.checked)} />
          </label>
          <label className="settings-row">
            {t('单张打星后自动前进')}
            <input type="checkbox" checked={p.advance} onChange={(e) => p.setAdvance(e.target.checked)} />
          </label>
          <p className="muted">
            {t(
              '空格切换全屏，点击照片查看 100% 细节。使用 1–5 评星，按反引号键清除，Ctrl + Z 撤销上次元数据编辑。',
            )}
          </p>
        </>
      )}
      {tab === 'editors' && (
        <>
          <IconHeader icon={<ExternalLink />}>{t('外部程序')}</IconHeader>
          <p className="muted">{t('按 R 将所选原片交给第一项。每张照片作为一个独立的文件路径参数传入。')}</p>
          {p.editors.map((e, i) => (
            <div key={e.path} className="settings-row editor">
              <div>
                <b>
                  {e.name} {!i && <kbd>R</kbd>}
                </b>
                <small>{e.path}</small>
              </div>
              {i > 0 && (
                <button
                  className="icon"
                  title={t('设为默认')}
                  onClick={() => p.setEditors([e, ...p.editors.filter((x) => x !== e)])}
                >
                  <ArrowUp />
                </button>
              )}
              <button
                className="icon"
                title={t('移除')}
                onClick={() => p.setEditors(p.editors.filter((x) => x !== e))}
              >
                <Trash2 />
              </button>
            </div>
          ))}
          <button className="button" onClick={add}>
            <Plus />
            {t('添加外部程序')}
          </button>
        </>
      )}
      {tab === 'plugins' && (
        <>
          <IconHeader icon={<Puzzle />}>{t('图像插件')}</IconHeader>
          {p.plugins.map((name, i) => (
            <PluginRow key={name} name={name} slot={i + 1} settings={p} />
          ))}
          <div className="plugin-default">
            <Check /> Windows WIC · {t('默认后端')}
          </div>
          {!p.plugins.length && <p>{t('未发现附加插件，使用 Windows 原生解码。')}</p>}
          {p.errors.map((s) => (
            <p className="warning" key={s}>
              {errorText(s)}
            </p>
          ))}
          <p className="muted">
            {t(
              '从程序旁的 plugins 文件夹加载 DLL。只安装可信插件，增删后请重启。无法处理的照片交由 Windows 打开。',
            )}
          </p>
        </>
      )}
      {tab === 'performance' && <Performance {...p} saving={saving} setSaving={setSaving} />}
      {tab === 'about' && <AboutSettings updates={p.updates} />}
    </Dialog>
  )
}

function PluginRow({ name, slot, settings }: { name: string; slot: number; settings: SettingsProps }) {
  const [open, expand] = useState(false)
  const enabled = pluginEnabled(settings.pluginSettings, name)
  const canon = slot === settings.canonId
  const id = 'plugin-details-' + slot
  return (
    <section className="plugin-row" data-plugin={name}>
      <div className="plugin-header">
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => expand(!open)}>
          <ChevronRight />
          {canon ? <Aperture /> : <Puzzle />}
          <strong className="truncate">{name}</strong>
          <span className="muted truncate">{canon ? t('佳能 HDR 查看帮助') : t('图像插件')}</span>
        </button>
        <input
          className="plugin-switch"
          type="checkbox"
          role="switch"
          aria-label={name}
          title={t(enabled ? '已启用' : '已停用')}
          checked={enabled}
          disabled={settings.pluginLocked}
          onChange={() => settings.togglePlugin(name)}
        />
      </div>
      <div id={id} hidden={!open}>
        {open &&
          (canon ? (
            <CanonPanel value={settings.canon} change={settings.setCanon} enabled={enabled} />
          ) : (
            <div className="plugin-info">{name}.dll · ABI V2</div>
          ))}
      </div>
    </section>
  )
}

function CanonPanel({
  value,
  change,
  enabled,
}: {
  value: CanonSettings
  change: (v: CanonSettings) => void
  enabled: boolean
}) {
  const update = (fields: Partial<CanonSettings>) => change(canonSettings({ ...value, ...fields }))
  return (
    <fieldset className="canon-settings" disabled={!enabled} aria-label={t('佳能 HDR 查看帮助')}>
      <label className="settings-row">
        {t('应用范围')}
        <select
          data-setting="canon-screens"
          value={value.screens}
          onChange={(e) => update({ screens: e.target.value as CanonSettings['screens'] })}
        >
          <option value="sdr">{t('仅 SDR 屏幕')}</option>
          <option value="all">{t('所有屏幕')}</option>
          <option value="off">{t('关闭')}</option>
        </select>
      </label>
      {value.screens !== 'off' && (
        <>
          <label className="settings-row">
            {t('曲线选择')}
            <select
              data-setting="canon-mode"
              value={value.mode}
              onChange={(e) => update({ mode: e.target.value as CanonSettings['mode'] })}
            >
              <option value="file">{t('自动识别拍摄机型')}</option>
              <option value="camera">{t('指定机型')}</option>
              <option value="manual">{t('手动指定曲线')}</option>
            </select>
          </label>
          {value.mode === 'camera' && (
            <label className="settings-row">
              {t('佳能机型')}
              <select
                data-setting="canon-camera"
                value={value.camera}
                onChange={(e) => update({ camera: e.target.value })}
              >
                {models.map((model) => (
                  <option key={model}>{model}</option>
                ))}
              </select>
            </label>
          )}
          {value.mode === 'manual' && (
            <>
              <label className="settings-row">
                {t('曲线类型')}
                <select
                  data-setting="canon-type"
                  value={value.type}
                  onChange={(e) => update({ type: Number(e.target.value) })}
                >
                  {[1, 2, 3].map((type) => (
                    <option key={type} value={type}>
                      Type {type}
                    </option>
                  ))}
                </select>
              </label>
              <label className="settings-row">
                {t('峰值码值')}
                <select
                  data-setting="canon-peak"
                  value={value.peak}
                  onChange={(e) => update({ peak: Number(e.target.value) })}
                >
                  {peaks[value.type - 1].map((peak) => (
                    <option key={peak}>{peak}</option>
                  ))}
                </select>
              </label>
            </>
          )}
          <label className="settings-row">
            {t('颜色转换')}
            <select
              data-setting="canon-optimized"
              value={Number(value.optimized)}
              onChange={(e) => update({ optimized: e.target.value === '1' })}
            >
              <option value={1}>{t('已优化')}</option>
              <option value={0}>{t('准确')}</option>
            </select>
          </label>
          <label className="settings-row">
            {t('转换并行度')}
            <select
              data-setting="canon-lanes"
              value={value.lanes}
              onChange={(e) => update({ lanes: Number(e.target.value) })}
            >
              <option value={0}>{t('自动')} (CPU / GPU)</option>
              {Array.from({ length: 16 }, (_, i) => (
                <option key={i} value={i + 1}>
                  CPU × {i + 1}
                </option>
              ))}
            </select>
          </label>
          {value.mode !== 'manual' && <p className="muted">{t('逐张读取峰值码值，缺失时使用 721。')}</p>}
        </>
      )}
      <div className="canon-footer">
        <span className="muted">
          {t('仅对支持的佳能 HDR 照片生效。停留后切换为 SDR 预览。直方图按屏幕模式采样原图预览。')}
        </span>
        <button
          type="button"
          className="button"
          data-action="canon-reset"
          onClick={() => change(defaultCanon)}
        >
          <RotateCcw size={14} />
          {t('恢复默认')}
        </button>
      </div>
    </fieldset>
  )
}

function Performance(p: SettingsProps & { saving: boolean; setSaving: (v: boolean) => void }) {
  const current = useSyncExternalStore(queue.subscribe, queue.snapshot)
  const [draft, edit] = useState(p.loading)
  const [error, fail] = useState('')
  const [cleared, setCleared] = useState(false)
  function setting(key: keyof typeof ranges, label: string, unit?: string) {
    const [, min, max] = ranges[key]
    return (
      <label>
        <span>
          {label}
          {unit && <small> · {unit}</small>}
        </span>
        <input
          type="number"
          data-setting={key}
          required
          step={1}
          min={min}
          max={max}
          value={Number.isNaN(draft[key]) ? '' : draft[key]}
          onChange={(e) => edit({ ...draft, [key]: e.currentTarget.valueAsNumber })}
          onBlur={(e) => {
            const n = e.currentTarget.valueAsNumber
            if (key === 'parallel' && n > draft.maximum && n <= max) edit({ ...draft, maximum: n })
            if (key === 'maximum' && n < draft.parallel && n >= min) edit({ ...draft, parallel: n })
          }}
        />
      </label>
    )
  }
  const path = draft.location
    ? draft.location.replace(/[\\/]+$/, '') + '\\FastHeifViewer\\previews-v1'
    : (!p.loading.location && p.cachePath) || t('默认位置')
  return (
    <form
      className="performance"
      onSubmit={async (e) => {
        e.preventDefault()
        fail('')
        p.setSaving(true)
        try {
          await p.apply(limits(draft))
        } catch (err) {
          fail(t('缓存目录不可用') + ' · ' + errorText(err))
        } finally {
          p.setSaving(false)
        }
      }}
    >
      <fieldset disabled={p.saving}>
        <IconHeader icon={<Gauge />}>{t('文件加载')}</IconHeader>
        <label className="settings-row auto-load">
          <span>
            {t('自动调节加载')}
            <small className="muted">{t('根据加载耗时和滚动速度调整并行数与预加载张数。')}</small>
          </span>
          <input
            type="checkbox"
            data-setting="auto"
            checked={draft.auto}
            onChange={(e) => edit({ ...draft, auto: e.currentTarget.checked })}
          />
        </label>
        <div className="limit-grid">
          {draft.auto ? (
            <label>
              {t('后台并行数')}
              <output data-setting="parallel">{p.loading.auto ? current.parallel : t('自动')}</output>
            </label>
          ) : (
            setting('parallel', t('后台并行数'))
          )}
          {setting('maximum', t('并行总上限'))}
          {setting('grid', draft.auto ? t('网格预加载上限') : t('网格预加载张数'))}
          {setting('loupe', draft.auto ? t('单图预加载上限') : t('单图预加载张数'))}
          {setting('network', t('网络盘并行上限'))}
          {setting('removable', t('可移动磁盘并行上限'))}
          {setting('indexers', t('索引并行上限'))}
          {setting('memory', t('内存缓存'), 'MiB')}
        </div>
        <p className="muted">{t('优先加载可见照片。预加载设为 0 可关闭。')}</p>
        <IconHeader icon={<HardDrive />}>{t('预览与索引缓存')}</IconHeader>
        <div className="cache-location">
          <span dir="auto" title={path}>
            {path}
          </span>
          <button
            type="button"
            className="button"
            data-action="cache-folder"
            title={t('选择文件夹…')}
            aria-label={t('选择文件夹…')}
            onClick={async () => {
              try {
                const dir = await open({
                  directory: true,
                  defaultPath: draft.location || undefined,
                  title: t('选择文件夹…'),
                })
                if (dir) edit({ ...draft, location: dir })
              } catch (err) {
                fail(errorText(err))
              }
            }}
          >
            <FolderOpen />
          </button>
          <button
            type="button"
            className="icon"
            title={t('默认位置')}
            aria-label={t('默认位置')}
            disabled={!draft.location}
            onClick={() => edit({ ...draft, location: '' })}
          >
            <RotateCcw />
          </button>
        </div>
        <div className="limit-grid">
          {setting('disk', t('磁盘上限'), 'MiB')}
          {setting('days', t('过期天数'))}
        </div>
        <p className="muted">{t('从生成时算起，0 表示不过期。更换目录不会移动旧缓存。')}</p>
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
        {cleared && (
          <span className="good" role="status">
            {t('已清理本地缓存')}
          </span>
        )}
        <div className="performance-actions">
          <button type="button" className="button" onClick={() => edit(limits())}>
            {t('恢复默认')}
          </button>
          <button
            type="button"
            className="button"
            data-action="clear-cache"
            disabled={!p.cachePath || draft.location !== p.loading.location}
            onClick={async () => {
              fail('')
              setCleared(false)
              p.setSaving(true)
              try {
                await p.clear()
                setCleared(true)
              } catch (error) {
                fail(errorText(error))
              } finally {
                p.setSaving(false)
              }
            }}
          >
            <Trash2 />
            {t('清理缓存')}
          </button>
          <span className="spacer" />
          <button type="submit" className="button primary">
            {t('应用设置')}
          </button>
        </div>
      </fieldset>
    </form>
  )
}
