import { compareVersions } from '@extport/shared'
import type { SafariCredentials, CredentialCheck, StoreAdapter, StoreState, StoreTarget, SubmissionResult } from './types'
import { signJwtES256 } from './jwt'
import { DEFAULT_RETRY, fetchWithRetry, sleep, truncate, type FetchLike, type RetryOptions, storeApiError, submitFailure, fetchWithTimeout } from './util'

const API_BASE = 'https://api.appstoreconnect.apple.com'

// PREPARE_FOR_SUBMISSION and READY_FOR_REVIEW are deliberately excluded —
// both are editable pre-submission states (exactly what our own submit()
// passes through before step 6 confirms the reviewSubmission), not a
// genuine Apple review in progress. Bucketing either as "in review" would
// make the very draft a failed submit() leaves behind look like a success
// on the next tick — decide() would then stop retrying forever while the
// version sits untouched at Apple. Confirmed for READY_FOR_REVIEW against
// a real incident (Twitter Filter macOS v0.0.66, 2026-08-13): a submit()
// died mid-flight after attaching the build but before confirming the
// submission, ASC showed the version "Ready for Review" indefinitely, and
// the next tick recorded it as in_review instead of resuming the submit —
// a deadlock only a manual row flip could exit.
const IN_REVIEW_STATES = new Set(['WAITING_FOR_REVIEW', 'IN_REVIEW', 'WAITING_FOR_EXPORT_COMPLIANCE'])
const REJECTED_STATES = new Set(['REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'])
// DEVELOPER_REJECTED means the developer manually withdrew the submission in
// App Store Connect — not an Apple policy rejection, so it must NOT trigger
// back-to-back rejection auto-pause (Twitter Filter iOS v0.0.77, 2026-11-23).
const CANCELLED_STATES = new Set(['DEVELOPER_REJECTED'])
const LIVE_STATES = new Set([
  'READY_FOR_DISTRIBUTION',
  'PENDING_DEVELOPER_RELEASE',
  'PENDING_APPLE_RELEASE',
  'PROCESSING_FOR_DISTRIBUTION',
])

// The one slot ASC gives each platform for a not-yet-approved version.
// submit() adopts whatever occupies it — while any of these exist, creating
// a second version 409s ("You cannot create a new version of the App in the
// current state"), so a leftover under an older number (a submit whose push
// was then superseded: Redirector v0.17.9 → v0.17.10, 2026-08-21) or a
// rejected version awaiting a fixed release must be renamed onto the queued
// version, never created alongside. Deliberately overlaps REJECTED_STATES:
// Apple's resubmission flow is editing that same version row, not a fresh
// one.
const EDITABLE_VERSION_STATES = [
  'PREPARE_FOR_SUBMISSION',
  'READY_FOR_REVIEW',
  'REJECTED',
  'METADATA_REJECTED',
  'DEVELOPER_REJECTED',
  'INVALID_BINARY',
]

/**
 * One App Store Connect app spans macOS and iOS with fully independent
 * version/review timelines — these are the reconciler-facing platform names
 * (deployment_versions.platform) mapped to ASC's enum.
 */
export const SAFARI_PLATFORMS = ['macos', 'ios'] as const
const ASC_PLATFORM: Record<string, string> = { macos: 'MAC_OS', ios: 'IOS' }

/** Filled into empty "What's New" fields — required for review, not inherited. */
const DEFAULT_WHATS_NEW = 'Bug fixes and improvements.'

function ascPlatform(platform: string | undefined): string {
  const mapped = platform ? ASC_PLATFORM[platform] : undefined
  if (!mapped) throw new Error(`safari adapter requires a platform (macos | ios), got ${JSON.stringify(platform)}`)
  return mapped
}

/** Backdate `iat` slightly so minor forward clock skew vs Apple edge nodes never trips 401 NOT_AUTHORIZED. */
const ASC_JWT_IAT_SKEW_SECONDS = 30

/** App Store Connect: ES256 JWT from a .p8 key (App Manager role recommended). */
export async function ascAuthHeader(credentials: SafariCredentials): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const jwt = await signJwtES256(
    {
      iss: credentials.issuerId,
      iat: now - ASC_JWT_IAT_SKEW_SECONDS,
      exp: now + 600,
      aud: 'appstoreconnect-v1',
    },
    { keyId: credentials.keyId, privateKeyP8: credentials.privateKeyP8 },
  )
  return `Bearer ${jwt}`
}

