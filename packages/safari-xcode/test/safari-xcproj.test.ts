import { describe, expect, it } from 'vitest'
import {
  findMacOsAppInfoPlistPaths,
  findTargetInfoPlistPaths,
  parseXcproj,
  patchXcproj,
  patchXcprojExtensionResources,
  patchXcprojLocalizations,
  serializeXcproj,
  type XcprojProject,
} from '../src/safari-xcproj'

const SETTINGS = {
  appCategory: 'public.app-category.productivity',
  bundleIdentifier: 'com.example.app',
  developmentTeam: 'ABCDE12345',
  version: '1.2.3',
  projectVersion: 10203,
}

/** The shape safari-web-extension-converter writes with Xcode 27.2, cut down to what gets patched. */
function project(): XcprojProject {
  const target = (name: string, productType: string, bundleId: string, sdkroot: string, infoPlist: string) => ({
    name,
    'product-type': productType,
    'build-settings': {
      CURRENT_PROJECT_VERSION: '1',
      INFOPLIST_FILE: infoPlist,
      INFOPLIST_KEY_CFBundleDisplayName: name,
      MARKETING_VERSION: '1.0',
      PRODUCT_BUNDLE_IDENTIFIER: bundleId,
      SDKROOT: sdkroot,
      SWIFT_VERSION: '5.0',
    },
  })
  return {
    localizations: { development: 'en', supported: ['Base'] },
    files: [
      {
        kind: 'group',
        path: 'Shared (App)',
        children: [
          {
            kind: 'group',
            path: 'Resources',
            children: [
              {
                kind: 'variant-group',
                name: 'Main.html',
                'target-membership': ['App (iOS)/resources', 'App (macOS)/resources'],
                children: [{ path: 'Base.lproj/Main.html' }],
              },
              { path: 'Icon.png', 'target-membership': ['App (iOS)/resources', 'App (macOS)/resources'] },
              { path: 'Style.css', 'target-membership': ['App (iOS)/resources', 'App (macOS)/resources'] },
              { path: 'Script.js', 'target-membership': ['App (iOS)/resources', 'App (macOS)/resources'] },
            ],
          },
        ],
      },
    ],
    targets: [
      target('App (iOS)', 'application', 'com.example.App', 'iphoneos', 'iOS (App)/Info.plist'),
      target('App (macOS)', 'application', 'com.example.App', 'macosx', 'macOS (App)/Info.plist'),
      target('App Extension (iOS)', 'app-extension', 'com.example.app', 'iphoneos', 'iOS (Extension)/Info.plist'),
      target('App Extension (macOS)', 'app-extension', 'com.example.app', 'macosx', 'macOS (Extension)/Info.plist'),
    ],
    'build-settings': { COPY_PHASE_STRIP: 'NO', GCC_WARN_UNUSED_VARIABLE: 'YES' },
    'last-upgrade': '27.2',
  }
}

const settingsOf = (patched: XcprojProject, index: number) => patched.targets![index]!['build-settings']!

describe('parseXcproj', () => {
  it('reads a file with trailing commas', () => {
    const text = `{
  "configurations": [
    "Debug",
    "Release",
  ],
  "targets": [
    { "name": "App", "build-settings": { "SWIFT_VERSION": "5.0", }, },
  ],
}`
    expect(parseXcproj(text)).toEqual({
      configurations: ['Debug', 'Release'],
      targets: [{ name: 'App', 'build-settings': { SWIFT_VERSION: '5.0' } }],
    })
  })

  it('leaves commas and brackets inside strings alone', () => {
    const text = `{ "a": "x, ]", "b": "say \\"hi\\", }", "c": ["1,", "2"], }`
    expect(parseXcproj(text)).toEqual({ a: 'x, ]', b: 'say "hi", }', c: ['1,', '2'] })
  })

  it('reads strict JSON unchanged', () => {
    expect(parseXcproj('{"a":[1,2],"b":{"c":"d"}}')).toEqual({ a: [1, 2], b: { c: 'd' } })
  })

  it('round-trips through serializeXcproj', () => {
    const original = project()
    expect(parseXcproj(serializeXcproj(original))).toEqual(original)
  })
})

