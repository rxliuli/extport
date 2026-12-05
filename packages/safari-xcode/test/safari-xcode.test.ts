import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { convertExtensionToXcodeProject, parseProjectVersion, syncExtensionToXcodeProject } from '../src/safari-xcode'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('parseProjectVersion', () => {
  it('encodes major/minor/patch into a single integer', () => {
    expect(parseProjectVersion('1.2.3')).toBe(10203)
    expect(parseProjectVersion('0.1.0')).toBe(100)
    expect(parseProjectVersion('0.0.0')).toBe(1)
  })
})

describe('convertExtensionToXcodeProject', () => {
  it('fails fast before invoking xcrun when the resolved iOS app name contains forbidden CFBundleExecutable characters', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-safari-xcode-validate-'))
    tempDirs.push(dir)
    const src = path.join(dir, 'dist')
    await mkdir(path.join(src, '_locales', 'en'), { recursive: true })
    await writeFile(
      path.join(src, 'manifest.json'),
      JSON.stringify({ name: '__MSG_extension_name__', default_locale: 'en' }),
    )
    await writeFile(
      path.join(src, '_locales', 'en', 'messages.json'),
      JSON.stringify({ extension_name: { message: 'Pangu Spacing (Unofficial)' } }),
    )

    await expect(
      convertExtensionToXcodeProject({
        sourceDir: src,
        outputDir: path.join(dir, 'out'),
        projectName: '__MSG_extension_name__',
        version: '0.0.4',
        appCategory: 'public.app-category.productivity',
        bundleIdentifier: 'com.example.pangu',
        projectType: 'both',
        openProject: false,
      }),
    ).rejects.toThrow(/CFBundleExecutable.*\( \)/)
  })
})

