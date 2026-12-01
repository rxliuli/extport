import { createHash } from 'node:crypto'
import { capture } from './exec'
import type { AppleLocale } from './safari-i18n'
import type { XcprojLocalizationOptions, XcprojSettings } from './safari-xcproj'

const PRODUCT_TYPE_APPLICATION = 'com.apple.product-type.application'
const PRODUCT_TYPE_APP_EXTENSION = 'com.apple.product-type.app-extension'
/** What the converter itself uses, and what it writes into ViewController.swift. */
const EXTENSION_SUFFIX = '.Extension'

/** Subset of a pbxproj's flat `objects` map as `plutil -convert json` returns it. */
export interface PbxObject {
  isa?: string
  name?: string
  path?: string
  children?: string[]
  files?: string[]
  fileRef?: string
  productType?: string
  buildPhases?: string[]
  buildConfigurationList?: string
  buildConfigurations?: string[]
  buildSettings?: Record<string, unknown>
  knownRegions?: string[]
  developmentRegion?: string
}

export interface PbxDocument {
  rootObject?: string
  objects?: Record<string, PbxObject>
}

/**
 * A pbxproj is an OpenStep property list, so Apple's own parser reads it
 * natively. Going through plutil means the project's structure is never
 * something we infer — if the format shifts, plutil shifts with it.
 */
export async function readPbxDocument(pbxprojPath: string): Promise<PbxDocument> {
  const json = await capture('plutil', ['-convert', 'json', '-o', '-', pbxprojPath])
  return JSON.parse(json) as PbxDocument
}

/** @deprecated Use {@link readPbxDocument}. */
export async function readPbxObjects(pbxprojPath: string): Promise<Record<string, PbxObject>> {
  return (await readPbxDocument(pbxprojPath)).objects ?? {}
}

function quote(value: string): string {
  return /^[A-Za-z0-9._]+$/.test(value) ? value : `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function deterministicId(seed: string, usedIds: Set<string>): string {
  let attempt = 0
  while (true) {
    const input = attempt === 0 ? seed : `${seed}#${attempt}`
    const id = createHash('sha256').update(input).digest('hex').slice(0, 24).toUpperCase()
    if (!usedIds.has(id)) {
      usedIds.add(id)
      return id
    }
    attempt++
  }
}

/**
 * A `};` at two tabs closes a top-level object; nested lists and dicts are
 * deeper. The id's trailing comment is optional and its content doesn't
 * matter: older Xcode writes a bare config name there (e.g. "Debug"), while
 * Xcode 27 writes a full sentence instead (e.g. `Debug configuration for
 * PBXNativeTarget "..."`). Either way the block is keyed by its 24-hex id.
 */
const BUILD_CONFIG_BLOCK = /([0-9A-Fa-f]{24})(?: \/\*[^*]*\*\/)? = \{\s*isa = XCBuildConfiguration;[\s\S]*?\n\t\t\};/g
const SINGLE_BUNDLE_ID = /PRODUCT_BUNDLE_IDENTIFIER = ("[^"]*"|[^;]+);/

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function setPbxBuildSetting(block: string, key: string, rawValue: string): string {
  const keyRe = new RegExp(`((?:^|\\n)[ \\t]*${escapeRegExp(key)} = )(?:"[^"]*"|[^;]+);`)
  if (keyRe.test(block)) {
    return block.replace(keyRe, `$1${rawValue};`)
  }
  return block.replace(/(\n\t\t\t\};)/, `\n\t\t\t\t${key} = ${rawValue};$1`)
}

/**
 * Which bundle id each XCBuildConfiguration must end up with: the app's
 * configurations get the configured bundleIdentifier, its extension's get that
 * plus `.Extension`. Resolved by walking target -> configuration list ->
 * configurations, all by object id.
 */
