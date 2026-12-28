import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { languages, resolveLanguage, isLocale } from './locale.ts'

test('Windows UI language priority, Chinese scripts, regional aliases and fallback', () => {
  for (const [tags, expected] of [
    [['zh-Hant-CN'], 'zh-TW'],
    [['zh-Hans-HK'], 'zh-CN'],
    [['zh-HK'], 'zh-TW'],
    [['zh_MO'], 'zh-TW'],
    [['zh-SG'], 'zh-CN'],
    [['zh'], 'zh-CN'],
    [['PT_pt'], 'pt-BR'],
    [['xx', 'es-MX', 'fr-CA'], 'es'],
    [['invalid locale', 'de-AT'], 'de'],
    [['en-GB', 'zh-TW'], 'en'],
    [['nl-NL'], 'en'],
    [[], 'en'],
  ])
    assert.equal(resolveLanguage(tags), expected)
  for (const tag of Object.keys(languages)) assert.equal(resolveLanguage([tag]), tag)
  for (const bad of ['system', 'toString', '__proto__', null, 12]) assert.equal(isLocale(bad), false)
})

for (const directory of ['locales', 'locales/errors']) {
  test(directory + ' has all messages, variables and technical identifiers', () => {
    const read = (tag) =>
      JSON.parse(readFileSync(new URL('./' + directory + '/' + tag + '.json', import.meta.url), 'utf8'))
    const source = read('en')
    const placeholders = (s) =>
      (s.match(/\{\w+\}|_Rejected|_ACR\.jxl|HIFTOACR_PATH|SidecarForExtension|0x\{0\}/g) ?? []).sort()
    for (const lang of Object.keys(languages)) {
      if (lang === 'zh-CN') continue
      const strings = read(lang)
      assert.deepEqual(Object.keys(strings).sort(), Object.keys(source).sort(), lang)
      for (const [key, value] of Object.entries(strings)) {
        assert.ok(value.trim(), lang + ' ' + key)
        assert.deepEqual(placeholders(value), placeholders(key), lang + ' ' + key)
      }
    }
  })
}
