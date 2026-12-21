import { env } from 'cloudflare:test'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { activations, licenseEvents, licenses, plans, type License, type Plan } from '../src/db'
import { connectStripeAccount, createApiKey, createExtension, request, seedTenantWithUser } from './helpers'

const KEY_RE = /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/

function activate(body: Record<string, unknown>): Promise<Response> {
  return request('/api/v1/licensing/activate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function check(body: Record<string, unknown>): Promise<Response> {
  return request('/api/v1/licensing/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

interface WireResult {
  success: boolean
  message?: string
  data?: { tier?: string | null; expiresAt?: string | null; isActive?: boolean }
  error?: string
}

async function setupLicensedProduct(opts: { maxActivations?: number; licensingEnabled?: boolean } = {}) {
  const seeded = await seedTenantWithUser()
  const { db, tenantId, sessionCookie } = seeded
  await connectStripeAccount(db, tenantId)
  const extension = await createExtension(sessionCookie)
  if (opts.licensingEnabled !== false) {
    const patch = await request(`/api/v1/extensions/${extension.id}`, {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ licensingEnabled: true }),
    })
    expect(patch.status).toBe(200)
  }
  const productRes = await request('/api/v1/plans', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      extensionId: extension.id,
      tier: 'pro',
      amount: 1999,
      stripePriceId: 'price_test_pro',
      ...(opts.maxActivations !== undefined ? { maxActivations: opts.maxActivations } : {}),
    }),
  })
  expect(productRes.status).toBe(201)
  const { plan } = (await productRes.json()) as { plan: Plan }
  const licenseRes = await request('/api/v1/licenses', {
    method: 'POST',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ planId: plan.id, buyerEmail: 'buyer@example.com' }),
  })
  expect(licenseRes.status).toBe(201)
  const { license } = (await licenseRes.json()) as { license: License }
  return { ...seeded, extension, plan, license }
}

describe('plans & manual license issuance', () => {
  it('issues a well-formed key and snapshots maxActivations from the plan', async () => {
    const { db, plan, license } = await setupLicensedProduct({ maxActivations: 5 })
    expect(plan.maxActivations).toBe(5)
    expect(license.key).toMatch(KEY_RE)
    expect(license.maxActivations).toBe(5)
    expect(license.source).toBe('manual')
    expect(license.status).toBe('active')
    expect(license.entitlementType).toBe('perpetual')

    const events = await db.select().from(licenseEvents).where(eq(licenseEvents.licenseId, license.id))
    expect(events.map((e) => e.type)).toEqual(['issued'])
  })

  it('rejects the reserved "free" tier and duplicate (extension, tier) pairs', async () => {
    const { sessionCookie, extension } = await setupLicensedProduct()
    const freeTier = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extension.id, tier: 'free', amount: 1999, stripePriceId: 'price_free' }),
    })
    expect(freeTier.status).toBe(400)

    const missingAmount = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extension.id, tier: 'starter', stripePriceId: 'price_starter' }),
    })
    expect(missingAmount.status).toBe(400)

    const dupe = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extension.id, tier: 'pro', amount: 1999, stripePriceId: 'price_dupe' }),
    })
    expect(dupe.status).toBe(409)

    // A second tier of the same extension is fine.
    const basic = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extension.id, tier: 'basic', amount: 999, stripePriceId: 'price_basic' }),
    })
    expect(basic.status).toBe(201)

    // Extensions are single-mode: mixing recurring and perpetual plans on the same extension is rejected.
    const mixedRecurring = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        extensionId: extension.id,
        tier: 'pro',
        entitlementType: 'recurring',
        amount: 499,
        stripePriceId: 'price_mix',
      }),
    })
    expect(mixedRecurring.status).toBe(400)

    // Switching billingMode after plans exist is blocked (409).
    const switchBlocked = await request(`/api/v1/extensions/${extension.id}`, {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ billingMode: 'subscription' }),
    })
    expect(switchBlocked.status).toBe(409)

    // A fresh extension can switch freely before creating plans, then locks to subscription mode.
    const subExt = await createExtension(sessionCookie, 'Sub Mode Ext')
    const setSubMode = await request(`/api/v1/extensions/${subExt.id}`, {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ licensingEnabled: true, billingMode: 'subscription' }),
    })
    expect(setSubMode.status).toBe(200)

    const recurringPro = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: subExt.id, tier: 'pro', amount: 499, stripePriceId: 'price_rec_pro' }),
    })
    expect(recurringPro.status).toBe(201)
    expect(((await recurringPro.json()) as { plan: Plan }).plan.entitlementType).toBe('recurring')

    const dupeRecurring = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        extensionId: subExt.id,
        tier: 'pro',
        entitlementType: 'recurring',
        amount: 499,
        stripePriceId: 'price_rec_dupe',
      }),
    })
    expect(dupeRecurring.status).toBe(409)

    const perpetualOnSub = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        extensionId: subExt.id,
        tier: 'basic',
        entitlementType: 'perpetual',
        amount: 999,
        stripePriceId: 'price_perp_sub',
      }),
    })
    expect(perpetualOnSub.status).toBe(400)
  })

  it('requires auth and scopes both resources to the owning tenant', async () => {
    const a = await setupLicensedProduct()
    const b = await seedTenantWithUser()

    expect((await request('/api/v1/plans', { method: 'POST', body: JSON.stringify({}) })).status).toBe(401)
    expect((await request('/api/v1/licenses')).status).toBe(401)

    // Tenant B cannot create a plan on A's extension nor issue for A's plan.
    const crossProduct = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: b.sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: a.extension.id, tier: 'pro', amount: 1999, stripePriceId: 'price_cross' }),
    })
    expect(crossProduct.status).toBe(404)

    const crossLicense = await request('/api/v1/licenses', {
      method: 'POST',
      headers: { cookie: b.sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planId: a.plan.id, buyerEmail: 'x@example.com' }),
    })
    expect(crossLicense.status).toBe(404)

    // B's listings don't leak A's rows.
    const listed = await request('/api/v1/licenses', { headers: { cookie: b.sessionCookie } })
    expect(((await listed.json()) as { licenses: License[] }).licenses).toHaveLength(0)
  })

  it('PATCH edits only maxActivations; snapshots on existing licenses stay', async () => {
    const { sessionCookie, plan, license } = await setupLicensedProduct()
    const res = await request(`/api/v1/plans/${plan.id}`, {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ maxActivations: 10 }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { plan: Plan }).plan.maxActivations).toBe(10)

    // Already-issued licenses keep their snapshot; new ones get the new limit.
    const oldLicense = await request(`/api/v1/licenses/${license.id}`, { headers: { cookie: sessionCookie } })
    expect(((await oldLicense.json()) as { license: License }).license.maxActivations).toBe(3)
    const issued = await request('/api/v1/licenses', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planId: plan.id, buyerEmail: 'later@example.com' }),
    })
    expect(((await issued.json()) as { license: License }).license.maxActivations).toBe(10)

    // Cross-tenant PATCH must miss.
    const b = await seedTenantWithUser()
    const cross = await request(`/api/v1/plans/${plan.id}`, {
      method: 'PATCH',
      headers: { cookie: b.sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ maxActivations: 99 }),
    })
    expect(cross.status).toBe(404)
  })

  it('lists licenses filtered by plan', async () => {
    const { sessionCookie, license, plan } = await setupLicensedProduct()
    const res = await request(`/api/v1/licenses?plan=${plan.id}`, { headers: { cookie: sessionCookie } })
    const body = (await res.json()) as { licenses: License[] }
    expect(body.licenses.map((l) => l.id)).toEqual([license.id])

    const other = await request('/api/v1/licenses?plan=prod_nope', { headers: { cookie: sessionCookie } })
    expect(((await other.json()) as { licenses: License[] }).licenses).toHaveLength(0)
  })
})

