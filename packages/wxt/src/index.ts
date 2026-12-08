import 'wxt'
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertValidSafariAppName, parseManifestMessageKey, resolveLocalizedAppName } from '@extport/safari-xcode'
import { addViteConfig, addWxtPlugin, defineWxtModule } from 'wxt/modules'
import { convertToXcodeProject, syncToXcodeProject, type SafariProjectType } from './safari-xcode'
import { generateProjectConfig, loadProjectConfig, saveProjectConfig, type SafariPlatform } from './project-config'

export interface ExtportSafariOptions {
  /** App category, e.g. 'public.app-category.productivity'. */
  appCategory: string
  /** Bundle identifier, e.g. 'com.example.your-extension'. */
  bundleIdentifier: string
  /** Apple Developer Team ID. Written to extport.config.json's safari.teamId. */
  developmentTeam?: string
  /** App Store Connect API key issuer id — used by local `extport safari-build` (CI passes it as a secret). */
  issuerId?: string
  /** App Store Connect API key id — used by local `extport safari-build` (CI passes it as a secret). */
  keyId?: string
  /** Defaults to 'both' (macOS and iOS). */
  projectType?: SafariProjectType
  /**
   * Path to an existing hand-maintained Xcode project directory (relative to
   * the WXT root, e.g. 'apple/PolyBLE'). When set, `wxt build -b safari` skips
   * `safari-web-extension-converter` and instead syncs the built web assets
   * into the existing project's extension Resources folder and patches its
   * build settings, preserving custom Swift files, entitlements, and Info.plist
   * keys. Also written verbatim to `extport.config.json`'s `safari.projectPath`.
   */
  projectPath?: string
  /**
   * Optional override for the extension's Resources directory inside
   * `projectPath` (e.g. 'Shared (Extension)/Resources'). Auto-detected when
   * omitted. Only used with `projectPath`.
   */
  resourcesPath?: string
  /** Open the Xcode project after creation / sync. Defaults to false. */
  openProject?: boolean
}

export interface ExtportWxtOptions {
  /**
   * The extension's extport id (ext_…) — the single authored copy. Synced
   * into extport.config.json (the static interchange file the CLI and
   * GitHub Actions read; they can't execute wxt.config.ts) and injected at
   * runtime as `globalThis.__EXTPORT__.extensionId` so @extport/sdk resolves
   * it without any hardcoding.
   */
  extension?: string
  /**
   * Inject the daily anonymous usage ping (@extport/sdk/analytics
   * attachAnalytics, background only) and merge Firefox's
   * data_collection_permissions declaration into the manifest. Explicit
   * opt-in — a publishing module must never add telemetry silently.
   * Requires `extension` and `@extport/sdk` as a dependency.
   */
  analytics?: boolean
  safari?: ExtportSafariOptions
}

const VIRTUAL_PLUGIN_ID = 'virtual:extport-plugin'

function normalizeRelativePath(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/\/+$/, '')
  return trimmed ? trimmed : undefined
}

/** Pure so it can be tested without booting WXT. */
export function normalizeOptions(options: ExtportWxtOptions | undefined): {
  extension?: string
  analytics: boolean
  safari?: ExtportSafariOptions
} {
  const { extension, analytics, safari } = options ?? {}
  if (!safari) {
    return { extension, analytics: analytics ?? false, safari: undefined }
  }
  const { projectPath: rawProjectPath, resourcesPath: rawResourcesPath, ...rest } = safari
  const projectPath = normalizeRelativePath(rawProjectPath)
  const resourcesPath = normalizeRelativePath(rawResourcesPath)
  return {
    extension,
    analytics: analytics ?? false,
    safari: {
      ...rest,
      ...(projectPath !== undefined ? { projectPath } : {}),
      ...(resourcesPath !== undefined ? { resourcesPath } : {}),
    },
  }
}

/**
 * The source of the WXT plugin injected into every entrypoint, values
 * inlined as literals (generated first-party code — no reliance on define
 * replacement reaching dependency code). ENTRYPOINT is statically replaced
 * per entrypoint build, so the analytics branch (and its dynamic import,
 * which WXT inlines) is dead-code-eliminated everywhere but the background.
 */
