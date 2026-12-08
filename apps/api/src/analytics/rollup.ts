import { and, eq, inArray, lt, sql, type SQL } from 'drizzle-orm'
import { SQLiteAsyncDialect } from 'drizzle-orm/sqlite-core'
import { analyticsDaily, analyticsPings, extensions, type Db } from '../db'
import { addDays, isoDay } from '../lib/dates'
import { COL, DIM_COLUMN, dayRange, distinctInstalls, WAE_DATASET, type Dim, type WaeQuery } from './wae'

// drizzle's own db.batch() can't carry db.run(sql`...`) statements — only
// real query-builder calls (insert/update/delete/select) have the internal
// shape it expects; a raw sql`...` wrapped in .run() throws inside batch()
// (confirmed the hard way, via a failing test). D1's own batch() has no such
// restriction, so build every statement down to a bound D1PreparedStatement
// ourselves and hand the array to the native client instead.
const dialect = new SQLiteAsyncDialect()
function toD1(db: Db, query: SQL | { toSQL(): { sql: string; params: unknown[] } }) {
  const { sql: text, params } = 'toSQL' in query ? query.toSQL() : dialect.sqlToQuery(query)
  return db.$client.prepare(text).bind(...params)
}

/** One grouped row of activity, shared by the headline and per-dimension shapes. */
interface ActivityRow {
  tenantId: string
  extensionId: string
  browser: string
  dimValue: string
  count: number
}

function toActivityRows(rows: Record<string, string>[], hasDimValue: boolean): ActivityRow[] {
  return rows.map((r) => ({
    tenantId: r.tenant_id ?? '',
    extensionId: r.extension_id ?? '',
    browser: r.browser ?? '',
    // Mirrors the D1 side's coalesce(col, 'unknown'): a ping whose os or
    // language couldn't be parsed still has to land in some bucket.
    dimValue: hasDimValue ? r.dim_value || 'unknown' : '',
    count: Number(r.n ?? 0),
  }))
}

/**
 * DAU/WAU now come from Analytics Engine rather than a scan over
 * analytics_pings — that scan (one per day, one per 7-day window, times five
 * dimensions) was the bulk of D1's daily row reads. See docs/analytics-design.md.
 */
async function readActivity(waeQuery: WaeQuery, where: string, dim: Dim | null): Promise<ActivityRow[]> {
  const dimSelect = dim ? `, ${DIM_COLUMN[dim]} AS dim_value` : ''
  const dimGroup = dim ? `, ${DIM_COLUMN[dim]}` : ''
  const rows = await waeQuery(`
    SELECT ${COL.tenantId} AS tenant_id, ${COL.extensionId} AS extension_id, ${COL.browser} AS browser${dimSelect},
           ${distinctInstalls('n')}
    FROM ${WAE_DATASET}
    WHERE ${where}
    GROUP BY tenant_id, extension_id, browser${dimGroup}
  `)
  return toActivityRows(rows, dim !== null)
}

interface MergedDailyRow {
  tenantId: string
  extensionId: string
  browser: string
  dim: string
  dimValue: string
  dau: number
  wau: number
}

// D1 caps bound parameters at 100 per statement; each row binds 8 columns
// (tenant_id, extension_id, date, browser, dim, dim_value, dau, wau).
const DAILY_INSERT_CHUNK_SIZE = 12
// Reserve 1 parameter for `date = ?` when chunking orphan extension deletes.
const DELETE_EXTENSION_CHUNK_SIZE = 90

/**
 * Delete `yesterday`'s rollup rows using the primary-key prefix
 * `(extension_id, date, ...)` rather than `WHERE date = ?`.
 *
 * `analytics_daily` has no index leading with `date` (adding one would add
 * ~6k index writes/night), so a bare `WHERE date = ?` full-scans the entire
 * table every night (~573k rows on 2026-12-08, growing ~6k/day) just to delete
 * zero rows on a normal 00:15 UTC run. Scoping by `extension_id IN (SELECT id
 * FROM extensions)` turns that into a covering PK-prefix seek (~30 rows read
 * on a fresh night), with a chunked fallback for any `extension_id` present in
 * WAE that was deleted from `extensions` before a manual recompute.
 */