export function resolveBundleIds(objects: Record<string, PbxObject>, bundleIdentifier: string): Map<string, string> {
  const desired = new Map<string, string>()
  for (const target of Object.values(objects)) {
    if (target.isa !== 'PBXNativeTarget' || !target.buildConfigurationList) continue

    const id =
      target.productType === PRODUCT_TYPE_APPLICATION
        ? bundleIdentifier
        : target.productType === PRODUCT_TYPE_APP_EXTENSION
          ? bundleIdentifier + EXTENSION_SUFFIX
          : undefined
    if (!id) continue

    const list = objects[target.buildConfigurationList]
    if (list?.isa !== 'XCConfigurationList') continue
    for (const configId of list.buildConfigurations ?? []) desired.set(configId, id)
  }
  return desired
}

/** Rewrite only the configurations named in `desired`, in place. */
export function applyBundleIds(content: string, desired: Map<string, string>): string {
  if (desired.size === 0) return content

  return content.replace(BUILD_CONFIG_BLOCK, (block, configId: string) => {
    const want = desired.get(configId)
    if (!want) return block
    return block.replace(SINGLE_BUNDLE_ID, `PRODUCT_BUNDLE_IDENTIFIER = ${quote(want)};`)
  })
}

function collectConfigIdsByRole(objects: Record<string, PbxObject>): {
  appConfigs: Set<string>
  extensionConfigs: Set<string>
  projectConfigs: Set<string>
} {
  const appConfigs = new Set<string>()
  const extensionConfigs = new Set<string>()
  const projectConfigs = new Set<string>()

  for (const obj of Object.values(objects)) {
    if (!obj.buildConfigurationList) continue
    const list = objects[obj.buildConfigurationList]
    if (list?.isa !== 'XCConfigurationList') continue

    if (obj.isa === 'PBXNativeTarget') {
      const bucket =
        obj.productType === PRODUCT_TYPE_APPLICATION
          ? appConfigs
          : obj.productType === PRODUCT_TYPE_APP_EXTENSION
            ? extensionConfigs
            : undefined
      if (!bucket) continue
      for (const configId of list.buildConfigurations ?? []) bucket.add(configId)
    } else if (obj.isa === 'PBXProject') {
      for (const configId of list.buildConfigurations ?? []) projectConfigs.add(configId)
    }
  }

  return { appConfigs, extensionConfigs, projectConfigs }
}

/**
 * Patches OpenStep `project.pbxproj` build settings (bundle IDs, version,
 * build number, App Store category, encryption flag, and team) using the exact
 * object graph returned by `plutil`, avoiding fragile target-name regexes.
 */
export function patchPbxprojSettings(
  content: string,
  objects: Record<string, PbxObject>,
  settings: XcprojSettings,
): string {
  const { appConfigs, extensionConfigs, projectConfigs } = collectConfigIdsByRole(objects)

  return content.replace(BUILD_CONFIG_BLOCK, (block, configId: string) => {
    if (appConfigs.has(configId)) {
      let next = setPbxBuildSetting(block, 'PRODUCT_BUNDLE_IDENTIFIER', quote(settings.bundleIdentifier))
      next = setPbxBuildSetting(next, 'MARKETING_VERSION', quote(settings.version))
      next = setPbxBuildSetting(next, 'CURRENT_PROJECT_VERSION', String(settings.projectVersion))
      next = setPbxBuildSetting(next, 'INFOPLIST_KEY_LSApplicationCategoryType', `"${settings.appCategory}"`)
      next = setPbxBuildSetting(next, 'INFOPLIST_KEY_ITSAppUsesNonExemptEncryption', 'NO')
      return next
    }
    if (extensionConfigs.has(configId)) {
      let next = setPbxBuildSetting(
        block,
        'PRODUCT_BUNDLE_IDENTIFIER',
        quote(settings.bundleIdentifier + EXTENSION_SUFFIX),
      )
      next = setPbxBuildSetting(next, 'MARKETING_VERSION', quote(settings.version))
      next = setPbxBuildSetting(next, 'CURRENT_PROJECT_VERSION', String(settings.projectVersion))
      return next
    }
    if (projectConfigs.has(configId)) {
      let next = setPbxBuildSetting(block, 'INFOPLIST_KEY_LSApplicationCategoryType', `"${settings.appCategory}"`)
      if (settings.developmentTeam) {
        next = setPbxBuildSetting(next, 'DEVELOPMENT_TEAM', quote(settings.developmentTeam))
      }
      return next
    }
    return block
  })
}

