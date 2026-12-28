import { invoke } from '@tauri-apps/api/core'
import { useSyncExternalStore } from 'react'
import { isLocale, resolveLanguage, type Locale, type Preference } from './locale'
import type en from './locales/en.json'

const messages = import.meta.glob<typeof en>('./locales/*.json', { import: 'default' })
const diagnostics = import.meta.glob<Record<string, string>>('./locales/errors/*.json', { import: 'default' })
let strings: typeof en | undefined
let table: Record<string, string> = {}
let nativeTemplates: ReturnType<typeof compileTemplates> = []
let request = 0
type Key = keyof typeof en
type Args = Record<string, string | number>
const storageKey = 'fhv.language'
let system: Locale = 'en'
let state: { preference: Preference; locale: Locale } = { preference: 'system', locale: system }
const listeners = new Set<() => void>()
function subscribe(callback: () => void) {
  listeners.add(callback)
  return () => {
    listeners.delete(callback)
  }
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, () => state)
}

async function apply(preference: Preference) {
  const ticket = ++request
  let locale = preference === 'system' ? system : preference
  if (document.documentElement.lang === locale && preference === state.preference) return
  let labels: typeof en | undefined
  let errors: Record<string, string> = {}
  if (locale !== 'zh-CN') {
    try {
      ;[labels, errors] = await Promise.all([
        messages['./locales/' + locale + '.json'](),
        diagnostics['./locales/errors/' + locale + '.json'](),
      ])
    } catch (e) {
      console.error(e)
      locale = 'zh-CN'
    }
  }
  if (ticket !== request) return
  strings = labels
  table = errors
  nativeTemplates = compileTemplates(errors)
  document.documentElement.lang = locale
  state = { preference, locale }
  listeners.forEach((notify) => notify())
}

export function setLanguage(value: string) {
  const preference = isLocale(value) ? value : 'system'
  localStorage.setItem(storageKey, JSON.stringify(preference))
  void apply(preference)
}

async function detect() {
  const tags = await invoke<string[]>('system_languages').catch(() => [])
  system = resolveLanguage(tags.length ? tags : navigator.languages)
}

export async function initializeLanguage() {
  await detect()
  let value: unknown
  try {
    value = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
  } catch {
    // Ignore an invalid preference and keep following Windows.
  }
  await apply(isLocale(value) ? value : 'system')
  window.addEventListener('languagechange', async () => {
    await detect()
    await apply(state.preference)
  })
}

// Message keys are also the Simplified Chinese source text. Interpolate once,
// after translating, so a file name or title never becomes a translation key.
export function t(key: Key, args?: Args): string {
  const text = strings?.[key] ?? key
  return args ? text.replace(/\{(\w+)\}/g, (_, name: string) => String(args[name])) : text
}

// Only for UI-owned enumerations, never for arbitrary metadata or paths.
export function caption(key: string) {
  return strings && Object.hasOwn(strings, key) ? t(key as Key) : key
}

export function numberText(n: number, digits?: number) {
  return n.toLocaleString(
    state.locale,
    digits === undefined
      ? {}
      : {
          minimumFractionDigits: digits,
          maximumFractionDigits: digits,
        },
  )
}

// Rust also returns diagnostics persisted by earlier releases. Match whole
// messages at display time, preserving paths, HRESULTs and OS error details.
function compileTemplates(entries: Record<string, string>) {
  return Object.keys(entries)
    .filter((key) => key.includes('{0}'))
    .map((key) => {
      const pattern = key
        .split(/\{\d\}/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('(.+?)')
      return { key, regex: new RegExp('^' + pattern + '$', 's') }
    })
}

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (state.locale === 'zh-CN' || !/\p{Script=Han}/u.test(message)) return message
  function translate(text: string): string {
    if (strings && Object.hasOwn(strings, text)) return caption(text)
    if (Object.hasOwn(table, text)) return table[text]
    for (const { key, regex } of nativeTemplates) {
      const match = regex.exec(text)
      if (match) return table[key].replace(/\{(\d)\}/g, (_, n: string) => match[+n + 1])
    }
    for (const prefix of [
      '无法访问文件夹',
      '无法读取',
      '无法读取原文件',
      '启动失败',
      '创建文件夹失败',
      '无法移入回收站',
      '无法连接 Photoshop，请检查安装或关闭未处理的对话框',
      'HIF 转换失败',
    ]) {
      if (text.startsWith(prefix + ' ')) return caption(prefix) + text.slice(prefix.length)
    }
    const suffix = '为只读、重解析点或非常规文件'
    if (text.endsWith(' ' + suffix)) return text.slice(0, -suffix.length) + t(suffix)
    return text
  }
  const divider = message.indexOf(' · ')
  if (divider > 0 && /^[A-Za-z]:\\|^\\\\/.test(message))
    return message.slice(0, divider + 3) + translate(message.slice(divider + 3))
  return translate(message)
}