/**
 * Wraps an ASC fetch call with a cached JWT and a single fresh-JWT retry on
 * 401. Production history (7 incidents 2026-09 -> 2026-12): App Store Connect
 * occasionally rejects one request with 401 NOT_AUTHORIZED while immediately
 * adjacent requests using the same .p8 key succeed. Because 401 is rejected at
 * the auth gateway before the endpoint executes, one retry with a freshly
 * signed token is safe across GET/POST/PATCH, while a genuinely bad credential
 * still fails promptly on the second response.
 */
function createAscFetch(
  credentials: SafariCredentials,
  fetchImpl: FetchLike,
  retry: RetryOptions,
  initialAuthorization?: string,
): FetchLike {
  let authorization = initialAuthorization ?? null
  return async (input, init) => {
    if (!authorization) authorization = await ascAuthHeader(credentials)
    const withAuth = (auth: string): RequestInit => {
      const headers = new Headers(init?.headers)
      headers.set('authorization', auth)
      return { ...init, headers: Object.fromEntries(headers.entries()) }
    }
    const res = await fetchImpl(input, withAuth(authorization))
    if (res.status !== 401 || retry.attempts <= 1) return res
    await sleep(retry.baseDelayMs)
    authorization = await ascAuthHeader(credentials)
    return fetchImpl(input, withAuth(authorization))
  }
}

const RELEVANT_STATES = [...LIVE_STATES, ...IN_REVIEW_STATES, ...REJECTED_STATES, ...CANCELLED_STATES]

async function getState(appId: string, platform: string, ascFetch: FetchLike): Promise<StoreState> {
  // No `sort` param exists on this endpoint (confirmed against the API docs —
  // requesting one is a 400) — filter server-side by platform and by the
  // states we actually care about instead of paging through everything and
  // hoping the version we want is in a small, arbitrarily-ordered page.
  const res = await ascFetch(
    `${API_BASE}/v1/apps/${appId}/appStoreVersions?limit=10&filter[platform]=${ascPlatform(platform)}&filter[appVersionState]=${RELEVANT_STATES.join(',')}&fields[appStoreVersions]=versionString,appVersionState`,
  )
  if (!res.ok) throw storeApiError('app store connect versions lookup failed', res.status, await res.text())
  const body = (await res.json()) as {
    data?: { attributes?: { versionString?: string; appVersionState?: string } }[]
  }

  let liveVersion: string | undefined
  let inReviewVersion: string | undefined
  let reviewStatus: 'pending' | 'rejected' | 'cancelled' | undefined
  for (const version of body.data ?? []) {
    const state = version.attributes?.appVersionState
    const versionString = version.attributes?.versionString
    if (!state || !versionString) continue
    if (liveVersion === undefined && LIVE_STATES.has(state)) liveVersion = versionString
    if (inReviewVersion === undefined && IN_REVIEW_STATES.has(state)) {
      inReviewVersion = versionString
      reviewStatus = 'pending'
    }
    if (!reviewStatus && REJECTED_STATES.has(state)) reviewStatus = 'rejected'
    if (!reviewStatus && CANCELLED_STATES.has(state)) reviewStatus = 'cancelled'
  }

  return {
    live: { known: true, version: liveVersion },
    inReview: { known: true, version: inReviewVersion },
    reviewStatus,
    rejectionReason: reviewStatus === 'rejected' ? 'Check App Store Connect → Activity for Apple’s rejection notes.' : undefined,
  }
}

interface AscResource {
  id: string
  attributes?: Record<string, unknown>
}

/**
 * Orchestrates a review submission for a binary the tenant's macOS pipeline
 * already uploaded to App Store Connect (docs/safari-pipeline.md — the ASC
 * REST API cannot upload binaries, so extport never sees them; the artifact
 * bytes passed by the reconciler are the web-extension zip and are ignored).
 *
 * Steps: find a processed build for (version, platform) — `waiting` until
 * one exists — then adopt or create the appStoreVersion, attach the build,
 * and submit through the reviewSubmissions flow. Idempotent against partial
 * progress from an earlier failed tick (adopts the platform's one editable
 * version row — renaming it when a superseded push or a rejection left it
 * under an older number — reuses an open draft submission, skips an
 * already-added item).
 */
