import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertStoragePermission,
  mergeDataCollectionPermissions,
  normalizeOptions,
  pluginSource,
  resolveProjectName,
} from './index'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('normalizeOptions', () => {
  it('reads the nested shape', () => {
    const result = normalizeOptions({
      extension: 'ext_a',
      analytics: true,
      safari: { appCategory: 'cat', bundleIdentifier: 'com.x.y', developmentTeam: 'T1' },
    })
    expect(result).toEqual({
      extension: 'ext_a',
      analytics: true,
      safari: { appCategory: 'cat', bundleIdentifier: 'com.x.y', developmentTeam: 'T1' },
    })
  })

  it('handles a missing options object', () => {
    expect(normalizeOptions(undefined)).toEqual({ extension: undefined, analytics: false, safari: undefined })
  })
})

describe('pluginSource', () => {
  it('always sets the injected global', () => {
    const source = pluginSource('ext_a', false)
    expect(source).toContain('globalThis.__EXTPORT__ = { extensionId: "ext_a" }')
    expect(source).not.toContain('@extport/sdk/analytics')
  })

  it('gates the analytics attach on the background entrypoint', () => {
    const source = pluginSource('ext_a', true)
    expect(source).toContain("import.meta.env.ENTRYPOINT === 'background'")
    expect(source).toContain("import('@extport/sdk/analytics')")
    // The global is set before the attach so the SDK's resolution finds it.
    expect(source.indexOf('__EXTPORT__')).toBeLessThan(source.indexOf('@extport/sdk/analytics'))
  })
})

describe('assertStoragePermission', () => {
  it('throws when the manifest has no storage permission', () => {
    expect(() => assertStoragePermission({ permissions: ['scripting'] })).toThrow(/requires the "storage" permission/)
  })

  it('throws when permissions is missing entirely', () => {
    expect(() => assertStoragePermission({})).toThrow(/requires the "storage" permission/)
  })

  it('does not throw when storage is declared', () => {
    expect(() => assertStoragePermission({ permissions: ['storage', 'scripting'] })).not.toThrow()
  })
})

describe('mergeDataCollectionPermissions', () => {
  it('creates the full declaration on a bare manifest', () => {
    const manifest: Record<string, unknown> = {}
    mergeDataCollectionPermissions(manifest)
    expect(manifest).toEqual({
      browser_specific_settings: {
        gecko: {
          data_collection_permissions: { required: ['none'], optional: ['technicalAndInteraction'] },
        },
      },
    })
  })

  it('preserves existing gecko settings and declarations', () => {
    const manifest: Record<string, unknown> = {
      browser_specific_settings: {
        gecko: {
          id: 'x@example.com',
          data_collection_permissions: { required: ['locationInfo'], optional: ['bookmarksInfo'] },
        },
      },
    }
    mergeDataCollectionPermissions(manifest)
    const gecko = (manifest.browser_specific_settings as { gecko: Record<string, unknown> }).gecko
    expect(gecko.id).toBe('x@example.com')
    expect(gecko.data_collection_permissions).toEqual({
      required: ['locationInfo'],
      optional: ['bookmarksInfo', 'technicalAndInteraction'],
    })
  })

  it('is idempotent', () => {
    const manifest: Record<string, unknown> = {}
    mergeDataCollectionPermissions(manifest)
    mergeDataCollectionPermissions(manifest)
    const gecko = (
      manifest.browser_specific_settings as { gecko: { data_collection_permissions: { optional: string[] } } }
    ).gecko
    expect(gecko.data_collection_permissions.optional).toEqual(['technicalAndInteraction'])
  })
})

describe('resolveProjectName', () => {
  it('resolves __MSG_*__ manifest names from _locales using default_locale', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-wxt-i18n-'))
    tempDirs.push(dir)
    const localesDir = path.join(dir, '_locales')
    await mkdir(path.join(localesDir, 'en'), { recursive: true })
    await mkdir(path.join(localesDir, 'zh_CN'), { recursive: true })
    await writeFile(
      path.join(localesDir, 'en', 'messages.json'),
      JSON.stringify({ extension_name: { message: 'Pangu Spacing (Unofficial)' } }),
    )
    await writeFile(
      path.join(localesDir, 'zh_CN', 'messages.json'),
      JSON.stringify({ extension_name: { message: '盘古之白' } }),
    )

    expect(
      await resolveProjectName({
        manifestName: '__MSG_extension_name__',
        defaultLocale: 'en',
        localesDirs: [localesDir],
        packageName: 'pangu-spacing',
      }),
    ).toBe('Pangu Spacing (Unofficial)')

    expect(
      await resolveProjectName({
        manifestName: '__MSG_extension_name__',
        defaultLocale: 'zh_CN',
        localesDirs: [localesDir],
        packageName: 'pangu-spacing',
      }),
    ).toBe('盘古之白')
  })

  it('returns undefined when __MSG_*__ cannot be resolved so literal placeholders never become paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-wxt-i18n-'))
    tempDirs.push(dir)

    expect(
      await resolveProjectName({
        manifestName: '__MSG_missing_key__',
        defaultLocale: 'en',
        localesDirs: [path.join(dir, '_locales')],
        packageName: 'my-ext',
      }),
    ).toBeUndefined()
  })

  it('preserves raw plain manifest names for downstream validation and falls back to packageName when omitted', async () => {
    expect(
      await resolveProjectName({
        manifestName: '  Foo/Bar: Baz  ',
        localesDirs: [],
      }),
    ).toBe('Foo/Bar: Baz')

    expect(
      await resolveProjectName({
        localesDirs: [],
        packageName: 'my-ext',
      }),
    ).toBe('my-ext')
  })
})
