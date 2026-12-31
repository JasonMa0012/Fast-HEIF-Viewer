import { useCallback, useEffect, useRef, useState } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { ArrowUpCircle, ChevronDown, Download, ExternalLink, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { bundle } from '../src-tauri/tauri.conf.json'
import license from '../../../LICENSE?raw'
import { errorText, t } from './i18n'
import { persist, read, usePreference } from './session'

type Release = { version: string; notes: string; source: string }
type Phase = 'idle' | 'checking' | 'installing' | 'restarting'
const lastCheckKey = 'last-update-check'

function updateError(code: string) {
  switch (code) {
    case 'network':
      return t('无法连接更新服务，请检查网络后重试')
    case 'invalid':
      return t('更新包或签名无效，已取消更新')
    case 'busy':
      return t('另一项更新正在进行中')
    case 'readonly':
      return t('安装目录不可写，请检查权限')
    case 'install':
      return t('更新失败，请重试或手动安装')
    default:
      return errorText(code)
  }
}

export function useUpdates(
  { skipAutoUpdate, storeManaged }: { skipAutoUpdate: boolean; storeManaged: boolean },
  blocker: () => string,
) {
  const [automatic, setAutomatic] = usePreference('auto-update', true)
  const [current, setCurrent] = useState('')
  const [release, setRelease] = useState<Release | null>()
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState('')
  const [dismissed, dismiss] = useState(false)
  // The native close handler must see the lock even before React renders.
  const operation = useRef<'check' | 'install' | null>(null)
  const check = useCallback(async (silent = false) => {
    if (operation.current) return
    operation.current = 'check'
    setPhase('checking')
    setError('')
    try {
      persist(lastCheckKey, Date.now())
      const next = await invoke<Release | null>('check_update')
      setRelease(next)
      dismiss(false)
    } catch (e) {
      if (!silent) {
        setRelease(undefined)
        setError(String(e))
      }
    } finally {
      operation.current = null
      setPhase('idle')
    }
  }, [])
  useEffect(() => {
    void getVersion()
      .then(setCurrent)
      .catch(() => {})
  }, [])
  useEffect(() => {
    if (storeManaged || skipAutoUpdate || !automatic) return
    const timer = window.setTimeout(() => {
      const age = Date.now() - read(lastCheckKey, 0)
      if (age < 0 || age >= 86_400_000) void check(true)
    }, 5000)
    return () => clearTimeout(timer)
  }, [storeManaged, skipAutoUpdate, automatic, check])

  async function install() {
    if (operation.current || !release || blocker()) return
    operation.current = 'install'
    setPhase('installing')
    setError('')
    try {
      // Only the native updater may choose and verify the package. Keep the
      // modal locked through a successful handoff until this process exits.
      await invoke('install_update')
      setPhase('restarting')
    } catch (e) {
      operation.current = null
      setPhase('idle')
      setError(String(e))
    }
  }
  return {
    storeManaged,
    automatic,
    setAutomatic,
    current,
    release,
    phase,
    installing: phase === 'installing' || phase === 'restarting',
    locked: () => operation.current === 'install',
    error,
    check,
    install,
    blocker: blocker(),
    openReleases: () => invoke('open_releases').catch((e) => setError(String(e))),
    dismissed,
    dismiss,
  }
}

export type Updates = ReturnType<typeof useUpdates>

export function UpdateNotice({ updates, show }: { updates: Updates; show: () => void }) {
  if (!updates.release || updates.dismissed) return null
  return (
    <div className="update-notice">
      <button data-action="show-update" onClick={show}>
        <ArrowUpCircle />
        {t('发现新版本 {version}', { version: updates.release.version })}
      </button>
      <button
        className="icon"
        data-action="dismiss-update"
        aria-label={t('关闭更新提示')}
        onClick={() => updates.dismiss(true)}
      >
        <X />
      </button>
    </div>
  )
}

function ProjectInfo({ disabled }: { disabled: boolean }) {
  const [failed, setFailed] = useState(false)
  async function openProject() {
    setFailed(false)
    try {
      await invoke('open_project')
    } catch {
      setFailed(true)
    }
  }
  return (
    <>
      <div className="settings-row project-row">
        <span>{t('项目地址')}</span>
        <button data-action="open-project" disabled={disabled} onClick={openProject}>
          <span>{bundle.homepage}</span>
          <ExternalLink />
        </button>
      </div>
      {failed && (
        <p role="alert" className="warning">
          {t('无法打开项目地址')}
        </p>
      )}
      <details className="project-license">
        <summary className="settings-row">
          {t('许可')}
          <span>
            MIT License <ChevronDown />
          </span>
        </summary>
        <pre lang="en" tabIndex={0}>
          {license}
        </pre>
      </details>
    </>
  )
}

export function AboutSettings({ updates: u }: { updates: Updates }) {
  const checking = u.phase === 'checking'
  const version = (
    <div>
      <b>FastHeifViewer</b>
      <div className="update-current muted">
        {t('当前版本')} · {u.current || '—'}
      </div>
    </div>
  )
  if (u.storeManaged) {
    return (
      <section className="updates">
        <div className="settings-row">{version}</div>
        <p role="status">{t('请在 Microsoft Store 中检查更新。')}</p>
        <ProjectInfo disabled={false} />
      </section>
    )
  }
  return (
    <section className="updates">
      <div className="settings-row">
        {version}
        <button
          className="button"
          data-action="check-update"
          disabled={u.phase !== 'idle'}
          onClick={() => void u.check()}
        >
          {checking ? <LoaderCircle className="spinning" /> : <RefreshCw />}
          {checking ? t('正在检查更新…') : t('检查更新')}
        </button>
      </div>
      <label className="settings-row">
        {t('启动时自动检查更新（每天最多一次）')}
        <input
          type="checkbox"
          data-setting="auto-update"
          checked={u.automatic}
          disabled={u.installing}
          onChange={(e) => u.setAutomatic(e.target.checked)}
        />
      </label>
      <div role="status">
        {!checking && u.release === null && <p className="good">{t('已是最新版本')}</p>}
        {u.error && (
          <div className="update-error">
            <p className="warning">{updateError(u.error)}</p>
            <button className="button" data-action="open-releases" onClick={u.openReleases}>
              <ExternalLink />
              {t('在 GitHub 查看版本')}
            </button>
          </div>
        )}
        {u.installing && (
          <p className="update-progress">
            <LoaderCircle className="spinning" />
            {u.phase === 'installing' ? t('正在下载并验证更新…') : t('正在重启…')}
          </p>
        )}
      </div>
      {u.release && !checking && !u.installing && (
        <div className="update-available">
          <h3>{t('发现新版本 {version}', { version: u.release.version })}</h3>
          {u.release.notes && (
            <>
              <b>{t('更新日志')}</b>
              <p className="update-notes" tabIndex={0}>
                {u.release.notes}
              </p>
            </>
          )}
          <p className={u.blocker ? 'warning' : 'muted'}>
            {u.blocker || t('验证通过后将安装更新并重启 FastHeifViewer。')}
          </p>
          <button
            className="button primary"
            data-action="install-update"
            disabled={!!u.blocker}
            onClick={() => void u.install()}
          >
            <Download />
            {t('下载并重启')}
          </button>
        </div>
      )}
      <ProjectInfo disabled={u.installing} />
    </section>
  )
}
