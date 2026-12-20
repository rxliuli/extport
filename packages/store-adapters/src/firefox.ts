import type { CredentialCheck, FirefoxCredentials, StoreAdapter, StoreState, SubmissionResult, VersionKnowledge } from './types'
import { signJwtHS256 } from './jwt'
import { pollUntil, sleep, truncate, type FetchLike, storeApiError, submitFailure, fetchWithTimeout } from './util'

const BASE = 'https://addons.mozilla.org'
const PROFILE_URL = `${BASE}/api/v5/accounts/profile/`
const UPLOAD_URL = `${BASE}/api/v5/addons/upload/`

/** AMO issues (issuer, secret) pairs; every request carries a freshly signed short-lived JWT. */
export async function amoAuthHeader(credentials: FirefoxCredentials): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const jwt = await signJwtHS256(
    {
      iss: credentials.jwtIssuer,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 300,
    },
    credentials.jwtSecret,
  )
  // AMO expects "JWT <token>", not "Bearer <token>".
  return `JWT ${jwt}`
}

function addonUrl(addonId: string, suffix = ''): string {
  return `${BASE}/api/v5/addons/addon/${encodeURIComponent(addonId)}${suffix}`
}

async function getState(
  credentials: FirefoxCredentials,
  addonId: string,
  fetchImpl: FetchLike,
): Promise<StoreState> {
  const res = await fetchImpl(addonUrl(addonId, '/'), {
    headers: { authorization: await amoAuthHeader(credentials) },
  })
  if (!res.ok) throw storeApiError('amo addon lookup failed', res.status, await res.text())
  const addon = (await res.json()) as { current_version?: { version?: string } | null }
  const liveVersion = addon.current_version?.version
  const live: VersionKnowledge = { known: true, version: liveVersion }

  const versionsRes = await fetchImpl(addonUrl(addonId, '/versions/?page_size=5'), {
    headers: { authorization: await amoAuthHeader(credentials) },
  })
  if (!versionsRes.ok) return { live, inReview: { known: true } }
  const versions = (await versionsRes.json()) as {
    results?: { version?: string; file?: { status?: string } }[]
  }
  const latest = versions.results?.[0]
  if (!latest?.version || latest.version === liveVersion) return { live, inReview: { known: true } }

  if (latest.file?.status === 'unreviewed') {
    return { live, inReview: { known: true, version: latest.version }, reviewStatus: 'pending' }
  }
  if (latest.file?.status === 'disabled') {
    // AMO conflates "rejected by review" and "manually disabled" into one status —
    // this is the best signal the public API exposes (confirmed 2026-07 research).
    return {
      live,
      inReview: { known: true },
      reviewStatus: 'rejected',
      rejectionReason: 'AMO marked this version disabled/rejected — check Review Notes in the Developer Hub for details.',
    }
  }
  return { live, inReview: { known: true } }
}

export interface PollOptions {
  intervalMs: number
  attempts: number
}

const DEFAULT_POLL: PollOptions = { intervalMs: 4000, attempts: 10 }

interface AmoUploadStatus {
  processed?: boolean
  valid?: boolean
  validation?: unknown
}

async function uploadZip(
  credentials: FirefoxCredentials,
  artifact: ArrayBuffer,
  fetchImpl: FetchLike,
): Promise<{ uuid: string } | SubmissionResult> {
  const form = new FormData()
  form.append('channel', 'listed')
  form.append('upload', new Blob([artifact], { type: 'application/zip' }), 'extension.zip')
  const uploadRes = await fetchImpl(UPLOAD_URL, {
    method: 'POST',
    headers: { authorization: await amoAuthHeader(credentials) },
    body: form,
  })
  if (uploadRes.status === 429) return rateLimited(uploadRes, 'upload')
  if (!uploadRes.ok) {
    return submitFailure('upload rejected', uploadRes.status, await uploadRes.text())
  }
  const uploadBody = (await uploadRes.json()) as { uuid: string }
  return { uuid: uploadBody.uuid }
}