describe('POST /v1/licensing/activate', () => {
  it('activates a new device and is idempotent for the same fingerprint', async () => {
    const { db, extension, license } = await setupLicensedProduct()
    const res = await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as WireResult
    expect(body.success).toBe(true)
    expect(body.data).toEqual({ tier: 'pro', expiresAt: null })

    const again = await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    expect(((await again.json()) as WireResult).success).toBe(true)

    const rows = await db.select().from(activations).where(eq(activations.licenseId, license.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.lastHeartbeatAt).not.toBeNull()
    expect(rows[0]!.releasedAt).toBeNull()

    const events = await db.select().from(licenseEvents).where(eq(licenseEvents.licenseId, license.id))
    expect(events.filter((e) => e.type === 'activated')).toHaveLength(1)
  })

  it('normalizes code case', async () => {
    const { extension, license } = await setupLicensedProduct()
    const res = await activate({ code: license.key.toLowerCase(), extensionId: extension.id, fingerprint: 'fp-1' })
    expect(((await res.json()) as WireResult).success).toBe(true)
  })

  it('fails cleanly for an unknown code, a wrong extension id, and a refunded license', async () => {
    const { db, extension, license } = await setupLicensedProduct()

    const unknown = (await (
      await activate({ code: 'AAAA-AAAA-AAAA-AAAA', extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(unknown.success).toBe(false)
    expect(unknown.message).toMatch(/invalid/)

    const wrongExtension = (await (
      await activate({ code: license.key, extensionId: 'ext_wrong', fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(wrongExtension.success).toBe(false)

    await db.update(licenses).set({ status: 'refunded' }).where(eq(licenses.id, license.id))
    const refunded = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(refunded.success).toBe(false)
    expect(refunded.message).toMatch(/no longer active/)
  })

  it('404s when the extension has licensing disabled', async () => {
    const { extension, license } = await setupLicensedProduct({ licensingEnabled: false })
    const res = await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    expect(res.status).toBe(404)
  })

  it('enforces the seat limit', async () => {
    const { extension, license } = await setupLicensedProduct({ maxActivations: 1 })
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
        ).json()) as WireResult
      ).success,
    ).toBe(true)
    const second = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-2' })
    ).json()) as WireResult
    expect(second.success).toBe(false)
    expect(second.message).toMatch(/maximum number of devices \(1\)/)
  })

  it('lazily releases a seat idle past 30 days — and only then', async () => {
    const { db, extension, license } = await setupLicensedProduct({ maxActivations: 1 })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-old' })

    // 29 days idle: still occupying the seat, new device rejected.
    const days29 = new Date(Date.now() - 29 * 24 * 60 * 60 * 1000).toISOString()
    await db.update(activations).set({ lastHeartbeatAt: days29 }).where(eq(activations.licenseId, license.id))
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-new' })
        ).json()) as WireResult
      ).success,
    ).toBe(false)

    // 31 days idle: decays at the moment the new device asks.
    const days31 = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
    await db.update(activations).set({ lastHeartbeatAt: days31 }).where(eq(activations.deviceFingerprint, 'fp-old'))
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-new' })
        ).json()) as WireResult
      ).success,
    ).toBe(true)

    const [old] = await db
      .select()
      .from(activations)
      .where(and(eq(activations.licenseId, license.id), eq(activations.deviceFingerprint, 'fp-old')))
    expect(old!.releasedAt).not.toBeNull()
    const events = await db.select().from(licenseEvents).where(eq(licenseEvents.licenseId, license.id))
    expect(events.filter((e) => e.type === 'seat_released')).toHaveLength(1)
  })

  it('reuses the activation row when a released device returns', async () => {
    const { db, extension, license } = await setupLicensedProduct({ maxActivations: 2 })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    await db
      .update(activations)
      .set({ releasedAt: new Date().toISOString() })
      .where(eq(activations.deviceFingerprint, 'fp-1'))

    const res = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(res.success).toBe(true)
    const rows = await db.select().from(activations).where(eq(activations.licenseId, license.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.releasedAt).toBeNull()
  })
})

