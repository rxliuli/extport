import fs from 'node:fs/promises'
import path from 'node:path'
import { run } from './exec'
import { assertValidSafariAppName, inspectExtensionLocales, parseManifestMessageKey } from './safari-i18n'
import {
  findMacOsAppInfoPlistPathsInPbx,
  patchPbxprojLocalizations,
  patchPbxprojSettings,
  readPbxDocument,
} from './safari-pbxproj'
import { writeSetupPage } from './safari-setup-page'
import {
  findMacOsAppInfoPlistPaths,
  parseXcproj,
  patchXcproj,
  patchXcprojLocalizations,
  serializeXcproj,
} from './safari-xcproj'

export type SafariProjectType = 'macos' | 'ios' | 'both'

export interface ConvertExtensionToXcodeProjectOptions {
  /** Path to the unpacked web extension directory containing manifest.json. */
  sourceDir: string
  /** Parent directory passed to `--project-location`. */
  outputDir: string
  /** Expected project / app display name. */
  projectName: string
  /** Marketing version string (e.g. "1.2.3"). */
  version: string
  appCategory: string
  bundleIdentifier: string
  developmentTeam?: string
  projectType: SafariProjectType
  openProject: boolean
  /** Explicitly pass `--app-name` to the converter (recommended when manifest.name is localized or sanitized). */
  appName?: string
  /** Pass `--copy-resources` so the generated Xcode project is self-contained. */
  copyResources?: boolean
  /** Stream converter stdout/stderr live (default: true). */
  stream?: boolean
  cwd?: string
  log?: (msg: string) => void
}

export interface ConvertedXcodeProject {
  projectDir: string
  xcodeprojPath: string
  projectName: string
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  )
}

/**
 * Locate the generated `<Name>/<Name>.xcodeproj` inside `outputDir`. Prefers
 * the expected `projectName` directory and falls back to scanning `outputDir`
 * if the converter sanitized or adjusted the folder name.
 */
async function locateGeneratedProject(outputDir: string, expectedName: string): Promise<ConvertedXcodeProject> {
  const expectedDir = path.join(outputDir, expectedName)
  const expectedProj = path.join(expectedDir, `${expectedName}.xcodeproj`)
  if (await exists(expectedProj)) {
    return { projectDir: expectedDir, xcodeprojPath: expectedProj, projectName: expectedName }
  }

  const entries = await fs.readdir(outputDir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidateDir = path.join(outputDir, entry.name)
    const inner = await fs.readdir(candidateDir)
    const xcodeproj = inner.find((name) => name.endsWith('.xcodeproj'))
    if (xcodeproj) {
      return {
        projectDir: candidateDir,
        xcodeprojPath: path.join(candidateDir, xcodeproj),
        projectName: xcodeproj.slice(0, -'.xcodeproj'.length),
      }
    }
  }

  throw new Error(`could not find generated .xcodeproj under ${outputDir}`)
}

/**
 * Runs `xcrun safari-web-extension-converter`, patches build settings and
 * localizations (`.lproj`, `InfoPlist.strings`, unified `Script.js`) across
 * both Xcode 27.2+ JSON `project.xcproj` and OpenStep `project.pbxproj`, and
 * installs the 36-language setup guide across macOS and iOS.
 */
export async function convertExtensionToXcodeProject(
  opts: ConvertExtensionToXcodeProjectOptions,
): Promise<ConvertedXcodeProject> {
  const resolvedSourceDir = opts.cwd ? path.resolve(opts.cwd, opts.sourceDir) : path.resolve(opts.sourceDir)
  const i18n = await inspectExtensionLocales(resolvedSourceDir)

  const resolvedAppName = (
    opts.appName ??
    (parseManifestMessageKey(opts.projectName) ? (i18n.defaultName ?? opts.projectName) : opts.projectName)
  ).trim()

  assertValidSafariAppName(resolvedAppName, {
    projectType: opts.projectType,
    rawManifestName: parseManifestMessageKey(opts.projectName) ? opts.projectName : undefined,
  })

  const args = [
    'safari-web-extension-converter',
    '--bundle-identifier',
    opts.bundleIdentifier,
    '--project-location',
    opts.outputDir,
  ]
  if (resolvedAppName) args.push('--app-name', resolvedAppName)
  if (opts.copyResources) args.push('--copy-resources')
  args.push('--force', '--no-prompt')
  if (opts.projectType === 'ios') args.push('--ios-only')
  if (opts.projectType === 'macos') args.push('--macos-only')
  if (!opts.openProject) args.push('--no-open')
  args.push(opts.sourceDir)

  await run('xcrun', args, { cwd: opts.cwd, stream: opts.stream })

  const resolvedOutputDir = opts.cwd ? path.resolve(opts.cwd, opts.outputDir) : path.resolve(opts.outputDir)
  const located = await locateGeneratedProject(resolvedOutputDir, resolvedAppName)
  const hasLocalizedNames = i18n.isLocalizedName && Object.keys(i18n.localizedNames).length > 0

  const projectSettings = {
    appCategory: opts.appCategory,
    bundleIdentifier: opts.bundleIdentifier,
    developmentTeam: opts.developmentTeam,
    version: opts.version,
    projectVersion: parseProjectVersion(opts.version),
  }
  const localizationOptions = {
    locales: i18n.locales,
    developmentLocale: i18n.developmentLocale,
    includeScriptJs: true,
    includeInfoPlistStrings: hasLocalizedNames,
  }

  const macosAppInfoPlists = await updateProjectConfig({
    xcodeprojPath: located.xcodeprojPath,
    settings: projectSettings,
    localization: localizationOptions,
  })

  await updateInfoPlist(located.projectDir, macosAppInfoPlists, { hasLocalizedDisplayName: hasLocalizedNames })

  // Cosmetic: a failure here must not fail an otherwise good build.
  const wrote = await writeSetupPage({
    projectName: located.projectName,
    projectRoot: located.projectDir,
    projectType: opts.projectType,
    locales: i18n.locales,
    developmentLocale: i18n.developmentLocale,
    localizedNames: i18n.localizedNames,
    defaultDisplayName: i18n.defaultName ?? located.projectName,
  })
  if (!wrote) opts.log?.("couldn't find the host app's Resources directory — left the generated setup page in place")

  return located
}

