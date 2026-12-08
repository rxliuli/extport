import { newId } from '@extport/shared'
import { env } from 'cloudflare:test'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { runAnalyticsRollup } from '../src/analytics/rollup'
import { latestRolledUpDay, secondsUntilNextRollup, seriesStartDay, topShares } from '../src/routes/analytics'
import type { WaeQuery } from '../src/analytics/wae'
import { analyticsDaily, analyticsInstalls, analyticsPings, deploymentVersions, extensions } from '../src/db'
import { addDays, isoDay } from '../src/lib/dates'
import { createExtension, request, seedTenantWithUser } from './helpers'

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0'

function ping(body: Record<string, unknown>, ua = CHROME_UA): Promise<Response> {
  return request('/api/v1/analytics/ping', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': ua },
    body: JSON.stringify(body),
  })
}

async function setup() {
  const seeded = await seedTenantWithUser()
  const extension = await createExtension(seeded.sessionCookie)
  return { ...seeded, extension }
}

describe('POST /v1/analytics/ping', () => {
  /**
   * Pings land in Analytics Engine, which has no read side to assert against
   * (the binding is write-only), so capture what the handler emits. Column
   * order is the contract the rollup's queries depend on — blob4 really does
   * have to be version, or every per-version chart silently reads the wrong
   * field.
   */
  function captureDataPoints() {
    const points: { indexes?: unknown[]; blobs?: unknown[] }[] = []
    const original = env.ANALYTICS.writeDataPoint
    env.ANALYTICS.writeDataPoint = (point) => void points.push(point as never)
    return { points, restore: () => void (env.ANALYTICS.writeDataPoint = original) }
  }

  it('records the install state and emits a ping with derived dimensions', async () => {
    const { db, extension } = await setup()
    const { points, restore } = captureDataPoints()
    const res = await ping({
      installId: 'aaaaaaaa-1111-2222-3333-444444444444',
      extensionId: extension.id,
      version: '1.2.3',
      language: 'en-US',
    })
    restore()
    expect(res.status).toBe(204)

    const today = isoDay(new Date())
    const [install] = await db.select().from(analyticsInstalls).where(eq(analyticsInstalls.extensionId, extension.id))
    expect(install).toMatchObject({
      firstSeen: today,
      lastSeen: today,
      lastVersion: '1.2.3',
      browser: 'chrome',
    })

    expect(points).toHaveLength(1)
    expect(points[0]!.indexes).toEqual([extension.id])
    // [installId, tenantId, browser, version, os, country, language] — country
    // comes from the CF request object, absent in tests.
    const blobs = points[0]!.blobs!
    expect(blobs[0]).toBe('aaaaaaaa-1111-2222-3333-444444444444')
    expect(blobs.slice(2)).toEqual(['chrome', '1.2.3', 'macos', null, 'en-us'])
  })

  it('counts at most one ping per install per day, but a stale install re-pings fine', async () => {
    const { db, extension } = await setup()
    const installId = 'bbbbbbbb-1111-2222-3333-444444444444'
    const { points, restore } = captureDataPoints()
    await ping({ installId, extensionId: extension.id, version: '1.0.0' })
    const second = await ping({ installId, extensionId: extension.id, version: '1.0.0' })
    expect(second.status).toBe(204)
    // The upsert gate writes nothing for a same-day repeat, so it emits nothing either.
    expect(points).toHaveLength(1)

    // A day later (simulated by backdating), the same install pings with a
    // newer version — the update inference is last_version moving.
    const yesterday = isoDay(addDays(new Date(), -1))
    await db
      .update(analyticsInstalls)
      .set({ lastSeen: yesterday })
      .where(and(eq(analyticsInstalls.extensionId, extension.id), eq(analyticsInstalls.installId, installId)))
    await ping({ installId, extensionId: extension.id, version: '1.0.1' }, FIREFOX_UA)
    restore()

    expect(points).toHaveLength(2)
    const [install] = await db
      .select()
      .from(analyticsInstalls)
      .where(and(eq(analyticsInstalls.extensionId, extension.id), eq(analyticsInstalls.installId, installId)))
    expect(install!.lastSeen).toBe(isoDay(new Date()))
    expect(install!.lastVersion).toBe('1.0.1')
    // Install-row browser is fixed at first seen; the raw ping records the
    // UA it actually came from.
    expect(install!.browser).toBe('chrome')
  })

  it('silently drops headless-browser pings — CI e2e must not mint installs', async () => {
    const { db, extension } = await setup()
    const res = await ping(
      { installId: 'dddddddd-1111-2222-3333-444444444444', extensionId: extension.id, version: '1.0.0' },
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/126.0.0.0 Safari/537.36',
    )
    expect(res.status).toBe(204)
    expect(
      await db.select().from(analyticsInstalls).where(eq(analyticsInstalls.extensionId, extension.id)),
    ).toHaveLength(0)
  })

  it('silently drops pings whose UA parses to no known browser — WebViews and scripts must not mint installs', async () => {
    const { db, extension } = await setup()
    // The 2026-08-09 prober's shape: an embedded-WebView iOS UA — iPhone
    // token but no Safari/ token — carrying a placeholder version.
    const { points, restore } = captureDataPoints()
    const res = await ping(
      { installId: 'ffffffff-1111-2222-3333-444444444444', extensionId: extension.id, version: '1.0' },
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    )
    restore()
    expect(res.status).toBe(204)
    expect(
      await db.select().from(analyticsInstalls).where(eq(analyticsInstalls.extensionId, extension.id)),
    ).toHaveLength(0)
    expect(points).toHaveLength(0)
  })

  it('silently drops UA-less pings — curl tests must not mint installs either', async () => {
    const { db, extension } = await setup()
    const res = await request('/api/v1/analytics/ping', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        installId: 'eeeeeeee-1111-2222-3333-444444444444',
        extensionId: extension.id,
        version: '1.0.0',
      }),
    })
    expect(res.status).toBe(204)
    expect(
      await db.select().from(analyticsInstalls).where(eq(analyticsInstalls.extensionId, extension.id)),
    ).toHaveLength(0)
  })

  it('answers 204 for unknown extensions without writing anything, 400 for bad bodies, and is CORS-open', async () => {
    await setup()
    const { points, restore } = captureDataPoints()
    const unknown = await ping({
      installId: 'cccccccc-1111-2222-3333-444444444444',
      extensionId: 'ext_nope',
      version: '1',
    })
    restore()
    expect(unknown.status).toBe(204)
    expect(points).toHaveLength(0)

    const bad = await ping({ installId: 'short', extensionId: 'ext_nope', version: '1' })
    expect(bad.status).toBe(400)

    const preflight = await request('/api/v1/analytics/ping', {
      method: 'OPTIONS',
      headers: { origin: 'chrome-extension://abc', 'access-control-request-method': 'POST' },
    })
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
  })
})