describe('POST /v1/licensing/check', () => {
  it('reports an active device and heartbeats it, with a 12h write throttle', async () => {
    const { db, extension, license } = await setupLicensedProduct()
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })

    // Aged 13h: the check refreshes the heartbeat.
    const hours13 = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    await db.update(activations).set({ lastHeartbeatAt: hours13 }).where(eq(activations.licenseId, license.id))
    const res = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(res.success).toBe(true)
    expect(res.data).toEqual({ isActive: true, tier: 'pro', expiresAt: null })
    const [afterStale] = await db.select().from(activations).where(eq(activations.licenseId, license.id))
    expect(afterStale!.lastHeartbeatAt! > hours13).toBe(true)

    // Aged 1h: fresh enough, the write is skipped.
    const hours1 = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString()
    await db.update(activations).set({ lastHeartbeatAt: hours1 }).where(eq(activations.licenseId, license.id))
    await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    const [afterFresh] = await db.select().from(activations).where(eq(activations.licenseId, license.id))
    expect(afterFresh!.lastHeartbeatAt).toBe(hours1)
  })

  it('is inactive for unknown devices, released seats, revoked licenses, and unknown codes', async () => {
    const { db, extension, license } = await setupLicensedProduct()
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })

    const unknownDevice = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-other' })
    ).json()) as WireResult
    expect(unknownDevice.data?.isActive).toBe(false)

    const unknownCode = (await (
      await check({ code: 'AAAA-AAAA-AAAA-AAAA', extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(unknownCode.success).toBe(true)
    expect(unknownCode.data).toEqual({ isActive: false, tier: null, expiresAt: null })

    await db
      .update(activations)
      .set({ releasedAt: new Date().toISOString() })
      .where(eq(activations.licenseId, license.id))
    const released = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(released.data?.isActive).toBe(false)

    await db.update(activations).set({ releasedAt: null }).where(eq(activations.licenseId, license.id))
    await db.update(licenses).set({ status: 'refunded' }).where(eq(licenses.id, license.id))
    const refunded = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(refunded.data?.isActive).toBe(false)
  })

  it('404s when the extension has licensing disabled', async () => {
    const { extension, license } = await setupLicensedProduct({ licensingEnabled: false })
    expect((await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })).status).toBe(404)
  })

  it('answers CORS preflight and marks responses cross-origin-readable', async () => {
    // Extensions without host_permissions fetch under normal CORS rules —
    // the public licensing surface must be reachable from any origin.
    const preflight = await request('/api/v1/licensing/check', {
      method: 'OPTIONS',
      headers: {
        origin: 'chrome-extension://abcdefghijklmnop',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')

    const { extension, license } = await setupLicensedProduct()
    const res = await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('never activates a device on its own', async () => {
    const { db, extension, license } = await setupLicensedProduct()
    await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    expect(await db.select().from(activations).where(eq(activations.licenseId, license.id))).toHaveLength(0)
  })
})

describe('identity: extensionId', () => {
  it('activates and checks via extensionId alone', async () => {
    const { extension, license } = await setupLicensedProduct()

    const activated = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(activated.success).toBe(true)

    const checked = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(checked.data?.isActive).toBe(true)
  })

  it('rejects when extensionId does not match the license’s extension', async () => {
    const { license } = await setupLicensedProduct()
    const res = (await (
      await activate({ code: license.key, extensionId: 'ext_wrong', fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(res.success).toBe(false)

    const checked = (await (
      await check({ code: license.key, extensionId: 'ext_wrong', fingerprint: 'fp-1' })
    ).json()) as WireResult
    expect(checked.data?.isActive).toBe(false)
  })

  it('400s when extensionId is missing', async () => {
    const { license } = await setupLicensedProduct()
    expect((await activate({ code: license.key, fingerprint: 'fp-1' })).status).toBe(400)
    expect((await check({ code: license.key, fingerprint: 'fp-1' })).status).toBe(400)
  })
})

describe('extension deletion vs issued licenses', () => {
  it('blocks deletion while licenses exist, allows it for license-less plans', async () => {
    const { sessionCookie, extension, db, license } = await setupLicensedProduct()
    const blocked = await request(`/api/v1/extensions/${extension.id}`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie },
    })
    expect(blocked.status).toBe(409)
    expect((await request(`/api/v1/extensions/${extension.id}`, { headers: { cookie: sessionCookie } })).status).toBe(
      200,
    )

    // With the license gone (test-only surgery), deletion proceeds and takes
    // the plan with it.
    await db.delete(licenses).where(eq(licenses.id, license.id))
    const allowed = await request(`/api/v1/extensions/${extension.id}`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie },
    })
    expect(allowed.status).toBe(200)
    expect(await db.select().from(plans).where(eq(plans.extensionId, extension.id))).toHaveLength(0)
  })
})

// The journey a long-idle device takes when it comes back. The product
// promise under test: absence alone can NEVER cost a paying user their
// entitlement — a seat is only ever lost to live contention, and a
// returning device silently re-claims one whenever any seat is free,
// including a seat freed at that very moment by decaying an idle peer.
describe('scenario: the long-idle device comes back', () => {
  const days = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString()

  it('absence alone never expires a device — without contention no seat is ever released', async () => {
    const { db, extension, license } = await setupLicensedProduct({ maxActivations: 2 })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })

    await db
      .update(activations)
      .set({ lastHeartbeatAt: days(90) })
      .where(eq(activations.deviceFingerprint, 'fp-a'))
    const res = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })
    ).json()) as WireResult
    expect(res.data?.isActive).toBe(true)

    const [row] = await db.select().from(activations).where(eq(activations.deviceFingerprint, 'fp-a'))
    expect(row!.releasedAt).toBeNull()
    expect(row!.lastHeartbeatAt! > days(90)).toBe(true) // heartbeat refreshed by the return
  })

  it('a returning evicted device resurrects by decaying an idle peer at that very moment', async () => {
    const { db, extension, license } = await setupLicensedProduct({ maxActivations: 2 })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-b' })

    // A goes idle; C's activation evicts it (the only idle seat).
    await db
      .update(activations)
      .set({ lastHeartbeatAt: days(31) })
      .where(eq(activations.deviceFingerprint, 'fp-a'))
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-c' })
        ).json()) as WireResult
      ).success,
    ).toBe(true)

    // Later B goes idle too. A comes back: server no longer knows it…
    await db
      .update(activations)
      .set({ lastHeartbeatAt: days(31) })
      .where(eq(activations.deviceFingerprint, 'fp-b'))
    const back = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })
    ).json()) as WireResult
    expect(back.data?.isActive).toBe(false)

    // …so the SDK re-activates with the stored code+fingerprint, which
    // decays B and reuses A's original row. Silent resurrection.
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })
        ).json()) as WireResult
      ).success,
    ).toBe(true)

    const rows = await db.select().from(activations).where(eq(activations.licenseId, license.id))
    expect(rows).toHaveLength(3) // a, b, c — rows are reused, never duplicated
    const byFp = Object.fromEntries(rows.map((r) => [r.deviceFingerprint, r.releasedAt]))
    expect(byFp['fp-a']).toBeNull()
    expect(byFp['fp-b']).not.toBeNull()
    expect(byFp['fp-c']).toBeNull()
    const events = await db.select().from(licenseEvents).where(eq(licenseEvents.licenseId, license.id))
    expect(events.filter((e) => e.type === 'seat_released')).toHaveLength(2) // A's eviction, then B's
  })

  it('a returning device is turned away only when every seat is held by a live device', async () => {
    const { db, extension, license } = await setupLicensedProduct({ maxActivations: 2 })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })
    await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-b' })

    await db
      .update(activations)
      .set({ lastHeartbeatAt: days(31) })
      .where(eq(activations.deviceFingerprint, 'fp-a'))
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-c' })
        ).json()) as WireResult
      ).success,
    ).toBe(true)

    // B and C are both live: A's return is genuine over-subscription.
    const res = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-a' })
    ).json()) as WireResult
    expect(res.success).toBe(false)
    expect(res.message).toMatch(/maximum number of devices \(2\)/)
  })
})

