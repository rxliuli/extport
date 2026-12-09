# D1 usage

Where extport's D1 reads and writes come from, what was done about them, and
the checks still open. The dashboard has a single tenant, but D1 traffic is
driven by the fleet's end users (every active install pings daily) and by
the half-hourly reconcile sweep — not by dashboard use.

How to look: `npx wrangler d1 insights extport --timePeriod 1d --sort-by count`
from `apps/api` (also `--sort-by reads` / `writes`, `--json`), or the
[D1 metrics page](https://dash.cloudflare.com/f9592092c1e8cfe4a09f5c4cf8188ecc/workers/d1/databases/86961734-96e0-4e8e-ba2d-48423b94ff46/metrics)
with "Last 24 hours" selected. Prefer a 24-hour window when checking a
change: the 30-day view stays dominated by pre-change traffic for weeks.

## Baseline (30 days to 2026-11-17)

~3M queries, ~10M rows read, ~2M rows written, 166 MB stored.

| Source                                                                                                           | Queries / 30d | Rows written / 30d |
| ---------------------------------------------------------------------------------------------------------------- | ------------- | ------------------ |
| Analytics ping (`POST /v1/analytics/ping`): extension lookup + idempotency read + install upsert, ~32k pings/day | ~2.7M         | ~940k              |
| Nightly rollup DAU/WAU upserts into `analytics_daily` (4 rows written each: table + 2 indexes)                   | ~260k         | ~675k              |
| Reconcile sweep target lock (`reconciling_since` claim + release)                                                | ~233k         | ~233k              |
| Reconcile sweep `deployment_versions` read (whole history, every tick)                                           | ~1.7k         | — (1.4M rows read) |

The one-off rows-read spike around 2026-10-22 (~2.4M rows in 6 runs) was
ad-hoc console queries with literal `browser`/`dim`/`date` filters, which no
index serves — a full scan of `analytics_daily` (~333k rows) each.

## Changes and follow-ups

- `3d7ef2e` (2026-11-17): the ping endpoint does its D1 work in one
  `INSERT … SELECT … ON CONFLICT … RETURNING` instead of three statements.
  Verified in [#1](https://github.com/rxliuli/extport/issues/1) (2026-11-19):
  ping dropped from ~106k → 35.4k queries/day.
- `4090a25` (2026-11-17): the sweep checks for settled targets before taking
  the target lock, so idle targets cost no writes. Verified in
  [#1](https://github.com/rxliuli/extport/issues/1) (2026-11-19): lock
  claims dropped from ~4.2k → 824/day (~1:1 with `last_reconciled_at`).
- `3ca08c0` (2026-11-19): slowed dashboard polling from 30s to 5m and added
  composite tenant indexes on `deployment_versions` (`(tenant_id, status)`
  and `(tenant_id, version)`). Verified in
  [#3](https://github.com/rxliuli/extport/issues/3) (2026-11-21): 24h
  `d1 insights` rows read dropped from 2,899,565 → 479,244 (-83.5%;
  `d1 info` `rows_read_24h` 1,048,757), `/api/v1/extensions/matrix` queries
  dropped >92%, and `tenant_id + version in (…)` dropped from ~940 to
  171–197 rows read/run.
- Batch 1 D1 optimizations (`f6360c2`, 2026-12-06, migration `0040_d1_batch1_indexes.sql`,
  baseline archived in [#7](https://github.com/rxliuli/extport/issues/7#issuecomment-7459686381):
  `d1 info` 24h 1,119,250 rows read, 59,859 rows written, 45,047 queries, 207 MB stored):
  - Replaced unused `analytics_installs_ext_first_idx (extension_id, first_seen)`
    with covering index `analytics_installs_first_seen_idx (first_seen, tenant_id, extension_id, browser)`
    so the nightly installs rollup stops full-scanning `analytics_installs`
    (~162.6k rows → 1,019 rows read, -99.4%).
  - Merged `(dau, wau)` rows in memory during `runAnalyticsRollup` and emitted
    chunked multi-row `INSERT`s (12 rows/statement, 96 bound params < D1's 100-param
    cap) instead of ~10k single-row `INSERT ... ON CONFLICT` double-upserts/night.
    Verified 2026-12-08: ~10,048 statements / ~29.6k writes → 493 statements (-95.1%) / ~23.9k writes (-19%).
  - Replaced suboptimal/unused indexes on `licenses`, `subscriptions`, and
    `magic_links` (zero net extra indexes): `(tenant_id, created_at, id)` +
    row-value cursor pagination for `/licenses` & `/subscriptions` (3,067 → 63 rows/run);
    expression indexes on `lower(buyer_email)` / `lower(email)` for buyer portal
    (~824 → 0–4 rows/run) and case-insensitive throttle; and `UNION` + unary `+`
    identity lookups on `/licensing/entitlements`, `/subscriptions/entitlements`
    (avg 3 rows/run across 727 calls/day), and checkout customer reuse.
  - Throttled `api_keys.last_used_at` writes to once per 12h (matching
    `HEARTBEAT_WRITE_INTERVAL_MS`), verified 2026-12-08: ~850 → 2 writes/day (-99.8%).
- Batch 1 follow-up (`2a6fe07`, 2026-12-08, zero-migration): the 24h post-`f6360c2`
  check found `d1 info` `rows_read_24h` still high (1,330,784 vs 722,808 in
  `d1 insights`) because the remaining ~573k hidden nightly gap was `DELETE FROM
  analytics_daily WHERE date = ?` full-scanning all 572,900 rows of
  `analytics_daily` (no index leads with `date`). Rewrote `runAnalyticsRollup`'s
  daily delete to scope by `extension_id IN (SELECT id FROM extensions) AND
  date = ?` (using the primary key prefix `(extension_id, date, ...)` — live D1
  measurement: 572,900 → 30 rows read on a fresh night, 6,037 rows on recompute,
  with zero extra indexes or writes). Verified in
  [#7](https://github.com/rxliuli/extport/issues/7#issuecomment-7536354658)
  (2026-12-09): the `00:15–00:30 UTC` rollup bucket dropped from ~573k+ to
  8,043 total rows read (25,835 rows written, 6,000 `analytics_daily` rows
  inserted), eliminating the hidden nightly gap (~0; clean 24h `d1 info`
  `rows_read_24h` 868,969 vs `d1 insights` 923,838 at 10:01 UTC,
  [#7](https://github.com/rxliuli/extport/issues/7#issuecomment-7547364138)).
- The sweep reading all of `deployment_versions` every tick (the slowest
  regular query, growing with every release):
  [#2](https://github.com/rxliuli/extport/issues/2).
- Rollup writes into `analytics_daily` (~a third of all rows written) are
  the cost of the per-dimension breakdowns. Reducing them is a product call —
  fewer dimensions, or dropping an index nothing reads — not a bug.