/**
 * Patches either Xcode 27.2+'s JSON `project.xcproj` or earlier Xcode's
 * OpenStep `project.pbxproj` (e.g. Xcode 16–27.1, including GitHub's xcode-27
 * runner image), returning the relative paths of macOS application `Info.plist`
 * files.
 */
async function updateProjectConfig(options: {
  xcodeprojPath: string
  settings: {
    appCategory: string
    bundleIdentifier: string
    developmentTeam?: string
    version: string
    projectVersion: number
  }
  localization: {
    locales: readonly import('./safari-i18n').AppleLocale[]
    developmentLocale: import('./safari-i18n').AppleLocale
    includeScriptJs: boolean
    includeInfoPlistStrings: boolean
  }
}): Promise<string[]> {
  const xcprojPath = path.join(options.xcodeprojPath, 'project.xcproj')
  if (await exists(xcprojPath)) {
    const project = parseXcproj(await fs.readFile(xcprojPath, 'utf-8'))
    patchXcproj(project, options.settings)
    patchXcprojLocalizations(project, options.localization)
    await fs.writeFile(xcprojPath, serializeXcproj(project))
    return findMacOsAppInfoPlistPaths(project)
  }

  const pbxprojPath = path.join(options.xcodeprojPath, 'project.pbxproj')
  if (!(await exists(pbxprojPath))) {
    throw new Error(`Could not find project.xcproj or project.pbxproj in ${options.xcodeprojPath}.`)
  }

  const content = await fs.readFile(pbxprojPath, 'utf-8')
  const doc = await readPbxDocument(pbxprojPath)
  const objects = doc.objects ?? {}
  let next = patchPbxprojSettings(content, objects, options.settings)
  next = patchPbxprojLocalizations(next, objects, options.localization)
  await fs.writeFile(pbxprojPath, next)
  return findMacOsAppInfoPlistPathsInPbx(objects)
}

async function updateInfoPlist(
  projectDir: string,
  macosAppInfoPlists: readonly string[],
  options: { hasLocalizedDisplayName: boolean },
): Promise<void> {
  const macosAppPlistSet = new Set(
    options.hasLocalizedDisplayName ? macosAppInfoPlists.map((rel) => path.resolve(projectDir, rel)) : [],
  )

  const files = await findPlistFiles(projectDir)
  for (const file of files) {
    let content = await fs.readFile(file, 'utf-8')
    let changed = false

    if (!content.includes('<key>CFBundleVersion</key>')) {
      content = content.replaceAll(
        '</dict>\n</plist>',
        '\t<key>CFBundleVersion</key>\n\t<string>$(CURRENT_PROJECT_VERSION)</string>\n</dict>\n</plist>',
      )
      changed = true
    }

    // macOS Finder only displays localized app names from InfoPlist.strings when
    // LSHasLocalizedDisplayName is true in the macOS app target's Info.plist.
    if (macosAppPlistSet.has(path.resolve(file)) && !content.includes('<key>LSHasLocalizedDisplayName</key>')) {
      content = content.replaceAll(
        '</dict>\n</plist>',
        '\t<key>LSHasLocalizedDisplayName</key>\n\t<true/>\n</dict>\n</plist>',
      )
      changed = true
    }

    if (changed) {
      await fs.writeFile(file, content)
    }
  }
}

async function findPlistFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const results: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) results.push(...(await findPlistFiles(full)))
    else if (entry.isFile() && entry.name.endsWith('.plist')) results.push(full)
  }
  return results
}

export function parseProjectVersion(version: string): number {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10))
  const major = Number.isFinite(parts[0]) ? parts[0]! : 0
  const minor = Number.isFinite(parts[1]) ? parts[1]! : 0
  const patch = Number.isFinite(parts[2]) ? parts[2]! : 0
  return Math.max(1, major * 10000 + minor * 100 + patch)
}