describe('GET /v1/licenses pagination', () => {
  it('pages newest-first with a keyset cursor and filters by extension', async () => {
    const { license, extension, sessionCookie } = await setupLicensedProduct()
    // 20 more licenses via the issue endpoint → 21 total for this extension.
    for (let i = 0; i < 20; i++) {
      const res = await request('/api/v1/licenses', {
        method: 'POST',
        headers: { cookie: sessionCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ planId: license.planId, buyerEmail: `b${i}@example.com` }),
      })
      expect(res.status).toBe(201)
    }

    const page1 = (await (
      await request(`/api/v1/licenses?extension=${extension.id}`, { headers: { cookie: sessionCookie } })
    ).json()) as { licenses: { id: string }[]; nextCursor: string | null }
    expect(page1.licenses).toHaveLength(20)
    expect(page1.nextCursor).not.toBeNull()

    const page2 = (await (
      await request(`/api/v1/licenses?extension=${extension.id}&cursor=${encodeURIComponent(page1.nextCursor!)}`, {
        headers: { cookie: sessionCookie },
      })
    ).json()) as { licenses: { id: string }[]; nextCursor: string | null }
    expect(page2.licenses).toHaveLength(1)
    expect(page2.nextCursor).toBeNull()

    // No overlap between pages — the (createdAt, id) keyset is strict.
    const ids = new Set(page1.licenses.map((l) => l.id))
    expect(page2.licenses.some((l) => ids.has(l.id))).toBe(false)

    // Unknown extension: empty page, not an error.
    const none = (await (
      await request('/api/v1/licenses?extension=ext_nope', { headers: { cookie: sessionCookie } })
    ).json()) as { licenses: unknown[] }
    expect(none.licenses).toHaveLength(0)
  })
})

interface EnrichedRow {
  id: string
  key: string
  tier: string
  extensionId: string
  extensionName: string
}

describe('GET /v1/licenses global view', () => {
  it('carries tier + extension on every row and searches by code or email substring', async () => {
    const { license, extension, sessionCookie } = await setupLicensedProduct()

    const all = (await (await request('/api/v1/licenses', { headers: { cookie: sessionCookie } })).json()) as {
      licenses: EnrichedRow[]
    }
    const row = all.licenses.find((l) => l.id === license.id)!
    expect(row.tier).toBe('pro')
    expect(row.extensionId).toBe(extension.id)
    expect(row.extensionName).toBe('My Extension')

    // Search is a case-insensitive substring — support starts from a
    // fragment of the buyer's address or half a pasted code.
    const byKey = (await (
      await request(`/api/v1/licenses?search=${license.key.slice(2, 12).toLowerCase()}`, {
        headers: { cookie: sessionCookie },
      })
    ).json()) as { licenses: EnrichedRow[] }
    expect(byKey.licenses.map((l) => l.id)).toEqual([license.id])

    const byEmail = (await (
      await request('/api/v1/licenses?search=UYER@example', { headers: { cookie: sessionCookie } })
    ).json()) as { licenses: EnrichedRow[] }
    expect(byEmail.licenses.map((l) => l.id)).toEqual([license.id])

    // LIKE wildcards in the input are literals, not injection.
    const wildcard = (await (
      await request('/api/v1/licenses?search=%25', { headers: { cookie: sessionCookie } })
    ).json()) as { licenses: EnrichedRow[] }
    expect(wildcard.licenses).toHaveLength(0)

    const miss = (await (
      await request('/api/v1/licenses?search=nobody', { headers: { cookie: sessionCookie } })
    ).json()) as { licenses: EnrichedRow[]; nextCursor: string | null }
    expect(miss.licenses).toHaveLength(0)
    expect(miss.nextCursor).toBeNull()
  })
})