describe('patchXcproj', () => {
  it('gives each app the configured id and each extension a prefixed one', () => {
    const patched = patchXcproj(project(), SETTINGS)
    expect(patched.targets!.map((t) => t['build-settings']!.PRODUCT_BUNDLE_IDENTIFIER)).toEqual([
      'com.example.app',
      'com.example.app',
      'com.example.app.Extension',
      'com.example.app.Extension',
    ])
  })

  it('sets the version and build number on every app and extension', () => {
    const patched = patchXcproj(project(), SETTINGS)
    for (let i = 0; i < 4; i++) {
      expect(settingsOf(patched, i).MARKETING_VERSION).toBe('1.2.3')
      expect(settingsOf(patched, i).CURRENT_PROJECT_VERSION).toBe('10203')
    }
  })

  it('puts the store metadata on the apps only', () => {
    const patched = patchXcproj(project(), SETTINGS)
    expect(settingsOf(patched, 0).INFOPLIST_KEY_LSApplicationCategoryType).toBe('public.app-category.productivity')
    expect(settingsOf(patched, 0).INFOPLIST_KEY_ITSAppUsesNonExemptEncryption).toBe('NO')
    expect(settingsOf(patched, 2).INFOPLIST_KEY_LSApplicationCategoryType).toBeUndefined()
    expect(settingsOf(patched, 2).INFOPLIST_KEY_ITSAppUsesNonExemptEncryption).toBeUndefined()
  })

  it('sets the category and team project-wide', () => {
    const patched = patchXcproj(project(), SETTINGS)
    expect(patched['build-settings']).toMatchObject({
      DEVELOPMENT_TEAM: 'ABCDE12345',
      INFOPLIST_KEY_LSApplicationCategoryType: 'public.app-category.productivity',
    })
  })

  it('leaves the team out when none is configured', () => {
    const patched = patchXcproj(project(), { ...SETTINGS, developmentTeam: undefined })
    expect(patched['build-settings']).not.toHaveProperty('DEVELOPMENT_TEAM')
  })

  it('overwrites per-configuration values instead of adding a plain one beside them', () => {
    const input = project()
    const build = input.targets![0]!['build-settings']!
    delete build.PRODUCT_BUNDLE_IDENTIFIER
    build['PRODUCT_BUNDLE_IDENTIFIER[config=Debug]'] = 'com.example.App.debug'
    build['PRODUCT_BUNDLE_IDENTIFIER[config=Release]'] = 'com.example.App'

    const patched = settingsOf(patchXcproj(input, SETTINGS), 0)
    expect(patched['PRODUCT_BUNDLE_IDENTIFIER[config=Debug]']).toBe('com.example.app')
    expect(patched['PRODUCT_BUNDLE_IDENTIFIER[config=Release]']).toBe('com.example.app')
    expect(patched).not.toHaveProperty('PRODUCT_BUNDLE_IDENTIFIER')
  })

  it('ignores targets that are neither an app nor an app extension', () => {
    const input = project()
    input.targets!.push({
      name: 'AppTests',
      'product-type': 'unit-test-bundle',
      'build-settings': { MARKETING_VERSION: '1.0' },
    })
    const patched = patchXcproj(input, SETTINGS)
    expect(settingsOf(patched, 4)).toEqual({ MARKETING_VERSION: '1.0' })
  })

  it('keeps build settings in key order and everything else untouched', () => {
    const patched = patchXcproj(project(), SETTINGS)
    const keys = Object.keys(settingsOf(patched, 0))
    expect(keys).toEqual([...keys].sort())
    expect(settingsOf(patched, 0).SWIFT_VERSION).toBe('5.0')
    expect(patched['last-upgrade']).toBe('27.2')
  })

  it('is idempotent', () => {
    const once = patchXcproj(project(), SETTINGS)
    expect(patchXcproj(structuredClone(once), SETTINGS)).toEqual(once)
  })

  it('copes with a project that has no targets or settings', () => {
    expect(patchXcproj({}, SETTINGS)['build-settings']).toMatchObject({ DEVELOPMENT_TEAM: 'ABCDE12345' })
  })
})

describe('patchXcprojLocalizations', () => {
  it('registers supported localizations, Main.html variants, and InfoPlist.strings variants idempotently', () => {
    const input = project()
    const once = patchXcprojLocalizations(input, {
      locales: ['en', 'zh-Hans', 'zh-Hant'],
      developmentLocale: 'en',
      includeScriptJs: true,
      includeInfoPlistStrings: true,
    })

    expect(once.localizations).toEqual({
      development: 'en',
      supported: ['Base', 'en', 'zh-Hans', 'zh-Hant'],
    })

    const resources = once.files![0]!.children![0]!.children!
    const mainHtml = resources.find((n) => n.name === 'Main.html')!
    expect(mainHtml.children).toEqual([
      { path: 'Base.lproj/Main.html' },
      { path: 'en.lproj/Main.html' },
      { path: 'zh-Hans.lproj/Main.html' },
      { path: 'zh-Hant.lproj/Main.html' },
    ])

    // Does not duplicate Script.js when already present
    expect(resources.filter((n) => n.path === 'Script.js')).toHaveLength(1)

    const infoPlist = resources.find((n) => n.name === 'InfoPlist.strings')!
    expect(infoPlist).toEqual({
      kind: 'variant-group',
      name: 'InfoPlist.strings',
      'target-membership': ['App (iOS)/resources', 'App (macOS)/resources'],
      children: [
        { path: 'en.lproj/InfoPlist.strings' },
        { path: 'zh-Hans.lproj/InfoPlist.strings' },
        { path: 'zh-Hant.lproj/InfoPlist.strings' },
      ],
    })

    expect(
      patchXcprojLocalizations(structuredClone(once), {
        locales: ['en', 'zh-Hans', 'zh-Hant'],
        developmentLocale: 'en',
        includeScriptJs: true,
        includeInfoPlistStrings: true,
      }),
    ).toEqual(once)
  })

  it('adds Script.js to an --ios-only Resources group and omits InfoPlist.strings when not localized', () => {
    const iosOnly: XcprojProject = {
      localizations: { development: 'en', supported: ['Base'] },
      files: [
        {
          kind: 'group',
          path: 'My Ext',
          children: [
            {
              kind: 'group',
              path: 'Resources',
              children: [
                {
                  kind: 'variant-group',
                  name: 'Main.html',
                  'target-membership': ['My Ext/resources'],
                  children: [{ path: 'Base.lproj/Main.html' }],
                },
                { path: 'Style.css', 'target-membership': ['My Ext/resources'] },
              ],
            },
          ],
        },
      ],
    }

    patchXcprojLocalizations(iosOnly, {
      locales: ['en', 'ja'],
      includeScriptJs: true,
      includeInfoPlistStrings: false,
    })

    const resources = iosOnly.files![0]!.children![0]!.children!
    expect(resources.find((n) => n.path === 'Script.js')).toEqual({
      path: 'Script.js',
      'target-membership': ['My Ext/resources'],
    })
    expect(resources.find((n) => n.name === 'InfoPlist.strings')).toBeUndefined()
  })
})