async function submit(
  credentials: FirefoxCredentials,
  addonId: string,
  artifact: ArrayBuffer,
  fetchImpl: FetchLike,
  poll: PollOptions,
  sourceArtifact?: ArrayBuffer,
  pendingUploadId?: string,
): Promise<SubmissionResult> {
  let uuid = pendingUploadId
  let processed: AmoUploadStatus | null = null
  let pollAttempts = poll.attempts

  // Resume an in-flight AMO upload from a prior reconcile tick instead of
  // uploading a fresh zip every 30 minutes. Large bundles (e.g. multi-MB
  // background scripts) routinely outlast a single poll window on AMO's
  // addons-linter; discarding the uuid and re-uploading every tick burns
  // AMO's daily upload quota into a 24h 429 loop.
  if (uuid) {
    const checkRes = await fetchImpl(`${UPLOAD_URL}${uuid}/`, {
      headers: { authorization: await amoAuthHeader(credentials) },
    })
    if (checkRes.status === 429) {
      return { ...(await rateLimited(checkRes, 'upload status check')), pendingUploadId: uuid }
    }
    if (checkRes.status === 404 || checkRes.status === 410) {
      // Upload expired or was purged on AMO — fall through to upload fresh.
      uuid = undefined
    } else if (checkRes.ok) {
      const body = (await checkRes.json()) as AmoUploadStatus
      if (body.processed) {
        processed = body
      } else {
        pollAttempts = Math.max(0, poll.attempts - 1)
      }
    } else {
      pollAttempts = Math.max(0, poll.attempts - 1)
    }
  }

  if (!uuid) {
    const uploaded = await uploadZip(credentials, artifact, fetchImpl)
    if (!('uuid' in uploaded)) return uploaded
    uuid = uploaded.uuid
    pollAttempts = poll.attempts
  } else if (!processed && pollAttempts > 0) {
    // Space the next status poll after the initial resume check above.
    await sleep(poll.intervalMs)
  }

  // AMO validates asynchronously (usually seconds, longer for large bundles).
  // Poll briefly and finish the create-version step now if it completes in
  // time; if not, keep `pendingUploadId` on the queued row so the next
  // reconcile checks this same upload instead of re-uploading.
  // Critically this must report `waiting`, not `submitted` — the
  // create-version call below (the only thing that turns an upload into a
  // real, listed AMO version) never ran, so the queued row has to stay
  // queued for a real retry, not flip to in_review over a version AMO has
  // never heard of.
  if (!processed && pollAttempts > 0) {
    let pollRateLimited: SubmissionResult | null = null
    processed = await pollUntil(
      async () => {
        const res = await fetchImpl(`${UPLOAD_URL}${uuid}/`, {
          headers: { authorization: await amoAuthHeader(credentials) },
        })
        if (res.status === 429) {
          pollRateLimited = { ...(await rateLimited(res, 'upload status check')), pendingUploadId: uuid }
          return {}
        }
        if (!res.ok) return null
        const body = (await res.json()) as AmoUploadStatus
        return body.processed ? body : null
      },
      { intervalMs: poll.intervalMs, attempts: pollAttempts },
    )
    if (pollRateLimited) return pollRateLimited
  }

  if (!processed) {
    return {
      submitted: false,
      waiting: true,
      pendingUploadId: uuid,
      detail: 'upload accepted, still validating — will retry on the next reconcile',
    }
  }
  if (!processed.valid) {
    return {
      submitted: false,
      pendingUploadId: null,
      detail: `validation failed: ${truncate(JSON.stringify(processed.validation ?? ''))}`,
    }
  }

  // AMO requires source for bundled/minified submissions, uploaded alongside
  // the main zip in this same call — not a separate endpoint (confirmed
  // against aklinker1/publish-browser-extension, the reference implementation
  // wxt's own `wxt submit` uses). An empty `source` field is fine when the
  // tenant didn't provide one; AMO only requires it when its own automated
  // check flags the submission as needing one.
  const versionBody = new FormData()
  versionBody.set('upload', uuid)
  // Same as the "upload" field above — omitting the filename leaves the
  // multipart part with no filename= in its Content-Disposition, and AMO
  // reads that as "not an archive" rather than as "no source provided".
  if (sourceArtifact) versionBody.set('source', new Blob([sourceArtifact], { type: 'application/zip' }), 'source.zip')
  else versionBody.set('source', '')
  const versionRes = await fetchImpl(addonUrl(addonId, '/versions/'), {
    method: 'POST',
    headers: { authorization: await amoAuthHeader(credentials) },
    body: versionBody,
  })
  if (versionRes.status === 429) {
    return { ...(await rateLimited(versionRes, 'version creation')), pendingUploadId: uuid }
  }
  if (!versionRes.ok) {
    return submitFailure('version creation failed', versionRes.status, await versionRes.text())
  }
  return { submitted: true }
}

