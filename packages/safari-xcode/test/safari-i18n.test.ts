import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SUPPORTED_APPLE_LOCALES,
  assertValidSafariAppName,
  formatInfoPlistStrings,
  inspectExtensionLocales,
  mapWebExtLocaleToApple,
  parseManifestMessageKey,
  resolveGuideLocale,
  resolveLocalizedAppName,
  sanitizeAppName,
  validateSafariAppName,
} from '../src/safari-i18n'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'extport-safari-i18n-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('mapWebExtLocaleToApple', () => {
  it('maps WebExtension locale names (case and separator insensitive) to Apple .lproj identifiers', () => {
    expect(mapWebExtLocaleToApple('en')).toBe('en')
    expect(mapWebExtLocaleToApple('en_GB')).toBe('en')
    expect(mapWebExtLocaleToApple('en-US')).toBe('en')
    expect(mapWebExtLocaleToApple('zh_CN')).toBe('zh-Hans')
    expect(mapWebExtLocaleToApple('zh-cn')).toBe('zh-Hans')
    expect(mapWebExtLocaleToApple('zh_TW')).toBe('zh-Hant')
    expect(mapWebExtLocaleToApple('zh_HK')).toBe('zh-Hant')
    expect(mapWebExtLocaleToApple('ja')).toBe('ja')
    expect(mapWebExtLocaleToApple('ko')).toBe('ko')
    expect(mapWebExtLocaleToApple('es')).toBe('es')
    expect(mapWebExtLocaleToApple('es_419')).toBe('es-419')
    expect(mapWebExtLocaleToApple('es-419')).toBe('es-419')
    expect(mapWebExtLocaleToApple('pt_BR')).toBe('pt-BR')
    expect(mapWebExtLocaleToApple('pt_PT')).toBe('pt-PT')
    expect(mapWebExtLocaleToApple('no')).toBe('nb')
    expect(mapWebExtLocaleToApple('iw')).toBe('he')
    expect(mapWebExtLocaleToApple('in')).toBe('id')
    expect(mapWebExtLocaleToApple('ar')).toBe('ar')
    expect(mapWebExtLocaleToApple('unknown')).toBeUndefined()
  })
})

describe('resolveGuideLocale', () => {
  it('resolves Apple Locale.preferredLanguages lists to the best built-in guide locale', () => {
    expect(SUPPORTED_APPLE_LOCALES).toHaveLength(36)
    expect(resolveGuideLocale(['zh-Hans-US', 'en-US'])).toBe('zh-Hans')
    expect(resolveGuideLocale(['zh-Hant-HK', 'en-US'])).toBe('zh-Hant')
    expect(resolveGuideLocale(['zh-TW'])).toBe('zh-Hant')
    expect(resolveGuideLocale(['zh-SG'])).toBe('zh-Hans')
    expect(resolveGuideLocale(['ja-JP', 'zh-Hans-CN'])).toBe('ja')
    expect(resolveGuideLocale(['es-ES'])).toBe('es')
    expect(resolveGuideLocale(['es-MX'])).toBe('es-419')
    expect(resolveGuideLocale(['es-US'])).toBe('es-419')
    expect(resolveGuideLocale(['es-419'])).toBe('es-419')
    expect(resolveGuideLocale(['pt-PT', 'en-US'])).toBe('pt-PT')
    expect(resolveGuideLocale(['pt-BR', 'en-US'])).toBe('pt-BR')
    expect(resolveGuideLocale(['pt'])).toBe('pt-BR')
    expect(resolveGuideLocale(['no-NO'])).toBe('nb')
    expect(resolveGuideLocale(['nn-NO'])).toBe('nb')
    expect(resolveGuideLocale(['he-IL'])).toBe('he')
    expect(resolveGuideLocale(['iw-IL'])).toBe('he')
    expect(resolveGuideLocale(['in-ID'])).toBe('id')
    expect(resolveGuideLocale(['ar-SA'])).toBe('ar')
    expect(resolveGuideLocale(['is-IS', 'sv-SE'])).toBe('sv')
    expect(resolveGuideLocale(['is-IS'])).toBe('en')
  })
})

