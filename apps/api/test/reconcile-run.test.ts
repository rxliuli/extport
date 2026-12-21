import { encryptJson, newId, type Store, type TenantSettings } from '@extport/shared'
import { env } from 'cloudflare:test'
import { eq, ne } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  artifacts,
  createDb,
  deploymentVersions,
  extensions,
  publishEvents,
  publishTargets,
  storeCredentials,
  tenants,
  type DeploymentVersion,
} from '../src/db'
import { provisionTenantDek, tenantDek } from '../src/lib/kms'
import type { Notification, Notifier } from '../src/lib/notify'
import worker from '../src/index'
import { isVersionRegression, queueLatestArtifact } from '../src/reconcile/queue'
import { isReconciling, runReconciliation } from '../src/reconcile/run'
import { createApiKey, createExtension, request, seedTenantWithUser } from './helpers'

// Same static test-only RSA key used in credentials.test.ts.
const CHROME_TEST_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDaLD76B9jDuu8c
F/MIKMGOIecN2+PJQ6EK+cHfkZFCxK7VxPQNq1JgTSaxoJGXI8g7tfWiFLpyspvV
CLMAsNicqIXBwcThRrVzzPKGcpKmSnjiW1wSo7tAkIoNByssP4wpjU13vPtS3AO2
PnzizPaMSyEDnrYfvp/nHNdGWmPjnCvjhv3TyP76ct4pFnLC3uZ3V5TFVOMHRpe+
6tlXJSuQPu3hBGS2vXJNs6Oxs6dVzbQF1hQ9ss5aY1FD5ojGlUljPIZjom3ahK9+
zy9qVfkEuXhV5AM3J3Hkrn4PgQHouBEdjl3f23WSijHKOyTQ9Ko3gspSGjOSZJOf
PiLcCTFBAgMBAAECggEAEPVf1HiNVrLY841AWgcs+xAokRu2qjDPEPbWpTr/7bmI
a4ZlKrYr74oKXW6WkocjVnzaLIXsSOPC7X1ryJHL10Au3B+PNFbriND1SGfEfWzh
gPAgCTTf5nC1wmB8cHKPbGAW6vKYyIPgkqcVzF1T4Wt/k/P0wnqYnFLSFZ5guv2G
bqLvQKmxHEGTLlZ8aseD0+KYUDK6d77cMlgCTSGeS6jUrRD74ARcVJkNGYeXegOI
RH4wP6zudabhi3wu25es7KKZHVQOyIQlmsmppwR45u5DeqVfKSkSsq28qeCre+XD
oa9FMgttCNiFnjWbnCDgzF+h2BAkqDBjZvVYBo/LRwKBgQDwzKcVWy4E0O9XT09p
aFdrxSN9n5PUAyiTvG1VP6k9Q9Nu5FEO7rtw9R8LWnu/3VW9sY3Z85wszBDpj6xk
tVSKdCMMbe5vENIcjA68U8rgQkop0CuhVv/PwElmikx32jyyzHy53JB2LSECR+Qe
9fNL68IghyAXCA2xO30uhsgxgwKBgQDn8fHprkD8Bi9BNCIkTSPaxw3hHlkXq1yC
RRl0MBQxxmu6/rpOeCbF/YKccvUEMY1QcOMSZz4/zNqMgTVTDrA1FvDq6IlQ5gK0
o18HFYgxxh6/FiPEY0Ete435Arrw5ae5Xs0q+D9xl5HIrcGLW+O7Fbd9SrsGGivS
IciYAVbq6wKBgQCwOXXF4VbKW4XtZbN+NshTrJCOrSxoqm8Vv35cNxzKI0snCpxv
yzMONbWkf3G1Nmw7SSfA69HNzwJJi8XkZfga42eK/yDR04ORNMbL+J6uhJT2CM0F
ZEAOcHDHREs2I1bsm05kTxDCC8DuhGJkbibB1yXY3EsVz+UFYb35QNZdtQKBgQDk
cBPUFL0H+odb7p6Zpifj9xwiVaNlfm5UFv4kwp2BEG1V9D9FvWxin3Wd5FKQWMVX
LndVzr0uVPICY9dDADpnbzrEAVYMiRytECItdfV3ICt0A7giWab9xqxjTV8UlvsD
xOzIn0rM83yvawIt4Mh/n7nh+lIMhoYWJRPNMbSLFQKBgA+kHBN9iwCfnr96EKhw
B2RZYS71oHgkzmqjOO30r5VfPmPTX0F8wjMI9ovfvVqj44Z6FulBAAJV2snfTZ0o
eSqsTEaWvgR3z8BnCoVEs6iIp4HM+fCwJJzIs2lzgIHEn268WBuAmTc33pJbmp46
eDua9gBpI8Th2Yzba8rvkv2e
-----END PRIVATE KEY-----`

interface ScenarioOptions {
  settings?: TenantSettings
  credentialStatus?: 'active' | 'invalid'
  artifacts?: { version: string; store?: Store | null }[]
  versions?: { version: string; status: DeploymentVersion['status']; submittedAt?: string; statusDetail?: string }[]
}

async function setupChromeScenario(opts: ScenarioOptions = {}) {
  const db = createDb(env.DB)
  const tenantId = newId('tenant')
  const dekInfo = await provisionTenantDek(env)
  await db.insert(tenants).values({
    id: tenantId,
    name: 't',
    email: 't@test.com',
    dekEncrypted: dekInfo.dekEncrypted,
    dekKeyVersion: dekInfo.dekKeyVersion,
    settings: opts.settings ?? {},
  })

  const extensionId = newId('extension')
  await db.insert(extensions).values({
    id: extensionId,
    tenantId,
    name: 'Ext',
  })

  const dek = await tenantDek(env, dekInfo)
  const encryptedPayload = await encryptJson(dek, {
    publisherId: 'pub-1',
    clientEmail: 'sa@x.iam.gserviceaccount.com',
    privateKey: CHROME_TEST_PRIVATE_KEY,
  })
  const credentialId = newId('storeCredential')
  await db.insert(storeCredentials).values({
    id: credentialId,
    tenantId,
    store: 'chrome',
    label: 'chrome',
    hint: '0001',
    encryptedPayload,
    keyVersion: dekInfo.dekKeyVersion,
    status: opts.credentialStatus ?? 'active',
  })

  const targetId = newId('publishTarget')
  await db.insert(publishTargets).values({
    id: targetId,
    tenantId,
    extensionId,
    store: 'chrome',
    storeItemId: 'item-1',
    credentialId,
  })

  const artifactIdByVersion = new Map<string, string>()
  for (const a of opts.artifacts ?? []) {
    const r2Key = `artifacts/${tenantId}/${extensionId}/${a.version}/${a.store ?? 'universal'}.zip`
    const artifactId = newId('artifact')
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: a.version,
      store: a.store ?? null,
      source: 'cli_upload',
      r2Key,
      sha256: 'a'.repeat(64),
      size: 4,
    })
    await env.ARTIFACTS.put(r2Key, new Uint8Array([1, 2, 3, 4]))
    artifactIdByVersion.set(a.version, artifactId)
  }

  for (const v of opts.versions ?? []) {
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'chrome',
      version: v.version,
      status: v.status,
      artifactId: v.status === 'queued' ? (artifactIdByVersion.get(v.version) ?? null) : null,
      submittedAt: v.submittedAt,
      statusDetail: v.statusDetail,
    })
  }

  return { db, tenantId, extensionId, credentialId, targetId }
}

interface Route {
  test: (url: string, init?: RequestInit) => boolean
  respond: () => { status: number; body?: unknown }
}

function routedFetch(routes: Route[]): { fetch: typeof fetch; calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    const route = routes.find((r) => r.test(url, init))
    if (!route) throw new Error(`no stub route for ${init?.method ?? 'GET'} ${url}`)
    const { status, body } = route.respond()
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body ?? {}), { status }))
  }) as typeof fetch
  return { fetch: fetchFn, calls }
}

function chromeRoutes(
  opts: { fetchStatus?: unknown; uploadOk?: boolean; uploadResponse?: { status: number; body: unknown }; publishOk?: boolean; cancelOk?: boolean } = {},
): Route[] {
  return [
    {
      test: (u) => u === 'https://oauth2.googleapis.com/token',
      respond: () => ({ status: 200, body: { access_token: 'at' } }),
    },
    { test: (u) => u.endsWith(':fetchStatus'), respond: () => ({ status: 200, body: opts.fetchStatus ?? {} }) },
    {
      test: (u, i) => u.endsWith(':upload') && i?.method === 'POST',
      respond: () =>
        opts.uploadResponse
          ? opts.uploadResponse
          : opts.uploadOk === false
            ? { status: 400, body: 'bad zip' }
            : { status: 200, body: { uploadState: 'SUCCEEDED' } },
    },
    {
      test: (u, i) => u.endsWith(':publish') && i?.method === 'POST',
      respond: () => (opts.publishOk === false ? { status: 400, body: 'publish rejected' } : { status: 200, body: {} }),
    },
    {
      test: (u, i) => u.endsWith(':cancelSubmission') && i?.method === 'POST',
      respond: () => (opts.cancelOk === false ? { status: 500, body: 'cancel failed' } : { status: 200, body: {} }),
    },
  ]
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function recordingNotifier(): { notifier: Notifier; sent: Notification[] } {
  const sent: Notification[] = []
  return { notifier: { send: (n) => Promise.resolve(void sent.push(n)) }, sent }
}

async function versionsFor(db: ReturnType<typeof createDb>, extensionId: string) {
  return db
    .select()
    .from(deploymentVersions)
    .where(eq(deploymentVersions.extensionId, extensionId))
    .orderBy(deploymentVersions.version)
}

async function targetFor(db: ReturnType<typeof createDb>, extensionId: string) {
  const [row] = await db.select().from(publishTargets).where(eq(publishTargets.extensionId, extensionId))
  return row!
}

async function eventsFor(db: ReturnType<typeof createDb>, extensionId: string) {
  return db.select().from(publishEvents).where(eq(publishEvents.extensionId, extensionId))
}

describe('runReconciliation — fresh publish', () => {
  it('submits the queued artifact and notifies', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    const { fetch, calls } = routedFetch(chromeRoutes())
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 1, blocked: 0, errors: 0, skipped: 0 })

    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([{ version: '1.0.0', status: 'in_review' }])
    expect(rows[0]!.submittedAt).not.toBeNull()
    expect(calls.some((c) => c.url.endsWith(':publish'))).toBe(true)

    // Success is silent: CI already reported the push and the store will
    // announce the review outcome — email is reserved for failures.
    expect(sent).toHaveLength(0)
  })
})

describe('runReconciliation — already synced', () => {
  it('does nothing and never calls upload/publish', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(await versionsFor(db, extensionId)).toMatchObject([{ version: '1.0.0', status: 'online' }])
    expect(calls.some((c) => c.url.endsWith(':upload') || c.url.endsWith(':publish'))).toBe(false)
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })
})

describe('runReconciliation — a queued version the store already reports live', () => {
  it('flips the queued row to online instead of resubmitting it', async () => {
    // The lost-write endgame: a submit succeeded store-side, the invocation
    // died before recording it, the store approved and published. The
    // queued row must be reconciled to reality — not resubmitted on top of
    // its own published version.
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.1.0' }],
      versions: [
        { version: '1.0.0', status: 'online' },
        { version: '1.1.0', status: 'queued' },
      ],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })

    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.0.0', status: 'online' },
      { version: '1.1.0', status: 'online' },
    ])
    // No duplicate baseline row, no upload/publish, no email.
    expect(rows).toHaveLength(2)
    expect(calls.some((c) => c.url.endsWith(':upload') || c.url.endsWith(':publish'))).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('skips an orphaned queued row when an online row for the same version already exists', async () => {
    // Real incident (Pangu Spacing firefox v0.0.1, 2026-11-24/25): both an
    // online baseline row and a queued row existed for v0.0.1. Because the
    // online row already existed, !alreadyRecordedOnline was false and the
    // queued row was resubmitted every 30 minutes into AMO 409s until the
    // account hit 429.
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '0.0.1' }],
      versions: [
        { version: '0.0.1', status: 'queued' },
        { version: '0.0.1', status: 'online' },
      ],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.0.1' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })

    const rows = await versionsFor(db, extensionId)
    expect(rows).toHaveLength(2)
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ version: '0.0.1', status: 'skipped', statusDetail: 'already live on store' }),
        expect.objectContaining({ version: '0.0.1', status: 'online' }),
      ]),
    )
    expect(calls.some((c) => c.url.endsWith(':upload') || c.url.endsWith(':publish'))).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('skips a queued row when the store is already live on a newer version', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })

    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.0.0', status: 'skipped', statusDetail: 'superseded by live v1.1.0' },
      { version: '1.1.0', status: 'online' },
    ])
    expect(calls.some((c) => c.url.endsWith(':upload') || c.url.endsWith(':publish'))).toBe(false)
    expect(sent).toHaveLength(0)
  })
})

describe('runReconciliation — routine sweep leaves settled targets alone', () => {
  // D1 state persists across tests in this file, and these tests run the
  // sweep (no filter) — disable every target except the scenario's own so
  // earlier tests' leftovers can't join the run.
  async function soloTarget(db: ReturnType<typeof createDb>, targetId: string) {
    await db.update(publishTargets).set({ enabled: false }).where(ne(publishTargets.id, targetId))
  }

  it('makes zero store API calls for a settled target and does not touch lastReconciledAt', async () => {
    const { db, extensionId, targetId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    await soloTarget(db, targetId)
    // Any write to the row — the lock's claim and release included — bumps
    // updated_at, so pinning it to a known past value shows the sweep never
    // took the lock: a settled target costs no D1 writes at all.
    const pinned = '2026-01-01T00:00:00.000Z'
    await db.update(publishTargets).set({ updatedAt: pinned }).where(eq(publishTargets.id, targetId))
    const { fetch, calls } = routedFetch(chromeRoutes())
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    // No filter — this is the cron sweep, not a scoped request.
    const summary = await runReconciliation(env, db, {}, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(calls).toHaveLength(0)
    expect((await targetFor(db, extensionId)).lastReconciledAt).toBeNull()
    expect((await targetFor(db, extensionId)).updatedAt).toBe(pinned)
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('still polls a settled target with an error pending re-check, so recovery can be recorded', async () => {
    const { db, extensionId, targetId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    await soloTarget(db, targetId)
    await db
      .update(publishTargets)
      .set({ lastErrorDetail: 'addon lookup failed (503): store outage', lastErrorAt: new Date().toISOString() })
      .where(eq(publishTargets.id, targetId))
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, {}, notifier)
    expect(calls.some((c) => c.url.endsWith(':fetchStatus'))).toBe(true)
    expect((await targetFor(db, extensionId)).lastErrorDetail).toBeNull()
    expect((await targetFor(db, extensionId)).lastErrors).toBeNull()
    expect(await eventsFor(db, extensionId)).toMatchObject([{ type: 'recovered' }])
    expect(sent).toHaveLength(0)
  })

  it('still polls a lifecycle with no rows at all — the first tick must baseline what is already live', async () => {
    const { db, extensionId, targetId } = await setupChromeScenario({})
    await soloTarget(db, targetId)
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier } = recordingNotifier()

    await runReconciliation(env, db, {}, notifier)
    expect(calls.some((c) => c.url.endsWith(':fetchStatus'))).toBe(true)
    expect(await versionsFor(db, extensionId)).toMatchObject([{ version: '1.0.0', status: 'online' }])
  })

  it('skips an idle macOS-only Safari target even when platforms is null (SelectText / Gmail Notifier incident)', async () => {
    const { db, extensionId } = await setupSafariScenario({
      versions: [{ version: '0.3.12', status: 'online', platform: 'macos' }],
    })
    const target = await targetFor(db, extensionId)
    await soloTarget(db, target.id)
    await db
      .update(publishTargets)
      .set({ lastReconciledAt: '2026-12-08T14:30:00.000Z' })
      .where(eq(publishTargets.id, target.id))

    const { fetch, calls } = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions'),
        respond: () => ({ status: 500, body: { errors: [{ status: '500', code: 'UNEXPECTED_ERROR', detail: 'boom' }] } }),
      },
    ])
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, {}, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(calls).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('still submits queued work on the sweep', async () => {
    const { db, targetId } = await setupChromeScenario({
      artifacts: [{ version: '1.1.0' }],
      versions: [
        { version: '1.0.0', status: 'online' },
        { version: '1.1.0', status: 'queued' },
      ],
    })
    await soloTarget(db, targetId)
    const { fetch, calls } = routedFetch(chromeRoutes())
    globalThis.fetch = fetch
    const { notifier } = recordingNotifier()

    const summary = await runReconciliation(env, db, {}, notifier)
    expect(summary.submitted).toBe(1)
    expect(calls.some((c) => c.url.endsWith(':publish'))).toBe(true)
  })

  it('a scoped run (post-push, dashboard button) always hits the store even when settled', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    expect(calls.some((c) => c.url.endsWith(':fetchStatus'))).toBe(true)
    expect((await targetFor(db, extensionId)).lastReconciledAt).not.toBeNull()
  })

  it('skips an already-settled Safari iOS platform during the sweep while macOS is still in review (Imp Translate incident)', async () => {
    const { db, extensionId } = await setupSafariScenario({
      platforms: ['macos', 'ios'],
      versions: [
        { version: '0.2.25', status: 'online', platform: 'macos' },
        { version: '0.2.26', status: 'in_review', platform: 'macos', submittedAt: '2026-12-20T08:38:17.107Z' },
        { version: '0.2.26', status: 'online', platform: 'ios', submittedAt: '2026-12-20T09:00:34.940Z' },
      ],
    })
    const target = await targetFor(db, extensionId)
    await soloTarget(db, target.id)
    await db
      .update(publishTargets)
      .set({ lastReconciledAt: '2026-12-21T02:30:00.000Z' })
      .where(eq(publishTargets.id, target.id))

    const { fetch, calls } = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions') && u.includes('=MAC_OS'),
        respond: () => ({
          status: 200,
          body: {
            data: [
              ascVersion('0.2.26', 'WAITING_FOR_REVIEW'),
              ascVersion('0.2.25', 'READY_FOR_DISTRIBUTION'),
            ],
          },
        }),
      },
      {
        test: (u) => u.includes('/appStoreVersions') && u.includes('=IOS'),
        respond: () => ({
          status: 401,
          body: { errors: [{ status: '401', code: 'NOT_AUTHORIZED', detail: 'should not be called' }] },
        }),
      },
    ])
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, {}, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(calls.some((c) => c.url.includes('=MAC_OS'))).toBe(true)
    expect(calls.some((c) => c.url.includes('=IOS'))).toBe(false)
    expect((await targetFor(db, extensionId)).lastErrorDetail).toBeNull()
    expect(sent).toHaveLength(0)
  })

  it('skips an untracked Safari iOS platform on a macOS-only app (platforms: null) during the sweep even while macOS is in review (Gmail Notifier incident)', async () => {
    const { db, extensionId } = await setupSafariScenario({
      versions: [
        { version: '0.5.12', status: 'online', platform: 'macos' },
        { version: '0.5.13', status: 'in_review', platform: 'macos', submittedAt: '2026-12-17T07:23:19.279Z' },
      ],
    })
    const target = await targetFor(db, extensionId)
    await soloTarget(db, target.id)
    await db
      .update(publishTargets)
      .set({ lastReconciledAt: '2026-12-18T04:30:00.000Z' })
      .where(eq(publishTargets.id, target.id))

    const { fetch, calls } = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions') && u.includes('=MAC_OS'),
        respond: () => ({
          status: 200,
          body: {
            data: [
              ascVersion('0.5.13', 'WAITING_FOR_REVIEW'),
              ascVersion('0.5.12', 'READY_FOR_DISTRIBUTION'),
            ],
          },
        }),
      },
      {
        test: (u) => u.includes('/appStoreVersions') && u.includes('=IOS'),
        respond: () => ({ status: 401, body: { errors: [{ status: '401', code: 'NOT_AUTHORIZED' }] } }),
      },
    ])
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, {}, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(calls.some((c) => c.url.includes('=MAC_OS'))).toBe(true)
    expect(calls.some((c) => c.url.includes('=IOS'))).toBe(false)
    expect(sent).toHaveLength(0)
  })

  it('retries only the errored Safari platform on the sweep and records recovery when it succeeds', async () => {
    const { db, extensionId } = await setupSafariScenario({
      platforms: ['macos', 'ios'],
      versions: [
        { version: '0.2.26', status: 'online', platform: 'macos' },
        { version: '0.2.26', status: 'online', platform: 'ios' },
      ],
    })
    const target = await targetFor(db, extensionId)
    await soloTarget(db, target.id)
    await db
      .update(publishTargets)
      .set({
        lastReconciledAt: '2026-12-21T03:00:13.963Z',
        lastErrorDetail: 'ios: app store connect versions lookup failed (401)',
        lastErrors: [{ platform: 'ios', status: 401, code: 'NOT_AUTHORIZED', message: 'ios failed' }],
        lastErrorAt: '2026-12-21T03:00:14.213Z',
      })
      .where(eq(publishTargets.id, target.id))

    const { fetch, calls } = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.2.26', 'READY_FOR_DISTRIBUTION')] } }),
      },
    ])
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, {}, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(calls.some((c) => c.url.includes('=IOS'))).toBe(true)
    expect(calls.some((c) => c.url.includes('=MAC_OS'))).toBe(false)
    expect((await targetFor(db, extensionId)).lastErrorDetail).toBeNull()
    expect((await targetFor(db, extensionId)).lastErrors).toBeNull()
    expect(await eventsFor(db, extensionId)).toMatchObject([{ type: 'recovered' }])
    expect(sent).toHaveLength(0)
  })

  it('store-scoped reconcile only polls the requested store and leaves sibling stores untouched', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId))
    const dek = await tenantDek(env, tenant!)
    const firefoxCredId = newId('storeCredential')
    await db.insert(storeCredentials).values({
      id: firefoxCredId,
      tenantId,
      store: 'firefox',
      label: 'firefox',
      hint: '0002',
      encryptedPayload: await encryptJson(dek, { jwtIssuer: 'user:1', jwtSecret: 'secret' }),
      keyVersion: tenant!.dekKeyVersion,
    })
    await db.insert(publishTargets).values({
      id: newId('publishTarget'),
      tenantId,
      extensionId,
      store: 'firefox',
      storeItemId: 'addon-slug',
      credentialId: firefoxCredId,
    })
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'firefox',
      version: '1.0.0',
      status: 'online',
    })

    const { fetch, calls } = routedFetch([
      ...chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
      {
        test: (u) => u.includes('addons.mozilla.org'),
        respond: () => ({ status: 500, body: 'should not be called' }),
      },
    ])
    globalThis.fetch = fetch
    const { notifier } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId, extensionId, store: 'chrome' }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(calls.some((c) => c.url.endsWith(':fetchStatus'))).toBe(true)
    expect(calls.some((c) => c.url.includes('addons.mozilla.org'))).toBe(false)
  })
})

describe('runReconciliation — baseline discovery', () => {
  it('records an in-review version the store reports that we have no local row for at all', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({})
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([{ version: '1.0.0', status: 'in_review' }])
    // Unknown when it was actually submitted — left null rather than guessed at "now".
    expect(rows[0]!.submittedAt).toBeNull()
    expect(sent).toHaveLength(0)
  })

  it('discovers live and in-review simultaneously in one tick', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({})
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
          submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    ).fetch

    await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.0.0', status: 'online' },
      { version: '1.1.0', status: 'in_review' },
    ])
  })

  it('does not create a duplicate in_review row when the store reports an already-online version as in-review, and waits instead of uploading into it', async () => {
    // Two real incidents meet here, and the store's API can't tell them apart —
    // both look like PENDING_REVIEW carrying a version we already have online.
    //
    // Scrub v0.0.17 (Chrome): fetchStatus echoed an already-shipped version
    // back as in-review. Inserting a row for it permanently occupied the one
    // in_review slot, since nothing re-examines an in_review row once it
    // exists — so no row is created for this, which is what the assertion on
    // `rows` below pins.
    //
    // Gmail Notifier (Chrome, 2026-08-08): a listing edited by hand put the
    // item into review under the live version. Uploading anyway earned
    // `400 You may not edit or publish an item that is in review` on every
    // single tick.
    //
    // Waiting is the safe side of that ambiguity: if the store really is busy
    // an upload cannot succeed, and if the report is phantom this costs one
    // tick, because storeBusy is re-derived from the store every time and
    // never persisted.
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.1.0' }],
      versions: [
        { version: '1.0.0', status: 'online' },
        { version: '1.1.0', status: 'queued' },
      ],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
          submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 1, errors: 0, skipped: 0 })
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.0.0', status: 'online' },
      { version: '1.1.0', status: 'queued', statusDetail: 'waiting — the store has another submission in review' },
    ])
    expect(calls.some((c) => c.url.endsWith(':upload'))).toBe(false)
    expect(calls.some((c) => c.url.endsWith(':publish'))).toBe(false)
  })

  it('submits the waiting row once the store stops reporting a review', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.1.0' }],
      versions: [
        { version: '1.0.0', status: 'online' },
        { version: '1.1.0', status: 'queued', statusDetail: 'waiting — the store has another submission in review' },
      ],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    ).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toEqual({ processed: 1, submitted: 1, blocked: 0, errors: 0, skipped: 0 })
    // The waiting note clears itself on submit — it must not outlive its cause.
    expect(await versionsFor(db, extensionId)).toMatchObject([
      { version: '1.0.0', status: 'online' },
      { version: '1.1.0', status: 'in_review', statusDetail: null },
    ])
  })
})

describe('runReconciliation — waiting on the exact version already in review', () => {
  it('stays in_review without resubmitting', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.1.0', status: 'in_review', submittedAt: new Date().toISOString() }],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(await versionsFor(db, extensionId)).toMatchObject([{ version: '1.1.0', status: 'in_review' }])
    expect(sent).toHaveLength(0)
  })
})

describe('runReconciliation — approval', () => {
  it('flips the in-review row to online without notifying — the store already emails the tenant', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.1.0', status: 'in_review', submittedAt: new Date().toISOString() }],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    expect(await versionsFor(db, extensionId)).toMatchObject([{ version: '1.1.0', status: 'online' }])
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })
})

describe('runReconciliation — rejection frees the slot for a newer version', () => {
  it('rejects the old row and submits the queued one in the same tick', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.1.0' }, { version: '1.2.0' }],
      versions: [
        { version: '1.1.0', status: 'in_review', submittedAt: new Date().toISOString() },
        { version: '1.2.0', status: 'queued' },
      ],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'REJECTED', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary.submitted).toBe(1)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.1.0', status: 'rejected' },
      { version: '1.2.0', status: 'in_review' },
    ])

    // Only the rejection emails — the follow-up submission is silent.
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toContain('rejected')
    expect(sent[0]!.text).toContain('does not expose rejection reasons via API')
    expect(sent[0]!.text).toContain('https://chrome.google.com/webstore/devconsole/pub-1/item-1/edit')
    expect(sent[0]!.text).not.toContain('paused')
  })

  it('a second consecutive rejection auto-pauses the target instead of submitting the next version', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.1.0' }, { version: '1.2.0' }],
      versions: [
        { version: '1.0.0', status: 'rejected' },
        { version: '1.1.0', status: 'in_review', submittedAt: new Date().toISOString() },
        { version: '1.2.0', status: 'queued' },
      ],
    })
    const { fetch, calls } = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'REJECTED', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    )
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary.submitted).toBe(0)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.0.0', status: 'rejected' },
      { version: '1.1.0', status: 'rejected' },
      // The queued version stays queued — repeat submissions of an
      // unaddressed rejection accrue against the store account.
      { version: '1.2.0', status: 'queued' },
    ])
    expect(calls.some((c) => c.url.endsWith(':publish'))).toBe(false)

    const target = await targetFor(db, extensionId)
    expect(target.enabled).toBe(false)
    expect(target.disabledSource).toBe('auto')
    expect(target.disabledReason).toContain('v1.0.0 and v1.1.0')
    expect(target.disabledAt).not.toBeNull()

    const events = await eventsFor(db, extensionId)
    expect(events.filter((e) => e.type === 'paused')).toHaveLength(1)

    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toContain('rejected')
    expect(sent[0]!.text).toContain('second rejection in a row')
    expect(sent[0]!.text).toContain('re-enable')
  })

  it('a rejection after an accepted version does not pause — fix-forward stays frictionless', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.2.0' }],
      versions: [
        { version: '1.0.0', status: 'rejected' },
        { version: '1.1.0', status: 'online' },
        { version: '1.2.0', status: 'in_review', submittedAt: new Date().toISOString() },
      ],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'REJECTED', distributionChannels: [{ crxVersion: '1.2.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    const target = await targetFor(db, extensionId)
    expect(target.enabled).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).not.toContain('paused')
  })

  it('treats developer-cancelled Safari (DEVELOPER_REJECTED) as skipped, never auto-pauses even after a prior rejection, and unblocks the queued version', async () => {
    // Real incident (Twitter Filter iOS v0.0.73 rejected -> v0.0.77 manually
    // cancelled in ASC -> DEVELOPER_REJECTED, 2026-11-23): treating
    // DEVELOPER_REJECTED as a store rejection triggered back-to-back auto-pause
    // and froze both iOS and macOS v0.0.78.
    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['ios'],
      artifacts: [{ version: '0.0.78' }],
      versions: [
        { platform: 'ios', version: '0.0.69', status: 'online' },
        { platform: 'ios', version: '0.0.73', status: 'rejected' },
        { platform: 'ios', version: '0.0.77', status: 'in_review' },
        { platform: 'ios', version: '0.0.78', status: 'queued' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u, i) => u.includes('/appStoreVersions') && (!i?.method || i.method === 'GET'),
        respond: () => ({
          status: 200,
          body: {
            data: [
              { id: 'v77', attributes: { versionString: '0.0.77', appVersionState: 'DEVELOPER_REJECTED' } },
              { id: 'v69', attributes: { versionString: '0.0.69', appVersionState: 'READY_FOR_DISTRIBUTION' } },
            ],
          },
        }),
      },
      {
        test: (u) => u.includes('/builds'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '0.0.69', status: 'online' },
      { version: '0.0.73', status: 'rejected' },
      { version: '0.0.77', status: 'skipped', statusDetail: 'cancelled in store console' },
      { version: '0.0.78', status: 'queued' },
    ])
    const [target] = await db.select().from(publishTargets).where(eq(publishTargets.extensionId, extensionId))
    expect(target!.enabled).toBe(true)
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('treats Chrome CANCELLED as skipped (not rejected), never auto-pauses, and submits the queued version on the same tick', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.2.0' }],
      versions: [
        { version: '1.0.0', status: 'rejected' },
        { version: '1.1.0', status: 'in_review' },
        { version: '1.2.0', status: 'queued' },
      ],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'CANCELLED', distributionChannels: [{ crxVersion: '1.1.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary.submitted).toBe(1)
    expect(await versionsFor(db, extensionId)).toMatchObject([
      { version: '1.0.0', status: 'rejected' },
      { version: '1.1.0', status: 'skipped', statusDetail: 'cancelled in store console' },
      { version: '1.2.0', status: 'in_review' },
    ])
    const [target] = await db.select().from(publishTargets).where(eq(publishTargets.extensionId, extensionId))
    expect(target!.enabled).toBe(true)
    expect(sent).toHaveLength(0)
  })
})

describe('runReconciliation — phantom in-review row self-heals', () => {
  it('does not skip a Chrome in_review row when fetchStatus omits submittedItemRevisionStatus', async () => {
    // Real incident (Twitter Filter v0.0.77, 2026-11-22/23): Google's v2
    // :fetchStatus returned only publishedItemRevisionStatus (omitting
    // submittedItemRevisionStatus completely) while the item was genuinely
    // Pending review in Developer Console. Treating omission as authoritative
    // wiped 0.0.77 to `skipped` on the next 30-min tick.
    const oldEnough = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '0.0.77' }, { version: '0.0.78' }],
      versions: [
        { version: '0.0.76', status: 'online' },
        { version: '0.0.77', status: 'in_review', submittedAt: oldEnough },
        { version: '0.0.78', status: 'queued' },
      ],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.0.76' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 1, errors: 0, skipped: 0 })
    expect(await versionsFor(db, extensionId)).toMatchObject([
      { version: '0.0.76', status: 'online' },
      { version: '0.0.77', status: 'in_review' },
      { version: '0.0.78', status: 'queued' },
    ])
    expect(sent).toHaveLength(0)
  })

  it('does not skip an in_review row when reviewStatus is pending even if crxVersion is missing', async () => {
    const oldEnough = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '0.0.77' }],
      versions: [{ version: '0.0.77', status: 'in_review', submittedAt: oldEnough }],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [] },
        },
      }),
    ).fetch

    await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(await versionsFor(db, extensionId)).toMatchObject([{ version: '0.0.77', status: 'in_review' }])
  })

  it('keeps a queued Chrome version waiting (no error email) when upload returns 400 NOT_UPDATEABLE (in review)', async () => {
    // Real incident (Twitter Filter v0.0.78, 2026-11-23): after 0.0.77 was
    // skipped and :fetchStatus still omitted submittedItemRevisionStatus,
    // uploading 0.0.78 hit 400 NOT_UPDATEABLE ("You may not edit or publish an
    // item that is in review."). That means the store is busy, not broken.
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '0.0.78' }],
      versions: [
        { version: '0.0.76', status: 'online' },
        { version: '0.0.78', status: 'queued' },
      ],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '0.0.76' }] },
        },
        uploadResponse: {
          status: 400,
          body: {
            error: {
              code: 400,
              message: 'You may not edit or publish an item that is in review.',
              status: 'FAILED_PRECONDITION',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                  reason: 'NOT_UPDATEABLE',
                  domain: 'chromewebstore.googleapis.com',
                },
              ],
            },
          },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(await versionsFor(db, extensionId)).toMatchObject([
      { version: '0.0.76', status: 'online' },
      { version: '0.0.78', status: 'queued', statusDetail: 'waiting — Chrome Web Store reports an item is already in review' },
    ])
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('skips a local in_review row the store authoritatively has no record of (Safari), and submits the queued one behind it', async () => {
    const oldEnough = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      artifacts: [{ version: '1.1.0' }, { version: '1.2.0' }],
      versions: [
        { platform: 'macos', version: '1.1.0', status: 'in_review', submittedAt: oldEnough },
        { platform: 'macos', version: '1.2.0', status: 'queued' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u, i) => u.includes('/appStoreVersions') && (!i?.method || i.method === 'GET'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u) => u.includes('/builds'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '1.1.0', status: 'skipped' },
      { version: '1.2.0', status: 'queued' },
    ])
    expect(sent).toHaveLength(0)
  })

  it('leaves a freshly-submitted in_review row alone even if the store reports nothing yet (Safari)', async () => {
    const justNow = new Date(Date.now() - 60 * 1000).toISOString()
    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      versions: [{ platform: 'macos', version: '1.1.0', status: 'in_review', submittedAt: justNow }],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u, i) => u.includes('/appStoreVersions') && (!i?.method || i.method === 'GET'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
    ]).fetch
    const { notifier } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([{ version: '1.1.0', status: 'in_review' }])
  })

  it("leaves an in_review row with no submittedAt alone — age can't be judged, so it is not eligible", async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      versions: [{ platform: 'macos', version: '1.1.0', status: 'in_review' }],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u, i) => u.includes('/appStoreVersions') && (!i?.method || i.method === 'GET'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
    ]).fetch
    const { notifier } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([{ version: '1.1.0', status: 'in_review' }])
  })
})

describe('runReconciliation — blocked (no auto-withdraw)', () => {
  const scenario = {
    artifacts: [{ version: '1.0.0' }, { version: '1.1.0' }],
    versions: [
      { version: '1.0.0', status: 'in_review' as const, submittedAt: new Date().toISOString() },
      { version: '1.1.0', status: 'queued' as const },
    ],
  }
  const pendingFetchStatus = {
    submittedItemRevisionStatus: { state: 'PENDING_REVIEW', distributionChannels: [{ crxVersion: '1.0.0' }] },
  }

  it('blocks without calling cancelSubmission — never cancels an in-review version', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario(scenario)
    const { fetch, calls } = routedFetch(chromeRoutes({ fetchStatus: pendingFetchStatus }))
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 1, errors: 0, skipped: 0 })
    expect(await versionsFor(db, extensionId)).toMatchObject([
      { version: '1.0.0', status: 'in_review' },
      { version: '1.1.0', status: 'queued' },
    ])
    expect(calls.some((c) => c.url.endsWith(':cancelSubmission'))).toBe(false)
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('leaves both rows untouched across repeated ticks while it stays blocked', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario(scenario)
    globalThis.fetch = routedFetch(chromeRoutes({ fetchStatus: pendingFetchStatus })).fetch

    await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    const first = await versionsFor(db, extensionId)
    await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    const second = await versionsFor(db, extensionId)

    expect(second.map((v) => ({ version: v.version, status: v.status, updatedAt: v.updatedAt }))).toEqual(
      first.map((v) => ({ version: v.version, status: v.status, updatedAt: v.updatedAt })),
    )
  })
})

describe('runReconciliation — failure isolation', () => {
  it('marks an invalid credential as a target-level error without any network call, and does not affect other tenants', async () => {
    const bad = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
      credentialStatus: 'invalid',
    })
    const good = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch

    // No tenant filter — simulates a real cron sweep across everyone. Other
    // test files' leftover rows share this file's D1 storage (isolation is
    // per-file, not per-test, in this harness), so assertions below are
    // scoped to these two extensions rather than global summary totals.
    await runReconciliation(env, good.db, {}, recordingNotifier().notifier)

    const badTarget = await targetFor(good.db, bad.extensionId)
    expect(badTarget.lastErrorDetail).toMatch(/failed verification/)
    expect(badTarget.lastErrors).toMatchObject([{ platform: null, status: null, code: null }])
    expect((await eventsFor(good.db, bad.extensionId))[0]).toMatchObject({ type: 'error' })
    expect(await versionsFor(good.db, bad.extensionId)).toMatchObject([{ version: '1.0.0', status: 'queued' }])

    expect(await versionsFor(good.db, good.extensionId)).toMatchObject([{ version: '1.0.0', status: 'in_review' }])
  })

  it('records the error event and email once on transition, not again on every failing tick', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
      credentialStatus: 'invalid',
    })
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    await runReconciliation(env, db, { tenantId }, notifier)
    await runReconciliation(env, db, { tenantId }, notifier)

    expect((await eventsFor(db, extensionId)).map((e) => e.type)).toEqual(['error'])
    expect(sent).toHaveLength(1)
    // Invalid credential — never decrypted, so no publisherId; falls back
    // to the public listing rather than omit a link entirely.
    expect(sent[0]!.text).toContain('https://chromewebstore.google.com/detail/item-1')
    // The freshest failure detail still lands on the target every tick.
    expect((await targetFor(db, extensionId)).lastErrorDetail).toMatch(/failed verification/)
  })

  it('records a recovered event (no email) when an erroring target succeeds again', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    // Seed the "was erroring" state directly, as if a previous tick failed.
    await db
      .update(publishTargets)
      .set({ lastErrorDetail: 'chrome fetchStatus failed (503)', lastErrorAt: new Date().toISOString() })
      .where(eq(publishTargets.extensionId, extensionId))
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    ).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    expect((await eventsFor(db, extensionId)).map((e) => e.type)).toEqual(['recovered'])
    expect((await targetFor(db, extensionId)).lastErrorDetail).toBeNull()
    expect(sent).toHaveLength(0)

    // Staying healthy is steady state — no second recovered event.
    await runReconciliation(env, db, { tenantId }, notifier)
    expect((await eventsFor(db, extensionId)).map((e) => e.type)).toEqual(['recovered'])
  })

  it('reports a missing R2 object as an error without crashing the whole tick', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({})
    // Insert an artifact + queued row whose R2 object was never actually written.
    const artifactId = newId('artifact')
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: '1.0.0',
      store: null,
      source: 'cli_upload',
      r2Key: 'artifacts/does/not/exist.zip',
      sha256: 'b'.repeat(64),
      size: 4,
    })
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'chrome',
      version: '1.0.0',
      status: 'queued',
      artifactId,
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 1, skipped: 0 })
    const target = await targetFor(db, extensionId)
    expect(target.lastErrorDetail).toMatch(/missing from R2/)
  })

  it('fetches a companion source object and submits successfully when it exists', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({})
    const artifactId = newId('artifact')
    const r2Key = `artifacts/${tenantId}/${extensionId}/1.0.0/universal.zip`
    const sourceR2Key = `artifacts/${tenantId}/${extensionId}/1.0.0/universal-source.zip`
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: '1.0.0',
      store: null,
      source: 'cli_upload',
      r2Key,
      sourceR2Key,
      sha256: 'b'.repeat(64),
      size: 4,
    })
    await env.ARTIFACTS.put(r2Key, new Uint8Array([1, 2, 3, 4]))
    await env.ARTIFACTS.put(sourceR2Key, new Uint8Array([5, 6, 7, 8]))
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'chrome',
      version: '1.0.0',
      status: 'queued',
      artifactId,
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch

    // Chrome's own adapter ignores the extra sourceArtifact — this proves
    // the reconcile-level plumbing (fetch the companion object, thread it
    // through) works without erroring, independent of what the adapter does
    // with it. packages/store-adapters/test/firefox.test.ts covers the
    // adapter side that actually uses it.
    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toEqual({ processed: 1, submitted: 1, blocked: 0, errors: 0, skipped: 0 })
  })

  it('reports a missing companion source object as an error without crashing the whole tick', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({})
    const artifactId = newId('artifact')
    const r2Key = `artifacts/${tenantId}/${extensionId}/1.0.0/universal.zip`
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: '1.0.0',
      store: null,
      source: 'cli_upload',
      r2Key,
      sourceR2Key: 'artifacts/does/not/exist-source.zip',
      sha256: 'b'.repeat(64),
      size: 4,
    })
    await env.ARTIFACTS.put(r2Key, new Uint8Array([1, 2, 3, 4]))
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'chrome',
      version: '1.0.0',
      status: 'queued',
      artifactId,
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 1, skipped: 0 })
    const target = await targetFor(db, extensionId)
    expect(target.lastErrorDetail).toMatch(/source artifact object missing from R2/)
  })
})

// ES256 test key for the safari adapter's real JWT signing.
async function makeP8(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
  ])) as CryptoKeyPair
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer)
  let binary = ''
  for (const b of pkcs8) binary += String.fromCharCode(b)
  return `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----`
}

interface SafariVersionSeed {
  version: string
  status: DeploymentVersion['status']
  platform: 'macos' | 'ios'
  submittedAt?: string
}

async function setupSafariScenario(
  opts: { artifacts?: { version: string }[]; versions?: SafariVersionSeed[]; platforms?: string[] } = {},
) {
  const db = createDb(env.DB)
  const tenantId = newId('tenant')
  const dekInfo = await provisionTenantDek(env)
  await db.insert(tenants).values({
    id: tenantId,
    name: 't',
    email: 't@test.com',
    dekEncrypted: dekInfo.dekEncrypted,
    dekKeyVersion: dekInfo.dekKeyVersion,
  })
  const extensionId = newId('extension')
  await db.insert(extensions).values({
    id: extensionId,
    tenantId,
    name: 'Ext',
  })
  const dek = await tenantDek(env, dekInfo)
  const encryptedPayload = await encryptJson(dek, { keyId: 'K1', issuerId: 'iss-1', privateKeyP8: await makeP8() })
  const credentialId = newId('storeCredential')
  await db.insert(storeCredentials).values({
    id: credentialId,
    tenantId,
    store: 'safari',
    label: 'safari',
    hint: 'K1K1',
    encryptedPayload,
    keyVersion: dekInfo.dekKeyVersion,
  })
  await db.insert(publishTargets).values({
    id: newId('publishTarget'),
    tenantId,
    extensionId,
    store: 'safari',
    storeItemId: 'app-1',
    platforms: opts.platforms ?? null,
    credentialId,
  })
  const artifactIdByVersion = new Map<string, string>()
  for (const a of opts.artifacts ?? []) {
    const r2Key = `artifacts/${tenantId}/${extensionId}/${a.version}/universal.zip`
    const artifactId = newId('artifact')
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: a.version,
      store: null,
      source: 'cli_upload',
      r2Key,
      sha256: 'a'.repeat(64),
      size: 4,
    })
    await env.ARTIFACTS.put(r2Key, new Uint8Array([1, 2, 3, 4]))
    artifactIdByVersion.set(a.version, artifactId)
  }
  for (const v of opts.versions ?? []) {
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'safari',
      platform: v.platform,
      version: v.version,
      status: v.status,
      artifactId: v.status === 'queued' ? (artifactIdByVersion.get(v.version) ?? null) : null,
      submittedAt: v.submittedAt,
    })
  }
  return { db, tenantId, extensionId }
}

function ascVersion(versionString: string, appVersionState: string) {
  return { attributes: { versionString, appVersionState } }
}

describe('runReconciliation — safari per-platform lifecycles', () => {
  it('retries a version stuck as a PREPARE_FOR_SUBMISSION draft from an earlier failed attempt, instead of mistaking it for already submitted', async () => {
    // Reproduces a real incident: a prior submit() attempt got as far as
    // creating the appStoreVersion and attaching the build, then failed at
    // the review-submission step, leaving a bare editable draft at ASC. The
    // row is still 'queued' in our DB. getState() must not surface that
    // draft as "in review" (PREPARE_FOR_SUBMISSION is excluded from the
    // filter query entirely) — otherwise decide() would treat it as already
    // submitted and never retry, silently stalling forever.
    const { db, tenantId, extensionId } = await setupSafariScenario({
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.2', status: 'queued', platform: 'macos' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      { test: (u) => u.includes('/v1/builds'), respond: () => ({ status: 200, body: { data: [{ id: 'build-1' }] } }) },
      // The stuck draft is found here — submit()'s version lookup asks for
      // the platform's editable slot, which is exactly what the draft is.
      {
        test: (u) => u.includes('PREPARE_FOR_SUBMISSION'),
        respond: () => ({ status: 200, body: { data: [{ id: 'ver-1', attributes: { versionString: '0.0.2' } }] } }),
      },
      {
        test: (u, i) => u.includes('/relationships/build') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('appStoreVersionLocalizations') && u.includes('/ver-1/'),
        respond: () => ({ status: 200, body: { data: [{ id: 'loc-1', attributes: { whatsNew: null } }] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersionLocalizations/loc-1') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('reviewSubmissions') && u.includes('READY_FOR_REVIEW'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions') && i?.method === 'POST',
        respond: () => ({ status: 201, body: { data: { id: 'sub-1' } } }),
      },
      {
        test: (u) => u.includes('/reviewSubmissions/sub-1/items'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissionItems') && i?.method === 'POST',
        respond: () => ({ status: 201, body: {} }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions/sub-1') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
    ]).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toMatchObject({ submitted: 1, errors: 0 })

    const macos = (await versionsFor(db, extensionId)).find((v) => v.version === '0.0.2' && v.platform === 'macos')!
    expect(macos.status).toBe('in_review')
    expect(macos.submittedAt).not.toBeNull()
  })

  it('waits (queued, no error) while the macOS build has not appeared in ASC yet', async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.2', status: 'queued', platform: 'macos' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      { test: (u) => u.includes('/v1/builds'), respond: () => ({ status: 200, body: { data: [] } }) },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary.errors).toBe(0)
    expect(summary.submitted).toBe(0)

    const rows = await versionsFor(db, extensionId)
    const queued = rows.find((v) => v.version === '0.0.2')!
    expect(queued.status).toBe('queued')
    expect(queued.statusDetail).toMatch(/waiting for a processed macos build/)
    expect((await eventsFor(db, extensionId)).filter((e) => e.type === 'error')).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('submits the macOS lifecycle once its build exists, without touching the untracked iOS lifecycle', async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.2', status: 'queued', platform: 'macos' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      { test: (u) => u.includes('/v1/builds'), respond: () => ({ status: 200, body: { data: [{ id: 'build-1' }] } }) },
      {
        test: (u) => u.includes('PREPARE_FOR_SUBMISSION'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersions') && i?.method === 'POST',
        respond: () => ({ status: 201, body: { data: { id: 'ver-1' } } }),
      },
      {
        test: (u, i) => u.includes('/relationships/build') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('appStoreVersionLocalizations') && u.includes('/ver-1/'),
        respond: () => ({ status: 200, body: { data: [{ id: 'loc-1', attributes: { whatsNew: null } }] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersionLocalizations/loc-1') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('reviewSubmissions') && u.includes('READY_FOR_REVIEW'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions') && i?.method === 'POST',
        respond: () => ({ status: 201, body: { data: { id: 'sub-1' } } }),
      },
      {
        test: (u) => u.includes('/reviewSubmissions/sub-1/items'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissionItems') && i?.method === 'POST',
        respond: () => ({ status: 201, body: {} }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions/sub-1') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toMatchObject({ submitted: 1, errors: 0 })

    const rows = await versionsFor(db, extensionId)
    const macos = rows.find((v) => v.version === '0.0.2' && v.platform === 'macos')!
    expect(macos.status).toBe('in_review')
    expect(macos.submittedAt).not.toBeNull()
    // The iOS lifecycle was never observed to exist — no phantom rows.
    expect(rows.filter((v) => v.platform === 'ios')).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('never polls a platform the target declared it does not have', async () => {
    // A target with platforms: ['macos'] (e.g. a macOS-only Safari app) must
    // not poll appStoreVersions for iOS at all — providing no IOS route means
    // routedFetch throws "no stub route" if reconcile tries anyway.
    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      versions: [{ version: '0.0.1', status: 'online', platform: 'macos' }],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
    ]).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toMatchObject({ submitted: 0, errors: 0 })
    expect((await versionsFor(db, extensionId)).filter((v) => v.platform === 'ios')).toHaveLength(0)
  })

  it('submits with no real artifact at all — safari pins a version with r2Key/sha256 empty, and reconcile never touches R2 for it', async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      versions: [{ version: '0.0.1', status: 'online', platform: 'macos' }],
    })
    // Mirrors what routes/artifacts.ts now creates for a fileless safari push
    // (requiresArtifact: false) — r2Key/sha256 stay NOT NULL at the DB level,
    // so this is '' rather than null (see migration 0007's comment).
    const artifactId = newId('artifact')
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: '0.0.2',
      store: 'safari',
      source: 'cli_upload',
      r2Key: '',
      sha256: '',
      size: 0,
    })
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'safari',
      platform: 'macos',
      version: '0.0.2',
      status: 'queued',
      artifactId,
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      { test: (u) => u.includes('/v1/builds'), respond: () => ({ status: 200, body: { data: [{ id: 'build-1' }] } }) },
      {
        test: (u) => u.includes('PREPARE_FOR_SUBMISSION'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersions') && i?.method === 'POST',
        respond: () => ({ status: 201, body: { data: { id: 'ver-1' } } }),
      },
      {
        test: (u, i) => u.includes('/relationships/build') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('appStoreVersionLocalizations') && u.includes('/ver-1/'),
        respond: () => ({ status: 200, body: { data: [{ id: 'loc-1', attributes: { whatsNew: null } }] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersionLocalizations/loc-1') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('reviewSubmissions') && u.includes('READY_FOR_REVIEW'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions') && i?.method === 'POST',
        respond: () => ({ status: 201, body: { data: { id: 'sub-1' } } }),
      },
      {
        test: (u) => u.includes('/reviewSubmissions/sub-1/items'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissionItems') && i?.method === 'POST',
        respond: () => ({ status: 201, body: {} }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions/sub-1') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
    ]).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    // Nothing was ever written to R2 for this artifact — if reconcile tried
    // to fetch it anyway (ignoring the null r2Key), the object would come
    // back missing and this would surface as an error instead.
    expect(summary).toEqual({ processed: 1, submitted: 1, blocked: 0, errors: 0, skipped: 0 })
  })

  it('one platform failing does not stop its sibling from submitting', async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.2', status: 'queued', platform: 'macos' },
        { version: '0.0.1', status: 'online', platform: 'ios' },
        { version: '0.0.2', status: 'queued', platform: 'ios' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
      {
        test: (u) => u.includes('versionString,appVersionState') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [ascVersion('0.0.1', 'READY_FOR_DISTRIBUTION')] } }),
      },
      {
        test: (u) => u.includes('/v1/builds') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [{ id: 'build-mac' }] } }),
      },
      {
        test: (u) => u.includes('/v1/builds') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [{ id: 'build-ios' }] } }),
      },
      {
        test: (u) => u.includes('PREPARE_FOR_SUBMISSION') && u.includes('=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u) => u.includes('PREPARE_FOR_SUBMISSION') && u.includes('=IOS'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersions') && i?.method === 'POST' && String(i.body).includes('MAC_OS'),
        respond: () => ({ status: 201, body: { data: { id: 'ver-mac' } } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersions') && i?.method === 'POST' && String(i.body).includes('IOS'),
        respond: () => ({ status: 201, body: { data: { id: 'ver-ios' } } }),
      },
      {
        test: (u, i) => u.includes('/appStoreVersions/ver-mac/relationships/build') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u, i) => u.includes('/appStoreVersions/ver-ios/relationships/build') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      // macOS's own localizations lookup fails with a non-transient 400 — this
      // platform's only failure (4xx alerts immediately; 5xx delay is tested
      // in its own suite below).
      {
        test: (u) => u.includes('/appStoreVersions/ver-mac/appStoreVersionLocalizations'),
        respond: () => ({ status: 400, body: 'boom' }),
      },
      {
        test: (u) => u.includes('/appStoreVersions/ver-ios/appStoreVersionLocalizations'),
        respond: () => ({ status: 200, body: { data: [{ id: 'loc-ios', attributes: { whatsNew: null } }] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersionLocalizations/loc-ios') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
      {
        test: (u) => u.includes('reviewSubmissions') && u.includes('READY_FOR_REVIEW'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions') && i?.method === 'POST',
        respond: () => ({ status: 201, body: { data: { id: 'sub-ios' } } }),
      },
      {
        test: (u) => u.includes('/reviewSubmissions/sub-ios/items'),
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissionItems') && i?.method === 'POST',
        respond: () => ({ status: 201, body: {} }),
      },
      {
        test: (u, i) => u.endsWith('/v1/reviewSubmissions/sub-ios') && i?.method === 'PATCH',
        respond: () => ({ status: 200, body: {} }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toMatchObject({ errors: 1 })

    const rows = await versionsFor(db, extensionId)
    const ios = rows.find((v) => v.version === '0.0.2' && v.platform === 'ios')!
    expect(ios.status).toBe('in_review')
    expect(ios.submittedAt).not.toBeNull()
    const macos = rows.find((v) => v.version === '0.0.2' && v.platform === 'macos')!
    expect(macos.status).toBe('queued')

    const target = await targetFor(db, extensionId)
    expect(target.lastErrorDetail).toMatch(/macos: .*localizations lookup failed/)
    // Structured too: only macOS failed, so only macOS carries an error, and
    // the HTTP status survives as data.
    expect(target.lastErrors).toEqual([
      {
        platform: 'macos',
        status: 400,
        code: null,
        message: expect.stringMatching(/^localizations lookup failed \(400\)/),
      },
    ])

    const events = await eventsFor(db, extensionId)
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1)
    expect(events.filter((e) => e.type === 'recovered')).toHaveLength(0)
    // The failing platform emails; the sibling's successful submission is
    // silent (visible above as the macos in_review row instead).
    expect(sent.some((n) => n.subject.includes('publishing error'))).toBe(true)
    expect(sent.some((n) => n.subject.includes('submitted'))).toBe(false)
  })
})

describe('runReconciliation — error email formatting', () => {
  it('summarizes a verbose/truncated Chrome Web Store 400 JSON body in the error email while keeping raw detail in D1', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '0.0.77' }],
      versions: [{ version: '0.0.77', status: 'queued' }],
    })
    const cwsErrorBody = JSON.stringify(
      {
        error: {
          code: 400,
          message:
            'Your submission does not meet the requirements to be published in the store. Check the Developer Dashboard for steps to resolve.',
          status: 'INVALID_ARGUMENT',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'INVALID_ITEM_METADATA',
              domain: 'chromewebstore.googleapis.com',
              metadata: {
                itemId: 'ejhilomfbamkbfehkjbhemkpaghpcglj',
                publisherId: '52e331b5-7add-4233-b6a1-a655b560dc50',
              },
            },
            {
              '@type': 'type.googleapis.com/google.rpc.LocalizedMessage',
              locale: 'en-US',
              message:
                'Your submission does not meet the requirements to be published in the store. Check the Developer Dashboard for steps to resolve.',
            },
            {
              '@type': 'type.googleapis.com/google.rpc.Help',
              links: [
                {
                  description: 'Edit Item Link',
                  url: 'https://chrome.google.com/webstore/devconsole/52e331b5-7add-4233-b6a1-a655b560dc50/ejhilomfbamkbfehkjbhemkpaghpcglj/edit',
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    )
    expect(cwsErrorBody.length).toBeGreaterThan(1000)

    const routes = chromeRoutes().map((r) =>
      r.test('https://chromewebstore.googleapis.com/v2/publishers/pub-1/items/item-1:publish', { method: 'POST' })
        ? {
            test: (u: string, i?: RequestInit) => u.endsWith(':publish') && i?.method === 'POST',
            respond: () => ({ status: 400, body: cwsErrorBody }),
          }
        : r,
    )
    globalThis.fetch = routedFetch(routes).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toMatchObject({ errors: 1 })

    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toBe('⚠️ Ext v0.0.77 publishing error on Chrome Web Store')
    expect(sent[0]!.text).toContain(
      'The store rejected the request (400): Your submission does not meet the requirements to be published in the store. Check the Developer Dashboard for steps to resolve.',
    )
    expect(sent[0]!.text).not.toContain('google.rpc.ErrorInfo')
    expect(sent[0]!.text).not.toContain('INVALID_ITEM_METADATA')

    const target = await targetFor(db, extensionId)
    expect(target.lastErrorDetail).toContain('publish failed (400):')
    expect(target.lastErrorDetail).toContain('INVALID_ITEM_METADATA')
  })

  it('summarizes App Store Connect JSON:API errors with platform prefix in the error email', async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.2', status: 'queued', platform: 'macos' },
        { version: '0.0.1', status: 'online', platform: 'ios' },
      ],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u, i) =>
          u.includes('/appStoreVersions') && u.includes('PREPARE_FOR_SUBMISSION') && (i?.method ?? 'GET') === 'GET',
        respond: () => ({ status: 200, body: { data: [] } }),
      },
      {
        test: (u, i) =>
          u.includes('/appStoreVersions') && u.includes('filter[platform]=MAC_OS') && (i?.method ?? 'GET') === 'GET',
        respond: () => ({
          status: 200,
          body: {
            data: [{ id: 'v-mac-1', attributes: { versionString: '0.0.1', appStoreState: 'READY_FOR_DISTRIBUTION' } }],
          },
        }),
      },
      {
        test: (u, i) =>
          u.includes('/appStoreVersions') && u.includes('filter[platform]=IOS') && (i?.method ?? 'GET') === 'GET',
        respond: () => ({
          status: 200,
          body: {
            data: [{ id: 'v-ios-1', attributes: { versionString: '0.0.1', appStoreState: 'READY_FOR_DISTRIBUTION' } }],
          },
        }),
      },
      {
        test: (u) => u.includes('/builds') && u.includes('filter[preReleaseVersion.platform]=MAC_OS'),
        respond: () => ({ status: 200, body: { data: [{ id: 'b-mac-2', attributes: { processingState: 'VALID' } }] } }),
      },
      {
        test: (u, i) => u.endsWith('/v1/appStoreVersions') && i?.method === 'POST',
        respond: () => ({
          status: 409,
          body: {
            errors: [
              {
                id: 'req-1',
                status: '409',
                code: 'STATE_ERROR',
                title: 'The request cannot be fulfilled because of the state of another resource.',
                detail: 'You cannot create a new version of the App in the current state.',
              },
            ],
          },
        }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain(
      'macos: The store rejected the request (409): You cannot create a new version of the App in the current state.',
    )
    expect(sent[0]!.text).not.toContain('"STATE_ERROR"')
    const target = await targetFor(db, extensionId)
    expect(target.lastErrorDetail).toContain('STATE_ERROR')
  })
})

describe('queueLatestArtifact — platform-aware', () => {
  it('queues only for lifecycles where the version is newer, and never invents platforms', async () => {
    const { db, tenantId, extensionId } = await setupSafariScenario({
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.3', status: 'online', platform: 'ios' },
      ],
    })
    await queueLatestArtifact(db, tenantId, extensionId, 'safari')
    const rows = await versionsFor(db, extensionId)
    const queued = rows.filter((v) => v.status === 'queued')
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ version: '0.0.2', platform: 'macos' })
  })

  it('isVersionRegression accepts a push that helps at least one platform, rejects one that helps none', async () => {
    const { db, extensionId } = await setupSafariScenario({
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.3', status: 'online', platform: 'ios' },
      ],
    })
    expect(await isVersionRegression(db, extensionId, 'safari', '0.0.2')).toBe(false) // newer for macos
    expect(await isVersionRegression(db, extensionId, 'safari', '0.0.1')).toBe(true) // newer for nothing
    expect(await isVersionRegression(db, extensionId, 'safari', '0.0.4')).toBe(false) // newer everywhere
  })
  it('respects declared target.platforms when queueing — handles new platforms and excludes removed ones', async () => {
    // 1. Target narrowed to ['macos'] even with historical ios row → only macos gets queued.
    const narrowed = await setupSafariScenario({
      platforms: ['macos'],
      artifacts: [{ version: '0.0.2' }],
      versions: [
        { version: '0.0.1', status: 'online', platform: 'macos' },
        { version: '0.0.1', status: 'online', platform: 'ios' },
      ],
    })
    await queueLatestArtifact(narrowed.db, narrowed.tenantId, narrowed.extensionId, 'safari')
    const narrowedQueued = (await versionsFor(narrowed.db, narrowed.extensionId)).filter((v) => v.status === 'queued')
    expect(narrowedQueued).toMatchObject([{ version: '0.0.2', platform: 'macos' }])

    // 2. Target expanded to ['macos', 'ios'] with only historical macos row → both macos and ios get queued.
    const expanded = await setupSafariScenario({
      platforms: ['macos', 'ios'],
      artifacts: [{ version: '0.0.2' }],
      versions: [{ version: '0.0.1', status: 'online', platform: 'macos' }],
    })
    await queueLatestArtifact(expanded.db, expanded.tenantId, expanded.extensionId, 'safari')
    const expandedQueued = (await versionsFor(expanded.db, expanded.extensionId))
      .filter((v) => v.status === 'queued')
      .map((v) => v.platform)
      .sort()
    expect(expandedQueued).toEqual(['ios', 'macos'])
  })
})

describe('runReconciliation — transient error delay and same-cause email aggregation', () => {
  const asc500Body = {
    errors: [
      {
        status: '500',
        code: 'UNEXPECTED_ERROR',
        title: 'An unexpected error occurred.',
        detail: 'An unexpected error occurred on the server side.',
      },
    ],
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it('delays email for transient 5xx until failure persists past the grace window, then sends once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.parse('2026-12-08T15:00:00.000Z')
    vi.setSystemTime(start)

    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      versions: [{ version: '0.2.19', status: 'in_review', platform: 'macos', submittedAt: '2026-12-08T07:00:00.000Z' }],
    })
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions'),
        respond: () => ({ status: 500, body: asc500Body }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    // Tick 1 (15:00): records error in D1 for dashboard visibility, but holds email.
    const first = await runReconciliation(env, db, { tenantId }, notifier)
    expect(first).toMatchObject({ errors: 1 })
    expect((await targetFor(db, extensionId)).lastErrorDetail).toContain('UNEXPECTED_ERROR')
    expect(sent).toHaveLength(0)

    // Rapid follow-up 2 minutes later (e.g. overlapping push queue job): still holds email.
    vi.setSystemTime(start + 2 * 60 * 1000)
    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(0)

    // Tick 2 at 15:30 (30 min later): still failing with 500 -> now sends 1 email.
    vi.setSystemTime(start + 30 * 60 * 1000)
    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toBe('⚠️ Ext publishing error on App Store')
    expect(sent[0]!.text).toContain('The store had a server error')

    // Tick 3 at 16:00: still failing -> already notified, no duplicate email.
    vi.setSystemTime(start + 60 * 60 * 1000)
    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(1)
  }, 20_000)

  it('sends zero emails when a transient 5xx recovers on the next tick', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.parse('2026-12-08T15:00:00.000Z')
    vi.setSystemTime(start)

    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      versions: [{ version: '0.2.19', status: 'in_review', platform: 'macos', submittedAt: '2026-12-08T07:00:00.000Z' }],
    })
    let failing = true
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions'),
        respond: () =>
          failing
            ? { status: 500, body: asc500Body }
            : { status: 200, body: { data: [ascVersion('0.2.19', 'IN_REVIEW')] } },
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    expect((await targetFor(db, extensionId)).lastErrorDetail).not.toBeNull()
    expect(sent).toHaveLength(0)

    failing = false
    vi.setSystemTime(start + 30 * 60 * 1000)
    await runReconciliation(env, db, { tenantId }, notifier)
    expect((await targetFor(db, extensionId)).lastErrorDetail).toBeNull()
    expect(sent).toHaveLength(0)
  }, 20_000)

  it('aggregates multiple targets hitting the same store outage into a single summary email', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.parse('2026-12-08T15:00:00.000Z')
    vi.setSystemTime(start)

    // One tenant, one Safari credential, three active extensions (Redirector, BilingualTube, Clean Twitter).
    const { db, tenantId, extensionId: ext1Id } = await setupSafariScenario({
      platforms: ['macos', 'ios'],
      versions: [
        { version: '0.17.16', status: 'in_review', platform: 'macos', submittedAt: '2026-12-08T10:00:00.000Z' },
        { version: '0.17.16', status: 'in_review', platform: 'ios', submittedAt: '2026-12-08T10:00:00.000Z' },
      ],
    })
    await db.update(extensions).set({ name: 'Redirector' }).where(eq(extensions.id, ext1Id))
    const credId = (await targetFor(db, ext1Id)).credentialId

    const ext2Id = newId('extension')
    await db.insert(extensions).values({ id: ext2Id, tenantId, name: 'BilingualTube' })
    await db.insert(publishTargets).values({
      id: newId('publishTarget'),
      tenantId,
      extensionId: ext2Id,
      store: 'safari',
      storeItemId: '6757694666',
      platforms: ['macos'],
      credentialId: credId,
    })
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId: ext2Id,
      store: 'safari',
      platform: 'macos',
      version: '0.2.19',
      status: 'in_review',
      submittedAt: '2026-12-08T07:00:00.000Z',
    })

    const ext3Id = newId('extension')
    await db.insert(extensions).values({ id: ext3Id, tenantId, name: 'Clean Twitter' })
    await db.insert(publishTargets).values({
      id: newId('publishTarget'),
      tenantId,
      extensionId: ext3Id,
      store: 'safari',
      storeItemId: '6752027292',
      platforms: ['macos', 'ios'],
      credentialId: credId,
    })
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId: ext3Id,
      store: 'safari',
      platform: 'macos',
      version: '0.19.14',
      status: 'in_review',
      submittedAt: '2026-12-08T10:00:00.000Z',
    })

    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions'),
        respond: () => ({ status: 500, body: asc500Body }),
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    // Tick 1: transient 500 -> 0 emails.
    const tick1 = await runReconciliation(env, db, { tenantId }, notifier)
    expect(tick1).toMatchObject({ errors: 3 })
    expect(sent).toHaveLength(0)

    // Tick 2 (30 min later): still 500 -> 1 single aggregated email for all 3 apps!
    vi.setSystemTime(start + 30 * 60 * 1000)
    const tick2 = await runReconciliation(env, db, { tenantId }, notifier)
    expect(tick2).toMatchObject({ errors: 3 })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toBe('⚠️ 3 extensions hit a publishing error on App Store')
    expect(sent[0]!.text).toContain('The store had a server error: An unexpected error occurred on the server side.')
    expect(sent[0]!.text).toContain('Redirector')
    expect(sent[0]!.text).toContain('BilingualTube')
    expect(sent[0]!.text).toContain('Clean Twitter')
  }, 30_000)

  it('aggregates a shared invalid credential across multiple targets into 1 immediate email', async () => {
    const { db, tenantId, extensionId: ext1Id } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
      credentialStatus: 'invalid',
    })
    await db.update(extensions).set({ name: 'Alpha' }).where(eq(extensions.id, ext1Id))
    const credId = (await targetFor(db, ext1Id)).credentialId

    const ext2Id = newId('extension')
    await db.insert(extensions).values({ id: ext2Id, tenantId, name: 'Beta' })
    await db.insert(publishTargets).values({
      id: newId('publishTarget'),
      tenantId,
      extensionId: ext2Id,
      store: 'chrome',
      storeItemId: 'item-2',
      credentialId: credId,
    })

    const { notifier, sent } = recordingNotifier()
    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toMatchObject({ errors: 2 })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toBe('⚠️ 2 extensions hit a publishing error on Chrome Web Store')
    expect(sent[0]!.text).toContain('Alpha')
    expect(sent[0]!.text).toContain('Beta')
  })

  it('alerts immediately if a transient 5xx escalates to a non-transient 401 within the grace window, and never re-emails pre-migration erroring rows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.parse('2026-12-08T15:00:00.000Z')
    vi.setSystemTime(start)

    const { db, tenantId, extensionId } = await setupSafariScenario({
      platforms: ['macos'],
      versions: [{ version: '0.2.19', status: 'in_review', platform: 'macos', submittedAt: '2026-12-08T07:00:00.000Z' }],
    })
    let status = 500
    globalThis.fetch = routedFetch([
      {
        test: (u) => u.includes('/appStoreVersions'),
        respond: () =>
          status === 500
            ? { status: 500, body: asc500Body }
            : { status: 401, body: { errors: [{ status: '401', code: 'NOT_AUTHORIZED', detail: 'bad key' }] } },
      },
    ]).fetch
    const { notifier, sent } = recordingNotifier()

    // Tick 1: transient 500 -> held.
    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(0)

    // 5 minutes later: escalates to 401 -> immediate alert.
    status = 401
    vi.setSystemTime(start + 5 * 60 * 1000)
    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain('The store refused the credential')

    // Simulate a pre-migration row that was already erroring (lastErrorDetail set, errorSince & errorNotifiedAt null).
    await db
      .update(publishTargets)
      .set({ lastErrorDetail: 'legacy error', errorSince: null, errorNotifiedAt: null })
      .where(eq(publishTargets.extensionId, extensionId))
    vi.setSystemTime(start + 60 * 60 * 1000)
    await runReconciliation(env, db, { tenantId }, notifier)
    expect(sent).toHaveLength(1)
  }, 20_000)
})

describe('runReconciliation — concurrent-invocation locking', () => {
  it('skips a target another invocation claimed moments ago, making zero store API calls', async () => {
    const { db, tenantId, extensionId, targetId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    await db
      .update(publishTargets)
      .set({ reconcilingSince: new Date().toISOString() })
      .where(eq(publishTargets.id, targetId))
    const { fetch, calls } = routedFetch(chromeRoutes())
    globalThis.fetch = fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 0, submitted: 0, blocked: 0, errors: 0, skipped: 1 })
    expect(calls).toHaveLength(0)
    expect(sent).toHaveLength(0)
    // The row queued for submission is untouched — a later tick still has it to process.
    const versions = await versionsFor(db, extensionId)
    expect(versions[0]!.status).toBe('queued')
  })

  it('reclaims a stale lock (older than the staleness window), records the death as an interrupted event, and processes normally', async () => {
    const { db, tenantId, extensionId, targetId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    const staleSince = new Date(Date.now() - 11 * 60 * 1000).toISOString() // older than RECONCILE_LOCK_STALE_MS (10 min)
    await db.update(publishTargets).set({ reconcilingSince: staleSince }).where(eq(publishTargets.id, targetId))
    globalThis.fetch = routedFetch(chromeRoutes()).fetch
    const { notifier, sent } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary).toEqual({ processed: 1, submitted: 1, blocked: 0, errors: 0, skipped: 0 })
    // An abandoned lock is the only trace a died invocation leaves — the
    // reclaimer files the post-mortem. Event only, never an email: the
    // retry running right now is already the remedy.
    const events = await eventsFor(db, extensionId)
    expect(events).toMatchObject([{ type: 'interrupted', payload: { abandonedAt: staleSince } }])
    expect(sent).toHaveLength(0)
  })

  it('a fresh, uncontended claim records no interrupted event', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'online' }],
    })
    globalThis.fetch = routedFetch(
      chromeRoutes({
        fetchStatus: {
          publishedItemRevisionStatus: { state: 'PUBLISHED', distributionChannels: [{ crxVersion: '1.0.0' }] },
        },
      }),
    ).fetch
    const { notifier } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    expect(await eventsFor(db, extensionId)).toHaveLength(0)
  })

  it('releases the lock after a successful tick, leaving the target claimable again', async () => {
    const { db, tenantId, targetId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch
    const { notifier } = recordingNotifier()

    await runReconciliation(env, db, { tenantId }, notifier)
    const [row] = await db.select().from(publishTargets).where(eq(publishTargets.id, targetId))
    expect(row!.reconcilingSince).toBeNull()
  })

  it('releases the lock even when the tick errors out', async () => {
    const { db, tenantId, targetId } = await setupChromeScenario({
      versions: [{ version: '1.0.0', status: 'queued' }], // queued with no matching artifact row — reconcileOne throws
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch
    const { notifier } = recordingNotifier()

    const summary = await runReconciliation(env, db, { tenantId }, notifier)
    expect(summary.errors).toBe(1)
    const [row] = await db.select().from(publishTargets).where(eq(publishTargets.id, targetId))
    expect(row!.reconcilingSince).toBeNull()
  })

  it('lets exactly one of two truly-concurrent invocations submit; the other skips', async () => {
    const { db, tenantId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch
    const { notifier } = recordingNotifier()

    const [a, b] = await Promise.all([
      runReconciliation(env, db, { tenantId }, notifier),
      runReconciliation(env, db, { tenantId }, notifier),
    ])
    expect(a.submitted + b.submitted).toBe(1)
    expect(a.skipped + b.skipped).toBe(1)
    expect(a.processed + b.processed).toBe(1)
  })
})

describe('queue consumer — push-triggered reconcile jobs', () => {
  it('runs the scoped reconcile for a job and acks the message', async () => {
    const { db, tenantId, extensionId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    globalThis.fetch = routedFetch(chromeRoutes()).fetch

    const outcomes: string[] = []
    const batch = {
      queue: 'extport-reconcile',
      messages: [
        { body: { tenantId, extensionId }, ack: () => outcomes.push('ack'), retry: () => outcomes.push('retry') },
      ],
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- hand-built MessageBatch covers only what the handler reads
    await worker.queue!(batch as any, env)

    expect(outcomes).toEqual(['ack'])
    expect(await versionsFor(db, extensionId)).toMatchObject([{ version: '1.0.0', status: 'in_review' }])
  })
})

describe('queue consumer — a job whose target was locked', () => {
  async function runJob(attempts: number) {
    const { db, tenantId, extensionId, targetId } = await setupChromeScenario({
      artifacts: [{ version: '1.0.0' }],
      versions: [{ version: '1.0.0', status: 'queued' }],
    })
    // Another invocation holds the target right now.
    await db
      .update(publishTargets)
      .set({ reconcilingSince: new Date().toISOString() })
      .where(eq(publishTargets.id, targetId))
    const { fetch, calls } = routedFetch(chromeRoutes())
    globalThis.fetch = fetch
    const outcomes: unknown[] = []
    const batch = {
      queue: 'extport-reconcile',
      messages: [
        {
          body: { tenantId, extensionId },
          attempts,
          ack: () => outcomes.push('ack'),
          retry: (o: unknown) => outcomes.push(['retry', o]),
        },
      ],
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- hand-built MessageBatch covers only what the handler reads
    await worker.queue!(batch as any, env)
    return { outcomes, calls }
  }

  it('comes back later instead of dropping the request', async () => {
    const { outcomes, calls } = await runJob(1)
    expect(calls).toHaveLength(0)
    expect(outcomes).toEqual([['retry', { delaySeconds: 240 }]])
  })

  it('gives up after its retries — a lock that old is reclaimable by then anyway', async () => {
    expect((await runJob(4)).outcomes).toEqual(['ack'])
  })
})

describe('isReconciling', () => {
  const now = Date.parse('2026-11-17T19:30:00Z')
  it('is true for a fresh claim and false once it is stale enough to reclaim', () => {
    expect(isReconciling({ reconcilingSince: null }, now)).toBe(false)
    expect(isReconciling({ reconcilingSince: '2026-11-17T19:28:22Z' }, now)).toBe(true)
    expect(isReconciling({ reconcilingSince: '2026-11-17T19:19:00Z' }, now)).toBe(false)
  })
})

describe('POST /v1/extensions/:id/reconcile — manual trigger', () => {
  it('queues the reconcile instead of running it inside the request', async () => {
    const { sessionCookie } = await seedTenantWithUser()
    const extension = await createExtension(sessionCookie)
    const res = await request(`/api/v1/extensions/${extension.id}/reconcile`, {
      method: 'POST',
      headers: { cookie: sessionCookie },
    })
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ queued: true })
  })

  it('requires auth and scopes to the owning tenant', async () => {
    const a = await seedTenantWithUser()
    const b = await seedTenantWithUser()
    const extension = await createExtension(a.sessionCookie)

    expect((await request(`/api/v1/extensions/${extension.id}/reconcile`, { method: 'POST' })).status).toBe(401)

    const crossTenant = await request(`/api/v1/extensions/${extension.id}/reconcile`, {
      method: 'POST',
      headers: { cookie: b.sessionCookie },
    })
    expect(crossTenant.status).toBe(404)
  })

  it('is reachable with a tenant API key too (useful for CI: push then reconcile immediately)', async () => {
    const { sessionCookie } = await seedTenantWithUser()
    const extension = await createExtension(sessionCookie)
    const key = await createApiKey(sessionCookie)
    const res = await request(`/api/v1/extensions/${extension.id}/reconcile`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
    })
    expect(res.status).toBe(202)
  })
})

async function setupFirefoxScenario(
  opts: {
    artifacts?: { version: string }[]
    versions?: { version: string; status: DeploymentVersion['status']; pendingUploadId?: string | null }[]
  } = {},
) {
  const db = createDb(env.DB)
  const tenantId = newId('tenant')
  const dekInfo = await provisionTenantDek(env)
  await db.insert(tenants).values({
    id: tenantId,
    name: 't',
    email: 't@test.com',
    dekEncrypted: dekInfo.dekEncrypted,
    dekKeyVersion: dekInfo.dekKeyVersion,
    settings: {},
  })

  const extensionId = newId('extension')
  await db.insert(extensions).values({ id: extensionId, tenantId, name: 'Ext' })

  const dek = await tenantDek(env, dekInfo)
  const encryptedPayload = await encryptJson(dek, { jwtIssuer: 'user:1:23', jwtSecret: 'amosecret' })
  const credentialId = newId('storeCredential')
  await db.insert(storeCredentials).values({
    id: credentialId,
    tenantId,
    store: 'firefox',
    label: 'firefox',
    hint: '1:23',
    encryptedPayload,
    keyVersion: dekInfo.dekKeyVersion,
    status: 'active',
  })

  const targetId = newId('publishTarget')
  await db.insert(publishTargets).values({
    id: targetId,
    tenantId,
    extensionId,
    store: 'firefox',
    storeItemId: 'imp-translate',
    credentialId,
  })

  const artifactIdByVersion = new Map<string, string>()
  for (const a of opts.artifacts ?? []) {
    const r2Key = `artifacts/${tenantId}/${extensionId}/${a.version}/firefox.zip`
    const artifactId = newId('artifact')
    await db.insert(artifacts).values({
      id: artifactId,
      tenantId,
      extensionId,
      version: a.version,
      store: 'firefox',
      source: 'cli_upload',
      r2Key,
      sha256: 'f'.repeat(64),
      size: 4,
    })
    await env.ARTIFACTS.put(r2Key, new Uint8Array([1, 2, 3, 4]))
    artifactIdByVersion.set(a.version, artifactId)
  }

  for (const v of opts.versions ?? []) {
    await db.insert(deploymentVersions).values({
      id: newId('deploymentVersion'),
      tenantId,
      extensionId,
      store: 'firefox',
      version: v.version,
      status: v.status,
      pendingUploadId: v.pendingUploadId ?? null,
      artifactId: v.status === 'queued' ? (artifactIdByVersion.get(v.version) ?? null) : null,
    })
  }

  return { db, tenantId, extensionId, targetId }
}

describe('runReconciliation — Firefox pendingUploadId persistence across ticks', () => {
  it('persists AMO upload uuid when submit waits, resumes without re-uploading on the next tick, and clears it once submitted', async () => {
    const { db, tenantId, extensionId } = await setupFirefoxScenario({
      artifacts: [{ version: '0.2.25' }],
      versions: [
        { version: '0.2.23', status: 'online' },
        { version: '0.2.25', status: 'queued' },
      ],
    })

    // Tick 1: upload succeeds (u-amo-1), first status check gets 429 so submit returns waiting + pendingUploadId immediately.
    const tick1Fetch = routedFetch([
      { test: (u) => u.endsWith('/addons/addon/imp-translate/'), respond: () => ({ status: 200, body: { current_version: { version: '0.2.23' } } }) },
      { test: (u) => u.includes('/versions/?page_size=5'), respond: () => ({ status: 200, body: { results: [{ version: '0.2.23', file: { status: 'public' } }] } }) },
      { test: (u, i) => u.endsWith('/addons/upload/') && i?.method === 'POST', respond: () => ({ status: 200, body: { uuid: 'u-amo-1' } }) },
      { test: (u) => u.endsWith('/addons/upload/u-amo-1/'), respond: () => ({ status: 429, body: { detail: 'Request was throttled. Expected available in 15 seconds.' } }) },
    ])
    globalThis.fetch = tick1Fetch.fetch
    const { notifier, sent } = recordingNotifier()

    const s1 = await runReconciliation(env, db, { tenantId }, notifier)
    expect(s1).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 0, skipped: 0 })
    expect(sent).toHaveLength(0)

    const afterTick1 = await versionsFor(db, extensionId)
    expect(afterTick1).toMatchObject([
      { version: '0.2.23', status: 'online' },
      { version: '0.2.25', status: 'queued', pendingUploadId: 'u-amo-1' },
    ])

    // Tick 2: AMO has finished validating u-amo-1 -> reconcile must reuse u-amo-1 (no fresh POST /upload/) and clear pendingUploadId.
    const tick2Fetch = routedFetch([
      { test: (u) => u.endsWith('/addons/addon/imp-translate/'), respond: () => ({ status: 200, body: { current_version: { version: '0.2.23' } } }) },
      { test: (u) => u.includes('/versions/?page_size=5'), respond: () => ({ status: 200, body: { results: [{ version: '0.2.23', file: { status: 'public' } }] } }) },
      { test: (u) => u.endsWith('/addons/upload/u-amo-1/'), respond: () => ({ status: 200, body: { processed: true, valid: true } }) },
      { test: (u, i) => u.endsWith('/addons/addon/imp-translate/versions/') && i?.method === 'POST', respond: () => ({ status: 201, body: {} }) },
    ])
    globalThis.fetch = tick2Fetch.fetch

    const s2 = await runReconciliation(env, db, { tenantId }, notifier)
    expect(s2).toEqual({ processed: 1, submitted: 1, blocked: 0, errors: 0, skipped: 0 })
    expect(tick2Fetch.calls.some((c) => c.url.endsWith('/addons/upload/') && c.init?.method === 'POST')).toBe(false)
    expect(tick2Fetch.calls.some((c) => c.url.endsWith('/addons/upload/u-amo-1/'))).toBe(true)

    const afterTick2 = await versionsFor(db, extensionId)
    expect(afterTick2).toMatchObject([
      { version: '0.2.23', status: 'online' },
      { version: '0.2.25', status: 'in_review', pendingUploadId: null },
    ])
  })

  it('clears a persisted pendingUploadId when AMO reports the resumed upload invalid', async () => {
    const { db, tenantId, extensionId } = await setupFirefoxScenario({
      artifacts: [{ version: '0.2.25' }],
      versions: [
        { version: '0.2.23', status: 'online' },
        { version: '0.2.25', status: 'queued', pendingUploadId: 'u-bad' },
      ],
    })

    globalThis.fetch = routedFetch([
      { test: (u) => u.endsWith('/addons/addon/imp-translate/'), respond: () => ({ status: 200, body: { current_version: { version: '0.2.23' } } }) },
      { test: (u) => u.includes('/versions/?page_size=5'), respond: () => ({ status: 200, body: { results: [{ version: '0.2.23', file: { status: 'public' } }] } }) },
      { test: (u) => u.endsWith('/addons/upload/u-bad/'), respond: () => ({ status: 200, body: { processed: true, valid: false, validation: { errors: 1 } } }) },
    ]).fetch

    const summary = await runReconciliation(env, db, { tenantId }, recordingNotifier().notifier)
    expect(summary).toEqual({ processed: 1, submitted: 0, blocked: 0, errors: 1, skipped: 0 })

    const rows = await versionsFor(db, extensionId)
    expect(rows).toMatchObject([
      { version: '0.2.23', status: 'online' },
      { version: '0.2.25', status: 'queued', pendingUploadId: null },
    ])
  })
})