export function pluginSource(extensionId: string, analytics: boolean): string {
  return [
    'export default function initExtport() {',
    `  globalThis.__EXTPORT__ = { extensionId: ${JSON.stringify(extensionId)} };`,
    ...(analytics
      ? [
          "  if (import.meta.env.ENTRYPOINT === 'background') {",
          "    void import('@extport/sdk/analytics')",
          '      .then((m) => { m.attachAnalytics() })',
          '      .catch((err) => { console.warn("[@extport/wxt] analytics unavailable:", err) });',
          '  }',
        ]
      : []),
    '}',
    '',
  ].join('\n')
}

/**
 * `@extport/sdk` (both licensing and analytics) persists state in
 * `browser.storage.local` and requires the `storage` permission. A hand-rolled
 * IndexedDB open (the idb-keyval fallback used when `storage` isn't declared)
 * has more that can go wrong at creation time and is vulnerable to eviction /
 * Safari dynamic-origin resets — confirmed against real incidents (corrupted
 * `keyval-store` breaking analytics installId; extension updates wiping IDB
 * license state). Throws rather than warns: a warning that's easy to ignore is
 * how this shipped silently the first time.
 */
export function assertStoragePermission(manifest: Record<string, unknown>): void {
  const permissions = (manifest.permissions as unknown[] | undefined) ?? []
  if (!permissions.includes('storage')) {
    throw new Error(
      '@extport/wxt: `extport.extension` requires the "storage" permission — add \'storage\' to manifest.permissions in wxt.config.ts (browser.storage.local backs @extport/sdk licensing and analytics persistence; without it, the SDK falls back to a less reliable IndexedDB store).',
    )
  }
}

/** @deprecated Use {@link assertStoragePermission}. */
export const assertStoragePermissionForAnalytics = assertStoragePermission

/**
 * Merge the analytics data-collection declaration into a Firefox manifest.
 * technicalAndInteraction can only be `optional` (AMO rejects it in
 * required — user-declinable by design); existing declarations are
 * preserved, `required` defaults to ['none'] when the tenant has none.
 */
export function mergeDataCollectionPermissions(manifest: Record<string, unknown>): void {
  const bss = ((manifest.browser_specific_settings as Record<string, unknown> | undefined) ??= {})
  manifest.browser_specific_settings = bss
  const gecko = ((bss.gecko as Record<string, unknown> | undefined) ??= {})
  bss.gecko = gecko
  const dcp = ((gecko.data_collection_permissions as { required?: string[]; optional?: string[] } | undefined) ??= {})
  gecko.data_collection_permissions = dcp
  dcp.required ??= ['none']
  const optional = new Set(dcp.optional ?? [])
  optional.add('technicalAndInteraction')
  dcp.optional = [...optional]
}

/**
 * Resolves the Xcode project / host app name from `manifest.name`
 * (expanding `__MSG_<key>__` placeholders against `_locales/`), falling back
 * to `package.json`'s `name` when `manifest.name` is unset. Returns `undefined`
 * when a `__MSG_*__` placeholder cannot be resolved so we never write a literal
 * `.output/__MSG_...__` path into `extport.config.json`.
 *
 * Unlike third-party extension porting, this does not silently strip invalid
 * characters — Safari builds validate the resolved name with
 * `assertValidSafariAppName` so App Store Connect incompatibilities fail fast.
 */
export async function resolveProjectName(options: {
  manifestName?: string
  defaultLocale?: string
  localesDirs: readonly string[]
  packageName?: string
}): Promise<string | undefined> {
  const rawManifest = options.manifestName?.trim()
  if (rawManifest) {
    if (parseManifestMessageKey(rawManifest)) {
      for (const localesDir of options.localesDirs) {
        const resolved = await resolveLocalizedAppName(localesDir, rawManifest, options.defaultLocale)
        if (resolved) return resolved.trim()
      }
      return undefined
    }
    return rawManifest
  }
  const rawPackage = options.packageName?.trim()
  return rawPackage || undefined
}

function projectTypeToPlatforms(projectType: SafariProjectType): SafariPlatform[] {
  if (projectType === 'macos') return ['macos']
  if (projectType === 'ios') return ['ios']
  return ['macos', 'ios']
}