function deleteDayStatements(db: Db, date: string, existingExtensionIds: Set<string>, mergedRows: MergedDailyRow[]) {
  const statements = [
    toD1(
      db,
      db
        .delete(analyticsDaily)
        .where(
          and(
            inArray(analyticsDaily.extensionId, db.select({ id: extensions.id }).from(extensions)),
            eq(analyticsDaily.date, date),
          ),
        ),
    ),
  ]

  const orphanExtensionIds = [...new Set(mergedRows.map((r) => r.extensionId))].filter(
    (id) => !existingExtensionIds.has(id),
  )
  for (let i = 0; i < orphanExtensionIds.length; i += DELETE_EXTENSION_CHUNK_SIZE) {
    const chunk = orphanExtensionIds.slice(i, i + DELETE_EXTENSION_CHUNK_SIZE)
    statements.push(
      toD1(
        db,
        db.delete(analyticsDaily).where(and(inArray(analyticsDaily.extensionId, chunk), eq(analyticsDaily.date, date))),
      ),
    )
  }

  return statements
}

/**
 * Merge all (dau, wau) rows for the day in memory and emit multi-row INSERTs.
 *
 * The rollup batch deletes `yesterday` first, so every merged key is a fresh
 * insert — combining dau + wau onto one row avoids a second per-row ON CONFLICT
 * pass (~10k single-row statements + ~8k redundant wau write ops per night →
 * ~450 multi-row INSERTs with zero conflict lookups).
 */
function insertMergedMetrics(db: Db, date: string, rows: MergedDailyRow[]) {
  const statements = []
  for (let i = 0; i < rows.length; i += DAILY_INSERT_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + DAILY_INSERT_CHUNK_SIZE)
    const values = sql.join(
      chunk.map(
        (r) =>
          sql`(${r.tenantId}, ${r.extensionId}, ${date}, ${r.browser}, ${r.dim}, ${r.dimValue}, ${r.dau}, ${r.wau})`,
      ),
      sql`, `,
    )
    statements.push(
      toD1(
        db,
        sql`
          INSERT INTO analytics_daily (tenant_id, extension_id, date, browser, dim, dim_value, dau, wau)
          VALUES ${values}
        `,
      ),
    )
  }
  return statements
}

function mergeMetrics(entries: { dim: string; metric: 'dau' | 'wau'; rows: ActivityRow[] }[]): MergedDailyRow[] {
  const merged = new Map<string, MergedDailyRow>()
  for (const { dim, metric, rows } of entries) {
    for (const r of rows) {
      const key = `${r.extensionId}\0${r.browser}\0${dim}\0${r.dimValue}`
      let row = merged.get(key)
      if (!row) {
        row = {
          tenantId: r.tenantId,
          extensionId: r.extensionId,
          browser: r.browser,
          dim,
          dimValue: r.dimValue,
          dau: 0,
          wau: 0,
        }
        merged.set(key, row)
      }
      row[metric] += r.count
    }
  }
  return [...merged.values()]
}