describe('analytics rollup', () => {
  interface SeedPing {
    installId: string
    date: string
    browser: string
    version: string
    country: string | null
    language: string | null
    os: string | null
  }

  /**
   * Stands in for the Analytics Engine SQL API over the same pings the D1 side
   * is seeded with, so the expectations below describe one dataset rather than
   * two. It reads the window and dimension back out of the generated SQL, so a
   * query built wrong (bad column, wrong day boundary) shows up as a missing
   * group here rather than passing silently.
   */
  function fakeWaeQuery(pings: SeedPing[], tenantId: string, extensionId: string): WaeQuery {
    const columnField: Record<string, keyof SeedPing> = {
      blob4: 'version',
      blob5: 'os',
      blob6: 'country',
      blob7: 'language',
    }
    return async (sql: string) => {
      const window = sql.match(/timestamp >= toDateTime\('([\d-]+) [^']*'\) AND timestamp < toDateTime\('([\d-]+) /)
      if (!window) throw new Error(`fake WAE: could not read a day range out of: ${sql}`)
      const [, start, end] = window
      const dimColumn = sql.match(/(blob[4-7]) AS dim_value/)?.[1]

      const groups = new Map<string, Set<string>>()
      for (const p of pings.filter((p) => p.date >= start! && p.date < end!)) {
        const dimValue = dimColumn ? (p[columnField[dimColumn]!] ?? 'unknown') : ''
        const key = [tenantId, extensionId, p.browser, dimValue].join('\x00')
        const seen = groups.get(key) ?? new Set<string>()
        seen.add(p.installId)
        groups.set(key, seen)
      }
      return [...groups].map(([key, installs]) => {
        const [tenant_id, extension_id, browser, dim_value] = key.split('\x00')
        return {
          tenant_id: tenant_id!,
          extension_id: extension_id!,
          browser: browser!,
          dim_value: dim_value!,
          n: String(installs.size),
        }
      })
    }
  }

  async function seedScenario() {
    const { db, extension, sessionCookie } = await setup()
    // Anchor so day(-1) is always latestRolledUpDay(), keeping this suite
    // deterministic even when run inside the 00:00–00:30 UTC pre-rollup window.
    const now = addDays(new Date(`${latestRolledUpDay()}T12:00:00Z`), 1)
    const day = (offset: number) => isoDay(addDays(now, offset))
    const base = { tenantId: 'ignored', extensionId: extension.id }

    const installRows = [
      // New install yesterday, pinged yesterday.
      { installId: 'i1', browser: 'chrome', firstSeen: day(-1), lastSeen: day(-1), lastVersion: '1.0.1' },
      // Long-standing install, active yesterday.
      { installId: 'i2', browser: 'chrome', firstSeen: day(-29), lastSeen: day(-1), lastVersion: '1.0.1' },
      // Silent for 31 days — used to become a confirmed departure row.
      { installId: 'i3', browser: 'chrome', firstSeen: day(-60), lastSeen: day(-31), lastVersion: '1.0.0' },
      // Active this week but quiet yesterday.
      { installId: 'i4', browser: 'firefox', firstSeen: day(-10), lastSeen: day(-5), lastVersion: '1.0.0' },
    ]
    for (const row of installRows) {
      await db.insert(analyticsInstalls).values({ ...base, tenantId: extension.id, ...row })
    }

    const rawRows = [
      {
        installId: 'i1',
        date: day(-1),
        browser: 'chrome',
        version: '1.0.1',
        country: 'us',
        language: 'en-us',
        os: 'macos',
      },
      // Duplicate raced row for i1 — must not inflate dau.
      {
        installId: 'i1',
        date: day(-1),
        browser: 'chrome',
        version: '1.0.1',
        country: 'us',
        language: 'en-us',
        os: 'macos',
      },
      {
        installId: 'i2',
        date: day(-1),
        browser: 'chrome',
        version: '1.0.1',
        country: 'de',
        language: 'de',
        os: 'windows',
      },
      // i4's only ping this week — inside the 7-day WAU window but not
      // yesterday, so it counts for wau and not dau.
      {
        installId: 'i4',
        date: day(-5),
        browser: 'firefox',
        version: '1.0.0',
        country: 'fr',
        language: 'fr',
        os: 'linux',
      },
      // Ancient ping past the 90-day window — pruned by the rollup.
      {
        installId: 'i3',
        date: day(-120),
        browser: 'chrome',
        version: '1.0.0',
        country: null,
        language: null,
        os: null,
      },
    ]
    for (const row of rawRows) {
      await db
        .insert(analyticsPings)
        .values({ id: newId('analyticsPing'), tenantId: extension.id, extensionId: extension.id, ...row })
    }
    const waeQuery = fakeWaeQuery(rawRows, extension.id, extension.id)
    // The versions real users could have installed, for the endpoints' version
    // filter: analytics records what pings report, so a build that never shipped
    // would otherwise surface as a phantom series (real case: a 0.0.68 for an
    // extension whose latest published release was 0.0.67).
    await db.insert(deploymentVersions).values([
      {
        id: newId('deploymentVersion'),
        tenantId: extension.id,
        extensionId: extension.id,
        store: 'chrome',
        version: '1.0.0',
        status: 'online',
      },
      {
        id: newId('deploymentVersion'),
        tenantId: extension.id,
        extensionId: extension.id,
        store: 'chrome',
        version: '1.0.1',
        status: 'online',
      },
    ])
    return { db, extension, sessionCookie, now, day, waeQuery }
  }

  it('computes headline + dimension rows and prunes', async () => {
    const { db, extension, now, day, waeQuery } = await seedScenario()
    await runAnalyticsRollup(db, now, waeQuery)

    const rows = await db.select().from(analyticsDaily).where(eq(analyticsDaily.extensionId, extension.id))
    const find = (date: string, browser: string, dim: string, dimValue: string) =>
      rows.find((r) => r.date === date && r.browser === browser && r.dim === dim && r.dimValue === dimValue)

    // Headline, chrome: dau counts distinct installs (raced duplicate
    // ignored), installs from first_seen. WAU equals dau here — both
    // actives pinged yesterday.
    expect(find(day(-1), 'chrome', 'total', '')).toMatchObject({ dau: 2, wau: 2, installs: 1 })
    // Firefox had no pings yesterday but pinged within the week — exactly
    // the running-but-idle install WAU exists to keep counting.
    expect(find(day(-1), 'firefox', 'total', '')).toMatchObject({ dau: 0, wau: 1, installs: 0 })
    // i3 has been silent for 31 days. It used to be written here as a
    // confirmed departure on its last-seen day; the departures metric was
    // removed 2026-09-11 (see docs/analytics-design.md), so it produces no
    // row at all — this assertion is the regression guard for that.
    expect(find(day(-31), 'chrome', 'total', '')).toBeUndefined()

    // Dimension rows carry dau + wau.
    expect(find(day(-1), 'chrome', 'version', '1.0.1')).toMatchObject({ dau: 2, wau: 2 })
    expect(find(day(-1), 'chrome', 'country', 'us')).toMatchObject({ dau: 1, wau: 1 })
    expect(find(day(-1), 'chrome', 'country', 'de')).toMatchObject({ dau: 1, wau: 1 })
    expect(find(day(-1), 'chrome', 'language', 'en-us')).toMatchObject({ dau: 1, wau: 1 })
    expect(find(day(-1), 'chrome', 'os', 'windows')).toMatchObject({ dau: 1, wau: 1 })
    // i4's country pinged this week but not yesterday — the dimension row
    // exists on yesterday's date purely for its wau, dau legitimately 0.
    expect(find(day(-1), 'firefox', 'country', 'fr')).toMatchObject({ dau: 0, wau: 1 })
    expect(find(day(-1), 'firefox', 'os', 'linux')).toMatchObject({ dau: 0, wau: 1 })

    // The 90-day prune removed the ancient raw row, kept this week's.
    const raw = await db.select().from(analyticsPings).where(eq(analyticsPings.extensionId, extension.id))
    expect(raw.map((r) => r.date).sort()).toEqual([day(-5), day(-1), day(-1), day(-1)])
  })

  it('is idempotent — re-running produces identical rows', async () => {
    const { db, extension, now, waeQuery } = await seedScenario()
    await runAnalyticsRollup(db, now, waeQuery)
    const first = await db.select().from(analyticsDaily).where(eq(analyticsDaily.extensionId, extension.id))
    await runAnalyticsRollup(db, now, waeQuery)
    const second = await db.select().from(analyticsDaily).where(eq(analyticsDaily.extensionId, extension.id))
    expect(second).toEqual(first)
  })

  it('uses the primary-key prefix index for daily delete and stays idempotent for deleted extensions', async () => {
    const { db, extension, now, day, waeQuery } = await seedScenario()

    // Confirm the PK-prefix DELETE avoids full-scanning analytics_daily.
    const plan = await db.$client
      .prepare(
        `EXPLAIN QUERY PLAN delete from "analytics_daily" where ("analytics_daily"."extension_id" in (select "id" from "extensions") and "analytics_daily"."date" = ?)`,
      )
      .bind(day(-1))
      .all<{ detail: string }>()
    const details = plan.results.map((r) => r.detail)
    expect(details.some((d) => /SCAN analytics_daily/.test(d))).toBe(false)
    expect(
      details.some((d) =>
        /SEARCH analytics_daily USING .*sqlite_autoindex_analytics_daily_1 \(extension_id=\? AND date=\?\)/.test(d),
      ),
    ).toBe(true)

    // Re-running after an extension was deleted from `extensions` (while WAE
    // still returns yesterday's activity for it) must still delete and re-insert
    // cleanly without a UNIQUE constraint error.
    await runAnalyticsRollup(db, now, waeQuery)
    const beforeDelete = await db.select().from(analyticsDaily).where(eq(analyticsDaily.extensionId, extension.id))
    await db.delete(extensions).where(eq(extensions.id, extension.id))

    await runAnalyticsRollup(db, now, waeQuery)
    const afterRerun = await db.select().from(analyticsDaily).where(eq(analyticsDaily.extensionId, extension.id))
    expect(afterRerun).toEqual(beforeDelete)
  })

  it('merges dau + wau into chunked multi-row inserts instead of per-row double upserts', async () => {
    const { db, extension } = await setup()
    const now = new Date()
    const yesterday = isoDay(addDays(now, -1))
    // 20 distinct countries (> DAILY_INSERT_CHUNK_SIZE=12) exercises chunking
    // across multiple statements while keeping total statements far below the
    // old 1-statement-per-metric-row count.
    const countries = Array.from({ length: 20 }, (_, i) => `c${String(i).padStart(2, '0')}`)
    const pings: SeedPing[] = countries.map((country, i) => ({
      installId: `inst-${i}`,
      date: yesterday,
      browser: 'chrome',
      version: '1.0.0',
      country,
      language: 'en',
      os: 'macos',
    }))
    const waeQuery = fakeWaeQuery(pings, extension.id, extension.id)

    let batchStatementCount = 0
    const origBatch = db.$client.batch.bind(db.$client)
    db.$client.batch = (async (stmts) => {
      batchStatementCount = stmts.length
      return origBatch(stmts)
    }) as typeof db.$client.batch

    try {
      await runAnalyticsRollup(db, now, waeQuery)
    } finally {
      db.$client.batch = origBatch
    }

    const rows = await db.select().from(analyticsDaily).where(eq(analyticsDaily.extensionId, extension.id))
    // 1 total + 1 version + 20 countries + 1 language + 1 os = 24 merged rows.
    // Previously this took 24 dau + 24 wau + 3 housekeeping = 51 statements;
    // chunked multi-row inserts of 12 rows take 2 insert + 3 housekeeping = 5.
    expect(rows).toHaveLength(24)
    expect(batchStatementCount).toBe(5)
    for (const country of countries) {
      expect(rows.find((r) => r.dim === 'country' && r.dimValue === country)).toMatchObject({ dau: 1, wau: 1 })
    }
  })

  it('serves series and overview to the owning tenant only', async () => {
    const { db, extension, sessionCookie, now, day, waeQuery } = await seedScenario()
    await runAnalyticsRollup(db, now, waeQuery)

    const series = (await (
      await request(`/api/v1/analytics/series?extension=${extension.id}&dim=total`, {
        headers: { cookie: sessionCookie },
      })
    ).json()) as { rows: { date: string; browser: string; dau: number }[]; through: string }
    expect(series.rows.find((r) => r.date === day(-1) && r.browser === 'chrome')).toMatchObject({ dau: 2 })
    // The axis watermark rides along so charts know where finished data ends.
    expect(series.through).toBe(latestRolledUpDay())

    const versions = (await (
      await request(`/api/v1/analytics/series?extension=${extension.id}&dim=version`, {
        headers: { cookie: sessionCookie },
      })
    ).json()) as { rows: { dimValue: string; dau: number }[] }
    expect(versions.rows.find((r) => r.dimValue === '1.0.1')).toMatchObject({ dau: 2 })

    const overview = (await (
      await request(`/api/v1/analytics/overview?extension=${extension.id}`, { headers: { cookie: sessionCookie } })
    ).json()) as {
      weeklyActives: number
      allTimeInstalls: number
      versions: { version: string; weeklyUsers: number }[]
      country: { value: string | null; wau: number; share: number }[]
      language: { value: string | null; wau: number; share: number }[]
      os: { value: string | null; wau: number; share: number }[]
    }
    // Derived from analytics_daily (the rollup), not live install state —
    // see the "fleet-wide analytics" describe block below for the case
    // that actually motivated the switch. allTimeInstalls sums installs on
    // the one rolled-up day this test produces (only i1's first_seen falls
    // on it — a single runAnalyticsRollup() call only ever processes
    // "yesterday", so i2/i3/i4's first_seen dates were never rolled up
    // here, unlike a real fleet with many nights behind it).
    // wau: chrome i1+i2 pinged yesterday, firefox i4 pinged within the week.
    expect(overview.weeklyActives).toBe(3)
    expect(overview.allTimeInstalls).toBe(1)
    // Version shares are wau/wau — same-metric, so 1.0.1's share is 2/3,
    // never the >100% the old dau-over-mau-snapshot math could produce.
    expect(overview.versions.find((v) => v.version === '1.0.1')).toMatchObject({ weeklyUsers: 2 })
    expect(overview.versions.find((v) => v.version === '1.0.0')).toMatchObject({ weeklyUsers: 1 })

    // The breakdown cards read these instead of three /series requests, and
    // they rank off the same latest day as the figures above — so the shares
    // are over that day's wau, not the whole window.
    expect(overview.country).toEqual([
      { value: 'de', wau: 1, share: 1 / 3 },
      { value: 'fr', wau: 1, share: 1 / 3 },
      { value: 'us', wau: 1, share: 1 / 3 },
    ])
    expect(overview.os.map((s) => s.value).sort()).toEqual(['linux', 'macos', 'windows'])
    // Shares are within a dimension, so each set sums to 1.
    for (const dim of [overview.country, overview.language, overview.os]) {
      expect(dim.reduce((sum, s) => sum + s.share, 0)).toBeCloseTo(1)
    }

    // Auth + scoping.
    expect((await request(`/api/v1/analytics/series?extension=${extension.id}`)).status).toBe(401)
    const stranger = await seedTenantWithUser()
    expect(
      (
        await request(`/api/v1/analytics/series?extension=${extension.id}`, {
          headers: { cookie: stranger.sessionCookie },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await request(`/api/v1/analytics/series?extension=${extension.id}&dim=bogus`, {
          headers: { cookie: sessionCookie },
        })
      ).status,
    ).toBe(400)
  })

  it('restricts the version chart and overview to versions extport actually published — a plain whitelist, not a range check', async () => {
    const { db, tenantId, sessionCookie } = await seedTenantWithUser()
    const extension = await createExtension(sessionCookie)
    const date = latestRolledUpDay()

    // The whitelist: only these two versions ever went `online` through
    // extport. 1.0.0.5 (between them) and 0.9.0 (below the earliest) are
    // deliberately NOT here — a plain whitelist hides both, unlike the old
    // "only drop what's ahead of the max" filter, which used to let an
    // under-the-max straggler through.
    await db.insert(deploymentVersions).values([
      {
        id: newId('deploymentVersion'),
        tenantId,
        extensionId: extension.id,
        store: 'chrome',
        version: '1.0.0',
        status: 'online',
      },
      {
        id: newId('deploymentVersion'),
        tenantId,
        extensionId: extension.id,
        store: 'chrome',
        version: '1.0.1',
        status: 'online',
      },
    ])

    await db.insert(analyticsDaily).values([
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 20,
        wau: 20,
        installs: 2,
      },
      // Below the earliest published version — a real straggler on a release
      // that predates the extension's onboarding to extport, or just never
      // published through it. No deployment_versions row exists for it, so
      // the whitelist has no way to know it's real; hidden is the accepted
      // cost of a plain whitelist.
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '0.9.0',
        dau: 2,
        wau: 2,
        installs: 0,
      },
      // In the whitelist — shown.
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '1.0.0',
        dau: 3,
        wau: 3,
        installs: 0,
      },
      // Between the two published versions (e.g. a hotfix build no store
      // ever shipped) — not itself in the whitelist, hidden even though it
      // sits "inside" the published range.
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '1.0.0.5',
        dau: 5,
        wau: 5,
        installs: 0,
      },
      // In the whitelist — shown.
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '1.0.1',
        dau: 7,
        wau: 7,
        installs: 0,
      },
      // Ahead of the latest published version (dev/unpacked of an upcoming
      // release) — hidden.
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '2.0.0',
        dau: 1,
        wau: 1,
        installs: 0,
      },
    ])

    const series = (await (
      await request(`/api/v1/analytics/series?extension=${extension.id}&dim=version`, {
        headers: { cookie: sessionCookie },
      })
    ).json()) as { rows: { dimValue: string }[] }
    const seriesVersions = series.rows.map((r) => r.dimValue)
    expect(seriesVersions.sort()).toEqual(['1.0.0', '1.0.1'])

    const overview = (await (
      await request(`/api/v1/analytics/overview?extension=${extension.id}`, { headers: { cookie: sessionCookie } })
    ).json()) as { versions: { version: string }[] }
    const overviewVersions = overview.versions.map((v) => v.version)
    expect(overviewVersions.sort()).toEqual(['1.0.0', '1.0.1'])
  })

  it('shows every pinged version when nothing has published through extport yet — no ground truth to filter against', async () => {
    const { db, tenantId, sessionCookie } = await seedTenantWithUser()
    const extension = await createExtension(sessionCookie)
    const date = latestRolledUpDay()

    // No deployment_versions rows at all for this extension — never
    // published through extport, so there's nothing to whitelist against.
    await db.insert(analyticsDaily).values([
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 10,
        wau: 10,
        installs: 1,
      },
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '1.0.0',
        dau: 6,
        wau: 6,
        installs: 0,
      },
      {
        tenantId,
        extensionId: extension.id,
        date,
        browser: 'chrome',
        dim: 'version',
        dimValue: '1.0.1',
        dau: 4,
        wau: 4,
        installs: 0,
      },
    ])

    const series = (await (
      await request(`/api/v1/analytics/series?extension=${extension.id}&dim=version`, {
        headers: { cookie: sessionCookie },
      })
    ).json()) as { rows: { dimValue: string }[] }
    expect(series.rows.map((r) => r.dimValue).sort()).toEqual(['1.0.0', '1.0.1'])

    const overview = (await (
      await request(`/api/v1/analytics/overview?extension=${extension.id}`, { headers: { cookie: sessionCookie } })
    ).json()) as { versions: { version: string }[] }
    expect(overview.versions.map((v) => v.version).sort()).toEqual(['1.0.0', '1.0.1'])
  })
})

