import type { AnalyticsSeriesRow, DimensionShare, Extension } from '@/api'
import { EmptyBox, Section, sectionBodyClass, StatTile } from '@/components/Section'
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from '@/components/ui/chart'
import { Skeleton } from '@/components/ui/skeleton'
import { analyticsOverviewQuery, analyticsSeriesQuery } from '@/queries'
import { useQuery } from '@tanstack/react-query'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, LabelList, Line, LineChart, XAxis, YAxis } from 'recharts'

// The cross-store usage view — daily pings from @extport/sdk/analytics,
// rolled up server-side. Installs are same-day exact (first_seen is
// immutable). There is no departures series: the metric could only ever speak
// about days ≥31 days old, so a fixed-width chart's newest month was
// structurally blank — see docs/analytics-design.md. The WAU curve is the
// real-time churn signal instead.

// Every chart below sets isAnimationActive={false}. daily/dauByBrowser/
// versions are recomputed fresh on every render (not memoized), so any
// re-render during Recharts' enter animation — a StrictMode double-render,
// a background refetch — hands it a new data reference and restarts the
// animation from frame 0. Confirmed the hard way: with animation on, real
// data rendered as a permanently flat line at 0 (never got to progress past
// frame 0 before the next reset), even though the underlying data was
// correct the whole time.

/**
 * The fixed x-axis domain: the last N days ending at `through`, the last
 * fully-rolled-up day as reported by the series response (CWS does the
 * same: "to July 29" on July 30). Days without data draw as 0 so every
 * series is a continuous line across the whole window, never a floating
 * point — which is exactly why the axis must not extend past `through`:
 * within it a missing day genuinely means zero, beyond it the rollup just
 * hasn't run yet, and the zero-fill would paint a cliff to 0 (a viewer who
 * loaded the dashboard just after UTC midnight watched ~29k real DAU render
 * as 0 that way).
 */
export function lastNDays(n: number, through: string): string[] {
  const end = Date.parse(`${through}T00:00:00Z`)
  const days: string[] = []
  for (let i = n - 1; i >= 0; i--) {
    days.push(new Date(end - i * 86_400_000).toISOString().slice(0, 10))
  }
  return days
}

/** Collapse per-browser rows into one point per domain day (installs bars). */
export function byDate(rows: AnalyticsSeriesRow[], domain: string[]): { date: string; installs: number }[] {
  const days = new Map(domain.map((date) => [date, { date, installs: 0 }]))
  for (const row of rows) {
    const day = days.get(row.date)
    if (!day) continue
    day.installs += row.installs
  }
  return [...days.values()]
}

// One line per store is the chart no single store console can draw — fixed
// color per browser so chrome is the same color on every extension's page.
export const BROWSER_COLORS: Record<string, string> = {
  chrome: 'var(--chart-1)',
  firefox: 'var(--chart-2)',
  edge: 'var(--chart-3)',
  safari: 'var(--chart-4)',
  other: 'var(--chart-5)',
}
const BROWSER_ORDER = Object.keys(BROWSER_COLORS)

/**
 * Per-domain-day rolling-7-day WAU pivoted to one column per browser —
 * CWS's weekly users, plotted daily.
 */
export function activitySeries(
  rows: AnalyticsSeriesRow[],
  domain: string[],
): {
  data: Record<string, string | number>[]
  browsers: string[]
} {
  const browsers = BROWSER_ORDER.filter((b) => rows.some((r) => r.browser === b))
  const days = new Map<string, Record<string, string | number>>(
    domain.map((date) => [date, { date, ...Object.fromEntries(browsers.map((b) => [b, 0])) }]),
  )
  for (const row of rows) {
    const day = days.get(row.date)
    if (!day) continue
    day[row.browser] = ((day[row.browser] as number) ?? 0) + row.wau
  }
  return { data: [...days.values()], browsers }
}

const MAX_VERSION_SERIES = 8