// Nightly analytics rollup — see docs/analytics-design.md. Everything here
// is a deterministic recompute (delete + insert-select, or upsert-set), so
// re-running for the same day is always safe.
//
// Processes yesterday only. A missed night leaves a hole that can be
// repaired manually by calling this with `now` set to the day after the
// hole while the raw window still covers it — every metric here recomputes
// exactly from WAE (dau/wau) or immutable per-install state (installs).
//
// Split across two stores on purpose: the ping stream lives in Analytics
// Engine (high-frequency, immutable, 90-day platform cap), install state and
// this permanent rollup live in D1 (mutable first_seen/last_seen, queried up
// to 5 years back — far past anything WAE retains).
export async function runAnalyticsRollup(
  db: Db,
  now: Date = new Date(),
  waeQuery?: WaeQuery,
): Promise<{ day: string }> {
  const yesterday = isoDay(addDays(now, -1))
  const today = isoDay(now)
  const wauStart = isoDay(addDays(now, -7)) // 7-day window ending yesterday
  const pruneBefore = isoDay(addDays(now, -90))

  // Half-open ranges: `date = yesterday` and `date <= yesterday` both mean
  // "up to but not including today" once expressed as timestamps.
  const dayWhere = dayRange(yesterday, today)
  const weekWhere = dayRange(wauStart, today)

  // Read everything from WAE (and the small live extension id set) first.
  // Doing this before the batch keeps the D1 write itself atomic — a failed
  // query aborts the whole rollup rather than leaving analytics_daily
  // half-rewritten.
  const dims = ['version', 'country', 'language', 'os'] as const
  const [existingExtensions, waeResults] = await Promise.all([
    db.select({ id: extensions.id }).from(extensions),
    waeQuery
      ? Promise.all([
          readActivity(waeQuery, dayWhere, null),
          readActivity(waeQuery, weekWhere, null),
          ...dims.flatMap((dim) => [readActivity(waeQuery, dayWhere, dim), readActivity(waeQuery, weekWhere, dim)]),
        ])
      : Promise.resolve([[], [], ...dims.flatMap(() => [[], []])]),
  ])
  const [headlineDau, headlineWau, ...dimResults] = waeResults
  const existingExtensionIds = new Set(existingExtensions.map((r) => r.id))

  const mergedRows = mergeMetrics([
    { dim: 'total', metric: 'dau', rows: headlineDau ?? [] },
    { dim: 'total', metric: 'wau', rows: headlineWau ?? [] },
    ...dims.flatMap((dim, i) => [
      { dim, metric: 'dau' as const, rows: dimResults[i * 2] ?? [] },
      { dim, metric: 'wau' as const, rows: dimResults[i * 2 + 1] ?? [] },
    ]),
  ])

  // Everything below lands in one D1 batch — a single transaction. Un-
  // batched, this was delete-then-fourteen-separate-inserts: a dashboard
  // read racing the cron could land between the delete and the last insert
  // and see "yesterday" partially or entirely missing, rendering as a crash
  // to zero on the most recent day until the next read.
  const statements = [
    ...deleteDayStatements(db, yesterday, existingExtensionIds, mergedRows),
    // Rolling 7-day WAU + daily DAU — merged onto single multi-row inserts
    // rather than separate per-row dau/wau upserts.
    ...insertMergedMetrics(db, yesterday, mergedRows),
    // Installs stay on D1: they read analytics_installs, whose
    // first_seen/last_seen are mutable state. WAE only stores an immutable
    // event stream and has no equivalent. first_seen is immutable, so this
    // recomputes exactly.
    toD1(
      db,
      sql`
        INSERT INTO analytics_daily (tenant_id, extension_id, date, browser, dim, dim_value, installs)
        SELECT tenant_id, extension_id, first_seen, browser, 'total', '', count(*)
        FROM analytics_installs WHERE first_seen = ${yesterday}
        GROUP BY tenant_id, extension_id, browser
        ON CONFLICT (extension_id, date, browser, dim, dim_value)
        DO UPDATE SET installs = excluded.installs
      `,
    ),
    // Inferred departures used to be written here (count of installs whose
    // last_seen was exactly 31 days back, upserted into that historical row).
    // Removed 2026-09-11 — see docs/analytics-design.md: the metric could only
    // describe days ≥31 days old, so a fixed-width chart's newest month was
    // structurally blank, and the data it counted is still in
    // analytics_installs if it is ever wanted back.
    //
    // analytics_pings is no longer written — pings go to WAE. This prune is
    // what retires the table: with nothing arriving, it empties itself 90 days
    // after the last write and can then be dropped. Kept rather than dropped
    // now because those rows are the only way to recompute a day WAE has aged
    // out of, and the only remaining cross-check against it.
    toD1(db, db.delete(analyticsPings).where(lt(analyticsPings.date, pruneBefore))),
  ]

  await db.$client.batch(statements)

  return { day: yesterday }
}
