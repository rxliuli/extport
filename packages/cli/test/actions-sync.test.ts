import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CLI_VERSION_PLACEHOLDER,
  nextMirrorTag,
  parseActionCliVersion,
  renderActionYaml,
  verifyActionTemplates,
} from '../../../scripts/sync-actions.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')

describe('extport-dev/actions mirror sync', () => {
  it('uses the CLI version placeholder in actions/*/action.yml and renders cleanly', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages/cli/package.json'), 'utf8')) as {
      version: string
    }
    expect(verifyActionTemplates(repoRoot)).toBe(pkg.version)
  })

  it('injects cli-version into an action.yml template and strips the template hint comment', () => {
    const template = [
      'inputs:',
      '  cli-version:',
      "    description: 'Pinned @extport/cli version.'",
      '    required: false',
      '    # Injected from packages/cli/package.json by scripts/sync-actions.mjs during mirror sync.',
      `    default: '${CLI_VERSION_PLACEHOLDER}'`,
      '',
    ].join('\n')
    const rendered = renderActionYaml(template, '0.0.25')
    expect(parseActionCliVersion(rendered)).toBe('0.0.25')
    expect(rendered).not.toContain(CLI_VERSION_PLACEHOLDER)
    expect(rendered).not.toContain('Injected from packages/cli/package.json')
  })

  it('rejects hardcoded versions in action.yml templates', () => {
    const hardcoded = `inputs:\n  cli-version:\n    required: false\n    default: '0.0.24'\n`
    expect(() => renderActionYaml(hardcoded, '0.0.25')).toThrow(/placeholder/)
  })

  it('computes the next v1.x.y patch tag from existing tags', () => {
    expect(nextMirrorTag(['v1.0.0', 'v1.5.0', 'v1.5.1', 'v1'])).toBe('v1.5.2')
    expect(nextMirrorTag(['v1.10.2', 'v1.2.9'])).toBe('v1.10.3')
    expect(nextMirrorTag([])).toBe('v1.0.0')
  })
})