describe('GET /v1/licenses/overview', () => {
  it('buckets purchases by day, index-aligned with the previous period, excluding manual issuances', async () => {
    const { db, license, plan, sessionCookie } = await setupLicensedProduct()
    const issue = async () => {
      const res = await request('/api/v1/licenses', {
        method: 'POST',
        headers: { cookie: sessionCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ planId: plan.id, buyerEmail: 'buyer2@example.com' }),
      })
      expect(res.status).toBe(201)
      return ((await res.json()) as { license: License }).license
    }
    const l2 = await issue()
    const l3 = await issue()
    const l4 = await issue()

    const dayIso = (back: number) => new Date(Date.now() - back * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const at = (back: number) => new Date(Date.now() - back * 24 * 60 * 60 * 1000).toISOString()
    // Two sales in the current window (one later refunded — still revenue,
    // gross by sale date), one in the previous window, and the original
    // manual license untouched (excluded from the chart entirely).
    await db
      .update(licenses)
      .set({ source: 'stripe_webhook', amountTotal: 1999, currency: 'usd', createdAt: at(5) })
      .where(eq(licenses.id, l2.id))
    await db
      .update(licenses)
      .set({ source: 'stripe_webhook', amountTotal: 999, currency: 'usd', createdAt: at(5), status: 'refunded' })
      .where(eq(licenses.id, l3.id))
    await db
      .update(licenses)
      .set({ source: 'stripe_webhook', amountTotal: 3999, currency: 'usd', createdAt: at(35) })
      .where(eq(licenses.id, l4.id))

    const overview = (await (
      await request('/api/v1/licenses/overview', { headers: { cookie: sessionCookie } })
    ).json()) as {
      currency: string
      days: { date: string; revenue: number; count: number; prevDate: string; prevRevenue: number; prevCount: number }[]
      totals: { revenue: number; count: number; prevRevenue: number; prevCount: number }
    }
    expect(overview.currency).toBe('usd')
    expect(overview.days).toHaveLength(30)
    // Consecutive days, ending today, each aligned with its day 30 back.
    expect(overview.days[29]!.date).toBe(dayIso(0))
    expect(overview.days[29]!.prevDate).toBe(dayIso(30))

    const saleDay = overview.days.find((d) => d.date === dayIso(5))!
    expect(saleDay).toMatchObject({ revenue: 2998, count: 2 })
    const prevSaleDay = overview.days.find((d) => d.prevDate === dayIso(35))!
    expect(prevSaleDay).toMatchObject({ prevRevenue: 3999, prevCount: 1 })

    // Totals: the manual license (no amount, source manual) never appears.
    expect(overview.totals).toEqual({ revenue: 2998, count: 2, prevRevenue: 3999, prevCount: 1 })
    expect(license.source).toBe('manual')
  })

  it('buckets days in the viewer timezone when ?tz= is passed', async () => {
    const { db, plan, sessionCookie } = await setupLicensedProduct()
    const res = await request('/api/v1/licenses', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planId: plan.id, buyerEmail: 'buyer2@example.com' }),
    })
    expect(res.status).toBe(201)
    const sale = ((await res.json()) as { license: License }).license

    // A purchase late in the UTC evening yesterday is already "today" for a
    // viewer east of UTC — the exact mismatch ?tz= exists to fix. Anchoring
    // to yesterday keeps both candidate days inside the 30-day window no
    // matter what time of day the test runs.
    const y = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const instant = new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate(), 20, 35, 0)).toISOString()
    await db
      .update(licenses)
      .set({ source: 'stripe_webhook', amountTotal: 1999, currency: 'usd', createdAt: instant })
      .where(eq(licenses.id, sale.id))

    const dayOf = (offsetMinutes: number) =>
      new Date(new Date(instant).getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10)
    const fetchDays = async (query: string) =>
      (
        (await (await request(`/api/v1/licenses/overview${query}`, { headers: { cookie: sessionCookie } })).json()) as {
          days: { date: string; revenue: number; count: number }[]
        }
      ).days

    expect(dayOf(420)).not.toBe(dayOf(0))
    const utc = await fetchDays('')
    expect(utc.find((d) => d.date === dayOf(0))).toMatchObject({ revenue: 1999, count: 1 })

    const bangkok = await fetchDays('?tz=420')
    expect(bangkok.find((d) => d.date === dayOf(420))).toMatchObject({ revenue: 1999, count: 1 })
    expect(bangkok.find((d) => d.date === dayOf(0))).toMatchObject({ revenue: 0, count: 0 })

    // Garbage offsets fall back to UTC instead of erroring.
    const garbage = await fetchDays('?tz=abc')
    expect(garbage.find((d) => d.date === dayOf(0))).toMatchObject({ revenue: 1999, count: 1 })
  })
})