describe('parseManifestMessageKey / sanitizeAppName / formatInfoPlistStrings', () => {
  it('extracts message keys and ignores reserved @@ placeholders and plain text', () => {
    expect(parseManifestMessageKey('__MSG_extension_name__')).toBe('extension_name')
    expect(parseManifestMessageKey('  __MSG_APPNAME__  ')).toBe('APPNAME')
    expect(parseManifestMessageKey('__MSG_@@extension_id__')).toBeUndefined()
    expect(parseManifestMessageKey('Pangu Spacing')).toBeUndefined()
  })

  it('sanitizes illegal path and iOS CFBundleExecutable characters and falls back when empty', () => {
    expect(sanitizeAppName('Foo/Bar: Baz', 'Fallback')).toBe('Foo Bar Baz')
    expect(sanitizeAppName('Pangu Spacing (Unofficial)', 'Fallback')).toBe('Pangu Spacing Unofficial')
    expect(sanitizeAppName('AdBlock+ [Pro] {2}*', 'Fallback')).toBe('AdBlock Pro 2')
    expect(sanitizeAppName('   ', 'Fallback')).toBe('Fallback')
  })

  it('validates Safari app names against iOS CFBundleExecutable and Xcode path rules', () => {
    expect(validateSafariAppName('Pangu Spacing', { projectType: 'both' })).toBeUndefined()
    expect(validateSafariAppName('Pangu Spacing (Unofficial)', { projectType: 'macos' })).toBeUndefined()

    const iosParens = validateSafariAppName('Pangu Spacing (Unofficial)', {
      projectType: 'both',
      rawManifestName: '__MSG_extension_name__',
    })
    expect(iosParens?.code).toBe('ios-executable-chars')
    expect(iosParens?.invalidChars).toEqual(['(', ')'])
    expect(iosParens?.message).toContain('CFBundleExecutable')
    expect(iosParens?.message).toContain('__MSG_extension_name__')

    const iosOnlyPlus = validateSafariAppName('Tool+ [Pro]', { projectType: 'ios' })
    expect(iosOnlyPlus?.code).toBe('ios-executable-chars')
    expect(iosOnlyPlus?.invalidChars).toEqual(['+', '[', ']'])

    const macPath = validateSafariAppName('Foo/Bar: Baz', { projectType: 'macos' })
    expect(macPath?.code).toBe('unsafe-path-chars')
    expect(macPath?.invalidChars).toEqual(['/', ':'])

    expect(() => assertValidSafariAppName('Pangu Spacing (Unofficial)', { projectType: 'both' })).toThrow(
      /CFBundleExecutable/,
    )
    expect(() => assertValidSafariAppName('   ')).toThrow(/must not be empty/)
  })

  it('formats InfoPlist.strings with escaped quotes, backslashes, and newlines', () => {
    expect(formatInfoPlistStrings('Pangu "Spacing"\\Test\nLine')).toBe(
      '"CFBundleDisplayName" = "Pangu \\"Spacing\\"\\\\Test\\nLine";\n"CFBundleName" = "Pangu \\"Spacing\\"\\\\Test\\nLine";\n',
    )
  })
})