async function submit(
  appId: string,
  version: string,
  platform: string,
  ascFetch: FetchLike,
): Promise<SubmissionResult> {
  const headers = { 'content-type': 'application/json' }
  const platformValue = ascPlatform(platform)

  const fail = async (step: string, res: Response): Promise<SubmissionResult> =>
    submitFailure(`${step} failed`, res.status, await res.text())

  // 1. A processed build must already exist — uploaded out-of-band by the
  //    tenant's macOS pipeline. Until it appears this is a normal wait, not
  //    an error.
  const buildsRes = await ascFetch(
    `${API_BASE}/v1/builds?filter[app]=${appId}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}&filter[preReleaseVersion.platform]=${platformValue}&filter[processingState]=VALID&filter[expired]=false&limit=1`,
  )
  if (!buildsRes.ok) return fail('build lookup', buildsRes)
  const build = ((await buildsRes.json()) as { data?: AscResource[] }).data?.[0]
  if (!build) {
    return {
      submitted: false,
      waiting: true,
      detail: `waiting for a processed ${platform} build of v${version} to appear in App Store Connect`,
    }
  }

  // 2. Adopt or create the appStoreVersion. The lookup is by editable state,
  //    NOT by versionString — see EDITABLE_VERSION_STATES for why an occupied
  //    slot under a different number must be renamed, not created around.
  const versionsRes = await ascFetch(
    `${API_BASE}/v1/apps/${appId}/appStoreVersions?filter[platform]=${platformValue}&filter[appVersionState]=${EDITABLE_VERSION_STATES.join(',')}&fields[appStoreVersions]=versionString&limit=1`,
  )
  if (!versionsRes.ok) return fail('version lookup', versionsRes)
  let appStoreVersion = ((await versionsRes.json()) as { data?: AscResource[] }).data?.[0]
  if (appStoreVersion) {
    const existing = appStoreVersion.attributes?.versionString
    if (typeof existing === 'string' && existing !== version) {
      // Never rename downward: an editable version NEWER than the queued row
      // is not extport's leftover (someone prepared the next release by hand)
      // and renaming it would destroy their work-in-progress.
      if (compareVersions(existing, version) > 0) {
        return {
          submitted: false,
          detail: `App Store Connect already has an editable ${platform} version ${existing}, newer than the queued v${version} — resolve it in App Store Connect; extport won't rename it downward`,
        }
      }
      const renameRes = await ascFetch(`${API_BASE}/v1/appStoreVersions/${appStoreVersion.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          data: { type: 'appStoreVersions', id: appStoreVersion.id, attributes: { versionString: version } },
        }),
      })
      if (!renameRes.ok) return fail('version rename', renameRes)
    }
  } else {
    const createRes = await ascFetch(`${API_BASE}/v1/appStoreVersions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        data: {
          type: 'appStoreVersions',
          attributes: { platform: platformValue, versionString: version },
          relationships: { app: { data: { type: 'apps', id: appId } } },
        },
      }),
    })
    if (!createRes.ok) return fail('version create', createRes)
    appStoreVersion = ((await createRes.json()) as { data: AscResource }).data
  }

  // 3. Attach the build to the version.
  const attachRes = await ascFetch(`${API_BASE}/v1/appStoreVersions/${appStoreVersion.id}/relationships/build`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ data: { type: 'builds', id: build.id } }),
  })
  if (!attachRes.ok) return fail('build attach', attachRes)

  // 3.5 The App Store requires per-version release notes ("What's New")
  //     before a version may enter review, and they are NOT inherited from
  //     the previous version — a freshly created version always lacks them,
  //     which Apple surfaces as a cryptic 409 on the submission item ("is
  //     not in valid state"). Fill exactly the localizations that are empty;
  //     notes someone hand-wrote in App Store Connect always win. Default
  //     text matches safari-webext-publish-action's release-notes default.
  const locsRes = await ascFetch(
    `${API_BASE}/v1/appStoreVersions/${appStoreVersion.id}/appStoreVersionLocalizations?limit=50`,
  )
  if (!locsRes.ok) return fail('localizations lookup', locsRes)
  const localizations = ((await locsRes.json()) as { data?: AscResource[] }).data ?? []
  for (const localization of localizations) {
    const whatsNew = localization.attributes?.whatsNew
    if (typeof whatsNew === 'string' && whatsNew.trim()) continue
    const notesRes = await ascFetch(`${API_BASE}/v1/appStoreVersionLocalizations/${localization.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        data: { type: 'appStoreVersionLocalizations', id: localization.id, attributes: { whatsNew: DEFAULT_WHATS_NEW } },
      }),
    })
    if (!notesRes.ok) return fail('release notes update', notesRes)
  }

  // 4. Clear any rejected submission left in UNRESOLVED_ISSUES, then reuse an
  //    open draft review submission for this platform or create one.
  //    After Apple rejects a version, its reviewSubmission enters
  //    UNRESOLVED_ISSUES and keeps holding the appStoreVersion item. Trying to
  //    add that renamed version to a brand-new READY_FOR_REVIEW draft 409s
  //    ("already added to another reviewSubmission") — confirmed on Twitter
  //    Filter iOS v0.0.73 → v0.0.77, 2026-11-23. Canceling the stale
  //    UNRESOLVED_ISSUES submission detaches the version so the new/draft
  //    submission can accept it.
  const openRes = await ascFetch(
    `${API_BASE}/v1/apps/${appId}/reviewSubmissions?filter[platform]=${platformValue}&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES&limit=10`,
  )
  if (!openRes.ok) return fail('review submission lookup', openRes)
  const openSubmissions = ((await openRes.json()) as { data?: AscResource[] }).data ?? []
  for (const stale of openSubmissions) {
    if (stale.attributes?.state !== 'UNRESOLVED_ISSUES') continue
    const cancelRes = await ascFetch(`${API_BASE}/v1/reviewSubmissions/${stale.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        data: { type: 'reviewSubmissions', id: stale.id, attributes: { canceled: true } },
      }),
    })
    if (!cancelRes.ok) return fail('review submission cancel', cancelRes)
  }
  let submission = openSubmissions.find((s) => s.attributes?.state !== 'UNRESOLVED_ISSUES')
  if (!submission) {
    const createSubRes = await ascFetch(`${API_BASE}/v1/reviewSubmissions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        data: {
          type: 'reviewSubmissions',
          attributes: { platform: platformValue },
          relationships: { app: { data: { type: 'apps', id: appId } } },
        },
      }),
    })
    if (!createSubRes.ok) return fail('review submission create', createSubRes)
    submission = ((await createSubRes.json()) as { data: AscResource }).data
  }

  // 5. Add the version as a submission item (skip if a retry already did).
  //    `include=appStoreVersion` is load-bearing: without it ASC omits
  //    `relationships.appStoreVersion.data` entirely from the items list, so
  //    the already-added check silently never matched and a resumed submit
  //    re-added the item — a 409 "was already added to this
  //    reviewSubmission" that stalled a real release (Twitter Filter macOS
  //    v0.0.66, 2026-08-13: the first attempt died after this step, and
  //    every resume then tripped over its own leftover item).
  const itemsRes = await ascFetch(`${API_BASE}/v1/reviewSubmissions/${submission.id}/items?limit=50&include=appStoreVersion`)
  if (!itemsRes.ok) return fail('submission items lookup', itemsRes)
  const items = ((await itemsRes.json()) as { data?: { relationships?: { appStoreVersion?: { data?: { id?: string } } } }[] }).data ?? []
  const alreadyAdded = items.some((item) => item.relationships?.appStoreVersion?.data?.id === appStoreVersion.id)
  if (!alreadyAdded) {
    const addItemRes = await ascFetch(`${API_BASE}/v1/reviewSubmissionItems`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        data: {
          type: 'reviewSubmissionItems',
          relationships: {
            reviewSubmission: { data: { type: 'reviewSubmissions', id: submission.id } },
            appStoreVersion: { data: { type: 'appStoreVersions', id: appStoreVersion.id } },
          },
        },
      }),
    })
    // ASC's own "already added to this reviewSubmission" 409 IS the outcome
    // step 5 wants — belt for the case where the pre-check misses again
    // (response-shape drift, >50 items). Match "to this reviewSubmission"
    // specifically so a 409 from the item still being attached to ANOTHER
    // submission is surfaced as a real failure instead of leaving step 6 to
    // submit an empty draft.
    if (!addItemRes.ok) {
      const body = await addItemRes.text()
      if (!(addItemRes.status === 409 && body.includes('already added to this reviewSubmission'))) {
        return submitFailure('submission item add failed', addItemRes.status, body)
      }
    }
  }

  // 6. Submit for review.
  const submitRes = await ascFetch(`${API_BASE}/v1/reviewSubmissions/${submission.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ data: { type: 'reviewSubmissions', id: submission.id, attributes: { submitted: true } } }),
  })
  if (!submitRes.ok) return fail('review submit', submitRes)

  return { submitted: true, detail: `submitted ${platform} v${version} (build ${build.id}) for App Store review` }
}