describe('fleet-wide analytics', () => {
  it('sums totals across every extension, ranks them as a per-extension list, and stays tenant-scoped', async () => {
    const { db, tenantId, sessionCookie } = await seedTenantWithUser()
    const extA = await createExtension(sessionCookie, 'Extension A')
    const extB = await createExtension(sessionCookie, 'Extension B')
    const now = addDays(new Date(`${latestRolledUpDay()}T12:00:00Z`), 1)
    const day = (offset: number) => isoDay(addDays(now, offset))

    // Both extensions rolled up through the same latest day here — the
    // "extension rolled up on a different day than the rest of the fleet"
    // case gets its own test below.
    await db.insert(analyticsDaily).values([
      {
        tenantId,
        extensionId: extA.id,
        date: day(-2),
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 1,
        wau: 1,
        installs: 1,
      },
      {
        tenantId,
        extensionId: extA.id,
        date: day(-1),
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 2,
        wau: 2,
        installs: 0,
      },
      {
        tenantId,
        extensionId: extA.id,
        date: day(-1),
        browser: 'firefox',
        dim: 'total',
        dimValue: '',
        dau: 1,
        wau: 1,
        installs: 1,
      },
      {
        tenantId,
        extensionId: extB.id,
        date: day(-1),
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 5,
        wau: 5,
        installs: 1,
      },
    ])

    const overview = (await (
      await request('/api/v1/analytics/fleet/overview', { headers: { cookie: sessionCookie } })
    ).json()) as { weeklyActives: number; allTimeInstalls: number; extensionsReporting: number }
    // weeklyActives: only day(-1) (the latest date) counts — A's chrome
    // wau(2) + firefox wau(1) + B's chrome wau(5) = 8, ignoring A's day(-2)
    // row entirely. allTimeInstalls: installs summed across every date —
    // 1 (day(-2)) + 0 + 1 + 1 = 3.
    expect(overview).toMatchObject({ weeklyActives: 8, allTimeInstalls: 3, extensionsReporting: 2 })

    const series = (await (
      await request('/api/v1/analytics/fleet/series', { headers: { cookie: sessionCookie } })
    ).json()) as { rows: { date: string; browser: string; dau: number; installs: number }[] }
    // Both extensions' chrome rows for the same day sum into one row.
    expect(series.rows.find((r) => r.date === day(-1) && r.browser === 'chrome')).toMatchObject({ dau: 7, installs: 1 })

    const list = (await (
      await request('/api/v1/analytics/fleet/extensions', { headers: { cookie: sessionCookie } })
    ).json()) as { extensions: { extensionId: string; name: string; weeklyActives: number; allTimeInstalls: number }[] }
    // Ranked by weekly actives, not alphabetically or by creation order —
    // B(5) ahead of A(3, split chrome+firefox) despite A being created first.
    expect(list.extensions).toEqual([
      { extensionId: extB.id, name: 'Extension B', weeklyActives: 5, allTimeInstalls: 1 },
      { extensionId: extA.id, name: 'Extension A', weeklyActives: 3, allTimeInstalls: 2 },
    ])

    // Auth + tenant scoping — a stranger tenant sees none of this.
    expect((await request('/api/v1/analytics/fleet/overview')).status).toBe(401)
    const stranger = await seedTenantWithUser()
    const strangerOverview = (await (
      await request('/api/v1/analytics/fleet/overview', { headers: { cookie: stranger.sessionCookie } })
    ).json()) as { weeklyActives: number; extensionsReporting: number }
    expect(strangerOverview).toMatchObject({ weeklyActives: 0, extensionsReporting: 0 })
    const strangerList = (await (
      await request('/api/v1/analytics/fleet/extensions', { headers: { cookie: stranger.sessionCookie } })
    ).json()) as { extensions: unknown[] }
    expect(strangerList.extensions).toEqual([])
  })

  it("uses each extension's own latest rolled-up day, not a shared fleet-wide one", async () => {
    // Reproduces a real incident: a newly-onboarded extension can have
    // hundreds of live installs but zero rollup rows on the same day the
    // rest of the fleet already has one, if it only started reporting
    // after last night's rollup ran. Its /fleet/extensions row must not
    // silently read as 0 just because most of the fleet is a day ahead.
    const { db, tenantId, sessionCookie } = await seedTenantWithUser()
    const stale = await createExtension(sessionCookie, 'Stale Extension')
    const fresh = await createExtension(sessionCookie, 'Fresh Extension')
    const now = addDays(new Date(`${latestRolledUpDay()}T12:00:00Z`), 1)
    const day = (offset: number) => isoDay(addDays(now, offset))

    await db.insert(analyticsDaily).values([
      // Only ever rolled up once, several days ago.
      {
        tenantId,
        extensionId: stale.id,
        date: day(-5),
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 4,
        wau: 4,
        installs: 4,
      },
      // Rolled up as recently as yesterday.
      {
        tenantId,
        extensionId: fresh.id,
        date: day(-1),
        browser: 'chrome',
        dim: 'total',
        dimValue: '',
        dau: 2,
        wau: 2,
        installs: 2,
      },
    ])

    const list = (await (
      await request('/api/v1/analytics/fleet/extensions', { headers: { cookie: sessionCookie } })
    ).json()) as { extensions: { extensionId: string; weeklyActives: number; allTimeInstalls: number }[] }
    expect(list.extensions).toEqual([
      { extensionId: stale.id, name: 'Stale Extension', weeklyActives: 4, allTimeInstalls: 4 },
      { extensionId: fresh.id, name: 'Fresh Extension', weeklyActives: 2, allTimeInstalls: 2 },
    ])
  })

  it('omits extensions that have never reported any analytics', async () => {
    const { sessionCookie } = await setup()
    const list = (await (
      await request('/api/v1/analytics/fleet/extensions', { headers: { cookie: sessionCookie } })
    ).json()) as { extensions: unknown[] }
    expect(list.extensions).toEqual([])
  })
})

