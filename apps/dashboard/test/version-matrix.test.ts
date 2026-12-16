import { describe, expect, it } from 'vitest'
import type { DeploymentVersion } from '../src/api'
import { cellTitle } from '../src/routes/extensions.$extensionId'

function versionRow(overrides: Partial<DeploymentVersion> = {}): DeploymentVersion {
  return {
    id: 'dv_1',
    store: 'safari',
    platform: 'macos',
    version: '0.19.19',
    status: 'in_review',
    statusDetail: null,
    submittedAt: '2026-12-16T02:00:00Z',
    createdAt: '2026-12-16T02:00:00Z',
    updatedAt: '2026-12-16T02:00:00Z',
    ...overrides,
  }
}

describe('cellTitle', () => {
  const now = new Date('2026-12-16T12:00:00Z').getTime()

  it('shows hours instead of 0d when in review for under a day', () => {
    expect(cellTitle(versionRow(), false, now)).toBe('in review for 10 hours · updated 10h ago')
  })

  it('shows less than an hour for very recent submissions', () => {
    const row = versionRow({
      submittedAt: '2026-12-16T11:40:00Z',
      updatedAt: '2026-12-16T11:40:00Z',
    })
    expect(cellTitle(row, false, now)).toBe('in review for less than an hour · updated 20m ago')
  })

  it('shows days once in review for 24 hours or more', () => {
    const row = versionRow({
      submittedAt: '2026-12-13T10:00:00Z',
      updatedAt: '2026-12-16T11:00:00Z',
    })
    expect(cellTitle(row, false, now)).toBe('in review for 3 days · updated 1h ago')
  })

  it('falls back to plain in review when submittedAt is null', () => {
    const row = versionRow({ submittedAt: null })
    expect(cellTitle(row, false, now)).toBe('in review · updated 10h ago')
  })
})