export default defineWxtModule<ExtportWxtOptions>({
  name: 'extport',
  configKey: 'extport',
  async setup(wxt, options) {
    const { extension, analytics, safari } = normalizeOptions(options)

    // --- extport.config.json: generated here, at setup, so a plain
    // `pnpm install` (wxt prepare) leaves the file in its final state.
    // Authored values win; everything else (CLI-written history)
    // passes through. projectPath is the one exception — see below.
    // wxt resolves `manifest` per browser before modules run, so this is
    // already the Safari-specific name on a safari build (expanding any
    // `__MSG_*__` placeholder from `_locales/`) — matching what the converter
    // names the Xcode project directory.
    const packageName = await fs
      .readFile(`${wxt.config.root}/package.json`, 'utf-8')
      .then((data) => JSON.parse(data).name as string | undefined)
      .catch(() => undefined)
    const publicDir = wxt.config.publicDir ?? path.join(wxt.config.root, 'public')
    let projectName = await resolveProjectName({
      manifestName: wxt.config.manifest.name,
      defaultLocale: wxt.config.manifest.default_locale,
      localesDirs: [path.join(publicDir, '_locales')],
      packageName,
    })
    const customProjectPath = safari?.projectPath
    const projectType = safari?.projectType ?? 'both'
    // Hand-maintained native Xcode projects (`projectPath`) only declare
    // platforms when `projectType` is explicitly authored — don't assume 'both'
    // for a macOS-only native project.
    const safariPlatforms =
      safari && (!customProjectPath || safari.projectType !== undefined)
        ? projectTypeToPlatforms(projectType)
        : undefined
    if (wxt.config.browser === 'safari' && safari && !customProjectPath && projectName) {
      assertValidSafariAppName(projectName, {
        projectType,
        rawManifestName: wxt.config.manifest.name,
      })
    }
    const outBaseRel = (
      wxt.config.outBaseDir ? path.relative(wxt.config.root, wxt.config.outBaseDir) || '.output' : '.output'
    ).replaceAll('\\', '/')
    const outputPath = projectName ? `${outBaseRel}/${projectName}` : undefined
    const resolvedProjectPath = customProjectPath ?? (wxt.config.browser === 'safari' ? outputPath : undefined)

    if (extension || safari) {
      const existing = await loadProjectConfig(wxt.config.root)
      const { config, changed } = generateProjectConfig(existing, {
        extension,
        safari: safari
          ? {
              // When `safari.projectPath` points to an existing native Xcode
              // project, write it unconditionally. Otherwise only a safari run
              // may write `.output/<projectName>` because extensions routinely
              // rename themselves for Safari (`manifest.name`), so a chrome run
              // would record a directory that never gets created.
              ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
              teamId: safari.developmentTeam,
              issuerId: safari.issuerId,
              keyId: safari.keyId,
              ...(safariPlatforms ? { platforms: safariPlatforms } : {}),
            }
          : undefined,
      })
      if (changed) {
        await saveProjectConfig(config, wxt.config.root)
        wxt.logger.info('Regenerated extport.config.json from wxt.config.ts.')
      }
    }

    // --- runtime injection: __EXTPORT__ global (+ background analytics).
    if (extension) {
      addViteConfig(wxt, () => ({
        plugins: [
          {
            name: 'extport:virtual-plugin',
            resolveId(id: string) {
              if (id === VIRTUAL_PLUGIN_ID) return '\0' + VIRTUAL_PLUGIN_ID
            },
            load(id: string) {
              if (id === '\0' + VIRTUAL_PLUGIN_ID) return pluginSource(extension, analytics)
            },
          },
        ],
      }))
      addWxtPlugin(wxt, VIRTUAL_PLUGIN_ID)
    } else if (analytics) {
      wxt.logger.warn('@extport/wxt: `analytics: true` requires `extension` — analytics not injected.')
    }

    // --- manifest checks: `storage` permission for @extport/sdk (licensing &
    // analytics), plus Firefox's data-collection consent declaration when
    // analytics is enabled.
    if (extension) {
      wxt.hook('build:manifestGenerated', (_wxt, manifest) => {
        assertStoragePermission(manifest as unknown as Record<string, unknown>)
        if (analytics && wxt.config.browser === 'firefox') {
          mergeDataCollectionPermissions(manifest as unknown as Record<string, unknown>)
        }
      })
    }

    // --- Safari → Xcode conversion / sync (safari production builds only;
    // `wxt -b safari` dev mode writes HMR bundles to `safari-mv*-dev` and must
    // not fail or overwrite committed Xcode projects).
    if (wxt.config.browser !== 'safari') return
    if (wxt.config.command === 'serve') return
    if (!safari) return

    const { appCategory, bundleIdentifier, developmentTeam } = safari
    if (!appCategory || !bundleIdentifier) {
      wxt.logger.warn(
        '@extport/wxt is not configured properly. Please provide appCategory and bundleIdentifier under the "extport.safari" key.',
      )
      return
    }
    const isDeferredLocalizedName = Boolean(
      wxt.config.manifest.name && parseManifestMessageKey(wxt.config.manifest.name),
    )
    if (!customProjectPath && !projectName && !isDeferredLocalizedName) {
      wxt.logger.warn(
        '@extport/wxt: cannot name the Xcode project — set `manifest.name` in wxt.config.ts, or "name" in package.json.',
      )
      return
    }

    const packageJsonRaw = await fs.readFile(`${wxt.config.root}/package.json`, 'utf-8')
    if (!JSON.parse(packageJsonRaw).version) {
      throw new Error(
        '@extport/wxt: package.json is missing a "version" field. Add a version (e.g. "0.1.0") so the Xcode project can be configured.',
      )
    }

    // Opening Xcode is only useful the first time (signing setup); on every
    // subsequent build it's noise, so it stays off unless asked for.
    const openProject = safari.openProject ?? false

    wxt.hook('build:done', async (wxt) => {
      const builtOutDir =
        wxt.config.outDir ?? path.join(wxt.config.root, `.output/safari-mv${wxt.config.manifestVersion}`)
      const builtOutBaseDir = wxt.config.outBaseDir ?? path.join(wxt.config.root, '.output')

      if (customProjectPath) {
        wxt.logger.info(`Syncing Safari extension into existing Xcode project (${customProjectPath})...`)
        try {
          await syncToXcodeProject({
            projectPath: customProjectPath,
            resourcesPath: safari.resourcesPath,
            appCategory,
            bundleIdentifier,
            developmentTeam,
            openProject,
            rootPath: wxt.config.root,
            manifestVersion: wxt.config.manifestVersion,
            outDir: builtOutDir,
            log: (msg) => wxt.logger.warn(`@extport/wxt: ${msg}`),
          })
          wxt.logger.success(`Synced Safari extension into ${customProjectPath}!`)
        } catch (error) {
          wxt.logger.error('Safari Xcode sync failed:', error)
          throw error
        }
        return
      }

      if (process.platform !== 'darwin') {
        const error = new Error('Safari Xcode conversion requires macOS.')
        wxt.logger.error('Safari Xcode conversion is only supported on macOS.', error)
        throw error
      }

      // If `_locales/` was generated during the build (not present in `publicDir` at setup time),
      // resolve `manifest.name` now against the built output and sync `extport.config.json`.
      if (!projectName) {
        const builtLocalesDir = path.join(builtOutDir, '_locales')
        projectName = await resolveProjectName({
          manifestName: wxt.config.manifest.name,
          defaultLocale: wxt.config.manifest.default_locale,
          localesDirs: [builtLocalesDir, path.join(publicDir, '_locales')],
          packageName,
        })
        if (!projectName) {
          throw new Error(
            `@extport/wxt: could not resolve localized manifest.name "${wxt.config.manifest.name}" from _locales/messages.json.`,
          )
        }
        assertValidSafariAppName(projectName, {
          projectType,
          rawManifestName: wxt.config.manifest.name,
        })
        const existing = await loadProjectConfig(wxt.config.root)
        const { config, changed } = generateProjectConfig(existing, {
          extension,
          safari: {
            projectPath: `${outBaseRel}/${projectName}`,
            teamId: safari.developmentTeam,
            issuerId: safari.issuerId,
            keyId: safari.keyId,
            ...(safariPlatforms ? { platforms: safariPlatforms } : {}),
          },
        })
        if (changed) {
          await saveProjectConfig(config, wxt.config.root)
          wxt.logger.info('Regenerated extport.config.json from wxt.config.ts.')
        }
      }

      wxt.logger.info('Converting Safari extension to Xcode project...')
      try {
        await convertToXcodeProject({
          projectName,
          appCategory,
          bundleIdentifier,
          developmentTeam,
          projectType,
          openProject,
          rootPath: wxt.config.root,
          manifestVersion: wxt.config.manifestVersion,
          outDir: builtOutDir,
          outBaseDir: builtOutBaseDir,
          log: (msg) => wxt.logger.warn(`@extport/wxt: ${msg}`),
        })
        wxt.logger.success('Xcode project created successfully!')
      } catch (error) {
        wxt.logger.error('Safari Xcode conversion failed:', error)
        throw error
      }
    })
  },
})

declare module 'wxt' {
  export interface InlineConfig {
    extport?: ExtportWxtOptions
  }
}
