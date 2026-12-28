export const languages = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  it: 'Italiano',
  'pt-BR': 'Português (Brasil)',
  ru: 'Русский',
} as const

export type Locale = keyof typeof languages
export type Preference = 'system' | Locale

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(languages, value)
}

export function resolveLanguage(tags: readonly string[]): Locale {
  for (const tag of tags) {
    try {
      const locale = new Intl.Locale(tag.replaceAll('_', '-'))
      if (locale.language === 'zh') return locale.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN'
      if (locale.language === 'pt') return 'pt-BR'
      if (isLocale(locale.language)) return locale.language
    } catch {
      // A malformed OS preference must not hide later entries.
    }
  }
  return 'en'
}
