export type PluginSettings = { defaultEnabled: boolean; exceptions: string[] }

// Previous profiles stored one boolean. Keep it as the default even for
// temporarily absent DLLs, and remember only the user's per-plugin overrides.
export function pluginSettings(saved: boolean | Partial<PluginSettings> | null): PluginSettings {
  if (typeof saved === 'boolean') return { defaultEnabled: saved, exceptions: [] }
  const names = Array.isArray(saved?.exceptions) ? saved.exceptions : []
  return {
    defaultEnabled: saved?.defaultEnabled !== false,
    exceptions: [...new Set(names.filter((n) => typeof n === 'string' && n).map((n) => n.toLowerCase()))],
  }
}

export function pluginEnabled(settings: PluginSettings, name: string) {
  return settings.defaultEnabled !== settings.exceptions.includes(name.toLowerCase())
}

export function togglePlugin(settings: PluginSettings, name: string): PluginSettings {
  const key = name.toLowerCase()
  const exceptions = new Set(settings.exceptions)
  if (!exceptions.delete(key)) exceptions.add(key)
  return { ...settings, exceptions: [...exceptions] }
}