describe('inspectExtensionLocales & resolveLocalizedAppName', () => {
  it('resolves all localized names and Apple .lproj identifiers for __MSG_*__ manifest names', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, '_locales', 'en'), { recursive: true })
    await mkdir(path.join(dir, '_locales', 'zh_CN'), { recursive: true })
    await mkdir(path.join(dir, '_locales', 'zh_TW'), { recursive: true })
    await writeFile(
      path.join(dir, '_locales', 'en', 'messages.json'),
      '\uFEFF' + JSON.stringify({ extension_name: { message: 'Pangu Spacing (Unofficial)' } }),
    )
    await writeFile(
      path.join(dir, '_locales', 'zh_CN', 'messages.json'),
      JSON.stringify({ EXTENSION_NAME: { message: 'Pangu Spacing（非官方）' } }),
    )
    await writeFile(
      path.join(dir, '_locales', 'zh_TW', 'messages.json'),
      JSON.stringify({ extension_name: { message: 'Pangu Spacing（非官方版）' } }),
    )
    await writeFile(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ name: '__MSG_extension_name__', default_locale: 'en' }),
    )

    const info = await inspectExtensionLocales(dir)
    expect(info).toEqual({
      locales: ['en', 'zh-Hans', 'zh-Hant'],
      developmentLocale: 'en',
      isLocalizedName: true,
      defaultName: 'Pangu Spacing (Unofficial)',
      localizedNames: {
        en: 'Pangu Spacing (Unofficial)',
        'zh-Hans': 'Pangu Spacing（非官方）',
        'zh-Hant': 'Pangu Spacing（非官方版）',
      },
    })
  })

  it('keeps localizedNames empty when manifest.name is a plain string', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, '_locales', 'en'), { recursive: true })
    await mkdir(path.join(dir, '_locales', 'zh_CN'), { recursive: true })
    await writeFile(
      path.join(dir, '_locales', 'zh_CN', 'messages.json'),
      JSON.stringify({ extension_name: { message: '盘古之白' } }),
    )
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'Pangu Spacing', default_locale: 'en' }))

    const info = await inspectExtensionLocales(dir)
    expect(info.locales).toEqual(['en', 'zh-Hans'])
    expect(info.isLocalizedName).toBe(false)
    expect(info.defaultName).toBe('Pangu Spacing')
    expect(info.localizedNames).toEqual({})
  })

  it('defaults to en when _locales is absent', async () => {
    const dir = await makeTempDir()
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'Solo Ext' }))

    const info = await inspectExtensionLocales(dir)
    expect(info).toEqual({
      locales: ['en'],
      developmentLocale: 'en',
      isLocalizedName: false,
      defaultName: 'Solo Ext',
      localizedNames: {},
    })
  })

  it('honors non-English default_locale and falls back missing locale keys to defaultName', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, '_locales', 'zh_CN'), { recursive: true })
    await mkdir(path.join(dir, '_locales', 'ja'), { recursive: true })
    await writeFile(
      path.join(dir, '_locales', 'zh_CN', 'messages.json'),
      JSON.stringify({ app_name: { message: '中文扩展' } }),
    )
    await writeFile(path.join(dir, '_locales', 'ja', 'messages.json'), JSON.stringify({ other: { message: '無視' } }))
    await writeFile(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ name: '__MSG_app_name__', default_locale: 'zh_CN' }),
    )

    const info = await inspectExtensionLocales(dir)
    expect(info.developmentLocale).toBe('zh-Hans')
    expect(info.locales).toEqual(['zh-Hans', 'ja'])
    expect(info.defaultName).toBe('中文扩展')
    expect(info.localizedNames).toEqual({
      'zh-Hans': '中文扩展',
      ja: '中文扩展',
    })
  })

  it('prefers canonical locale directories when multiple variants map to one Apple locale', async () => {
    const dir = await makeTempDir()
    await mkdir(path.join(dir, '_locales', 'en_GB'), { recursive: true })
    await mkdir(path.join(dir, '_locales', 'en'), { recursive: true })
    await writeFile(
      path.join(dir, '_locales', 'en_GB', 'messages.json'),
      JSON.stringify({ ext_name: { message: 'British Name' } }),
    )
    await writeFile(
      path.join(dir, '_locales', 'en', 'messages.json'),
      JSON.stringify({ ext_name: { message: 'Canonical Name' } }),
    )
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ name: '__MSG_ext_name__', default_locale: 'en' }))

    const info = await inspectExtensionLocales(dir)
    expect(info.locales).toEqual(['en'])
    expect(info.localizedNames.en).toBe('Canonical Name')
    expect(await resolveLocalizedAppName(path.join(dir, '_locales'), '__MSG_ext_name__', 'en')).toBe('Canonical Name')
  })
})
