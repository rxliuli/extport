import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyBundleIds,
  findMacOsAppInfoPlistPathsInPbx,
  findTargetInfoPlistPathsInPbx,
  patchPbxprojExtensionResources,
  patchPbxprojLocalizations,
  patchPbxprojSettings,
  readPbxDocument,
  resolveBundleIds,
  type PbxObject,
} from '../src/safari-pbxproj'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const SETTINGS = {
  appCategory: 'public.app-category.productivity',
  bundleIdentifier: 'com.example.pangu',
  developmentTeam: 'N2X78TUUFG',
  version: '0.0.3',
  projectVersion: 3,
}

/** Minimal valid OpenStep project.pbxproj matching safari-web-extension-converter's layout. */
function makeFixturePbxproj(opts: { includeScriptJs?: boolean; macos?: boolean; ios?: boolean } = {}): string {
  const includeScriptJs = opts.includeScriptJs ?? true
  const hasIos = opts.ios ?? true
  const hasMac = opts.macos ?? true

  const buildFiles: string[] = [
    '\t\tAAAAAAAAAAAAAAAAAAAAA001 /* Main.html in Resources */ = {isa = PBXBuildFile; fileRef = BBBBBBBBBBBBBBBBBBBBB001 /* Main.html */; };',
  ]
  if (hasMac) {
    buildFiles.push(
      '\t\tAAAAAAAAAAAAAAAAAAAAA002 /* Main.html in Resources */ = {isa = PBXBuildFile; fileRef = BBBBBBBBBBBBBBBBBBBBB001 /* Main.html */; };',
    )
  }
  if (includeScriptJs) {
    buildFiles.push(
      '\t\tAAAAAAAAAAAAAAAAAAAAA003 /* Script.js in Resources */ = {isa = PBXBuildFile; fileRef = CCCCCCCCCCCCCCCCCCCCC002 /* Script.js */; };',
    )
  }

  const fileRefs: string[] = [
    '\t\tCCCCCCCCCCCCCCCCCCCCC001 /* Base */ = {isa = PBXFileReference; lastKnownFileType = text.html; name = Base; path = Base.lproj/Main.html; sourceTree = "<group>"; };',
  ]
  if (includeScriptJs) {
    fileRefs.push(
      '\t\tCCCCCCCCCCCCCCCCCCCCC002 /* Script.js */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.javascript; path = Script.js; sourceTree = "<group>"; };',
    )
  }

  const resourcesChildren = ['\t\t\t\tBBBBBBBBBBBBBBBBBBBBB001 /* Main.html */,']
  if (includeScriptJs) {
    resourcesChildren.push('\t\t\t\tCCCCCCCCCCCCCCCCCCCCC002 /* Script.js */,')
  }

  const targets: string[] = []
  const phases: string[] = []
  const configs: string[] = [
    `\t\tEEEEEEEEEEEEEEEEEEEEE001 /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCOPY_PHASE_STRIP = NO;
\t\t\t\tGCC_WARN_UNUSED_VARIABLE = YES;
\t\t\t};
\t\t\tname = Debug;
\t\t};`,
    `\t\tEEEEEEEEEEEEEEEEEEEEE002 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCOPY_PHASE_STRIP = NO;
\t\t\t\tGCC_WARN_UNUSED_VARIABLE = YES;
\t\t\t};
\t\t\tname = Release;
\t\t};`,
  ]
  const configLists: string[] = [
    `\t\tFFFFFFFFFFFFFFFFFFFFF001 /* Build configuration list for PBXProject "App" */ = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\tEEEEEEEEEEEEEEEEEEEEE001 /* Debug */,
\t\t\t\tEEEEEEEEEEEEEEEEEEEEE002 /* Release */,
\t\t\t);
\t\t};`,
  ]

  if (hasIos) {
    targets.push(`\t\tDDDDDDDDDDDDDDDDDDDDD001 /* App (iOS) */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = FFFFFFFFFFFFFFFFFFFFF002;
\t\t\tbuildPhases = (
\t\t\t\t111111111111111111111001 /* Resources */,
\t\t\t);
\t\t\tname = "App (iOS)";
\t\t\tproductType = "com.apple.product-type.application";
\t\t};`)
    phases.push(`\t\t111111111111111111111001 /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\tAAAAAAAAAAAAAAAAAAAAA001 /* Main.html in Resources */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};`)
    configs.push(`\t\tEEEEEEEEEEEEEEEEEEEEE010 /* Debug configuration for PBXNativeTarget "App (iOS)" */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tINFOPLIST_FILE = "iOS (App)/Info.plist";
\t\t\t\tINFOPLIST_KEY_CFBundleDisplayName = "App (Unofficial)";
\t\t\t\tMARKETING_VERSION = 1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "com.example.App-Unofficial";
\t\t\t\tSDKROOT = iphoneos;
\t\t\t};
\t\t\tname = Debug;
\t\t};`)
    configLists.push(`\t\tFFFFFFFFFFFFFFFFFFFFF002 = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\tEEEEEEEEEEEEEEEEEEEEE010,
\t\t\t);
\t\t};`)
  }

  if (hasMac) {
    targets.push(`\t\tDDDDDDDDDDDDDDDDDDDDD002 /* App (macOS) */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = FFFFFFFFFFFFFFFFFFFFF003;
\t\t\tbuildPhases = (
\t\t\t\t111111111111111111111002 /* Resources */,
\t\t\t);
\t\t\tname = "App (macOS)";
\t\t\tproductType = "com.apple.product-type.application";
\t\t};`)
    phases.push(`\t\t111111111111111111111002 /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\tAAAAAAAAAAAAAAAAAAAAA002 /* Main.html in Resources */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};`)
    configs.push(`\t\tEEEEEEEEEEEEEEEEEEEEE020 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tINFOPLIST_FILE = "macOS (App)/Info.plist";
\t\t\t\tINFOPLIST_KEY_CFBundleDisplayName = "App (Unofficial)";
\t\t\t\tMARKETING_VERSION = 1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "com.example.App-Unofficial";
\t\t\t\tSDKROOT = macosx;
\t\t\t};
\t\t\tname = Release;
\t\t};`)
    configLists.push(`\t\tFFFFFFFFFFFFFFFFFFFFF003 = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\tEEEEEEEEEEEEEEEEEEEEE020,
\t\t\t);
\t\t};`)
  }

  targets.push(`\t\tDDDDDDDDDDDDDDDDDDDDD003 /* App Extension */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = FFFFFFFFFFFFFFFFFFFFF004;
\t\t\tbuildPhases = (
\t\t\t);
\t\t\tname = "App Extension";
\t\t\tproductType = "com.apple.product-type.app-extension";
\t\t};`)
  configs.push(`\t\tEEEEEEEEEEEEEEEEEEEEE030 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tINFOPLIST_FILE = "macOS (Extension)/Info.plist";
\t\t\t\tMARKETING_VERSION = 1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.example.pangu;
\t\t\t\tSDKROOT = macosx;
\t\t\t};
\t\t\tname = Release;
\t\t};`)
  configLists.push(`\t\tFFFFFFFFFFFFFFFFFFFFF004 = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\tEEEEEEEEEEEEEEEEEEEEE030,
\t\t\t);
\t\t};`)

  return `// !$*UTF8*$!
{
	archiveVersion = 1;
	classes = {
	};
	objectVersion = 77;
	objects = {

/* Begin PBXBuildFile section */
${buildFiles.join('\n')}
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
${fileRefs.join('\n')}
/* End PBXFileReference section */

/* Begin PBXGroup section */
		222222222222222222222001 /* Resources */ = {
			isa = PBXGroup;
			children = (
${resourcesChildren.join('\n')}
			);
			path = Resources;
			sourceTree = "<group>";
		};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
${targets.join('\n')}
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		000000000000000000000001 /* Project object */ = {
			isa = PBXProject;
			buildConfigurationList = FFFFFFFFFFFFFFFFFFFFF001 /* Build configuration list for PBXProject "App" */;
			developmentRegion = en;
			knownRegions = (
				en,
				Base,
			);
			mainGroup = 222222222222222222222001;
		};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
${phases.join('\n')}
/* End PBXResourcesBuildPhase section */

/* Begin PBXVariantGroup section */
		BBBBBBBBBBBBBBBBBBBBB001 /* Main.html */ = {
			isa = PBXVariantGroup;
			children = (
				CCCCCCCCCCCCCCCCCCCCC001 /* Base */,
			);
			name = Main.html;
			sourceTree = "<group>";
		};
/* End PBXVariantGroup section */

/* Begin XCBuildConfiguration section */
${configs.join('\n')}
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
${configLists.join('\n')}
/* End XCConfigurationList section */
	};
	rootObject = 000000000000000000000001 /* Project object */;
}
`
}