/**
 * AMO throttling is backpressure, not failure — it happens whenever two
 * submissions land in the same rate-limit window (e.g. a monorepo release
 * pushing sibling extensions seconds apart). `waiting: true` keeps the row
 * queued with the store's own human-readable reason on it (no error event,
 * no email); the next reconcile tick retries, comfortably past the window.
 */
async function rateLimited(res: Response, step: string): Promise<{ submitted: false; waiting: true; detail: string }> {
  const raw = await res.text()
  let message = raw
  try {
    const body = JSON.parse(raw) as { detail?: string }
    if (typeof body.detail === 'string') message = body.detail
  } catch {
    // not JSON — keep the raw body
  }
  // AMO phrases the wait as raw seconds ("Expected available in 15013
  // seconds") — that's the daily quota talking, not the per-minute window,
  // so translate it into something a human can plan around.
  const seconds = /in (\d+) seconds?/.exec(message)?.[1]
  if (seconds) {
    return {
      submitted: false,
      waiting: true,
      detail: `AMO rate limited during ${step} — expected to clear in about ${humanDuration(Number(seconds))}; retrying automatically.`,
    }
  }
  return { submitted: false, waiting: true, detail: `AMO rate limited during ${step}; retrying automatically. Store said: ${truncate(message)}` }
}

/**
 * Direct, single-version lookup — sidesteps getState()'s "diff current vs.
 * latest-of-5" inference entirely, which is what actually misreported a
 * real, still-propagating version as absent (see StoreAdapter.confirmAbsent's
 * doc comment). Prefixing the version with `v` forces AMO to look it up by
 * version number rather than internal numeric id (its default for any value
 * with no `.` — every version here has one, but the prefix costs nothing and
 * matches AMO's own documented recommendation).
 */
async function confirmAbsent(credentials: FirefoxCredentials, addonId: string, version: string, fetchImpl: FetchLike): Promise<boolean> {
  const res = await fetchImpl(addonUrl(addonId, `/versions/v${encodeURIComponent(version)}/`), {
    headers: { authorization: await amoAuthHeader(credentials) },
  })
  if (res.status === 404) return true
  if (!res.ok) throw storeApiError('amo version lookup failed', res.status, await res.text())
  return false
}

function humanDuration(seconds: number): string {
  if (seconds < 90) return `${seconds} seconds`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes} minutes`
  const hours = Math.round(seconds / 360) / 10
  if (hours < 36) return `${hours} hours`
  return `${Math.round(seconds / 8640) / 10} days`
}

export function createFirefoxAdapter(
  rawFetchImpl: FetchLike = (i, o) => fetch(i, o),
  poll: PollOptions = DEFAULT_POLL,
): StoreAdapter<FirefoxCredentials> {
  const fetchImpl = fetchWithTimeout(rawFetchImpl, 'firefox')
  return {
    store: 'firefox',
    async verifyCredentials(credentials): Promise<CredentialCheck> {
      const res = await fetchImpl(PROFILE_URL, {
        headers: { authorization: await amoAuthHeader(credentials) },
      })
      if (res.ok) return { ok: true }
      if (res.status >= 500) throw storeApiError('amo unavailable', res.status)
      return { ok: false, reason: `amo rejected the JWT credentials: ${truncate(await res.text())}` }
    },
    getState: (credentials, target) => getState(credentials, target.storeItemId, fetchImpl),
    submit: (credentials, target, artifact, _version, _platform, sourceArtifact, pendingUploadId) =>
      submit(credentials, target.storeItemId, artifact, fetchImpl, poll, sourceArtifact, pendingUploadId),
    confirmAbsent: (credentials, target, version) => confirmAbsent(credentials, target.storeItemId, version, fetchImpl),
    // Firefox review is automated/near-instant for the vast majority of submissions —
    // there is nothing in-flight to cancel by the time we could act on it.
  }
}
