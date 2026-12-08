import { describe, expect, it } from 'vitest'
import { lastNDays, versionSeries } from '../src/AnalyticsSection'
import type { AnalyticsSeriesRow } from '../src/api'

function row(date: string, dimValue: string, dau: number, wau = dau, browser = 'chrome'): AnalyticsSeriesRow {
  return { date, browser, dimValue, dau, wau, installs: 0 }
}

describe('versionSeries', () => {
  it('ignores rows outside the plotted domain when picking series and ranking', () => {
    // Even if version rows ever carry a date past `through` (e.g. a race
    // across the 00:30 UTC flip), out-of-domain versions must not claim a
    // top-N slot or appear as an empty legend entry.
    const domain = lastNDays(4, '2026-12-06') // 12-03 .. 12-06
    const rows = [
      row('2026-12-05', '0.0.87', 100),
      row('2026-12-06', '0.0.87', 95),
      // Exists only past domain's end:
      row('2026-12-07', '0.0.88', 940),
      // Exists only before domain's start:
      row('2026-12-01', '0.0.80', 50),
    ]

    const result = versionSeries(rows, domain)
    expect(result.series).toEqual([{ key: 'v_0_0_87', label: '0.0.87' }])
    expect(result.data).toEqual([
      { date: '2026-12-03', v_0_0_87: null },
      { date: '2026-12-04', v_0_0_87: 0 },
      { date: '2026-12-05', v_0_0_87: 100 },
      { date: '2026-12-06', v_0_0_87: 95 },
    ])
  })

  it('orders series oldest-to-newest and folds versions past the top 8 into other', () => {
    const domain = lastNDays(3, '2026-12-07') // 12-05 .. 12-07
    const rows = [
      row('2026-12-07', '0.0.88', 940),
      row('2026-12-07', '0.0.87', 314),
      row('2026-12-07', '0.0.86', 17),
      row('2026-12-07', '0.0.85', 5),
      row('2026-12-07', '0.0.84', 4),
      row('2026-12-07', '0.0.83', 4),
      row('2026-12-07', '0.0.79', 5),
      row('2026-12-07', '0.0.68', 35),
      row('2026-12-07', '0.0.65', 1), // 9th → folded into other
      // WAU-only row with 0 DAU across the domain must be excluded:
      row('2026-12-07', '0.0.64', 0, 12),
    ]

    const result = versionSeries(rows, domain)
    expect(result.series.map((s) => s.label)).toEqual([
      'other',
      '0.0.68',
      '0.0.79',
      '0.0.83',
      '0.0.84',
      '0.0.85',
      '0.0.86',
      '0.0.87',
      '0.0.88',
    ])
    const dec07 = result.data.find((d) => d.date === '2026-12-07')
    expect(dec07?.v_0_0_88).toBe(940)
    expect(dec07?.other).toBe(1)
  })
})