describe('host-based surface isolation', () => {
  it('api.extport.dev serves only /api and /robots.txt, and marks responses noindex', async () => {
    const api = await request('https://api.extport.dev/api/healthz')
    expect(api.status).toBe(200)
    expect(api.headers.get('x-robots-tag')).toBe('noindex, nofollow')

    const robots = await request('https://api.extport.dev/robots.txt')
    expect(robots.status).toBe(200)
    expect(robots.headers.get('content-type')).toContain('text/plain')
    expect(robots.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(await robots.text()).toBe('User-agent: *\nDisallow: /\n')

    const spa = await request('https://api.extport.dev/login')
    expect(spa.status).toBe(404)
    expect(spa.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  it('dash.extport.dev serves /robots.txt and marks SPA asset responses noindex', async () => {
    const robots = await request('https://dash.extport.dev/robots.txt')
    expect(robots.status).toBe(200)
    expect(robots.headers.get('content-type')).toContain('text/plain')
    expect(robots.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(await robots.text()).toBe('User-agent: *\nDisallow: /\n')

    const immutableAssets = {
      fetch: async () => {
        const res = new Response('<!doctype html><html><body>dash</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
        Object.defineProperty(res.headers, 'append', {
          value: () => {
            throw new TypeError("Can't modify immutable headers.")
          },
        })
        return res
      },
    } as unknown as Fetcher
    const spa = await request('https://dash.extport.dev/subscriptions', undefined, {
      ...(env as Env),
      ASSETS: immutableAssets,
    })
    expect(spa.status).toBe(200)
    expect(spa.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(await spa.text()).toContain('dash')
  })

  it('portal.extport.dev serves only the portal surface and /robots.txt, and marks responses noindex', async () => {
    const robots = await request('https://portal.extport.dev/robots.txt')
    expect(robots.status).toBe(200)
    expect(robots.headers.get('content-type')).toContain('text/plain')
    expect(robots.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(await robots.text()).toBe('User-agent: *\nDisallow: /\n')

    const foreignApi = await request('https://portal.extport.dev/api/v1/plans')
    expect(foreignApi.status).toBe(404)
    expect(foreignApi.headers.get('x-robots-tag')).toBe('noindex, nofollow')

    const dashRoute = await request('https://portal.extport.dev/extensions/ext_x')
    expect(dashRoute.status).toBe(302)
    expect(dashRoute.headers.get('location')).toBe('/portal')
    expect(dashRoute.headers.get('x-robots-tag')).toBe('noindex, nofollow')

    // The portal's own API prefix passes through the guard (404 here means it
    // reached the route tree, which requires a real session/payload — not the
    // host guard's flat rejection of foreign paths).
    const ownApi = await request('https://portal.extport.dev/api/v1/portal/licenses')
    expect([200, 401]).toContain(ownApi.status)
    expect(ownApi.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })
})

describe('recurring licensing & server-side entitlement API', () => {
  it('enforces subscription entitlement states on /activate and /check', async () => {
    const { db, tenantId, sessionCookie } = await seedTenantWithUser()
    await connectStripeAccount(db, tenantId)
    const extension = await createExtension(sessionCookie, 'Legacy Recurring License Ext')
    await request(`/api/v1/extensions/${extension.id}`, {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ licensingEnabled: true, billingMode: 'subscription' }),
    })
    const planRes = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        extensionId: extension.id,
        tier: 'pro',
        entitlementType: 'recurring',
        amount: 499,
        stripePriceId: 'price_legacy_rec',
      }),
    })
    const { plan } = (await planRes.json()) as { plan: Plan }
    const licRes = await request('/api/v1/licenses', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planId: plan.id, buyerEmail: 'sub@example.com' }),
    })
    const { license } = (await licRes.json()) as { license: License }
    expect(license.subscriptionStatus).toBe('active')

    const futureIso = new Date(Date.now() + 7 * 86400_000).toISOString()
    const pastIso = new Date(Date.now() - 86400_000).toISOString()

    // Canceled with future currentPeriodEnd -> still entitled (legacy 0032 recurring license row).
    await db
      .update(licenses)
      .set({ maxActivations: 3, subscriptionStatus: 'canceled', currentPeriodEnd: futureIso, cancelAtPeriodEnd: true })
      .where(eq(licenses.id, license.id))
    const actCanceledFuture = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-rec' })
    ).json()) as WireResult & { data?: { subscriptionStatus?: string; cancelAtPeriodEnd?: boolean } }
    expect(actCanceledFuture.success).toBe(true)
    expect(actCanceledFuture.data).toEqual({
      tier: 'pro',
      expiresAt: futureIso,
      subscriptionStatus: 'canceled',
      cancelAtPeriodEnd: true,
    })

    // Canceled with past currentPeriodEnd -> rejected on check & activate.
    await db.update(licenses).set({ currentPeriodEnd: pastIso }).where(eq(licenses.id, license.id))
    expect(
      (
        (await (
          await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-rec' })
        ).json()) as WireResult
      ).data?.isActive,
    ).toBe(false)
    expect(
      (
        (await (
          await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-rec' })
        ).json()) as WireResult
      ).success,
    ).toBe(false)
  })

  it('GET /v1/licensing/entitlements verifies by externalUserId, email, or key and picks best active license', async () => {
    const { db, tenantId, sessionCookie } = await seedTenantWithUser()
    await connectStripeAccount(db, tenantId)
    const extension = await createExtension(sessionCookie, 'Legacy Ent Ext')
    await request(`/api/v1/extensions/${extension.id}`, {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ licensingEnabled: true, billingMode: 'subscription' }),
    })
    const apiKey = await createApiKey(sessionCookie)
    const other = await seedTenantWithUser()
    const otherKey = await createApiKey(other.sessionCookie)

    await request('/api/v1/tenant/settings', {
      method: 'PATCH',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ billingPortalUrl: 'https://billing.stripe.com/p/login/ent_test' }),
    })

    const recPlanRes = await request('/api/v1/plans', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        extensionId: extension.id,
        tier: 'pro',
        entitlementType: 'recurring',
        amount: 499,
        stripePriceId: 'price_legacy_ent',
      }),
    })
    const { plan: recPlan } = (await recPlanRes.json()) as { plan: Plan }

    // Unauthenticated -> 401; missing identifiers -> 400; other tenant's extension -> 404.
    expect((await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}&externalUserId=u1`)).status).toBe(
      401,
    )
    expect(
      (
        await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}`, {
          headers: { authorization: `Bearer ${apiKey}` },
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}&externalUserId=u1`, {
          headers: { authorization: `Bearer ${otherKey}` },
        })
      ).status,
    ).toBe(404)

    // No matching license -> active: false, tier: 'free', billingPortalUrl surfaced.
    const emptyRes = await request(
      `/api/v1/licensing/entitlements?extensionId=${extension.id}&externalUserId=missing`,
      {
        headers: { authorization: `Bearer ${apiKey}` },
      },
    )
    expect(emptyRes.status).toBe(200)
    // Tenant-authed endpoint must not send wildcard CORS headers.
    expect(emptyRes.headers.get('access-control-allow-origin')).toBeNull()
    expect(await emptyRes.json()).toEqual({
      active: false,
      tier: 'free',
      entitlementType: null,
      licenseId: null,
      subscriptionStatus: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      billingPortalUrl: 'https://billing.stripe.com/p/login/ent_test',
    })

    // Create an old expired subscription AND a newer active subscription for the same externalUserId.
    const expiredRes = await request('/api/v1/licenses', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planId: recPlan.id, buyerEmail: 'User@Example.com', externalUserId: 'ext_u_1' }),
    })
    const { license: expiredLic } = (await expiredRes.json()) as { license: License }
    await db
      .update(licenses)
      .set({
        subscriptionStatus: 'expired',
        currentPeriodEnd: new Date(Date.now() - 86400_000).toISOString(),
      })
      .where(eq(licenses.id, expiredLic.id))

    const activeRes = await request('/api/v1/licenses', {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ planId: recPlan.id, buyerEmail: 'User@Example.com', externalUserId: 'ext_u_1' }),
    })
    const { license: activeLic } = (await activeRes.json()) as { license: License }
    const periodStart = new Date(Date.now() - 86400_000).toISOString()
    const periodEnd = new Date(Date.now() + 29 * 86400_000).toISOString()
    await db
      .update(licenses)
      .set({ currentPeriodStart: periodStart, currentPeriodEnd: periodEnd })
      .where(eq(licenses.id, activeLic.id))

    const byExtUser = (await (
      await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}&externalUserId=ext_u_1`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json()) as { active: boolean; licenseId: string; tier: string; billingPortalUrl: string }
    expect(byExtUser).toEqual({
      active: true,
      tier: 'pro',
      entitlementType: 'recurring',
      licenseId: activeLic.id,
      subscriptionStatus: 'active',
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      billingPortalUrl: 'https://billing.stripe.com/p/login/ent_test',
    })

    // Case-insensitive email lookup and key lookup both resolve the active license.
    const byEmail = (await (
      await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}&email=user@example.com`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json()) as { licenseId: string; active: boolean }
    expect(byEmail.active).toBe(true)
    expect(byEmail.licenseId).toBe(activeLic.id)

    const byKey = (await (
      await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}&key=${expiredLic.key.toLowerCase()}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json()) as { active: boolean; tier: string; licenseId: string; subscriptionStatus: string }
    expect(byKey.active).toBe(false)
    expect(byKey.tier).toBe('free')
    expect(byKey.licenseId).toBe(expiredLic.id)
    expect(byKey.subscriptionStatus).toBe('expired')
  })

  it('POST /v1/licensing/bind attaches externalUserId to an existing key and guards conflicts', async () => {
    const { sessionCookie, extension, license } = await setupLicensedProduct()
    const apiKey = await createApiKey(sessionCookie)

    const bind = (payload: Record<string, unknown>) =>
      request('/api/v1/licensing/bind', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })

    const first = await bind({ extensionId: extension.id, key: license.key.toLowerCase(), externalUserId: 'acc_1' })
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as { externalUserId: string; active: boolean; licenseId: string }
    expect(firstBody.externalUserId).toBe('acc_1')
    expect(firstBody.active).toBe(true)
    expect(firstBody.licenseId).toBe(license.id)

    // Idempotent for same externalUserId.
    expect((await bind({ extensionId: extension.id, key: license.key, externalUserId: 'acc_1' })).status).toBe(200)
    // Conflict when bound to a different user.
    expect((await bind({ extensionId: extension.id, key: license.key, externalUserId: 'acc_2' })).status).toBe(409)
  })

  it('records ipHint, uaHint, and geoHint on activate and refreshes them on heartbeat', async () => {
    const { db, sessionCookie, extension, license } = await setupLicensedProduct()
    const ua1 =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    const actRes = await request('/api/v1/licensing/activate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.10',
        'user-agent': ua1,
      },
      body: JSON.stringify({ code: license.key, extensionId: extension.id, fingerprint: 'fp_hints_1' }),
      cf: { city: 'Tokyo', country: 'JP' },
    } as RequestInit)
    expect(actRes.status).toBe(200)
    expect(((await actRes.json()) as WireResult).success).toBe(true)

    const detailRes = await request(`/api/v1/licenses/${license.id}`, {
      headers: { cookie: sessionCookie },
    })
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as {
      activations: Array<{
        deviceFingerprint: string
        ipHint: string | null
        uaHint: string | null
        geoHint: string | null
      }>
    }
    expect(detail.activations).toHaveLength(1)
    expect(detail.activations[0]).toMatchObject({
      deviceFingerprint: 'fp_hints_1',
      ipHint: '203.0.113.10',
      uaHint: ua1,
      geoHint: 'Tokyo, JP',
    })

    // Age heartbeat past 12h throttle and verify /check refreshes hints.
    const oldHb = new Date(Date.now() - 13 * 60 * 60 * 1000).toISOString()
    await db
      .update(activations)
      .set({ lastHeartbeatAt: oldHb })
      .where(and(eq(activations.licenseId, license.id), eq(activations.deviceFingerprint, 'fp_hints_1')))

    const ua2 =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
    const checkRes = await request('/api/v1/licensing/check', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '198.51.100.42',
        'user-agent': ua2,
      },
      body: JSON.stringify({ code: license.key, extensionId: extension.id, fingerprint: 'fp_hints_1' }),
      cf: { city: 'San Francisco', country: 'US' },
    } as RequestInit)
    expect(checkRes.status).toBe(200)

    const [updated] = await db
      .select()
      .from(activations)
      .where(and(eq(activations.licenseId, license.id), eq(activations.deviceFingerprint, 'fp_hints_1')))
    expect(updated!.ipHint).toBe('198.51.100.42')
    expect(updated!.uaHint).toBe(ua2)
    expect(updated!.geoHint).toBe('San Francisco, US')
  })
})

describe('manual license revoke', () => {
  it('revokes an active license with optional reason, blocks activate/check/entitlements/bind, and is idempotent', async () => {
    const { db, sessionCookie, extension, license } = await setupLicensedProduct()
    const apiKey = await createApiKey(sessionCookie)

    // Activate a device before revoking so we verify existing seats stay intact for auditability
    // while online checks and new activations are rejected immediately.
    const actBefore = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-existing' })
    ).json()) as WireResult
    expect(actBefore.success).toBe(true)

    const revokeRes = await request(`/api/v1/licenses/${license.id}/revoke`, {
      method: 'POST',
      headers: { cookie: sessionCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: '  Exchanged for Extension B  ' }),
    })
    expect(revokeRes.status).toBe(200)
    const revokeBody = (await revokeRes.json()) as { license: License }
    expect(revokeBody.license.status).toBe('locked')

    // Activation row is preserved (not deleted/released).
    const seats = await db.select().from(activations).where(eq(activations.licenseId, license.id))
    expect(seats).toHaveLength(1)
    expect(seats[0]!.releasedAt).toBeNull()

    // Public activate & check reject the locked license immediately.
    const actAfter = (await (
      await activate({ code: license.key, extensionId: extension.id, fingerprint: 'fp-new' })
    ).json()) as WireResult
    expect(actAfter.success).toBe(false)
    expect(actAfter.message).toMatch(/no longer active/)

    const checkExisting = (await (
      await check({ code: license.key, extensionId: extension.id, fingerprint: 'fp-existing' })
    ).json()) as WireResult
    expect(checkExisting.data?.isActive).toBe(false)

    // Server-side entitlements & bind also reject the locked license.
    const entRes = await request(`/api/v1/licensing/entitlements?extensionId=${extension.id}&key=${license.key}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    })
    expect(entRes.status).toBe(200)
    expect(await entRes.json()).toMatchObject({ active: false, tier: 'free', licenseId: license.id })

    const bindRes = await request('/api/v1/licensing/bind', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ extensionId: extension.id, key: license.key, externalUserId: 'usr_locked' }),
    })
    expect(bindRes.status).toBe(400)

    // Revoke event is logged once with by: 'tenant' and trimmed reason, and exposed on GET /licenses & GET /licenses/:id.
    const listRes = await request(`/api/v1/licenses?extension=${extension.id}`, { headers: { cookie: sessionCookie } })
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as {
      licenses: Array<{ id: string; status: string; revokedReason: string | null; revokedAt: string | null }>
    }
    const lockedRow = listed.licenses.find((l) => l.id === license.id)!
    expect(lockedRow.status).toBe('locked')
    expect(lockedRow.revokedReason).toBe('Exchanged for Extension B')
    expect(lockedRow.revokedAt).not.toBeNull()

    const detailRes = await request(`/api/v1/licenses/${license.id}`, { headers: { cookie: sessionCookie } })
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as {
      license: License
      events: Array<{ type: string; payload: Record<string, unknown> }>
    }
    expect(detail.license.status).toBe('locked')
    const revokedEvents = detail.events.filter((e) => e.type === 'revoked')
    expect(revokedEvents).toHaveLength(1)
    expect(revokedEvents[0]!.payload).toEqual({ by: 'tenant', reason: 'Exchanged for Extension B' })

    // Idempotent on repeat revoke (including via API key with empty body) — no second event written.
    const again = await request(`/api/v1/licenses/${license.id}/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
    })
    expect(again.status).toBe(200)
    expect(((await again.json()) as { license: License }).license.status).toBe('locked')

    const eventsAfter = await db.select().from(licenseEvents).where(eq(licenseEvents.licenseId, license.id))
    expect(eventsAfter.filter((e) => e.type === 'revoked')).toHaveLength(1)
  })

  it('accepts an empty body via API key and leaves revokedReason null when omitted', async () => {
    const { db, sessionCookie, extension, license } = await setupLicensedProduct()
    const apiKey = await createApiKey(sessionCookie)

    const revokeRes = await request(`/api/v1/licenses/${license.id}/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
    })
    expect(revokeRes.status).toBe(200)
    expect(((await revokeRes.json()) as { license: License }).license.status).toBe('locked')

    const eventsAfterRevoke = await db.select().from(licenseEvents).where(eq(licenseEvents.licenseId, license.id))
    const revoked = eventsAfterRevoke.find((e) => e.type === 'revoked')
    expect(revoked!.payload).toEqual({ by: 'tenant' })

    const listBody = (await (
      await request(`/api/v1/licenses?extension=${extension.id}`, { headers: { cookie: sessionCookie } })
    ).json()) as { licenses: Array<{ id: string; revokedReason: string | null; revokedAt: string | null }> }
    const row = listBody.licenses.find((l) => l.id === license.id)!
    expect(row.revokedReason).toBeNull()
    expect(row.revokedAt).not.toBeNull()
  })

  it('guards refunded licenses, validates input, and enforces tenant scoping & auth', async () => {
    const a = await setupLicensedProduct()
    const b = await seedTenantWithUser()

    // Unauthenticated -> 401.
    expect((await request(`/api/v1/licenses/${a.license.id}/revoke`, { method: 'POST' })).status).toBe(401)

    // Cross-tenant & unknown -> 404.
    expect(
      (
        await request(`/api/v1/licenses/${a.license.id}/revoke`, {
          method: 'POST',
          headers: { cookie: b.sessionCookie },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await request('/api/v1/licenses/lic_missing/revoke', {
          method: 'POST',
          headers: { cookie: a.sessionCookie },
        })
      ).status,
    ).toBe(404)

    // Malformed JSON / invalid reason -> 400.
    expect(
      (
        await request(`/api/v1/licenses/${a.license.id}/revoke`, {
          method: 'POST',
          headers: { cookie: a.sessionCookie, 'content-type': 'application/json' },
          body: '{bad json',
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(`/api/v1/licenses/${a.license.id}/revoke`, {
          method: 'POST',
          headers: { cookie: a.sessionCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'x'.repeat(501) }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(`/api/v1/licenses/${a.license.id}/revoke`, {
          method: 'POST',
          headers: { cookie: a.sessionCookie, 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 123 }),
        })
      ).status,
    ).toBe(400)

    // Refunded licenses cannot be overwritten with locked (409).
    await a.db.update(licenses).set({ status: 'refunded' }).where(eq(licenses.id, a.license.id))

    const revokeRefunded = await request(`/api/v1/licenses/${a.license.id}/revoke`, {
      method: 'POST',
      headers: { cookie: a.sessionCookie },
    })
    expect(revokeRefunded.status).toBe(409)

    const [stillRefunded] = await a.db.select().from(licenses).where(eq(licenses.id, a.license.id))
    expect(stillRefunded!.status).toBe('refunded')
  })
})
