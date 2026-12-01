import type { AppleLocale } from './safari-i18n'

/**
 * Xcode 27.2's JSON project format (`project.xcproj`), which new projects —
 * including the ones `safari-web-extension-converter` generates — use in
 * place of the OpenStep `project.pbxproj`.
 *
 * Unlike a pbxproj this is plain data: targets carry their own
 * `build-settings` and a readable `product-type`, with no object ids to chase
 * and no comments to preserve. So it is parsed, edited as an object and
 * written back, rather than patched by text substitution.
 */

type BuildSettingValue = string | string[]
type BuildSettings = Record<string, BuildSettingValue>

export interface XcprojNode {
  kind?: string
  name?: string
  path?: string
  'target-membership'?: unknown[]
  children?: XcprojNode[]
  [key: string]: unknown
}

export interface XcprojTarget {
  name?: string
  'product-type'?: string
  'build-settings'?: BuildSettings
  [key: string]: unknown
}

export interface XcprojProject {
  localizations?: {
    development?: string
    supported?: string[]
  }
  files?: XcprojNode[]
  targets?: XcprojTarget[]
  'build-settings'?: BuildSettings
  [key: string]: unknown
}

export interface XcprojSettings {
  appCategory: string
  bundleIdentifier: string
  developmentTeam?: string
  /** The extension's version, e.g. "1.2.3". */
  version: string
  /** The build number derived from it. */
  projectVersion: number
}

export interface XcprojLocalizationOptions {
  /** Apple `.lproj` identifiers matching the extension's `_locales/`. */
  locales: readonly AppleLocale[]
  /** Apple development language (defaults to `'en'`). */
  developmentLocale?: AppleLocale
  /** Ensure `Script.js` is registered in the host app's `Resources` group (needed for `--ios-only`). */
  includeScriptJs?: boolean
  /** Register `InfoPlist.strings` variant group for localized app display names. */
  includeInfoPlistStrings?: boolean
}

const PRODUCT_TYPE_APPLICATION = 'application'
const PRODUCT_TYPE_APP_EXTENSION = 'app-extension'
/** What the converter itself uses, and what it writes into ViewController.swift. */
const EXTENSION_SUFFIX = '.Extension'

/**
 * Xcode writes the file with trailing commas, which JSON.parse rejects. Drop
 * the ones that sit before a closing bracket, leaving string contents alone.
 */
export function parseXcproj(text: string): XcprojProject {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (inString) {
      out += char
      if (char === '\\') out += text[++i] ?? ''
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let next = i + 1
      while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] === '}' || text[next] === ']') continue
    }
    out += char
  }
  return JSON.parse(out) as XcprojProject
}

export function serializeXcproj(project: XcprojProject): string {
  return JSON.stringify(project, null, 2) + '\n'
}

/**
 * A setting can be given once, or once per configuration as
 * `NAME[config=Release]`. Overwrite whichever forms are there so a
 * per-configuration value can't shadow the new one; add the plain form when
 * the setting is absent.
 */
function setSetting(settings: BuildSettings, name: string, value: string): void {
  const existing = Object.keys(settings).filter((key) => key === name || key.startsWith(`${name}[`))
  if (existing.length === 0) settings[name] = value
  else for (const key of existing) settings[key] = value
}