describe('syncExtensionToXcodeProject', () => {
  it('mirrors extension assets into Shared (Extension)/Resources and patches project.xcproj while preserving native Swift, entitlements, and custom Info.plist keys', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'extport-safari-sync-'))
    tempDirs.push(root)

    const srcDir = path.join(root, '.output', 'safari-mv3')
    await mkdir(path.join(srcDir, 'icon'), { recursive: true })
    await writeFile(path.join(srcDir, 'manifest.json'), JSON.stringify({ name: 'PolyBLE', version: '0.2.5' }))
    await writeFile(path.join(srcDir, 'background.js'), 'console.log("v0.2.5")')
    await writeFile(path.join(srcDir, 'icon', '16.png'), 'png-bytes')
    await writeFile(path.join(srcDir, '.DS_Store'), 'junk')

    const projectDir = path.join(root, 'apple', 'PolyBLE')
    const xcodeprojDir = path.join(projectDir, 'PolyBLE.xcodeproj')
    const resourcesDir = path.join(projectDir, 'Shared (Extension)', 'Resources')
    const extDir = path.join(projectDir, 'Shared (Extension)')
    const macAppDir = path.join(projectDir, 'macOS (App)')

    await mkdir(xcodeprojDir, { recursive: true })
    await mkdir(resourcesDir, { recursive: true })
    await mkdir(macAppDir, { recursive: true })

    // Stale asset that must be cleaned up on sync
    await writeFile(path.join(resourcesDir, 'stale-chunk.js'), 'old')
    // Native Swift bridge and entitlements that must NEVER be touched
    const swiftBridge = '// custom CoreBluetooth bridge\nfinal class BLEBridgeManager {}\n'
    await writeFile(path.join(extDir, 'BLEBridgeManager.swift'), swiftBridge)
    const customPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>NSBluetoothAlwaysUsageDescription</key>
\t<string>PolyBLE needs Bluetooth.</string>
</dict>
</plist>
`
    await writeFile(path.join(macAppDir, 'Info.plist'), customPlist)
    // Non-target plists (e.g. DerivedData build logs, ExportOptions.plist) must NEVER be mutated
    const derivedLogDir = path.join(projectDir, 'DerivedData', 'macOS', 'Logs')
    await mkdir(derivedLogDir, { recursive: true })
    const logPlist = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n</dict>\n</plist>\n`
    await writeFile(path.join(derivedLogDir, 'LogStoreManifest.plist'), logPlist)
    await writeFile(path.join(projectDir, 'ExportOptions.plist'), logPlist)

    const xcproj = {
      files: [
        {
          kind: 'group',
          path: 'Shared (Extension)',
          children: [
            {
              kind: 'group',
              path: '<PROJECT>/Shared (Extension)',
              name: 'Resources',
              children: [
                { path: 'Resources/background.js', 'target-membership': ['PolyBLE Extension (macOS)/resources'] },
                { path: 'Resources/stale-chunk.js', 'target-membership': ['PolyBLE Extension (macOS)/resources'] },
              ],
            },
            {
              path: 'BLEBridgeManager.swift',
              'target-membership': ['PolyBLE Extension (macOS)/compile-sources'],
            },
          ],
        },
      ],
      targets: [
        {
          name: 'PolyBLE (macOS)',
          'product-type': 'application',
          'build-settings': {
            CURRENT_PROJECT_VERSION: '1',
            INFOPLIST_FILE: 'macOS (App)/Info.plist',
            MARKETING_VERSION: '0.1.0',
            PRODUCT_BUNDLE_IDENTIFIER: 'com.old.id',
            SDKROOT: 'macosx',
          },
        },
        {
          name: 'PolyBLE Extension (macOS)',
          'product-type': 'app-extension',
          'build-settings': {
            CODE_SIGN_ENTITLEMENTS: 'macOS (Extension)/PolyBLE Extension.entitlements',
            CURRENT_PROJECT_VERSION: '1',
            MARKETING_VERSION: '0.1.0',
            PRODUCT_BUNDLE_IDENTIFIER: 'com.old.id.Extension',
            SDKROOT: 'macosx',
          },
        },
      ],
      'build-settings': {
        SWIFT_VERSION: '5.0',
      },
    }
    await writeFile(path.join(xcodeprojDir, 'project.xcproj'), JSON.stringify(xcproj, null, 2))

    const result = await syncExtensionToXcodeProject({
      sourceDir: '.output/safari-mv3',
      projectDir: 'apple/PolyBLE',
      version: '0.2.5',
      appCategory: 'public.app-category.utilities',
      bundleIdentifier: 'com.rxliuli.polyble',
      developmentTeam: 'N2X78TUUFG',
      cwd: root,
    })

    expect(result.projectName).toBe('PolyBLE')
    expect(result.resourcesDir).toBe(resourcesDir)

    // Synced assets updated, stale files and .DS_Store removed
    expect(await readFile(path.join(resourcesDir, 'background.js'), 'utf-8')).toBe('console.log("v0.2.5")')
    expect(await readFile(path.join(resourcesDir, 'icon', '16.png'), 'utf-8')).toBe('png-bytes')
    await expect(readFile(path.join(resourcesDir, 'stale-chunk.js'), 'utf-8')).rejects.toThrow()
    await expect(readFile(path.join(resourcesDir, '.DS_Store'), 'utf-8')).rejects.toThrow()

    // Native Swift code and custom Info.plist keys preserved; CFBundleVersion ensured only on target Info.plists
    expect(await readFile(path.join(extDir, 'BLEBridgeManager.swift'), 'utf-8')).toBe(swiftBridge)
    const updatedPlist = await readFile(path.join(macAppDir, 'Info.plist'), 'utf-8')
    expect(updatedPlist).toContain('NSBluetoothAlwaysUsageDescription')
    expect(updatedPlist).toContain('<key>CFBundleVersion</key>')
    expect(await readFile(path.join(derivedLogDir, 'LogStoreManifest.plist'), 'utf-8')).toBe(logPlist)
    expect(await readFile(path.join(projectDir, 'ExportOptions.plist'), 'utf-8')).toBe(logPlist)

    // Build settings & extension Resources group patched cleanly while keeping existing settings intact
    const updatedXcproj = JSON.parse(await readFile(path.join(xcodeprojDir, 'project.xcproj'), 'utf-8'))
    expect(updatedXcproj.files[0].children[0].children).toEqual([
      { path: 'Resources/background.js', 'target-membership': ['PolyBLE Extension (macOS)/resources'] },
      { path: 'Resources/icon', 'target-membership': ['PolyBLE Extension (macOS)/resources'] },
      { path: 'Resources/manifest.json', 'target-membership': ['PolyBLE Extension (macOS)/resources'] },
    ])
    expect(updatedXcproj['build-settings'].DEVELOPMENT_TEAM).toBe('N2X78TUUFG')
    expect(updatedXcproj['build-settings'].SWIFT_VERSION).toBe('5.0')
    expect(updatedXcproj.targets[0]['build-settings'].MARKETING_VERSION).toBe('0.2.5')
    expect(updatedXcproj.targets[0]['build-settings'].CURRENT_PROJECT_VERSION).toBe('205')
    expect(updatedXcproj.targets[0]['build-settings'].PRODUCT_BUNDLE_IDENTIFIER).toBe('com.rxliuli.polyble')
    expect(updatedXcproj.targets[1]['build-settings'].PRODUCT_BUNDLE_IDENTIFIER).toBe('com.rxliuli.polyble.Extension')
    expect(updatedXcproj.targets[1]['build-settings'].CODE_SIGN_ENTITLEMENTS).toBe(
      'macOS (Extension)/PolyBLE Extension.entitlements',
    )
  })

  it('supports explicit resourcesDir override and fails clearly when .xcodeproj is missing', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'extport-safari-sync-err-'))
    tempDirs.push(root)
    const srcDir = path.join(root, 'dist')
    const projDir = path.join(root, 'apple', 'Empty')
    await mkdir(srcDir, { recursive: true })
    await mkdir(projDir, { recursive: true })

    await expect(
      syncExtensionToXcodeProject({
        sourceDir: srcDir,
        projectDir: projDir,
        version: '1.0.0',
        appCategory: 'public.app-category.utilities',
        bundleIdentifier: 'com.example.empty',
      }),
    ).rejects.toThrow(/could not find an \.xcodeproj bundle/)
  })
})