describe('patchXcprojExtensionResources', () => {
  it('syncs extension Resources children while preserving order, host-app Resources, and idempotency', () => {
    const input = project()
    input.files!.push({
      kind: 'group',
      path: 'Shared (Extension)',
      children: [
        {
          kind: 'group',
          path: '<PROJECT>/Shared (Extension)',
          name: 'Resources',
          children: [
            {
              path: 'Resources/background.js',
              'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
            },
            {
              path: 'Resources/stale-chunks',
              'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
            },
            {
              path: 'Resources/manifest.json',
              'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
            },
          ],
        },
        {
          path: 'BLEBridgeManager.swift',
          'target-membership': ['App Extension (iOS)/compile-sources', 'App Extension (macOS)/compile-sources'],
        },
      ],
    })

    const entries = [
      { name: 'background.js', isDirectory: false },
      { name: 'manifest.json', isDirectory: false },
      { name: 'icon', isDirectory: true },
      { name: '_locales', isDirectory: true },
    ]

    const once = patchXcprojExtensionResources(input, entries)
    const extResources = once.files![1]!.children![0]!.children!
    expect(extResources).toEqual([
      {
        path: 'Resources/background.js',
        'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
      },
      {
        path: 'Resources/manifest.json',
        'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
      },
      {
        path: 'Resources/_locales',
        'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
      },
      {
        path: 'Resources/icon',
        'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
      },
    ])

    // Host app Resources group untouched
    expect(once.files![0]!.children![0]!.children!.map((c) => c.name ?? c.path)).toEqual([
      'Main.html',
      'Icon.png',
      'Style.css',
      'Script.js',
    ])

    // Idempotent
    expect(patchXcprojExtensionResources(structuredClone(once), entries)).toEqual(once)
  })

  it('leaves folder-reference Resources entries untouched', () => {
    const input = project()
    input.files!.push({
      kind: 'group',
      path: 'Shared (Extension)',
      children: [
        {
          path: 'Resources',
          'target-membership': ['App Extension (iOS)/resources', 'App Extension (macOS)/resources'],
        },
      ],
    })

    const before = structuredClone(input)
    expect(patchXcprojExtensionResources(input, [{ name: 'manifest.json', isDirectory: false }])).toEqual(before)
  })
})

describe('findTargetInfoPlistPaths & findMacOsAppInfoPlistPaths', () => {
  it('returns all app/extension Info.plist paths and only macOS application paths', () => {
    expect(findTargetInfoPlistPaths(project())).toEqual({
      all: [
        'iOS (App)/Info.plist',
        'macOS (App)/Info.plist',
        'iOS (Extension)/Info.plist',
        'macOS (Extension)/Info.plist',
      ],
      macosApp: ['macOS (App)/Info.plist'],
    })
    expect(findMacOsAppInfoPlistPaths(project())).toEqual(['macOS (App)/Info.plist'])

    const macosOnly: XcprojProject = {
      'build-settings': { SDKROOT: 'macosx' },
      targets: [
        { name: 'App', 'product-type': 'application', 'build-settings': { INFOPLIST_FILE: 'App/Info.plist' } },
        {
          name: 'App Extension',
          'product-type': 'app-extension',
          'build-settings': { INFOPLIST_FILE: 'App Extension/Info.plist' },
        },
      ],
    }
    expect(findMacOsAppInfoPlistPaths(macosOnly)).toEqual(['App/Info.plist'])

    const iosOnly: XcprojProject = {
      'build-settings': { SDKROOT: 'iphoneos' },
      targets: [{ name: 'App', 'product-type': 'application', 'build-settings': { INFOPLIST_FILE: 'App/Info.plist' } }],
    }
    expect(findMacOsAppInfoPlistPaths(iosOnly)).toEqual([])
  })
})