/** Xcode keeps build settings in key order; keep added ones where it would put them. */
function sorted(settings: BuildSettings): BuildSettings {
  return Object.fromEntries(Object.entries(settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/**
 * Apply version and build number on every app and extension target, store
 * metadata on the apps, the app's bundle id with its extension's derived from
 * it, and the category and team project-wide.
 *
 * The bundle ids are set rather than trusted because the converter does not
 * reliably honour `--bundle-identifier`, and an extension whose id isn't
 * prefixed with its app's won't build.
 */
export function patchXcproj(project: XcprojProject, settings: XcprojSettings): XcprojProject {
  for (const target of project.targets ?? []) {
    const isApp = target['product-type'] === PRODUCT_TYPE_APPLICATION
    const isExtension = target['product-type'] === PRODUCT_TYPE_APP_EXTENSION
    if (!isApp && !isExtension) continue

    const build = { ...target['build-settings'] }
    setSetting(
      build,
      'PRODUCT_BUNDLE_IDENTIFIER',
      isApp ? settings.bundleIdentifier : settings.bundleIdentifier + EXTENSION_SUFFIX,
    )
    setSetting(build, 'MARKETING_VERSION', settings.version)
    setSetting(build, 'CURRENT_PROJECT_VERSION', String(settings.projectVersion))
    if (isApp) {
      setSetting(build, 'INFOPLIST_KEY_LSApplicationCategoryType', settings.appCategory)
      setSetting(build, 'INFOPLIST_KEY_ITSAppUsesNonExemptEncryption', 'NO')
    }
    target['build-settings'] = sorted(build)
  }

  const build = { ...project['build-settings'] }
  setSetting(build, 'INFOPLIST_KEY_LSApplicationCategoryType', settings.appCategory)
  if (settings.developmentTeam) setSetting(build, 'DEVELOPMENT_TEAM', settings.developmentTeam)
  project['build-settings'] = sorted(build)

  return project
}

function findVariantGroupWithParent(
  nodes: XcprojNode[] | undefined,
  variantName: string,
): { parentChildren: XcprojNode[]; variant: XcprojNode } | undefined {
  if (!nodes) return undefined
  for (const node of nodes) {
    if (node.kind === 'variant-group' && node.name === variantName) {
      return { parentChildren: nodes, variant: node }
    }
    const found = findVariantGroupWithParent(node.children, variantName)
    if (found) return found
  }
  return undefined
}

/**
 * Registers supported `.lproj` localizations, localized `Main.html` variants,
 * optional `InfoPlist.strings` variants (for localized host-app display names),
 * and ensures `Script.js` is bundled even on `--ios-only` projects.
 */
export function patchXcprojLocalizations(project: XcprojProject, options: XcprojLocalizationOptions): XcprojProject {
  const existing = project.localizations?.supported ?? ['Base']
  const supported = Array.from(new Set(['Base', ...existing, ...options.locales]))
  project.localizations = {
    development: options.developmentLocale ?? project.localizations?.development ?? 'en',
    supported,
  }

  const found = findVariantGroupWithParent(project.files, 'Main.html')
  if (!found) return project

  const { parentChildren, variant: mainHtmlGroup } = found
  mainHtmlGroup.children = [
    { path: 'Base.lproj/Main.html' },
    ...options.locales.map((locale) => ({ path: `${locale}.lproj/Main.html` })),
  ]

  const resourceTargets = Array.isArray(mainHtmlGroup['target-membership'])
    ? [...mainHtmlGroup['target-membership']]
    : []

  if (options.includeScriptJs && resourceTargets.length > 0) {
    const hasScript = parentChildren.some((node) => node.path === 'Script.js')
    if (!hasScript) {
      parentChildren.push({
        path: 'Script.js',
        'target-membership': resourceTargets,
      })
    }
  }

  if (options.includeInfoPlistStrings && resourceTargets.length > 0) {
    const infoPlistChildren = options.locales.map((locale) => ({ path: `${locale}.lproj/InfoPlist.strings` }))
    const existingInfoPlist = parentChildren.find(
      (node) => node.kind === 'variant-group' && node.name === 'InfoPlist.strings',
    )
    if (existingInfoPlist) {
      existingInfoPlist.children = infoPlistChildren
      existingInfoPlist['target-membership'] = resourceTargets
    } else {
      parentChildren.push({
        kind: 'variant-group',
        name: 'InfoPlist.strings',
        'target-membership': resourceTargets,
        children: infoPlistChildren,
      })
    }
  }

  return project
}

/** Returns relative `INFOPLIST_FILE` paths for all macOS `application` targets in the project. */
export function findMacOsAppInfoPlistPaths(project: XcprojProject): string[] {
  const projectSdk = project['build-settings']?.SDKROOT
  const paths: string[] = []
  for (const target of project.targets ?? []) {
    if (target['product-type'] !== PRODUCT_TYPE_APPLICATION) continue
    const sdk = target['build-settings']?.SDKROOT ?? projectSdk
    if (sdk !== 'macosx') continue
    const plistPath = target['build-settings']?.INFOPLIST_FILE
    if (typeof plistPath === 'string' && plistPath.trim()) {
      paths.push(plistPath)
    }
  }
  return paths
}