/**
 * Chart config keys become CSS custom-property names (--color-<key>), which
 * can't contain dots or start with a digit — version strings need a safe
 * alias, with the real version kept as the label.
 */
function safeKey(version: string): string {
  return `v_${version.replace(/[^a-zA-Z0-9]/g, '_')}`
}

/**
 * Per-domain-day dau per version (top N by latest-day usage, the tail as
 * "other"). Each series is drawn only across its own lifespan — one day
 * before its first nonzero day to one day after its last: before that the
 * version didn't exist yet, after it the version is fully superseded, and
 * painting a zero stroke along the baseline for either reads as data where
 * there is none.
 * Days outside the span are null (recharts draws nothing and its
 * tooltip's default filterNull drops them); days INSIDE the span are
 * 0-filled so a mid-life quiet day stays an honest dip and the area
 * geometry stays continuous. The trim self-corrects daily: a version that
 * pings again tomorrow just extends its own span.
 */
export function versionSeries(
  rows: AnalyticsSeriesRow[],
  domain: string[],
): {
  data: Record<string, string | number | null>[]
  series: { key: string; label: string }[]
} {
  // Restrict to dates inside `domain` before ranking and series membership.
  // Even if total/version series ever straddle the 00:30 UTC watermark flip,
  // a row outside the plotted domain must not claim a top-N slot or render a
  // ghost legend entry with zero visible points.
  const domainIndex = new Map(domain.map((date, i) => [date, i]))
  const inDomain = rows.filter((r) => domainIndex.has(r.date))

  // Series membership must match the plotted metric. This chart draws dau,
  // but rollup rows also exist for wau-only days (the 7-day tail after a
  // version's last active day) — "any row in window" would admit a version
  // whose dau is zero across the entire window, rendering a permanently
  // flat baseline series that spends a top-N slot and a legend row on
  // nothing. Real case: a probe ping's wau echo kept a version ("1.0") no
  // user ever ran in the chart for weeks. Versions with dau somewhere in
  // the window keep their zero-filled dead days below — that fill is what
  // lets the area geometry collapse continuously to the baseline.
  const windowDau = new Map<string, number>()
  for (const row of inDomain) windowDau.set(row.dimValue, (windowDau.get(row.dimValue) ?? 0) + row.dau)
  rows = inDomain.filter((r) => (windowDau.get(r.dimValue) ?? 0) > 0)
  if (rows.length === 0) return { data: [], series: [] }
  const lastDate = rows.reduce((max, r) => (r.date > max ? r.date : max), '')
  const latestUsage = new Map<string, number>()
  for (const row of rows) {
    if (row.date === lastDate) latestUsage.set(row.dimValue, (latestUsage.get(row.dimValue) ?? 0) + row.dau)
  }
  const ranked = [...new Set(rows.map((r) => r.dimValue))].sort(
    (a, b) => (latestUsage.get(b) ?? 0) - (latestUsage.get(a) ?? 0),
  )
  const top = ranked.slice(0, MAX_VERSION_SERIES)
  const hasOther = ranked.length > top.length
  // Stack/legend order is the actual version number (oldest at the bottom,
  // so a release visually eats the layers above it) — not the popularity
  // rank used to pick `top` above. A fresh release starts out least-used, so
  // sorting by popularity here would misplace it — and read confusingly out
  // of order — until adoption catches up.
  const series = [...top].sort(compareVersions).map((version) => ({ key: safeKey(version), label: version }))
  if (hasOther) series.unshift({ key: 'other', label: 'other' })

  // The span is padded one day on each side: a version born yesterday has a
  // single data day, and an unpadded single-point series has nothing to
  // connect — recharts renders a floating dot (the exact failure the
  // zero-fill's "never a floating point" rule exists to prevent; shipped
  // unpadded once, and the first release day of BilingualTube v0.0.66
  // rendered as a lone dot at the window edge). The leading zero gives every
  // birth a visible ramp up from the baseline, the trailing zero closes a
  // dead version's band down to it instead of cutting off mid-air.
  const spanStart = new Map<string, number>()
  const spanEnd = new Map<string, number>()
  for (const row of rows) {
    if (row.dau <= 0) continue
    const idx = domainIndex.get(row.date)
    if (idx === undefined) continue
    const key = top.includes(row.dimValue) ? safeKey(row.dimValue) : 'other'
    const start = spanStart.get(key)
    if (start === undefined || idx - 1 < start) spanStart.set(key, Math.max(0, idx - 1))
    const end = spanEnd.get(key)
    if (end === undefined || idx + 1 > end) spanEnd.set(key, Math.min(domain.length - 1, idx + 1))
  }

  const days = new Map<string, Record<string, string | number | null>>(
    domain.map((date, i) => [
      date,
      {
        date,
        ...Object.fromEntries(
          series.map(({ key }) => {
            const start = spanStart.get(key)
            return [key, start !== undefined && i >= start && i <= spanEnd.get(key)! ? 0 : null]
          }),
        ),
      },
    ]),
  )
  for (const row of rows) {
    if (row.dau <= 0) continue
    const day = days.get(row.date)
    if (!day) continue
    const key = top.includes(row.dimValue) ? safeKey(row.dimValue) : 'other'
    day[key] = ((day[key] as number) ?? 0) + row.dau
  }
  return { data: [...days.values()], series }
}

