import path from 'node:path'
import { convertExtensionToXcodeProject, syncExtensionToXcodeProject } from '@extport/safari-xcode'

export type SafariProjectType = 'macos' | 'ios' | 'both'

export interface ConvertToXcodeProjectOptions {
  projectName: string
  appCategory: string
  bundleIdentifier: string
  developmentTeam?: string
  projectType: SafariProjectType
  openProject: boolean
  rootPath: string
  manifestVersion: number
  /** Actual WXT target output directory (defaults to `.output/safari-mv<v>`). */
  outDir?: string
  /** Actual WXT base output directory (defaults to `.output`). */
  outBaseDir?: string
}

export interface SyncToXcodeProjectOptions {
  projectPath: string
  resourcesPath?: string
  appCategory: string
  bundleIdentifier: string
  developmentTeam?: string
  openProject: boolean
  rootPath: string
  manifestVersion: number
  /** Actual WXT target output directory (defaults to `.output/safari-mv<v>`). */
  outDir?: string
}

async function readPackageVersion(rootPath: string): Promise<string> {
  const packageJsonModule = await import(path.resolve(rootPath, 'package.json'), { with: { type: 'json' } })
  const packageJson = packageJsonModule.default as { version: string }
  return packageJson.version
}

/**
 * Runs `xcrun safari-web-extension-converter` for a WXT build output, then
 * patches the generated project (version, category, team, bundle ids) and
 * installs the custom setup page.
 */
export async function convertToXcodeProject(
  opts: ConvertToXcodeProjectOptions & { log?: (msg: string) => void },
): Promise<void> {
  const version = await readPackageVersion(opts.rootPath)
  const sourceDir = opts.outDir ?? `.output/safari-mv${opts.manifestVersion}`
  const outputDir = opts.outBaseDir ?? '.output'

  await convertExtensionToXcodeProject({
    sourceDir,
    outputDir,
    projectName: opts.projectName,
    appName: opts.projectName,
    version,
    appCategory: opts.appCategory,
    bundleIdentifier: opts.bundleIdentifier,
    developmentTeam: opts.developmentTeam,
    projectType: opts.projectType,
    openProject: opts.openProject,
    cwd: opts.rootPath,
    stream: true,
    log: opts.log,
  })
}

/**
 * Syncs a WXT Safari build output into an existing hand-maintained Xcode
 * project (preserving custom Swift code, entitlements, and Info.plist keys)
 * and patches its build settings (version, category, team, bundle ids).
 */
export async function syncToXcodeProject(
  opts: SyncToXcodeProjectOptions & { log?: (msg: string) => void },
): Promise<void> {
  const version = await readPackageVersion(opts.rootPath)
  const sourceDir = opts.outDir ?? `.output/safari-mv${opts.manifestVersion}`

  await syncExtensionToXcodeProject({
    sourceDir,
    projectDir: opts.projectPath,
    resourcesDir: opts.resourcesPath,
    version,
    appCategory: opts.appCategory,
    bundleIdentifier: opts.bundleIdentifier,
    developmentTeam: opts.developmentTeam,
    openProject: opts.openProject,
    cwd: opts.rootPath,
    log: opts.log,
  })
}