function insertBeforeSectionEnd(content: string, sectionName: string, lines: readonly string[]): string {
  if (lines.length === 0) return content
  const marker = `/* End ${sectionName} section */`
  const idx = content.indexOf(marker)
  if (idx === -1) return content
  return `${content.slice(0, idx)}${lines.join('\n')}\n${content.slice(idx)}`
}

function appendToObjectListProperty(
  content: string,
  objectId: string,
  property: 'children' | 'files',
  entries: readonly string[],
): string {
  if (entries.length === 0) return content
  const blockRe = new RegExp(`(${escapeRegExp(objectId)}(?: \\/\\*[^*]*\\*\\/)? = \\{[\\s\\S]*?\\n\\t\\t\\};)`)
  return content.replace(blockRe, (block) => {
    const listRe = new RegExp(`(${property} = \\([\\s\\S]*?)(\\n\\t\\t\\t\\);)`)
    if (!listRe.test(block)) return block
    const insertion = entries.map((e) => `\n\t\t\t\t${e},`).join('')
    return block.replace(listRe, `$1${insertion}$2`)
  })
}

function replaceProjectRegions(
  content: string,
  projectId: string,
  developmentLocale: AppleLocale,
  supported: readonly string[],
): string {
  const blockRe = new RegExp(`(${escapeRegExp(projectId)}(?: \\/\\*[^*]*\\*\\/)? = \\{[\\s\\S]*?\\n\\t\\t\\};)`)
  return content.replace(blockRe, (block) => {
    let next = block.replace(
      /developmentRegion = (?:"[^"]*"|[^;]+);/,
      `developmentRegion = ${quote(developmentLocale)};`,
    )
    const regionsList = supported.map((region) => `\t\t\t\t${quote(region)},`).join('\n')
    const replacement = `knownRegions = (\n${regionsList}\n\t\t\t);`
    if (/knownRegions = \([\s\S]*?\);/.test(next)) {
      next = next.replace(/knownRegions = \([\s\S]*?\);/, replacement)
    } else {
      next = next.replace(/(developmentRegion = (?:"[^"]*"|[^;]+);)/, `$1\n\t\t\t${replacement}`)
    }
    return next
  })
}

/**
 * Registers `.lproj` localizations (`knownRegions` + `developmentRegion`),
 * localized `Main.html` variants, optional `InfoPlist.strings` variant group,
 * and ensures `Script.js` is bundled on `--ios-only` in an OpenStep
 * `project.pbxproj` (Xcode <= 27.1).
 */
export function patchPbxprojLocalizations(
  content: string,
  objects: Record<string, PbxObject>,
  options: XcprojLocalizationOptions,
): string {
  const usedIds = new Set(Object.keys(objects))
  const newBuildFiles: string[] = []
  const newFileRefs: string[] = []
  const newVariantGroups: string[] = []
  let next = content

  // 1. PBXProject: developmentRegion + knownRegions
  const projectEntry = Object.entries(objects).find(([, obj]) => obj.isa === 'PBXProject')
  if (projectEntry) {
    const [projectId, projectObj] = projectEntry
    const developmentLocale = options.developmentLocale ?? ((projectObj.developmentRegion as AppleLocale) || 'en')
    const existingRegions = projectObj.knownRegions ?? ['Base']
    const supported = Array.from(new Set(['Base', ...existingRegions, ...options.locales]))
    next = replaceProjectRegions(next, projectId, developmentLocale, supported)
  }

  // 2. Locate Main.html PBXVariantGroup, its parent Resources PBXGroup, and every App PBXResourcesBuildPhase using it.
  const mainHtmlEntry = Object.entries(objects).find(
    ([, obj]) => obj.isa === 'PBXVariantGroup' && obj.name === 'Main.html',
  )
  if (!mainHtmlEntry) return next
  const [mainHtmlId, mainHtmlObj] = mainHtmlEntry

  const existingMainHtmlPaths = new Set(
    (mainHtmlObj.children ?? []).map((childId) => objects[childId]?.path).filter((p): p is string => Boolean(p)),
  )
  const mainHtmlChildrenToAdd: string[] = []
  for (const locale of options.locales) {
    const relPath = `${locale}.lproj/Main.html`
    if (existingMainHtmlPaths.has(relPath)) continue
    const refId = deterministicId(`fileRef:Main.html:${locale}`, usedIds)
    newFileRefs.push(
      `\t\t${refId} /* ${locale} */ = {isa = PBXFileReference; lastKnownFileType = text.html; name = ${quote(locale)}; path = ${quote(relPath)}; sourceTree = "<group>"; };`,
    )
    mainHtmlChildrenToAdd.push(`${refId} /* ${locale} */`)
  }
  next = appendToObjectListProperty(next, mainHtmlId, 'children', mainHtmlChildrenToAdd)

  const resourcesGroupEntry = Object.entries(objects).find(
    ([, obj]) => obj.isa === 'PBXGroup' && obj.children?.includes(mainHtmlId),
  )
  const appResourcesPhaseIds = Object.entries(objects)
    .filter(
      ([, obj]) =>
        obj.isa === 'PBXResourcesBuildPhase' &&
        (obj.files ?? []).some(
          (bfId) => objects[bfId]?.isa === 'PBXBuildFile' && objects[bfId]?.fileRef === mainHtmlId,
        ),
    )
    .map(([id]) => id)

  if (resourcesGroupEntry && appResourcesPhaseIds.length > 0) {
    const [resourcesGroupId, resourcesGroupObj] = resourcesGroupEntry
    const resourcesGroupAdditions: string[] = []
    const phaseAdditions = new Map<string, string[]>(appResourcesPhaseIds.map((id) => [id, []]))

    // 3. Ensure Script.js is bundled (needed for `--ios-only`, which omits it by default).
    if (options.includeScriptJs) {
      const hasScript = (resourcesGroupObj.children ?? []).some((childId) => objects[childId]?.path === 'Script.js')
      if (!hasScript) {
        const scriptRefId = deterministicId('fileRef:Script.js', usedIds)
        newFileRefs.push(
          `\t\t${scriptRefId} /* Script.js */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.javascript; path = Script.js; sourceTree = "<group>"; };`,
        )
        resourcesGroupAdditions.push(`${scriptRefId} /* Script.js */`)
        for (const phaseId of appResourcesPhaseIds) {
          const bfId = deterministicId(`buildFile:Script.js:${phaseId}`, usedIds)
          newBuildFiles.push(
            `\t\t${bfId} /* Script.js in Resources */ = {isa = PBXBuildFile; fileRef = ${scriptRefId} /* Script.js */; };`,
          )
          phaseAdditions.get(phaseId)!.push(`${bfId} /* Script.js in Resources */`)
        }
      }
    }

    // 4. Register InfoPlist.strings variant group for localized host-app display names.
    if (options.includeInfoPlistStrings) {
      const existingInfoPlistId = (resourcesGroupObj.children ?? []).find(
        (childId) => objects[childId]?.isa === 'PBXVariantGroup' && objects[childId]?.name === 'InfoPlist.strings',
      )
      if (existingInfoPlistId) {
        const existingPaths = new Set(
          (objects[existingInfoPlistId]?.children ?? [])
            .map((childId) => objects[childId]?.path)
            .filter((p): p is string => Boolean(p)),
        )
        const childrenToAdd: string[] = []
        for (const locale of options.locales) {
          const relPath = `${locale}.lproj/InfoPlist.strings`
          if (existingPaths.has(relPath)) continue
          const refId = deterministicId(`fileRef:InfoPlist.strings:${locale}`, usedIds)
          newFileRefs.push(
            `\t\t${refId} /* ${locale} */ = {isa = PBXFileReference; lastKnownFileType = text.plist.strings; name = ${quote(locale)}; path = ${quote(relPath)}; sourceTree = "<group>"; };`,
          )
          childrenToAdd.push(`${refId} /* ${locale} */`)
        }
        next = appendToObjectListProperty(next, existingInfoPlistId, 'children', childrenToAdd)
      } else {
        const groupId = deterministicId('variantGroup:InfoPlist.strings', usedIds)
        const variantChildren: string[] = []
        for (const locale of options.locales) {
          const relPath = `${locale}.lproj/InfoPlist.strings`
          const refId = deterministicId(`fileRef:InfoPlist.strings:${locale}`, usedIds)
          newFileRefs.push(
            `\t\t${refId} /* ${locale} */ = {isa = PBXFileReference; lastKnownFileType = text.plist.strings; name = ${quote(locale)}; path = ${quote(relPath)}; sourceTree = "<group>"; };`,
          )
          variantChildren.push(`\t\t\t\t${refId} /* ${locale} */,`)
        }
        newVariantGroups.push(
          [
            `\t\t${groupId} /* InfoPlist.strings */ = {`,
            `\t\t\tisa = PBXVariantGroup;`,
            `\t\t\tchildren = (`,
            ...variantChildren,
            `\t\t\t);`,
            `\t\t\tname = InfoPlist.strings;`,
            `\t\t\tsourceTree = "<group>";`,
            `\t\t};`,
          ].join('\n'),
        )
        resourcesGroupAdditions.push(`${groupId} /* InfoPlist.strings */`)
        for (const phaseId of appResourcesPhaseIds) {
          const bfId = deterministicId(`buildFile:InfoPlist.strings:${phaseId}`, usedIds)
          newBuildFiles.push(
            `\t\t${bfId} /* InfoPlist.strings in Resources */ = {isa = PBXBuildFile; fileRef = ${groupId} /* InfoPlist.strings */; };`,
          )
          phaseAdditions.get(phaseId)!.push(`${bfId} /* InfoPlist.strings in Resources */`)
        }
      }
    }

    next = appendToObjectListProperty(next, resourcesGroupId, 'children', resourcesGroupAdditions)
    for (const [phaseId, additions] of phaseAdditions) {
      next = appendToObjectListProperty(next, phaseId, 'files', additions)
    }
  }

  next = insertBeforeSectionEnd(next, 'PBXBuildFile', newBuildFiles)
  next = insertBeforeSectionEnd(next, 'PBXFileReference', newFileRefs)
  next = insertBeforeSectionEnd(next, 'PBXVariantGroup', newVariantGroups)

  return next
}

/** Returns relative `INFOPLIST_FILE` paths for all macOS `application` targets in a `pbxproj`. */
export function findMacOsAppInfoPlistPathsInPbx(objects: Record<string, PbxObject>): string[] {
  const projectObj = Object.values(objects).find((obj) => obj.isa === 'PBXProject')
  const projectConfigList = projectObj?.buildConfigurationList ? objects[projectObj.buildConfigurationList] : undefined
  const firstProjectConfig = projectConfigList?.buildConfigurations?.[0]
    ? objects[projectConfigList.buildConfigurations[0]!]
    : undefined
  const projectSdk = firstProjectConfig?.buildSettings?.SDKROOT

  const paths = new Set<string>()
  for (const target of Object.values(objects)) {
    if (target.isa !== 'PBXNativeTarget' || target.productType !== PRODUCT_TYPE_APPLICATION) continue
    if (!target.buildConfigurationList) continue
    const list = objects[target.buildConfigurationList]
    if (list?.isa !== 'XCConfigurationList') continue
    for (const configId of list.buildConfigurations ?? []) {
      const settings = objects[configId]?.buildSettings
      if (!settings) continue
      const sdk = settings.SDKROOT ?? projectSdk
      if (sdk !== 'macosx') continue
      if (typeof settings.INFOPLIST_FILE === 'string' && settings.INFOPLIST_FILE.trim()) {
        paths.add(settings.INFOPLIST_FILE)
      }
    }
  }
  return [...paths]
}
