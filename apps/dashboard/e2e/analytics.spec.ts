import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Page } from '@playwright/test'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(__dirname, '../../api')
const E2E_PERSIST_DIR = path.join(API_DIR, '.wrangler-e2e')

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function addDays(day: string, delta: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86_400_000))
}

function sqlLiteral(value: string | number): string {
  return typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`
}

function execD1(sql: string): void {
  execFileSync(
    'pnpm',
    ['exec', 'wrangler', 'd1', 'execute', 'extport', '--local', '--persist-to', E2E_PERSIST_DIR, '--command', sql],
    { cwd: API_DIR, stdio: 'pipe' },
  )
}

async function loginAsFreshTenant(page: Page, subject: string): Promise<{ tenantId: string }> {
  await page.goto(`/api/auth/dev-login?subject=${encodeURIComponent(subject)}`)
  await expect(page.getByRole('heading', { name: 'Extensions', level: 1 })).toBeVisible()
  const meRes = await page.request.get('/api/v1/me')
  expect(meRes.status()).toBe(200)
  const me = (await meRes.json()) as { tenant: { id: string } }
  return { tenantId: me.tenant.id }
}

async function createExtension(page: Page, name: string): Promise<string> {
  const res = await page.request.post('/api/v1/extensions', { data: { name } })
  expect(res.status(), await res.text()).toBe(201)
  const body = (await res.json()) as { extension: { id: string } }
  return body.extension.id
}

test.describe('Analytics dashboard E2E', () => {
  let pageErrors: Error[] = []
  let consoleErrors: string[] = []

  test.beforeEach(({ page }) => {
    pageErrors = []
    consoleErrors = []
    page.on('pageerror', (err) => pageErrors.push(err))
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
  })

  test.afterEach(() => {
    expect(pageErrors, `Uncaught page errors: ${pageErrors.map((e) => e.message).join('; ')}`).toEqual([])
    expect(consoleErrors, `Console errors: ${consoleErrors.join('; ')}`).toEqual([])
  })

  test('aligns overview cards, version saturation chart, legend, and fleet view to the rollup watermark', async ({
    page,
  }) => {
    const { tenantId } = await loginAsFreshTenant(page, `e2e-analytics-${Date.now()}`)
    const extensionId = await createExtension(page, 'Watermark Chart Ext')
    const futureOnlyExtId = await createExtension(page, 'Post-Watermark Ext')

    // Ask the running API for its exact current `through` watermark so this
    // test is deterministic at every minute of the day (including 00:00–00:30 UTC).
    const probeRes = await page.request.get(`/api/v1/analytics/series?extension=${extensionId}&dim=total&days=30`)
    expect(probeRes.status()).toBe(200)
    const { through } = (await probeRes.json()) as { through: string }

    const leftEdge = addDays(through, -29) // 1st day of the 30-day chart window
    const prevDay = addDays(through, -1)
    const futureDay = addDays(through, 1) // simulates a rollup row written past `through`

    const nowIso = new Date().toISOString()
    const deployValues = ['0.0.86', '0.0.87', '0.0.88', '0.0.89']
      .map(
        (ver, i) =>
          `(${sqlLiteral(`dv_e2e_${Date.now()}_${i}`)}, ${sqlLiteral(tenantId)}, ${sqlLiteral(extensionId)}, 'chrome', ${sqlLiteral(ver)}, 'online', ${sqlLiteral(nowIso)}, ${sqlLiteral(nowIso)})`,
      )
      .join(', ')

    const dailyRows: Array<[string, string, string, string, string, string, number, number, number]> = [
      // Left edge of the 30-day window (must be returned so there is no left cliff)
      [tenantId, extensionId, leftEdge, 'chrome', 'total', '', 100, 180, 5],
      [tenantId, extensionId, leftEdge, 'chrome', 'version', '0.0.86', 100, 180, 0],
      // Previous day
      [tenantId, extensionId, prevDay, 'chrome', 'total', '', 110, 190, 8],
      [tenantId, extensionId, prevDay, 'chrome', 'version', '0.0.87', 110, 190, 0],
      // Latest rolled-up day (`through`): total WAU = 250, installs so far = 5+8+10+2 = 25
      [tenantId, extensionId, through, 'chrome', 'total', '', 120, 200, 10],
      [tenantId, extensionId, through, 'edge', 'total', '', 30, 50, 2],
      [tenantId, extensionId, through, 'chrome', 'version', '0.0.87', 100, 200, 0],
      [tenantId, extensionId, through, 'edge', 'version', '0.0.87', 25, 45, 0],
      // 0.0.88 has 30/250 = 12% WAU adoption on `through`
      [tenantId, extensionId, through, 'chrome', 'version', '0.0.88', 20, 25, 0],
      [tenantId, extensionId, through, 'edge', 'version', '0.0.88', 5, 5, 0],
      [tenantId, extensionId, through, 'chrome', 'country', 'us', 80, 150, 0],
      [tenantId, extensionId, through, 'chrome', 'country', 'gb', 40, 100, 0],
      [tenantId, extensionId, through, 'chrome', 'language', 'en-us', 90, 160, 0],
      [tenantId, extensionId, through, 'chrome', 'language', 'en-gb', 50, 90, 0],
      [tenantId, extensionId, through, 'chrome', 'os', 'macos', 70, 140, 0],
      [tenantId, extensionId, through, 'chrome', 'os', 'windows', 60, 110, 0],
      // Row past `through` (simulates the 00:15–00:30 UTC race): 0.0.89 appears
      // and 0.0.88 jumps, plus a second extension reports for the first time.
      // NONE of this may leak into overview, series, or fleet views.
      [tenantId, extensionId, futureDay, 'chrome', 'total', '', 200, 400, 60],
      [tenantId, extensionId, futureDay, 'chrome', 'version', '0.0.88', 150, 220, 0],
      [tenantId, extensionId, futureDay, 'chrome', 'version', '0.0.89', 50, 180, 0],
      [tenantId, futureOnlyExtId, futureDay, 'chrome', 'total', '', 42, 42, 42],
    ]

    const dailyValues = dailyRows.map((r) => `(${r.map((col) => sqlLiteral(col)).join(', ')})`).join(', ')

    execD1(
      `INSERT INTO deployment_versions (id, tenant_id, extension_id, store, version, status, created_at, updated_at) VALUES ${deployValues}; ` +
        `INSERT INTO analytics_daily (tenant_id, extension_id, date, browser, dim, dim_value, dau, wau, installs) VALUES ${dailyValues};`,
    )

    // Capture the exact API payloads the browser receives when rendering the page.
    const responses: Record<string, unknown> = {}
    page.on('response', async (res) => {
      const url = res.url()
      if (url.includes('/api/v1/analytics/overview?')) responses.overview = await res.json()
      if (url.includes('/api/v1/analytics/series?') && url.includes('dim=total')) responses.total = await res.json()
      if (url.includes('/api/v1/analytics/series?') && url.includes('dim=version')) responses.version = await res.json()
    })

    await page.goto(`/extensions/${extensionId}/analytics`)
    await expect(page.getByRole('heading', { name: 'Watermark Chart Ext', level: 1 })).toBeVisible()

    // 1. Top stat cards match `through` (NOT `futureDay`)
    await expect(page.getByText('Latest version adoption')).toBeVisible()
    await expect(page.getByText('0.0.88 (12%)')).toBeVisible()
    await expect(page.getByText('0.0.89')).toHaveCount(0)

    const statGrid = page.locator('div.grid').first()
    await expect(statGrid).toContainText('250') // Weekly active users on `through`
    await expect(statGrid).toContainText('25') // All-time installs through `through` (not 85)

    // 1.5. Breakdown cards render labels, counts, percentages, and share-proportional bars
    // whose tracks stay strictly aligned across country / language / OS regardless of label length.
    const countrySection = page.locator('section', {
      has: page.getByRole('heading', { name: 'Weekly users by country' }),
    })
    const languageSection = page.locator('section', {
      has: page.getByRole('heading', { name: 'Weekly users by language' }),
    })
    const osSection = page.locator('section', { has: page.getByRole('heading', { name: 'Weekly users by OS' }) })
    await expect(countrySection).toContainText('United States')
    await expect(countrySection).toContainText('60%')
    await expect(languageSection).toContainText('English (United Kingdom)')
    await expect(osSection).toContainText('macOS')

    const desktopBoxes = await Promise.all([
      countrySection.locator('[data-slot="breakdown-track"]').first().boundingBox(),
      languageSection.locator('[data-slot="breakdown-track"]').first().boundingBox(),
      osSection.locator('[data-slot="breakdown-track"]').first().boundingBox(),
    ])
    for (const box of desktopBoxes) expect(box).toBeTruthy()
    expect(Math.abs(desktopBoxes[0]!.width - desktopBoxes[1]!.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(desktopBoxes[0]!.width - desktopBoxes[2]!.width)).toBeLessThanOrEqual(2)

    // Narrow mobile viewport: stacked breakdown tracks share identical left and right edges.
    const originalViewport = page.viewportSize()
    await page.setViewportSize({ width: 390, height: 844 })
    const mobileBoxes = await Promise.all([
      countrySection.locator('[data-slot="breakdown-track"]').first().boundingBox(),
      languageSection.locator('[data-slot="breakdown-track"]').first().boundingBox(),
      osSection.locator('[data-slot="breakdown-track"]').first().boundingBox(),
    ])
    for (const box of mobileBoxes) expect(box).toBeTruthy()
    expect(Math.abs(mobileBoxes[0]!.x - mobileBoxes[1]!.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(mobileBoxes[0]!.x - mobileBoxes[2]!.x)).toBeLessThanOrEqual(1)
    expect(Math.abs(mobileBoxes[0]!.width - mobileBoxes[1]!.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(mobileBoxes[0]!.width - mobileBoxes[2]!.width)).toBeLessThanOrEqual(1)
    if (originalViewport) await page.setViewportSize(originalViewport)

    // 2. Version saturation chart renders areas, legend, and stops at `through`
    const versionSection = page.locator('section', { has: page.getByRole('heading', { name: 'Version saturation' }) })
    await expect(versionSection).toBeVisible()

    // Legend displays real version labels (0.0.86, 0.0.87, 0.0.88) and excludes 0.0.89
    const legend = versionSection.locator('.recharts-legend-wrapper')
    await expect(legend).toBeVisible()
    await expect(legend).toContainText('0.0.86')
    await expect(legend).toContainText('0.0.87')
    await expect(legend).toContainText('0.0.88')
    await expect(legend).not.toContainText('0.0.89')

    // Stacked area SVG paths actually rendered with geometry
    const areas = versionSection.locator('.recharts-area')
    await expect(areas).toHaveCount(3)
    const areaPaths = await versionSection
      .locator('.recharts-area path.recharts-area-area')
      .evaluateAll((els) => els.map((el) => (el.getAttribute('d') ?? '').length))
    for (const len of areaPaths) {
      expect(len).toBeGreaterThan(20)
    }

    // X-axis ends at `through` and never includes `futureDay`
    const xTicks = await versionSection.locator('.recharts-xAxis .recharts-cartesian-axis-tick text').allTextContents()
    expect(xTicks).not.toContain(futureDay.slice(5))

    // Verify the live API responses received by the browser respected both bounds
    const totalSeries = responses.total as { rows: { date: string }[]; through: string }
    const versionSeries = responses.version as { rows: { date: string; dimValue: string }[]; through: string }
    expect(totalSeries.through).toBe(through)
    expect(totalSeries.rows.some((r) => r.date === leftEdge)).toBe(true)
    expect(totalSeries.rows.some((r) => r.date === futureDay)).toBe(false)
    expect(versionSeries.rows.some((r) => r.date === futureDay)).toBe(false)
    expect(versionSeries.rows.some((r) => r.dimValue === '0.0.89')).toBe(false)

    // 3. Hovering near the right edge of Version saturation opens the tooltip with 0.0.88 & 0.0.87
    const plotGrid = versionSection.locator('.recharts-cartesian-grid').first()
    await plotGrid.scrollIntoViewIfNeeded()
    const gridBox = await plotGrid.boundingBox()
    expect(gridBox).toBeTruthy()
    await page.mouse.move(gridBox!.x + gridBox!.width - 2, gridBox!.y + gridBox!.height / 2)
    const tooltip = versionSection.locator('.recharts-tooltip-wrapper')
    await expect(tooltip).toContainText(through)
    await expect(tooltip).toContainText('0.0.88')
    await expect(tooltip).toContainText('0.0.87')

    // 4. Fleet-wide /analytics page also respects `through` and hides Post-Watermark Ext
    await page.goto('/analytics')
    await expect(page.getByRole('heading', { name: 'Analytics', level: 1 })).toBeVisible()
    const fleetStats = page.locator('div.grid').first()
    await expect(fleetStats).toContainText('250')
    await expect(fleetStats).toContainText('25')
    await expect(fleetStats).toContainText('1') // Extensions reporting = 1 (not 2)
    await expect(page.getByRole('link', { name: 'Watermark Chart Ext' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Post-Watermark Ext' })).toHaveCount(0)
  })
})
