import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(__dirname, '..')
export const ACTIONS_DIR = path.join(REPO_ROOT, 'actions')
export const ACTION_FILES = ['push/action.yml', 'safari-build/action.yml']
export const CLI_VERSION_PLACEHOLDER = '__CLI_VERSION__'

const CLI_VERSION_DEFAULT_RE = /^(  cli-version:\r?\n(?:    .+\r?\n)*?    default:\s*['"]?)([^'"\s]+)(['"]?)/m

/** Extract the `cli-version` input's `default` value from an action.yml file. */
export function parseActionCliVersion(yamlText) {
  const match = yamlText.match(CLI_VERSION_DEFAULT_RE)
  return match?.[2] ?? null
}

/** Render an action.yml template by injecting the `@extport/cli` version from package.json. */
export function renderActionYaml(templateText, cliVersion) {
  const current = parseActionCliVersion(templateText)
  if (current !== CLI_VERSION_PLACEHOLDER) {
    throw new Error(
      `expected cli-version default placeholder ${CLI_VERSION_PLACEHOLDER}, got ${JSON.stringify(current)}`,
    )
  }
  // Drop the template-only placeholder comment in the mirrored output and inject the real version.
  const withoutHint = templateText.replace(/^    # Injected from packages\/cli\/package\.json.*\r?\n/m, '')
  const rendered = withoutHint.replace(CLI_VERSION_DEFAULT_RE, `$1${cliVersion}$3`)
  if (parseActionCliVersion(rendered) !== cliVersion || rendered.includes(CLI_VERSION_PLACEHOLDER)) {
    throw new Error(`failed to inject cli-version ${cliVersion} into action.yml`)
  }
  return rendered
}

/** Pick the next patch tag in the `v1.*` line (e.g. `v1.5.1` -> `v1.5.2`). */
export function nextMirrorTag(existingTags, major = 1) {
  const prefix = new RegExp(`^v${major}\\.(\\d+)\\.(\\d+)$`)
  let maxMinor = 0
  let maxPatch = -1
  for (const tag of existingTags) {
    const m = tag.trim().match(prefix)
    if (!m) continue
    const minor = Number(m[1])
    const patch = Number(m[2])
    if (minor > maxMinor || (minor === maxMinor && patch > maxPatch)) {
      maxMinor = minor
      maxPatch = patch
    }
  }
  return `v${major}.${maxMinor}.${maxPatch + 1}`
}

export function verifyActionTemplates(rootDir = REPO_ROOT) {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, 'packages/cli/package.json'), 'utf8'))
  const version = pkg.version
  for (const rel of ACTION_FILES) {
    const fullPath = path.join(rootDir, 'actions', rel)
    const template = readFileSync(fullPath, 'utf8')
    try {
      renderActionYaml(template, version)
    } catch (err) {
      throw new Error(`actions/${rel}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return version
}

async function waitForNpmVersion(version, { attempts = 60, intervalMs = 5000 } = {}) {
  // Query the abbreviated packument instead of `/@extport/cli/<version>`:
  // probing a version URL before publish can trigger npm CDN 404 negative
  // caching for several minutes, stalling both this sync and installer E2E.
  const url = 'https://registry.npmjs.org/@extport/cli'
  for (let i = 1; i <= attempts; i++) {
    const res = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } }).catch(() => null)
    if (res?.ok) {
      const data = await res.json().catch(() => null)
      if (data?.versions && Object.prototype.hasOwnProperty.call(data.versions, version)) return
    }
    if (i === attempts) {
      throw new Error(`timed out waiting for @extport/cli@${version} on npm`)
    }
    console.log(`Waiting for @extport/cli@${version} on npm (${i}/${attempts})...`)
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

function git(cwd, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function parseCliArgs(argv) {
  let dryRun = false
  let skipNpmCheck = false
  let targetRepo = process.env.ACTIONS_MIRROR_REPO || 'extport-dev/actions'
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--skip-npm-check') skipNpmCheck = true
    else if (arg === '--repo' && argv[i + 1]) targetRepo = argv[++i]
    else throw new Error(`unknown argument: ${arg}`)
  }
  return { dryRun, skipNpmCheck, targetRepo }
}

async function main() {
  const { dryRun, skipNpmCheck, targetRepo } = parseCliArgs(process.argv.slice(2))
  const cliVersion = verifyActionTemplates(REPO_ROOT)
  console.log(`Verified actions/ templates for @extport/cli@${cliVersion}`)

  if (!skipNpmCheck) {
    await waitForNpmVersion(cliVersion)
    console.log(`Confirmed @extport/cli@${cliVersion} is live on npm`)
  }

  const sourceSha = git(REPO_ROOT, ['rev-parse', '--short', 'HEAD'])
  const token = process.env.ACTIONS_MIRROR_TOKEN
  const remoteUrl = token
    ? `https://x-access-token:${token}@github.com/${targetRepo}.git`
    : `https://github.com/${targetRepo}.git`

  const workDir = mkdtempSync(path.join(tmpdir(), 'extport-actions-mirror-'))
  try {
    git(workDir, ['clone', '--branch', 'main', remoteUrl, 'mirror'])
    const mirrorDir = path.join(workDir, 'mirror')

    for (const entry of readdirSync(mirrorDir)) {
      if (entry === '.git') continue
      rmSync(path.join(mirrorDir, entry), { recursive: true, force: true })
    }
    for (const entry of readdirSync(ACTIONS_DIR)) {
      cpSync(path.join(ACTIONS_DIR, entry), path.join(mirrorDir, entry), { recursive: true })
    }
    for (const rel of ACTION_FILES) {
      const targetPath = path.join(mirrorDir, rel)
      const template = readFileSync(targetPath, 'utf8')
      writeFileSync(targetPath, renderActionYaml(template, cliVersion), 'utf8')
    }

    const status = git(mirrorDir, ['status', '--porcelain'])
    if (!status) {
      console.log(`${targetRepo} is already up to date — nothing to mirror.`)
      return
    }

    const existingTags = git(mirrorDir, ['tag', '--list', 'v1.*']).split('\n').filter(Boolean)
    const nextTag = nextMirrorTag(existingTags, 1)
    const commitMessage = `Sync actions from rxliuli/extport@${sourceSha} (cli ${cliVersion})`

    git(mirrorDir, ['config', 'user.name', process.env.GIT_AUTHOR_NAME || 'extport-bot'])
    git(mirrorDir, ['config', 'user.email', process.env.GIT_AUTHOR_EMAIL || 'actions@extport.dev'])
    git(mirrorDir, ['add', '--all'])
    git(mirrorDir, ['commit', '-m', commitMessage])
    git(mirrorDir, ['tag', nextTag])
    git(mirrorDir, ['tag', '-f', 'v1'])

    const diffStat = git(mirrorDir, ['show', '--stat', '--oneline', 'HEAD'])
    console.log(`Prepared mirror commit (${nextTag} & v1):\n${diffStat}`)

    if (dryRun) {
      console.log('--dry-run set; skipping push.')
      return
    }

    git(mirrorDir, ['push', 'origin', 'main'])
    git(mirrorDir, ['push', 'origin', `refs/tags/${nextTag}`])
    git(mirrorDir, ['push', '--force', 'origin', 'refs/tags/v1'])
    console.log(
      `Mirrored actions/ to ${targetRepo} (${nextTag}, v1 -> ${git(mirrorDir, ['rev-parse', '--short', 'HEAD'])})`,
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
