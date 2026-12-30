import catalog from './canon-models.json' with { type: 'json' }

export const { models, peaks } = catalog
export type CanonSettings = {
  screens: 'off' | 'sdr' | 'all'
  mode: 'file' | 'camera' | 'manual'
  camera: string
  type: number
  peak: number
  optimized: boolean
  lanes: number
}
export const defaultCanon: CanonSettings = {
  screens: 'sdr',
  mode: 'file',
  camera: models[0],
  type: 3,
  peak: 721,
  optimized: true,
  lanes: 0,
}

export function canonSettings(saved?: Partial<CanonSettings> | null): CanonSettings {
  const type = saved?.type === 1 || saved?.type === 2 ? saved.type : 3
  const lanes = saved?.lanes ?? 0
  return {
    screens: saved?.screens === 'off' || saved?.screens === 'all' ? saved.screens : 'sdr',
    mode: saved?.mode === 'camera' || saved?.mode === 'manual' ? saved.mode : 'file',
    camera: saved?.camera && models.includes(saved.camera) ? saved.camera : models[0],
    type,
    peak: saved?.peak && peaks[type - 1].includes(saved.peak) ? saved.peak : 721,
    optimized: saved?.optimized !== false,
    lanes: Number.isInteger(lanes) && lanes >= 1 && lanes <= 16 ? lanes : 0,
  }
}

// Only active parameters affect the cache. The plug-in always verifies the file,
// even when the user has overridden the camera or curve.
export function canonOptions(settings: CanonSettings, hdr: boolean, backend?: number | null) {
  if (!backend || settings.screens === 'off' || (hdr && settings.screens === 'sdr')) return
  const { mode, camera, type, peak, optimized, lanes } = settings
  return {
    backend,
    options: {
      camera: mode === 'camera' ? models.indexOf(camera) + 1 : 0,
      type: mode === 'manual' ? type : 0,
      peak: mode === 'manual' ? peak : 721,
      optimized: Number(optimized),
      lanes,
    },
  }
}
export type Assist = NonNullable<ReturnType<typeof canonOptions>>