export const shortDate = (value: string) => value.slice(5)

// Recharts needs the YAxis width as a number before layout — it cannot size
// the axis to its tick content, which is why the breakdown cards used to
// pin the label column to 104px and ellipsize at 15 characters ("English
// (Unite…"). Measure the strings that will actually render instead, with
// the font the ticks use (text-xs on the app's default sans stack), and
// size the axis to the widest. The char cap keeps a pathological label
// from eating the whole chart; anything under it now displays in full.
const TICK_FONT = '12px -apple-system, system-ui, "Segoe UI", Roboto, sans-serif'
const truncateTick = (value: string) => (value.length > 24 ? `${value.slice(0, 23)}…` : value)
let tickCanvas: CanvasRenderingContext2D | null = null
function yAxisWidth(labels: string[]): number {
  tickCanvas ??= document.createElement('canvas').getContext('2d')
  if (!tickCanvas) return 104
  tickCanvas.font = TICK_FONT
  const widest = labels.reduce((max, label) => Math.max(max, tickCanvas!.measureText(label).width), 0)
  // Two corrections, both required to keep the longest label on one line:
  // canvas measurement runs a few percent narrow of the real SVG text at
  // this size (hence the multiplier), and recharts spends ~25px of the
  // axis width on tick offset/margin before the text gets any of it
  // (hence the constant). Overshooting costs nothing — labels are
  // right-aligned, so slack disappears into the left edge.
  return Math.ceil(widest * 1.05) + 30
}

// Human labels via Intl.DisplayNames — the codes themselves stay raw in
// the rollup ('us', 'en-us'); presentation is the only place names live.
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' })
const languageNames = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' })
export function countryLabel(code: string): string {
  if (code === 'unknown') return 'Unknown'
  try {
    return regionNames.of(code.toUpperCase()) ?? code.toUpperCase()
  } catch {
    return code.toUpperCase()
  }
}
export function languageLabel(code: string): string {
  if (code === 'unknown') return 'Unknown'
  try {
    return languageNames.of(code) ?? code
  } catch {
    return code
  }
}
const OS_LABELS: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  android: 'Android',
  chromeos: 'ChromeOS',
  ios: 'iOS',
  unknown: 'Unknown',
}
export const osLabel = (value: string) => OS_LABELS[value] ?? value

