import { newId } from '@extport/shared'
import { and, desc, eq, gte, inArray, ne, or, sql } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { describeRoute, validator } from 'hono-openapi'
import * as v from 'valibot'
import { activations, extensions, licenseEvents, licenses, plans } from '../db'
import { uniqueLicenseKey } from '../lib/license-key'
import { badRequest } from '../lib/validation'
import { requireActiveTenant, requireAuth, type AppEnv } from '../middleware/auth'

// Tenant-facing license management. Slice A covers manual issuance (the
// dogfood path); Stripe-webhook issuance lands in slice B with
// source: 'stripe_webhook' through this same table. See docs/licensing.md.
const route = new Hono<AppEnv>()

route.use('*', requireAuth, requireActiveTenant)

const PAGE_SIZE = 20

route.get(
  '/',
  describeRoute({
    tags: ['Licensing'],
    summary: 'List licenses',
    description:
      "Newest first, 20 per page, each row carrying its plan tier and extension for cross-product views. Filter with ?plan=, ?extension=, or ?search= (case-insensitive substring of an activation code or buyer email); pass the previous response's nextCursor as ?cursor= to fetch the next page.",
    responses: { 200: { description: 'OK' } },
  }),
  async (c) => {
    const db = c.get('db')
    const tenant = c.get('tenant')
    const planId = c.req.query('plan')
    const extensionId = c.req.query('extension')
    const cursor = c.req.query('cursor')
    const search = c.req.query('search')?.trim()

    const filters = [eq(licenses.tenantId, tenant.id)]
    if (planId) filters.push(eq(licenses.planId, planId))
    if (extensionId) filters.push(eq(plans.extensionId, extensionId))
    // Substring match over codes and buyer emails — support starts from a
    // fragment ("the gmail buyer", half a pasted code). SQLite's LIKE is
    // case-insensitive for ASCII on its own, and the tenant filter already
    // bounds the scan to this tenant's rows.
    if (search) {
      const pattern = `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
      filters.push(
        or(
          sql`${licenses.key} like ${pattern} escape '\\'`,
          sql`${licenses.buyerEmail} like ${pattern} escape '\\'`,
          sql`coalesce(${licenses.externalUserId}, '') like ${pattern} escape '\\'`,
        )!,
      )
    }
    // Keyset cursor "createdAt~id": strictly older rows, with the random id
    // as a stable tiebreak for rows created in the same millisecond. Row-value
    // comparison lets SQLite seek directly in `(tenant_id, created_at, id)`.
    if (cursor) {
      const sep = cursor.lastIndexOf('~')
      if (sep === -1) return c.json({ error: 'cursor must be "createdAt~id"' }, 400)
      const createdAt = cursor.slice(0, sep)
      const id = cursor.slice(sep + 1)
      filters.push(sql`(${licenses.createdAt}, ${licenses.id}) < (${createdAt}, ${id})`)
    }

    const rows = await db
      .select({ license: licenses, tier: plans.tier, extensionId: plans.extensionId, extensionName: extensions.name })
      .from(licenses)
      .innerJoin(plans, eq(plans.id, licenses.planId))
      .innerJoin(extensions, eq(extensions.id, plans.extensionId))
      .where(and(...filters))
      .orderBy(desc(licenses.createdAt), desc(licenses.id))
      .limit(PAGE_SIZE + 1)

    const basePage = rows
      .slice(0, PAGE_SIZE)
      .map((r) => ({ ...r.license, tier: r.tier, extensionId: r.extensionId, extensionName: r.extensionName }))

    // Only query license_events when the current page actually contains locked
    // licenses — keeps the common all-active listing at zero extra D1 reads.
    const lockedIds = basePage.filter((l) => l.status === 'locked').map((l) => l.id)
    const latestRevokedByLicense = new Map<string, { reason: string | null; at: string }>()
    if (lockedIds.length > 0) {
      const revokedRows = await db
        .select({
          licenseId: licenseEvents.licenseId,
          payload: licenseEvents.payload,
          createdAt: licenseEvents.createdAt,
        })
        .from(licenseEvents)
        .where(and(inArray(licenseEvents.licenseId, lockedIds), eq(licenseEvents.type, 'revoked')))
        .orderBy(desc(licenseEvents.createdAt), desc(licenseEvents.id))
      for (const ev of revokedRows) {
        if (latestRevokedByLicense.has(ev.licenseId)) continue
        const rawReason = typeof ev.payload['reason'] === 'string' ? ev.payload['reason'].trim() : ''
        latestRevokedByLicense.set(ev.licenseId, { reason: rawReason || null, at: ev.createdAt })
      }
    }

    const page = basePage.map((license) => {
      const revoked = license.status === 'locked' ? latestRevokedByLicense.get(license.id) : undefined
      return {
        ...license,
        revokedReason: revoked?.reason ?? null,
        revokedAt: revoked?.at ?? null,
      }
    })
    const last = page[page.length - 1]
    const nextCursor = rows.length > PAGE_SIZE ? `${last!.createdAt}~${last!.id}` : null
    return c.json({ licenses: page, nextCursor })
  },
)

const OVERVIEW_DAYS = 30

route.get(
  '/overview',
  describeRoute({
    tags: ['Licensing'],
    summary: 'Purchase trend — last 30 days vs the 30 before',
    description:
      'Daily revenue and licenses-sold buckets for the trailing 30 days (today included, partial), index-aligned with the previous 30-day period for the dashed comparison line. Manual issuances are excluded — this charts purchases. Revenue is gross by sale date (a later refund does not remove the sale from its day, matching how the license list shows amounts) and covers the dominant currency only; counts span all currencies. Pass ?tz= as minutes east of UTC to bucket days in the viewer’s timezone; the default is UTC.',
    responses: { 200: { description: 'OK' } },
  }),
  async (c) => {
    const db = c.get('db')
    const tenant = c.get('tenant')
    // Days follow the viewer's clock (?tz=, sent by the dashboard) so the
    // chart, the license table's local dates, and Stripe's own local-time
    // dashboard all agree on which day a sale happened. Analytics stays
    // UTC — its days are per-install dedup buckets, not calendar days —
    // so the offset deliberately stops at the money surfaces.
    const tz = Math.max(-720, Math.min(840, Math.trunc(Number(c.req.query('tz')) || 0)))
    const dayIso = (back: number) =>
      new Date(Date.now() + tz * 60_000 - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    // One padding day: east of UTC, the window's first local day starts on
    // the previous UTC date. Surplus rows never match a charted day.
    const windowStart = dayIso(2 * OVERVIEW_DAYS)
    const localDay = sql<string>`substr(datetime(${licenses.createdAt}, ${`${tz} minutes`}), 1, 10)`

    // Imported rows keep their original license-kit timestamps — datetime()
    // parses their SQLite format and our ISO strings alike, so the
    // comparison line has real history from day one.
    const rows = await db
      .select({
        day: localDay,
        currency: licenses.currency,
        revenue: sql<number>`coalesce(sum(${licenses.amountTotal}), 0)`,
        count: sql<number>`count(*)`,
      })
      .from(licenses)
      .where(and(eq(licenses.tenantId, tenant.id), ne(licenses.source, 'manual'), gte(licenses.createdAt, windowStart)))
      .groupBy(localDay, licenses.currency)

    // One currency per chart — mixed-currency sums are meaningless and FX
    // conversion is out of scope. The dominant currency (by revenue in the
    // window) is charted; counts still include every sale.
    const revenueByCurrency = new Map<string, number>()
    for (const row of rows) {
      if (row.currency) revenueByCurrency.set(row.currency, (revenueByCurrency.get(row.currency) ?? 0) + row.revenue)
    }
    const currency = [...revenueByCurrency.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'usd'

    const bucket = (day: string) => {
      let revenue = 0
      let count = 0
      for (const row of rows) {
        if (row.day !== day) continue
        count += row.count
        if (row.currency === currency) revenue += row.revenue
      }
      return { revenue, count }
    }

    const days = Array.from({ length: OVERVIEW_DAYS }, (_, i) => {
      const date = dayIso(OVERVIEW_DAYS - 1 - i)
      const prevDate = dayIso(2 * OVERVIEW_DAYS - 1 - i)
      const current = bucket(date)
      const previous = bucket(prevDate)
      return {
        date,
        revenue: current.revenue,
        count: current.count,
        prevDate,
        prevRevenue: previous.revenue,
        prevCount: previous.count,
      }
    })
    const totals = days.reduce(
      (acc, d) => ({
        revenue: acc.revenue + d.revenue,
        count: acc.count + d.count,
        prevRevenue: acc.prevRevenue + d.prevRevenue,
        prevCount: acc.prevCount + d.prevCount,
      }),
      { revenue: 0, count: 0, prevRevenue: 0, prevCount: 0 },
    )

    return c.json({ currency, days, totals })
  },
)

const issueLicenseBodySchema = v.object({
  planId: v.pipe(v.string('planId is required'), v.trim(), v.minLength(1, 'planId is required')),
  buyerEmail: v.pipe(v.string('buyerEmail is required'), v.trim(), v.email('buyerEmail must be a valid email')),
  externalUserId: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(255))),
})

route.post(
  '/',
  describeRoute({
    tags: ['Licensing'],
    summary: 'Issue a license',
    description:
      'Manually issues an activation code for a plan. The response is the only place the key is shown in full.',
    responses: { 201: { description: 'Issued' }, 404: { description: 'Plan not found' } },
  }),
  validator('json', issueLicenseBodySchema, badRequest),
  async (c) => {
    const db = c.get('db')
    const tenant = c.get('tenant')
    const body = c.req.valid('json')

    const [plan] = await db
      .select()
      .from(plans)
      .where(and(eq(plans.tenantId, tenant.id), eq(plans.id, body.planId)))
    if (!plan) return c.json({ error: 'plan not found' }, 404)

    const key = await uniqueLicenseKey(db)

    const id = newId('license')
    const externalUserId = body.externalUserId || null
    await db.insert(licenses).values({
      id,
      tenantId: tenant.id,
      planId: plan.id,
      key,
      buyerEmail: body.buyerEmail,
      externalUserId,
      entitlementType: plan.entitlementType,
      subscriptionStatus: plan.entitlementType === 'recurring' ? 'active' : null,
      // Snapshot: later plan edits must not retroactively change
      // already-issued licenses.
      maxActivations: plan.maxActivations,
      source: 'manual',
    })
    await db.insert(licenseEvents).values({
      id: newId('licenseEvent'),
      tenantId: tenant.id,
      licenseId: id,
      type: 'issued',
      payload: { source: 'manual', planId: plan.id, ...(externalUserId ? { externalUserId } : {}) },
    })

    const [created] = await db.select().from(licenses).where(eq(licenses.id, id))
    return c.json({ license: created }, 201)
  },
)

route.get(
  '/:id',
  describeRoute({
    summary: 'Get a license with its activations and events',
    responses: { 200: { description: 'OK' }, 404: { description: 'Not found' } },
    tags: ['Licensing'],
  }),
  async (c) => {
    const db = c.get('db')
    const tenant = c.get('tenant')
    const [license] = await db
      .select()
      .from(licenses)
      .where(and(eq(licenses.tenantId, tenant.id), eq(licenses.id, c.req.param('id'))))
    if (!license) return c.json({ error: 'not found' }, 404)
    const [plan] = await db.select().from(plans).where(eq(plans.id, license.planId))
    const deviceRows = await db
      .select()
      .from(activations)
      .where(eq(activations.licenseId, license.id))
      .orderBy(activations.activatedAt)
    const eventRows = await db
      .select()
      .from(licenseEvents)
      .where(eq(licenseEvents.licenseId, license.id))
      .orderBy(desc(licenseEvents.createdAt), desc(licenseEvents.id))
    return c.json({ license, plan: plan ?? null, activations: deviceRows, events: eventRows })
  },
)

const revokeBodySchema = v.object({
  reason: v.optional(
    v.pipe(v.string('reason must be a string'), v.trim(), v.maxLength(500, 'reason must be at most 500 characters')),
  ),
})

// Accept either an empty body or a JSON object `{ reason?: string }` so simple
// `POST /licenses/:id/revoke` calls from curl/scripts don't fail on empty body.
async function parseOptionalRevokeBody(
  c: Context<AppEnv>,
): Promise<{ ok: true; reason?: string } | { ok: false; error: string }> {
  const raw = await c.req.text()
  if (!raw.trim()) return { ok: true }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'Malformed JSON in request body' }
  }
  const result = v.safeParse(revokeBodySchema, parsed)
  if (!result.success) {
    return { ok: false, error: result.issues[0]?.message ?? 'invalid request' }
  }
  const reason = result.output.reason || undefined
  return { ok: true, reason }
}

// Permanently locks a license (status -> 'locked') without issuing a Stripe
// refund — used for wrong-product exchanges, manual issuance cleanup, or key
// leaks. Device activation rows are preserved for auditability;
// isLicenseEntitled rejects locked licenses on every check/activate.
route.post(
  '/:id/revoke',
  describeRoute({
    tags: ['Licensing'],
    summary: 'Revoke (permanently lock) a license',
    description:
      'Permanently sets a license status to `locked` and records a `revoked` audit event without touching Stripe. Idempotent when already `locked`; returns 409 for `refunded` licenses.',
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              reason: {
                type: 'string',
                maxLength: 500,
                description: 'Optional internal note recorded in license_events (not shown to buyers).',
              },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'Revoked (idempotent if already locked)' },
      400: { description: 'Invalid request body' },
      404: { description: 'License not found' },
      409: { description: 'License is already refunded' },
    },
  }),
  async (c) => {
    const parsed = await parseOptionalRevokeBody(c)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)

    const db = c.get('db')
    const tenant = c.get('tenant')
    const id = c.req.param('id')
    const [license] = await db
      .select()
      .from(licenses)
      .where(and(eq(licenses.tenantId, tenant.id), eq(licenses.id, id)))
    if (!license) return c.json({ error: 'not found' }, 404)
    if (license.status === 'refunded') return c.json({ error: 'license is already refunded' }, 409)
    if (license.status === 'locked') return c.json({ license })

    // Conditional update guards against concurrent revoke/refund races so we
    // never emit duplicate events or overwrite a concurrent refund.
    const [updated] = await db
      .update(licenses)
      .set({ status: 'locked' })
      .where(and(eq(licenses.id, license.id), eq(licenses.status, 'active')))
      .returning()
    if (!updated) {
      const [current] = await db.select().from(licenses).where(eq(licenses.id, license.id))
      if (!current) return c.json({ error: 'not found' }, 404)
      if (current.status === 'refunded') return c.json({ error: 'license is already refunded' }, 409)
      return c.json({ license: current })
    }

    await db.insert(licenseEvents).values({
      id: newId('licenseEvent'),
      tenantId: tenant.id,
      licenseId: license.id,
      type: 'revoked',
      payload: { by: 'tenant', ...(parsed.reason ? { reason: parsed.reason } : {}) },
    })
    return c.json({ license: updated })
  },
)

const releaseBodySchema = v.object({
  fingerprint: v.pipe(v.string('fingerprint is required'), v.trim(), v.minLength(1, 'fingerprint is required')),
})

// The manual escape hatch the buyer portal deliberately lacks — buyers
// reach it through the tenant. Emits the 'reset' event.
route.post(
  '/:id/release',
  describeRoute({
    tags: ['Licensing'],
    summary: "Release one of a license's seats",
    responses: { 200: { description: 'Released (idempotent)' }, 404: { description: 'License or device not found' } },
  }),
  validator('json', releaseBodySchema, badRequest),
  async (c) => {
    const db = c.get('db')
    const tenant = c.get('tenant')
    const { fingerprint } = c.req.valid('json')
    const [license] = await db
      .select()
      .from(licenses)
      .where(and(eq(licenses.tenantId, tenant.id), eq(licenses.id, c.req.param('id'))))
    if (!license) return c.json({ error: 'not found' }, 404)

    const [activation] = await db
      .select()
      .from(activations)
      .where(and(eq(activations.licenseId, license.id), eq(activations.deviceFingerprint, fingerprint)))
    if (!activation) return c.json({ error: 'device not found' }, 404)
    if (activation.releasedAt) return c.json({ ok: true })

    await db.update(activations).set({ releasedAt: new Date().toISOString() }).where(eq(activations.id, activation.id))
    await db.insert(licenseEvents).values({
      id: newId('licenseEvent'),
      tenantId: tenant.id,
      licenseId: license.id,
      type: 'reset',
      payload: { fingerprint, by: 'tenant' },
    })
    return c.json({ ok: true })
  },
)

export default route