const isDarwin = process.platform === 'darwin'

describe('resolveBundleIds & applyBundleIds', () => {
  it('assigns app bundle id and .Extension suffix by productType, including Xcode 27 sentence comments', () => {
    const objects: Record<string, PbxObject> = {
      T1: { isa: 'PBXNativeTarget', productType: 'com.apple.product-type.application', buildConfigurationList: 'L1' },
      L1: { isa: 'XCConfigurationList', buildConfigurations: ['AAAAAAAAAAAAAAAAAAAAAAA1'] },
      T2: { isa: 'PBXNativeTarget', productType: 'com.apple.product-type.app-extension', buildConfigurationList: 'L2' },
      L2: { isa: 'XCConfigurationList', buildConfigurations: ['EEEEEEEEEEEEEEEEEEEEEEE1'] },
    }
    const desired = resolveBundleIds(objects, 'com.rxliuli.gmail-notifier')
    expect(Object.fromEntries(desired)).toEqual({
      AAAAAAAAAAAAAAAAAAAAAAA1: 'com.rxliuli.gmail-notifier',
      EEEEEEEEEEEEEEEEEEEEEEE1: 'com.rxliuli.gmail-notifier.Extension',
    })

    const snippet = [
      '\t\tAAAAAAAAAAAAAAAAAAAAAAA1 /* Debug configuration for PBXNativeTarget "Gmail" */ = {',
      '\t\t\tisa = XCBuildConfiguration;',
      '\t\t\tbuildSettings = {',
      '\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "com.rxliuli.Inbox-Notifier";',
      '\t\t\t};',
      '\t\t\tname = Debug;',
      '\t\t};',
      '\t\tEEEEEEEEEEEEEEEEEEEEEEE1 /* Debug configuration for PBXNativeTarget "Gmail Extension" */ = {',
      '\t\t\tisa = XCBuildConfiguration;',
      '\t\t\tbuildSettings = {',
      '\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.rxliuli.gmail-notifier;',
      '\t\t\t};',
      '\t\t\tname = Debug;',
      '\t\t};',
    ].join('\n')
    const patched = applyBundleIds(snippet, desired)
    expect(patched).toContain('PRODUCT_BUNDLE_IDENTIFIER = "com.rxliuli.gmail-notifier";')
    expect(patched).toContain('PRODUCT_BUNDLE_IDENTIFIER = "com.rxliuli.gmail-notifier.Extension";')
  })

  it('patches settings and localizations without requiring macOS plutil (runs on Linux CI too)', () => {
    const raw = makeFixturePbxproj({ includeScriptJs: false, ios: true, macos: true })
    const objects: Record<string, PbxObject> = {
      '000000000000000000000001': {
        isa: 'PBXProject',
        buildConfigurationList: 'FFFFFFFFFFFFFFFFFFFFF001',
        developmentRegion: 'en',
        knownRegions: ['en', 'Base'],
      },
      FFFFFFFFFFFFFFFFFFFFF001: {
        isa: 'XCConfigurationList',
        buildConfigurations: ['EEEEEEEEEEEEEEEEEEEEE001', 'EEEEEEEEEEEEEEEEEEEEE002'],
      },
      DDDDDDDDDDDDDDDDDDDDD001: {
        isa: 'PBXNativeTarget',
        productType: 'com.apple.product-type.application',
        buildConfigurationList: 'FFFFFFFFFFFFFFFFFFFFF002',
      },
      FFFFFFFFFFFFFFFFFFFFF002: { isa: 'XCConfigurationList', buildConfigurations: ['EEEEEEEEEEEEEEEEEEEEE010'] },
      EEEEEEEEEEEEEEEEEEEEE010: {
        isa: 'XCBuildConfiguration',
        buildSettings: { SDKROOT: 'iphoneos', INFOPLIST_FILE: 'iOS (App)/Info.plist' },
      },
      DDDDDDDDDDDDDDDDDDDDD002: {
        isa: 'PBXNativeTarget',
        productType: 'com.apple.product-type.application',
        buildConfigurationList: 'FFFFFFFFFFFFFFFFFFFFF003',
      },
      FFFFFFFFFFFFFFFFFFFFF003: { isa: 'XCConfigurationList', buildConfigurations: ['EEEEEEEEEEEEEEEEEEEEE020'] },
      EEEEEEEEEEEEEEEEEEEEE020: {
        isa: 'XCBuildConfiguration',
        buildSettings: { SDKROOT: 'macosx', INFOPLIST_FILE: 'macOS (App)/Info.plist' },
      },
      DDDDDDDDDDDDDDDDDDDDD003: {
        isa: 'PBXNativeTarget',
        productType: 'com.apple.product-type.app-extension',
        buildConfigurationList: 'FFFFFFFFFFFFFFFFFFFFF004',
      },
      FFFFFFFFFFFFFFFFFFFFF004: { isa: 'XCConfigurationList', buildConfigurations: ['EEEEEEEEEEEEEEEEEEEEE030'] },
      BBBBBBBBBBBBBBBBBBBBB001: {
        isa: 'PBXVariantGroup',
        name: 'Main.html',
        children: ['CCCCCCCCCCCCCCCCCCCCC001'],
      },
      CCCCCCCCCCCCCCCCCCCCC001: { isa: 'PBXFileReference', path: 'Base.lproj/Main.html' },
      '222222222222222222222001': { isa: 'PBXGroup', path: 'Resources', children: ['BBBBBBBBBBBBBBBBBBBBB001'] },
      '111111111111111111111001': { isa: 'PBXResourcesBuildPhase', files: ['AAAAAAAAAAAAAAAAAAAAA001'] },
      '111111111111111111111002': { isa: 'PBXResourcesBuildPhase', files: ['AAAAAAAAAAAAAAAAAAAAA002'] },
      AAAAAAAAAAAAAAAAAAAAA001: { isa: 'PBXBuildFile', fileRef: 'BBBBBBBBBBBBBBBBBBBBB001' },
      AAAAAAAAAAAAAAAAAAAAA002: { isa: 'PBXBuildFile', fileRef: 'BBBBBBBBBBBBBBBBBBBBB001' },
    }

    expect(findTargetInfoPlistPathsInPbx(objects)).toEqual({
      all: ['iOS (App)/Info.plist', 'macOS (App)/Info.plist'],
      macosApp: ['macOS (App)/Info.plist'],
    })
    expect(findMacOsAppInfoPlistPathsInPbx(objects)).toEqual(['macOS (App)/Info.plist'])

    let patched = patchPbxprojSettings(raw, objects, SETTINGS)
    patched = patchPbxprojLocalizations(patched, objects, {
      locales: ['en', 'zh-Hans'],
      developmentLocale: 'en',
      includeScriptJs: true,
      includeInfoPlistStrings: true,
    })

    expect(patched).toContain('"zh-Hans",')
    expect(patched).toContain('path = "zh-Hans.lproj/Main.html";')
    expect(patched).toContain('path = "zh-Hans.lproj/InfoPlist.strings";')
    expect(patched).toContain('name = InfoPlist.strings;')
    expect(patched).toContain('path = Script.js;')
    expect(patched).toContain('DEVELOPMENT_TEAM = N2X78TUUFG;')
    expect(patched).toContain('MARKETING_VERSION = 0.0.3;')
    expect(patched).toContain('CURRENT_PROJECT_VERSION = 3;')
    expect(patched).toContain('PRODUCT_BUNDLE_IDENTIFIER = com.example.pangu.Extension;')
  })
})

