import { t } from './i18n'
import { invoke } from '@tauri-apps/api/core'
import { Camera, FolderSearch, Image as ImageIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Photo } from './model'
import { Dialog } from './Panels'

type Selection = { album: number; ids: number[] }
export type RunPlugin = {
  id: 'photoshop' | 'cameraRaw' | 'explorer'
  name: string
  icon: ReactNode
  accepts: (p: Photo) => boolean
  run: (selection: Selection, convertHif: boolean) => Promise<boolean | void>
}

// Built-ins are independent of the user's removable EXE list and decoder DLLs.
export const explorer: RunPlugin = {
  id: 'explorer',
  name: '使用资源管理器打开',
  icon: <FolderSearch />,
  accepts: () => true,
  run: (selection) => invoke('reveal_files', selection),
}

export const runPlugins: RunPlugin[] = [
  {
    id: 'photoshop',
    name: '使用 PS 打开',
    icon: <ImageIcon />,
    accepts: (p) => p.image || /\.ps[db]$/i.test(p.name),
    run: (selection) => invoke('open_photoshop', selection),
  },
  {
    id: 'cameraRaw',
    name: '使用 PS Camera Raw 打开',
    icon: <Camera />,
    accepts: (p) => p.image && (p.raw || /\.(hif|hei[cf]|jpe?g|jpe|jfif|tiff?|jxl|avif)$/i.test(p.name)),
    run: (selection, convertHif) => invoke('open_camera_raw', { ...selection, convertHif }),
  },
  explorer,
]

export type Conversion = { count: number; proceed: () => void }

export function ConfirmConversion({ request, close }: { request: Conversion; close: () => void }) {
  return (
    <Dialog title={t('用 Camera Raw 打开 HIF')} close={close}>
      <p>{t('将用 HIFtoACR 在 {n} 张 HIF 原片旁创建或复用 _ACR.jxl 工作副本。', { n: request.count })}</p>
      <p className="muted">
        {t(
          '逐张处理，保留原片。已有副本的像素不匹配时会停止。取消编辑会保留已生成的副本，并停止处理剩余照片。',
        )}
      </p>
      <div className="actions">
        <button className="button" onClick={close}>
          {t('取消')}
        </button>
        <button
          className="button primary"
          onClick={() => {
            close()
            request.proceed()
          }}
        >
          {t('继续打开')}
        </button>
      </div>
    </Dialog>
  )
}