describe('analytics caching', () => {
  // The rollup writes at 00:15 UTC; responses stay valid until then.
  it('caches until safely past the next rollup', () => {
    const midMorning = new Date('2026-08-14T11:00:00Z')
    // 13h30m to tomorrow 00:30.
    expect(secondsUntilNextRollup(midMorning)).toBe(13 * 3600 + 30 * 60)
  })

  // Between midnight and 00:30 it is unknowable from here whether the rollup
  // has finished, so the answer expires quickly instead of pinning possibly
  // pre-rollup numbers for a whole day. Caching until 00:30 stays honest
  // because `through` flips at the same boundary — the cached snapshot just
  // ends a day earlier.
  it('keeps the answer short-lived while the rollup may still be running', () => {
    expect(secondsUntilNextRollup(new Date('2026-08-14T00:20:00Z'))).toBe(10 * 60)
    expect(secondsUntilNextRollup(new Date('2026-08-14T00:31:00Z'))).toBe(24 * 3600 - 60)
  })

  // `through` and the cache expiry share the 00:30 boundary: before it the
  // last trustworthy day is the day before yesterday, after it yesterday.
  it('reports the last rolled-up day across the rollup window', () => {
    expect(latestRolledUpDay(new Date('2026-08-14T00:00:00Z'))).toBe('2026-08-12')
    expect(latestRolledUpDay(new Date('2026-08-14T00:29:59Z'))).toBe('2026-08-12')
    expect(latestRolledUpDay(new Date('2026-08-14T00:30:00Z'))).toBe('2026-08-13')
    expect(latestRolledUpDay(new Date('2026-08-14T11:00:00Z'))).toBe('2026-08-13')
    expect(latestRolledUpDay(new Date('2026-08-14T23:59:59Z'))).toBe('2026-08-13')
  })

  it('anchors the series start day to through so 30-day windows stay 30 days wide pre-rollup', () => {
    expect(seriesStartDay('2026-12-06', 30)).toBe('2026-11-07')
    expect(seriesStartDay('2026-12-07', 30)).toBe('2026-11-08')
    expect(seriesStartDay('2026-12-07', 1)).toBe('2026-12-07')
  })

  it('keeps overview, series, and fleet endpoints aligned to the watermark across the 00:15–00:30 UTC window', async () => {
    // Reproduces the 2026-12-08 00:29 UTC bug: the 00:15 UTC rollup had
    // already written yesterday's rows (0.0.88 jumping to 55% adoption), so
    // /overview jumped ahead while /series returned through = day(-2) —
    // hiding the new day from Version saturation and leaving the leftmost day
    // of the 30-day window (through - 29) missing.
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-08-14T00:20:00Z'))
      const { db, tenantId, sessionCookie } = await seedTenantWithUser()
      const extension = await createExtension(sessionCookie, 'Watermark Ext')
      const brandNew = await createExtension(sessionCookie, 'Day-One Ext')

      await db.insert(deploymentVersions).values([
        {
          id: newId('deploymentVersion'),
          tenantId,
          extensionId: extension.id,
          store: 'chrome',
          version: '0.0.87',
          status: 'online',
        },
        {
          id: newId('deploymentVersion'),
          tenantId,
          extensionId: extension.id,
          store: 'chrome',
          version: '0.0.88',
          status: 'online',
        },
      ])

      // 2026-07-14 is the 30th day ending at through=2026-08-12 (inclusive).
      // 2026-08-12 is the watermark during 00:00–00:29 UTC on 2026-08-14.
      // 2026-08-13 is already written by the 00:15 UTC rollup, ahead of `through`.
      await db.insert(analyticsDaily).values([
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-07-14',
          browser: 'chrome',
          dim: 'total',
          dimValue: '',
          dau: 50,
          wau: 100,
          installs: 5,
        },
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-07-14',
          browser: 'chrome',
          dim: 'version',
          dimValue: '0.0.87',
          dau: 50,
          wau: 100,
          installs: 0,
        },
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-08-12',
          browser: 'chrome',
          dim: 'total',
          dimValue: '',
          dau: 100,
          wau: 200,
          installs: 10,
        },
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-08-12',
          browser: 'chrome',
          dim: 'version',
          dimValue: '0.0.87',
          dau: 100,
          wau: 200,
          installs: 0,
        },
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-08-13',
          browser: 'chrome',
          dim: 'total',
          dimValue: '',
          dau: 120,
          wau: 220,
          installs: 20,
        },
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-08-13',
          browser: 'chrome',
          dim: 'version',
          dimValue: '0.0.87',
          dau: 30,
          wau: 180,
          installs: 0,
        },
        {
          tenantId,
          extensionId: extension.id,
          date: '2026-08-13',
          browser: 'chrome',
          dim: 'version',
          dimValue: '0.0.88',
          dau: 90,
          wau: 121,
          installs: 0,
        },
        // Extension whose very first rolled-up day is 2026-08-13 — must stay
        // hidden everywhere until 00:30 UTC so fleet counts match fleet series.
        {
          tenantId,
          extensionId: brandNew.id,
          date: '2026-08-13',
          browser: 'chrome',
          dim: 'total',
          dimValue: '',
          dau: 10,
          wau: 10,
          installs: 10,
        },
      ])

      const headers = { cookie: sessionCookie }

      // ---- At 00:20 UTC: every endpoint stops at 2026-08-12 ----
      const preOverview = (await (
        await request(`/api/v1/analytics/overview?extension=${extension.id}`, { headers })
      ).json()) as {
        weeklyActives: number
        allTimeInstalls: number
        versions: { version: string; weeklyUsers: number }[]
      }
      expect(preOverview).toMatchObject({
        weeklyActives: 200,
        allTimeInstalls: 15, // 5 (07-14) + 10 (08-12); excludes 20 (08-13)
        versions: [{ version: '0.0.87', weeklyUsers: 200 }],
      })

      const preTotalSeries = (await (
        await request(`/api/v1/analytics/series?extension=${extension.id}&dim=total&days=30`, { headers })
      ).json()) as { rows: { date: string }[]; through: string }
      expect(preTotalSeries.through).toBe('2026-08-12')
      // Includes the leftmost day (2026-07-14) and excludes 2026-08-13.
      expect(preTotalSeries.rows.map((r) => r.date)).toEqual(['2026-07-14', '2026-08-12'])

      const preVersionSeries = (await (
        await request(`/api/v1/analytics/series?extension=${extension.id}&dim=version&days=30`, { headers })
      ).json()) as { rows: { date: string; dimValue: string }[]; through: string }
      expect(preVersionSeries.through).toBe('2026-08-12')
      expect(preVersionSeries.rows.map((r) => `${r.date}:${r.dimValue}`)).toEqual([
        '2026-07-14:0.0.87',
        '2026-08-12:0.0.87',
      ])

      const preFleetOverview = (await (await request('/api/v1/analytics/fleet/overview', { headers })).json()) as {
        weeklyActives: number
        allTimeInstalls: number
        extensionsReporting: number
      }
      expect(preFleetOverview).toEqual({ weeklyActives: 200, allTimeInstalls: 15, extensionsReporting: 1 })

      const preFleetSeries = (await (await request('/api/v1/analytics/fleet/series?days=30', { headers })).json()) as {
        rows: { date: string }[]
        through: string
      }
      expect(preFleetSeries.through).toBe('2026-08-12')
      expect(preFleetSeries.rows.map((r) => r.date)).toEqual(['2026-07-14', '2026-08-12'])

      const preFleetExt = (await (await request('/api/v1/analytics/fleet/extensions', { headers })).json()) as {
        extensions: { extensionId: string; weeklyActives: number; allTimeInstalls: number }[]
      }
      expect(preFleetExt.extensions).toEqual([
        { extensionId: extension.id, name: 'Watermark Ext', weeklyActives: 200, allTimeInstalls: 15 },
      ])

      // ---- At 00:30 UTC: every endpoint flips together to 2026-08-13 ----
      vi.setSystemTime(new Date('2026-08-14T00:30:00Z'))

      const postOverview = (await (
        await request(`/api/v1/analytics/overview?extension=${extension.id}`, { headers })
      ).json()) as {
        weeklyActives: number
        allTimeInstalls: number
        versions: { version: string; weeklyUsers: number }[]
      }
      expect(postOverview.weeklyActives).toBe(220)
      expect(postOverview.allTimeInstalls).toBe(35)
      expect(postOverview.versions.map((v) => v.version).sort()).toEqual(['0.0.87', '0.0.88'])

      const postVersionSeries = (await (
        await request(`/api/v1/analytics/series?extension=${extension.id}&dim=version&days=30`, { headers })
      ).json()) as { rows: { date: string; dimValue: string }[]; through: string }
      expect(postVersionSeries.through).toBe('2026-08-13')
      expect(postVersionSeries.rows.some((r) => r.date === '2026-08-13' && r.dimValue === '0.0.88')).toBe(true)
      // 2026-07-14 is now 31 days back (outside the 30-day window ending 2026-08-13).
      expect(postVersionSeries.rows.some((r) => r.date === '2026-07-14')).toBe(false)

      const postFleetOverview = (await (await request('/api/v1/analytics/fleet/overview', { headers })).json()) as {
        weeklyActives: number
        allTimeInstalls: number
        extensionsReporting: number
      }
      expect(postFleetOverview).toEqual({ weeklyActives: 230, allTimeInstalls: 45, extensionsReporting: 2 })

      const postFleetExt = (await (await request('/api/v1/analytics/fleet/extensions', { headers })).json()) as {
        extensions: { extensionId: string; weeklyActives: number; allTimeInstalls: number }[]
      }
      expect(postFleetExt.extensions.map((e) => e.extensionId)).toEqual([extension.id, brandNew.id])
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks tenant analytics private and never caches an error', async () => {
    const { sessionCookie, extension } = await setup()
    const ok = await request(`/api/v1/analytics/overview?extension=${extension.id}`, {
      headers: { cookie: sessionCookie },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toMatch(/^private, max-age=\d+$/)

    // Per-tenant figures must never reach a shared cache.
    expect(ok.headers.get('cache-control')).not.toContain('public')

    const unauthorized = await request(`/api/v1/analytics/overview?extension=${extension.id}`)
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('cache-control')).toBeNull()
  })
})

describe('topShares', () => {
  it('folds everything past the top N into a single Other entry', () => {
    const rows = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ value: `v${n}`, wau: n }))
    const shares = topShares(rows, 5)
    expect(shares.map((s) => s.value)).toEqual(['v7', 'v6', 'v5', 'v4', 'v3', null])
    // 1 + 2 = the tail; shares are within the dimension, so they sum to 1.
    expect(shares.at(-1)).toMatchObject({ value: null, wau: 3 })
    expect(shares.reduce((sum, s) => sum + s.share, 0)).toBeCloseTo(1)
  })

  it('leaves out values with no weekly actives rather than ranking them at 0%', () => {
    // The rollup upserts wau onto rows whose dau is 0, so these rows exist.
    expect(
      topShares([
        { value: 'a', wau: 3 },
        { value: 'b', wau: 0 },
      ]),
    ).toEqual([{ value: 'a', wau: 3, share: 1 }])
    expect(topShares([{ value: 'a', wau: 0 }])).toEqual([])
  })
})