async function withdraw(appId: string, platform: string | undefined, ascFetch: FetchLike): Promise<void> {
  const platformFilter = platform ? `&filter[platform]=${ascPlatform(platform)}` : ''
  const lookupRes = await ascFetch(
    `${API_BASE}/v1/apps/${appId}/reviewSubmissions?filter[state]=WAITING_FOR_REVIEW,IN_REVIEW${platformFilter}&limit=1`,
  )
  if (!lookupRes.ok) {
    throw storeApiError('app store connect review submission lookup failed', lookupRes.status, await lookupRes.text())
  }
  const body = (await lookupRes.json()) as { data?: { id: string }[] }
  const submission = body.data?.[0]
  if (!submission) return // nothing in flight to cancel

  const cancelRes = await ascFetch(`${API_BASE}/v1/reviewSubmissions/${submission.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      data: { type: 'reviewSubmissions', id: submission.id, attributes: { canceled: true } },
    }),
  })
  if (!cancelRes.ok) {
    throw storeApiError('app store connect cancel failed', cancelRes.status, await cancelRes.text())
  }
}

/**
 * App Store Connect API. The binary itself never travels through extport —
 * the ASC API cannot upload one; the tenant's macOS pipeline builds and
 * uploads it out-of-band, and submit() here only orchestrates the review
 * (find build → version → attach → submit), waiting until the build shows
 * up. See docs/safari-pipeline.md (spec §8).
 */
export function createSafariAdapter(rawFetchImpl: FetchLike = (i, o) => fetch(i, o), retry: RetryOptions = DEFAULT_RETRY): StoreAdapter<SafariCredentials> {
  // One reconcile tick fires this adapter's getState sequentially for every
  // Safari target sharing a credential, times every platform each declares —
  // a burst against the same ASC endpoint with the same JWT. Retry transient
  // 5xx here so that burst doesn't turn one Apple-side blip into an error
  // email per target.
  const fetchImpl = fetchWithRetry(fetchWithTimeout(rawFetchImpl, 'safari'), retry)
  return {
    store: 'safari',
    platforms: SAFARI_PLATFORMS,
    // The binary reaches App Store Connect directly via the tenant's own
    // pipeline — a push for safari pins a version with no file at all.
    requiresArtifact: false,
    async verifyCredentials(credentials): Promise<CredentialCheck> {
      let authorization: string
      try {
        authorization = await ascAuthHeader(credentials)
      } catch {
        return { ok: false, reason: 'invalid .p8 private key (could not sign JWT)' }
      }
      const ascFetch = createAscFetch(credentials, fetchImpl, retry, authorization)
      const res = await ascFetch(`${API_BASE}/v1/apps?limit=1`)
      if (res.ok) return { ok: true }
      if (res.status >= 500) throw storeApiError('app store connect unavailable', res.status)
      return { ok: false, reason: `app store connect rejected the key: ${truncate(await res.text())}` }
    },
    getState: (credentials, target: StoreTarget, platform?: string) =>
      getState(target.storeItemId, platform ?? 'macos', createAscFetch(credentials, fetchImpl, retry)),
    submit: (credentials, target, _artifact, version, platform) =>
      submit(target.storeItemId, version, platform ?? 'macos', createAscFetch(credentials, fetchImpl, retry)),
    withdraw: (credentials, target, platform) =>
      withdraw(target.storeItemId, platform, createAscFetch(credentials, fetchImpl, retry)),
  }
}
