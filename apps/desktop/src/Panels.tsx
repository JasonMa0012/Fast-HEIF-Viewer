import { t, setLanguage, useLanguage, errorText } from './i18n'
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
  Image,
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
import type { Editor, Theme } from './model'
import type { Session } from './session'
import { UpdateSettings, type Updates } from './Updates'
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
    const input = el.querySelector<HTMLInputElement>('input[type=text]')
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
type SettingsProps = {
  initialTab?: number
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
  enabled: boolean
  setEnabled: (v: boolean) => void
  plugins: string[]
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
  const [tab, select] = useState(p.initialTab ?? 0)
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
        {[t('通用'), t('外部程序'), t('图像插件'), t('更新'), t('性能与缓存')].map((label, i) => (
          <button
            key={i}
            className={i === tab ? 'tab selected' : 'tab'}
            data-action={i === 3 ? 'updates' : i === 4 ? 'performance' : undefined}
            disabled={p.updates.installing || saving}
            onClick={() => select(i)}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === 0 && (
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
      {tab === 1 && (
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
      {tab === 3 && <UpdateSettings updates={p.updates} />}
      {tab === 4 && <Performance {...p} saving={saving} setSaving={setSaving} />}
      {tab === 2 && (
        <>
          <IconHeader icon={<Puzzle />}>{t('图像插件')}</IconHeader>
          <div className="settings-row">
            <span>
              <Image size={15} /> Windows WIC
            </span>
            <span className="good">
              <Check size={14} /> {t('默认后端')}
            </span>
          </div>
          <label className="settings-row">
            {t('启用已安装的预览插件')}
            <input type="checkbox" checked={p.enabled} onChange={(e) => p.setEnabled(e.target.checked)} />
          </label>
          {p.plugins.map((name) => (
            <div className="settings-row" key={name}>
              <span>
                <Aperture size={15} /> {name}
              </span>
              <span className="muted">{p.enabled ? t('已启用') : t('已停用')}</span>
            </div>
          ))}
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
    </Dialog>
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
