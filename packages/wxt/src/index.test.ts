import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import extportModule, {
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

  it('normalizes trailing slashes and blank values on safari.projectPath and safari.resourcesPath', () => {
    const result = normalizeOptions({
      safari: {
        appCategory: 'public.app-category.utilities',
        bundleIdentifier: 'com.rxliuli.polyble',
        projectPath: ' apple/PolyBLE/ ',
        resourcesPath: '   ',
      },
    })
    expect(result.safari?.projectPath).toBe('apple/PolyBLE')
    expect(result.safari?.resourcesPath).toBeUndefined()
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

describe('extport WXT module safari.projectPath mode', () => {
  it('writes custom safari.projectPath to extport.config.json and syncs assets on build:done without invoking converter', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'extport-wxt-native-'))
    tempDirs.push(root)

    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'polyble', version: '0.1.2' }))
    const outDir = path.join(root, '.output', 'safari-mv3')
    await mkdir(outDir, { recursive: true })
    await writeFile(path.join(outDir, 'manifest.json'), JSON.stringify({ name: 'PolyBLE', version: '0.1.2' }))
    await writeFile(path.join(outDir, 'background.js'), '/* synced */')

    const projDir = path.join(root, 'apple', 'PolyBLE')
    const xcodeproj = path.join(projDir, 'PolyBLE.xcodeproj')
    const resDir = path.join(projDir, 'Shared (Extension)', 'Resources')
    await mkdir(xcodeproj, { recursive: true })
    await mkdir(resDir, { recursive: true })
    await writeFile(
      path.join(projDir, 'Shared (Extension)', 'BLEBridgeManager.swift'),
      'final class BLEBridgeManager {}',
    )
    await writeFile(
      path.join(xcodeproj, 'project.xcproj'),
      JSON.stringify({
        targets: [
          {
            name: 'PolyBLE (macOS)',
            'product-type': 'application',
            'build-settings': { MARKETING_VERSION: '0.1.0', CURRENT_PROJECT_VERSION: '1' },
          },
          {
            name: 'PolyBLE Extension (macOS)',
            'product-type': 'app-extension',
            'build-settings': { MARKETING_VERSION: '0.1.0', CURRENT_PROJECT_VERSION: '1' },
          },
        ],
        'build-settings': {},
      }),
    )

    const hooks: Record<string, Array<(wxt: unknown) => Promise<void>>> = {}
    const fakeWxt = {
      config: {
        root,
        browser: 'safari',
        manifestVersion: 3,
        publicDir: path.join(root, 'public'),
        manifest: { name: 'PolyBLE', permissions: ['storage'] },
      },
      logger: { info: () => {}, warn: () => {}, success: () => {}, error: () => {} },
      hook: (name: string, fn: (wxt: unknown) => Promise<void>) => {
        ;(hooks[name] ??= []).push(fn)
      },
    }

    await extportModule.setup!(fakeWxt as never, {
      safari: {
        projectPath: 'apple/PolyBLE/',
        appCategory: 'public.app-category.utilities',
        bundleIdentifier: 'com.rxliuli.polyble',
        developmentTeam: 'N2X78TUUFG',
      },
    })

    // extport.config.json records the custom projectPath, and omits platforms when projectType wasn't explicitly set
    const cfg = JSON.parse(await readFile(path.join(root, 'extport.config.json'), 'utf-8'))
    expect(cfg.safari.projectPath).toBe('apple/PolyBLE')
    expect(cfg.safari.teamId).toBe('N2X78TUUFG')
    expect(cfg.safari.platforms).toBeUndefined()

    // Trigger build:done hook and verify resources synced + xcproj updated + Swift untouched
    expect(hooks['build:done']).toHaveLength(1)
    await hooks['build:done']![0]!(fakeWxt)

    expect(await readFile(path.join(resDir, 'background.js'), 'utf-8')).toBe('/* synced */')
    expect(await readFile(path.join(projDir, 'Shared (Extension)', 'BLEBridgeManager.swift'), 'utf-8')).toBe(
      'final class BLEBridgeManager {}',
    )
    const xcproj = JSON.parse(await readFile(path.join(xcodeproj, 'project.xcproj'), 'utf-8'))
    expect(xcproj.targets[0]['build-settings'].MARKETING_VERSION).toBe('0.1.2')
    expect(xcproj.targets[0]['build-settings'].CURRENT_PROJECT_VERSION).toBe('102')
    expect(xcproj.targets[1]['build-settings'].PRODUCT_BUNDLE_IDENTIFIER).toBe('com.rxliuli.polyble.Extension')
  })

  it('skips Safari Xcode sync in dev mode (command === "serve") and honors custom wxt.config.outDir on build', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'extport-wxt-dev-outdir-'))
    tempDirs.push(root)

    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'polyble', version: '0.2.0' }))
    const customOutDir = path.join(root, 'dist', 'safari-mv3')
    await mkdir(customOutDir, { recursive: true })
    await writeFile(path.join(customOutDir, 'manifest.json'), JSON.stringify({ name: 'PolyBLE', version: '0.2.0' }))
    await writeFile(path.join(customOutDir, 'background.js'), '/* custom-outdir */')

    const projDir = path.join(root, 'apple', 'PolyBLE')
    const xcodeproj = path.join(projDir, 'PolyBLE.xcodeproj')
    const resDir = path.join(projDir, 'Shared (Extension)', 'Resources')
    await mkdir(xcodeproj, { recursive: true })
    await mkdir(resDir, { recursive: true })
    await writeFile(path.join(xcodeproj, 'project.xcproj'), JSON.stringify({ targets: [], 'build-settings': {} }))

    const devHooks: Record<string, unknown[]> = {}
    await extportModule.setup!(
      {
        config: {
          root,
          browser: 'safari',
          command: 'serve',
          manifestVersion: 3,
          outDir: path.join(root, 'dist', 'safari-mv3-dev'),
          publicDir: path.join(root, 'public'),
          manifest: { name: 'PolyBLE' },
        },
        logger: { info: () => {}, warn: () => {}, success: () => {}, error: () => {} },
        hook: (name: string, fn: unknown) => {
          ;(devHooks[name] ??= []).push(fn)
        },
      } as never,
      {
        safari: {
          projectPath: 'apple/PolyBLE',
          appCategory: 'public.app-category.utilities',
          bundleIdentifier: 'com.rxliuli.polyble',
        },
      },
    )
    expect(devHooks['build:done']).toBeUndefined()

    const buildHooks: Record<string, Array<(wxt: unknown) => Promise<void>>> = {}
    const buildWxt = {
      config: {
        root,
        browser: 'safari',
        command: 'build',
        manifestVersion: 3,
        outDir: customOutDir,
        outBaseDir: path.join(root, 'dist'),
        publicDir: path.join(root, 'public'),
        manifest: { name: 'PolyBLE' },
      },
      logger: { info: () => {}, warn: () => {}, success: () => {}, error: () => {} },
      hook: (name: string, fn: (wxt: unknown) => Promise<void>) => {
        ;(buildHooks[name] ??= []).push(fn)
      },
    }
    await extportModule.setup!(buildWxt as never, {
      safari: {
        projectPath: 'apple/PolyBLE',
        appCategory: 'public.app-category.utilities',
        bundleIdentifier: 'com.rxliuli.polyble',
      },
    })
    expect(buildHooks['build:done']).toHaveLength(1)
    await buildHooks['build:done']![0]!(buildWxt)
    expect(await readFile(path.join(resDir, 'background.js'), 'utf-8')).toBe('/* custom-outdir */')
  })
})

