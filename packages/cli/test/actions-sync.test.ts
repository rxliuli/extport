import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { nextMirrorTag, parseActionCliVersion, verifyActionVersions } from '../../../scripts/sync-actions.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')

describe('extport-dev/actions mirror sync', () => {
  it('keeps actions/*/action.yml default cli-version in sync with @extport/cli', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages/cli/package.json'), 'utf8')) as {
      version: string
    }
    expect(verifyActionVersions(repoRoot)).toBe(pkg.version)
  })

  it('parses cli-version default from action.yml', () => {
    const sample = `inputs:\n  cli-version:\n    description: 'Pinned @extport/cli version.'\n    required: false\n    default: '0.0.20'\n`
    expect(parseActionCliVersion(sample)).toBe('0.0.20')
  })

  it('computes the next v1.x.y patch tag from existing tags', () => {
    expect(nextMirrorTag(['v1.0.0', 'v1.5.0', 'v1.5.1', 'v1'])).toBe('v1.5.2')
    expect(nextMirrorTag(['v1.10.2', 'v1.2.9'])).toBe('v1.10.3')
    expect(nextMirrorTag([])).toBe('v1.0.0')
  })
})