/** Numeric-aware compare, same semantics as @extport/shared's compareVersions (1.10 > 1.9). */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function AnalyticsSection({ extension }: { extension: Extension }) {
  const { data: overview } = useQuery(analyticsOverviewQuery(extension.id))
  const { data: totalSeries, isPending } = useQuery(analyticsSeriesQuery(extension.id, 'total'))
  const { data: versionData } = useQuery(analyticsSeriesQuery(extension.id, 'version'))

  const totalRows = totalSeries?.rows ?? []
  const domain = totalSeries ? lastNDays(30, totalSeries.through) : []
  const daily = byDate(totalRows, domain)
  const activity = activitySeries(totalRows, domain)
  const versions = versionSeries(versionData?.rows ?? [], domain)

  // While the series loads, the zero-filled domain would render as a
  // convincing flat month of zeros — skeleton instead of a false signal.
  if (isPending) return <Skeleton className="h-48 w-full" />

  if (totalRows.length === 0) {
    return (
      <EmptyBox title="No analytics yet">
        Counting starts once a release enables analytics via{' '}
        <a
          href="https://extport.dev/docs/analytics/"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-4 hover:text-foreground"
        >
          <code>@extport/wxt</code>
        </a>{' '}
        (or{' '}
        <a
          href="https://extport.dev/docs/sdk/analytics/"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-4 hover:text-foreground"
        >
          <code>@extport/sdk/analytics</code>
        </a>{' '}
        /{' '}
        <a
          href="https://wxt.dev/analytics.html#extport"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-4 hover:text-foreground"
        >
          <code>@wxt-dev/analytics</code>
        </a>
        ) — one anonymous ping per install per day, nothing else. Charts appear after the first nightly rollup.
      </EmptyBox>
    )
  }

  return (
    <div className="space-y-8">
      <div className="grid gap-4 *:min-w-0 sm:grid-cols-3">
        <StatCard
          label="Weekly active users"
          hint="rolling 7 days, same as the chart"
          value={overview ? String(overview.weeklyActives) : '—'}
        />
        <StatCard label="All-time installs" value={overview ? String(overview.allTimeInstalls) : '—'} />
        <StatCard
          label="Latest version adoption"
          hint="share of weekly actives on it"
          value={
            overview && overview.versions.length > 0
              ? (() => {
                  const latest = overview.versions.reduce((a, b) => (compareVersions(b.version, a.version) > 0 ? b : a))
                  const pct =
                    overview.weeklyActives > 0 ? Math.round((latest.weeklyUsers / overview.weeklyActives) * 100) : 0
                  return `${latest.version} (${pct}%)`
                })()
              : '—'
          }
        />
      </div>

      <Section
        title="Active users"
        description={
          <>
            Weekly actives (rolling 7 days, same as the CWS console), one line per store — the view no single console
            can draw. Days are UTC.
          </>
        }
      >
        <div className={sectionBodyClass}>
          <ChartContainer
            config={
              Object.fromEntries(
                activity.browsers.map((b) => [b, { label: b, color: BROWSER_COLORS[b] }]),
              ) satisfies ChartConfig
            }
            className="h-64 w-full"
          >
            <LineChart data={activity.data} margin={{ left: 4, right: 4 }}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tickFormatter={shortDate} minTickGap={32} />
              <YAxis tickLine={false} axisLine={false} width={40} allowDecimals={false} />
              <ChartTooltip content={<ChartTooltipContent />} />
              <ChartLegend content={<ChartLegendContent />} />
              {activity.browsers.map((browser) => (
                <Line
                  key={browser}
                  dataKey={browser}
                  stroke={`var(--color-${browser})`}
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ChartContainer>
        </div>
      </Section>

      <div className="grid gap-8 *:min-w-0 lg:grid-cols-3">
        <BreakdownCard title="Weekly users by country" shares={overview?.country ?? []} format={countryLabel} />
        <BreakdownCard title="Weekly users by language" shares={overview?.language ?? []} format={languageLabel} />
        <BreakdownCard title="Weekly users by OS" shares={overview?.os ?? []} format={osLabel} />
      </div>

      <Section
        title="Installs"
        description="Same-day exact: one bar per day for installs first seen that day, all stores combined. Days are UTC."
      >
        <div className={sectionBodyClass}>
          <ChartContainer
            config={
              {
                installs: { label: 'Installs', color: 'var(--chart-2)' },
              } satisfies ChartConfig
            }
            className="h-56 w-full"
          >
            <BarChart data={daily} margin={{ left: 4, right: 4 }}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tickFormatter={shortDate} minTickGap={32} />
              <YAxis tickLine={false} axisLine={false} width={40} allowDecimals={false} />
              <ChartTooltip content={<ChartTooltipContent />} />
              <Bar
                dataKey="installs"
                fill="var(--color-installs)"
                radius={2}
                maxBarSize={40}
                isAnimationActive={false}
              />
            </BarChart>
          </ChartContainer>
        </div>
      </Section>

      <Section
        title="Version saturation"
        description={
          <>
            Daily actives by version — new releases eat the stack from below. The flip gate for anything riding an
            update is the top layer's share.
          </>
        }
      >
        <div className={sectionBodyClass}>
          <ChartContainer
            config={Object.fromEntries(
              versions.series.map(({ key, label }, i) => [key, { label, color: `var(--chart-${(i % 5) + 1})` }]),
            )}
            className="h-64 w-full"
          >
            <AreaChart data={versions.data} margin={{ left: 4, right: 4 }}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tickFormatter={shortDate} minTickGap={32} />
              <YAxis tickLine={false} axisLine={false} width={40} allowDecimals={false} />
              <ChartTooltip content={<ChartTooltipContent />} />
              <ChartLegend content={<ChartLegendContent className="flex-wrap gap-x-4 gap-y-1.5" />} />
              {versions.series.map(({ key }) => (
                <Area
                  key={key}
                  dataKey={key}
                  stackId="versions"
                  stroke={`var(--color-${key})`}
                  fill={`var(--color-${key})`}
                  fillOpacity={0.35}
                  type="monotone"
                  isAnimationActive={false}
                />
              ))}
            </AreaChart>
          </ChartContainer>
        </div>
      </Section>
    </div>
  )
}

function BreakdownCard({
  title,
  shares,
  format,
}: {
  title: string
  shares: DimensionShare[]
  format: (value: string) => string
}) {
  const data = shares.map((s) => ({
    name: s.value === null ? 'Other' : format(s.value),
    wau: s.wau,
    share: `${Math.round(s.share * 100)}%`,
  }))
  const axisWidth = yAxisWidth(data.map((d) => truncateTick(d.name)))
  return (
    <Section title={title} description="Rolling 7 days, latest rolled-up day">
      <div className={sectionBodyClass}>
        {data.length === 0 ? (
          <p className="text-sm text-muted-foreground">No data yet.</p>
        ) : (
          <ChartContainer
            config={{ wau: { label: 'Weekly users', color: 'var(--chart-1)' } } satisfies ChartConfig}
            className="h-52 w-full"
          >
            <BarChart data={data} layout="vertical" margin={{ left: 0, right: 32 }}>
              <XAxis type="number" hide />
              {/* tick width disables recharts' own line-wrapping: its hidden
                  measurement span doesn't see the container's text-xs (12px
                  arrives via CSS class, not props), so it measured labels at
                  the 16px default and wrapped ones that actually fit. The
                  axis column is already sized to the text by yAxisWidth
                  above — wrapping has no job here, so give the tick a width
                  its 16px math can never exceed with the 24-char cap. */}
              <YAxis
                dataKey="name"
                type="category"
                tickLine={false}
                axisLine={false}
                tick={{ width: 300 }}
                width={axisWidth}
                tickFormatter={truncateTick}
              />
              <ChartTooltip content={<ChartTooltipContent />} cursor={false} />
              <Bar dataKey="wau" fill="var(--color-wau)" radius={4} maxBarSize={20} isAnimationActive={false}>
                <LabelList dataKey="share" position="right" className="fill-foreground text-xs" />
              </Bar>
            </BarChart>
          </ChartContainer>
        )}
      </div>
    </Section>
  )
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return <StatTile label={label} value={value} hint={hint} />
}