describe.skipIf(!isDarwin)('patchPbxprojSettings & patchPbxprojLocalizations (verified via plutil)', () => {
  it('patches settings, knownRegions, Main.html, and InfoPlist.strings idempotently and passes plutil -lint', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-pbx-test-'))
    tempDirs.push(dir)
    const pbxPath = path.join(dir, 'project.pbxproj')
    await writeFile(pbxPath, makeFixturePbxproj({ includeScriptJs: true, ios: true, macos: true }))

    const initialDoc = await readPbxDocument(pbxPath)
    const initialObjects = initialDoc.objects!

    expect(findMacOsAppInfoPlistPathsInPbx(initialObjects)).toEqual(['macOS (App)/Info.plist'])

    const raw = await import('node:fs/promises').then((fs) => fs.readFile(pbxPath, 'utf-8'))
    let patched = patchPbxprojSettings(raw, initialObjects, SETTINGS)
    patched = patchPbxprojLocalizations(patched, initialObjects, {
      locales: ['en', 'zh-Hans', 'zh-Hant'],
      developmentLocale: 'en',
      includeScriptJs: true,
      includeInfoPlistStrings: true,
    })
    await writeFile(pbxPath, patched)

    // Apple's own plist validator must accept the patched OpenStep file.
    execFileSync('plutil', ['-lint', pbxPath])

    const afterDoc = await readPbxDocument(pbxPath)
    const afterObjects = afterDoc.objects!

    // Project knownRegions
    const proj = afterObjects['000000000000000000000001']!
    expect(proj.developmentRegion).toBe('en')
    expect(proj.knownRegions).toEqual(['Base', 'en', 'zh-Hans', 'zh-Hant'])

    // Build settings on App (iOS), App (macOS), Extension, Project
    expect(afterObjects['EEEEEEEEEEEEEEEEEEEEE010']!.buildSettings).toMatchObject({
      PRODUCT_BUNDLE_IDENTIFIER: 'com.example.pangu',
      MARKETING_VERSION: '0.0.3',
      CURRENT_PROJECT_VERSION: '3',
      INFOPLIST_KEY_LSApplicationCategoryType: 'public.app-category.productivity',
      INFOPLIST_KEY_ITSAppUsesNonExemptEncryption: 'NO',
    })
    expect(afterObjects['EEEEEEEEEEEEEEEEEEEEE030']!.buildSettings).toMatchObject({
      PRODUCT_BUNDLE_IDENTIFIER: 'com.example.pangu.Extension',
      MARKETING_VERSION: '0.0.3',
      CURRENT_PROJECT_VERSION: '3',
    })
    expect(afterObjects['EEEEEEEEEEEEEEEEEEEEE001']!.buildSettings).toMatchObject({
      DEVELOPMENT_TEAM: 'N2X78TUUFG',
      INFOPLIST_KEY_LSApplicationCategoryType: 'public.app-category.productivity',
    })

    // Main.html variant group has Base + en + zh-Hans + zh-Hant
    const mainHtmlPaths = (afterObjects['BBBBBBBBBBBBBBBBBBBBB001']!.children ?? []).map((id) => afterObjects[id]?.path)
    expect(mainHtmlPaths).toEqual([
      'Base.lproj/Main.html',
      'en.lproj/Main.html',
      'zh-Hans.lproj/Main.html',
      'zh-Hant.lproj/Main.html',
    ])

    // InfoPlist.strings variant group added to Resources group and both App Resources build phases
    const infoPlistEntry = Object.entries(afterObjects).find(
      ([, obj]) => obj.isa === 'PBXVariantGroup' && obj.name === 'InfoPlist.strings',
    )
    expect(infoPlistEntry).toBeDefined()
    const [infoPlistId, infoPlistObj] = infoPlistEntry!
    expect((infoPlistObj.children ?? []).map((id) => afterObjects[id]?.path)).toEqual([
      'en.lproj/InfoPlist.strings',
      'zh-Hans.lproj/InfoPlist.strings',
      'zh-Hant.lproj/InfoPlist.strings',
    ])
    expect(afterObjects['222222222222222222222001']!.children).toContain(infoPlistId)

    for (const phaseId of ['111111111111111111111001', '111111111111111111111002']) {
      const refs = (afterObjects[phaseId]!.files ?? []).map((bfId) => afterObjects[bfId]?.fileRef)
      expect(refs).toContain(infoPlistId)
    }

    // Idempotency: re-running over patched file produces byte-identical output
    const secondPass = patchPbxprojLocalizations(patchPbxprojSettings(patched, afterObjects, SETTINGS), afterObjects, {
      locales: ['en', 'zh-Hans', 'zh-Hant'],
      developmentLocale: 'en',
      includeScriptJs: true,
      includeInfoPlistStrings: true,
    })
    expect(secondPass).toBe(patched)
  })

  it('adds Script.js to Resources group and build phase for --ios-only pbxproj and skips InfoPlist.strings when unlocalized', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-pbx-ios-'))
    tempDirs.push(dir)
    const pbxPath = path.join(dir, 'project.pbxproj')
    const raw = makeFixturePbxproj({ includeScriptJs: false, ios: true, macos: false })
    await writeFile(pbxPath, raw)

    const initialObjects = (await readPbxDocument(pbxPath)).objects!
    expect(findMacOsAppInfoPlistPathsInPbx(initialObjects)).toEqual([])

    const patched = patchPbxprojLocalizations(raw, initialObjects, {
      locales: ['en', 'ja'],
      developmentLocale: 'en',
      includeScriptJs: true,
      includeInfoPlistStrings: false,
    })
    await writeFile(pbxPath, patched)
    execFileSync('plutil', ['-lint', pbxPath])

    const afterObjects = (await readPbxDocument(pbxPath)).objects!
    const scriptEntry = Object.entries(afterObjects).find(
      ([, obj]) => obj.isa === 'PBXFileReference' && obj.path === 'Script.js',
    )
    expect(scriptEntry).toBeDefined()
    const [scriptId] = scriptEntry!
    expect(afterObjects['222222222222222222222001']!.children).toContain(scriptId)
    const phaseRefs = (afterObjects['111111111111111111111001']!.files ?? []).map((bfId) => afterObjects[bfId]?.fileRef)
    expect(phaseRefs).toContain(scriptId)

    // No InfoPlist.strings when includeInfoPlistStrings is false
    expect(
      Object.values(afterObjects).find((obj) => obj.isa === 'PBXVariantGroup' && obj.name === 'InfoPlist.strings'),
    ).toBeUndefined()
  })

  it('syncs extension Resources PBXGroup entries (adds folders/files, removes stale ones) and passes plutil -lint', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'extport-pbx-extres-'))
    tempDirs.push(dir)
    const pbxPath = path.join(dir, 'project.pbxproj')
    const raw = `// !$*UTF8*$!
{
\tarchiveVersion = 1;
\tclasses = {
\t};
\tobjectVersion = 77;
\tobjects = {

/* Begin PBXBuildFile section */
\t\tAAAAAAAAAAAAAAAAAAAAA001 /* Main.html in Resources */ = {isa = PBXBuildFile; fileRef = BBBBBBBBBBBBBBBBBBBBB001 /* Main.html */; };
\t\tAAAAAAAAAAAAAAAAAAAAA101 /* manifest.json in Resources */ = {isa = PBXBuildFile; fileRef = CCCCCCCCCCCCCCCCCCCCC101 /* manifest.json */; };
\t\tAAAAAAAAAAAAAAAAAAAAA102 /* stale.js in Resources */ = {isa = PBXBuildFile; fileRef = CCCCCCCCCCCCCCCCCCCCC102 /* stale.js */; };
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
\t\tCCCCCCCCCCCCCCCCCCCCC001 /* Base */ = {isa = PBXFileReference; lastKnownFileType = text.html; name = Base; path = Base.lproj/Main.html; sourceTree = "<group>"; };
\t\tCCCCCCCCCCCCCCCCCCCCC101 /* manifest.json */ = {isa = PBXFileReference; path = Resources/manifest.json; sourceTree = "<group>"; };
\t\tCCCCCCCCCCCCCCCCCCCCC102 /* stale.js */ = {isa = PBXFileReference; path = Resources/stale.js; sourceTree = "<group>"; };
/* End PBXFileReference section */

/* Begin PBXGroup section */
\t\t222222222222222222222001 /* Resources */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\tBBBBBBBBBBBBBBBBBBBBB001 /* Main.html */,
\t\t\t);
\t\t\tpath = Resources;
\t\t\tsourceTree = "<group>";
\t\t};
\t\t222222222222222222222101 /* Resources */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\tCCCCCCCCCCCCCCCCCCCCC101 /* manifest.json */,
\t\t\t\tCCCCCCCCCCCCCCCCCCCCC102 /* stale.js */,
\t\t\t);
\t\t\tname = Resources;
\t\t\tpath = "Shared (Extension)";
\t\t\tsourceTree = "<group>";
\t\t};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
\t\tDDDDDDDDDDDDDDDDDDDDD001 /* App (macOS) */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildPhases = (
\t\t\t\t111111111111111111111001 /* Resources */,
\t\t\t);
\t\t\tname = "App (macOS)";
\t\t\tproductType = "com.apple.product-type.application";
\t\t};
\t\tDDDDDDDDDDDDDDDDDDDDD002 /* App Extension (macOS) */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildPhases = (
\t\t\t\t111111111111111111111101 /* Resources */,
\t\t\t);
\t\t\tname = "App Extension (macOS)";
\t\t\tproductType = "com.apple.product-type.app-extension";
\t\t};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
\t\t000000000000000000000001 /* Project object */ = {
\t\t\tisa = PBXProject;
\t\t\tmainGroup = 222222222222222222222001;
\t\t};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
\t\t111111111111111111111001 /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tfiles = (
\t\t\t\tAAAAAAAAAAAAAAAAAAAAA001 /* Main.html in Resources */,
\t\t\t);
\t\t};
\t\t111111111111111111111101 /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tfiles = (
\t\t\t\tAAAAAAAAAAAAAAAAAAAAA101 /* manifest.json in Resources */,
\t\t\t\tAAAAAAAAAAAAAAAAAAAAA102 /* stale.js in Resources */,
\t\t\t);
\t\t};
/* End PBXResourcesBuildPhase section */

/* Begin PBXVariantGroup section */
\t\tBBBBBBBBBBBBBBBBBBBBB001 /* Main.html */ = {
\t\t\tisa = PBXVariantGroup;
\t\t\tchildren = (
\t\t\t\tCCCCCCCCCCCCCCCCCCCCC001 /* Base */,
\t\t\t);
\t\t\tname = Main.html;
\t\t\tsourceTree = "<group>";
\t\t};
/* End PBXVariantGroup section */
\t};
\trootObject = 000000000000000000000001 /* Project object */;
}
`
    await writeFile(pbxPath, raw)
    const initialObjects = (await readPbxDocument(pbxPath)).objects!
    const entries = [
      { name: 'manifest.json', isDirectory: false },
      { name: 'background.js', isDirectory: false },
      { name: 'icon', isDirectory: true },
    ]

    const patched = patchPbxprojExtensionResources(raw, initialObjects, entries)
    await writeFile(pbxPath, patched)
    execFileSync('plutil', ['-lint', pbxPath])

    const afterObjects = (await readPbxDocument(pbxPath)).objects!
    const extGroupPaths = (afterObjects['222222222222222222222101']!.children ?? []).map((id) => afterObjects[id]?.path)
    expect(extGroupPaths).toEqual(['Resources/manifest.json', 'Resources/background.js', 'Resources/icon'])

    const extPhasePaths = (afterObjects['111111111111111111111101']!.files ?? []).map(
      (bfId) => afterObjects[afterObjects[bfId]!.fileRef!]?.path,
    )
    expect(extPhasePaths).toEqual(['Resources/manifest.json', 'Resources/background.js', 'Resources/icon'])
    expect(afterObjects['CCCCCCCCCCCCCCCCCCCCC102']).toBeUndefined()
    expect(afterObjects['AAAAAAAAAAAAAAAAAAAAA102']).toBeUndefined()

    // Directory reference gets lastKnownFileType = folder
    expect(patched).toContain('lastKnownFileType = folder; path = "Resources/icon";')

    // Host app Resources group untouched
    expect(afterObjects['222222222222222222222001']!.children).toEqual(['BBBBBBBBBBBBBBBBBBBBB001'])

    // Idempotent
    expect(patchPbxprojExtensionResources(patched, afterObjects, entries)).toBe(patched)
  })
})