describe('extport WXT module safari.platforms sync to extport.config.json', () => {
  async function runSetup(safari: Record<string, unknown>, browser = 'chrome') {
    const root = await mkdtemp(path.join(tmpdir(), 'extport-wxt-platforms-'))
    tempDirs.push(root)
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }))
    await extportModule.setup!(
      {
        config: {
          root,
          browser,
          manifestVersion: 3,
          publicDir: path.join(root, 'public'),
          manifest: { name: 'Demo', permissions: ['storage'] },
        },
        logger: { info: () => {}, warn: () => {}, success: () => {}, error: () => {} },
        hook: () => {},
        hooks: { hook: () => {} },
      } as never,
      {
        extension: 'ext_demo',
        safari: {
          appCategory: 'public.app-category.utilities',
          bundleIdentifier: 'com.example.demo',
          ...safari,
        },
      } as never,
    )
    return JSON.parse(await readFile(path.join(root, 'extport.config.json'), 'utf-8'))
  }

  it('writes safari.platforms = ["macos"] when projectType is "macos"', async () => {
    const cfg = await runSetup({ projectType: 'macos' })
    expect(cfg.safari.platforms).toEqual(['macos'])
  })

  it('writes safari.platforms = ["ios"] when projectType is "ios"', async () => {
    const cfg = await runSetup({ projectType: 'ios' })
    expect(cfg.safari.platforms).toEqual(['ios'])
  })

  it('writes safari.platforms = ["macos", "ios"] by default when projectPath is not set', async () => {
    const cfg = await runSetup({})
    expect(cfg.safari.platforms).toEqual(['macos', 'ios'])
  })

  it('writes safari.platforms when projectPath is set AND projectType is explicitly declared', async () => {
    const cfg = await runSetup({ projectPath: 'apple/Demo', projectType: 'macos' })
    expect(cfg.safari.platforms).toEqual(['macos'])
  })
})
