import type { Store } from '@extport/shared'

/**
 * `known: false` = the store's API cannot report this field at all — the
 * reconciler must preserve whatever it already knew instead of overwriting
 * with a false "nothing here." `known: true` with `version` unset = the
 * store confirms there is no live/in-review version (an authoritative
 * "nothing here"). `known: true` with `version` set = the actual version.
 * Edge is always `known: false` for both (confirmed API gap); Chrome/
 * Firefox/Safari are always `known: true`.
 */
export type VersionKnowledge = { known: false } | { known: true; version?: string }

export interface StoreState {
  live: VersionKnowledge
  inReview: VersionKnowledge
  reviewStatus?: 'pending' | 'rejected' | 'cancelled'
  /** Only Firefox/Safari can say anything useful here; Chrome/Edge never expose review text via API. */
  rejectionReason?: string
}

export type CredentialCheck =
  | { ok: true; expiresAt?: Date }
  | { ok: false; reason: string }

export interface SubmissionResult {
  submitted: boolean
  /**
   * True = "couldn't submit yet, but nothing is wrong — leave the version
   * queued and retry next tick." Distinct from a plain failure (which the
   * reconciler records as a target error): Safari waits for a binary the
   * tenant's macOS pipeline uploads out-of-band, Edge waits out its package
   * validation poll window. Neither deserves an error event, let alone an
   * error email per tick.
   */
  waiting?: boolean
  /**
   * Optional store-side in-flight upload handle (Firefox: AMO's upload UUID)
   * returned alongside `waiting: true` so the reconciler persists it on the
   * queued deployment_versions row and hands it back on the next tick instead
   * of re-uploading a fresh archive every reconcile.
   * Omitted or null clears any previously stored handle.
   */
  pendingUploadId?: string | null
  detail?: string
  /** A failed store API call behind a plain failure: its HTTP status and the store's error code, if any. */
  status?: number
  code?: string | null
}

/**
 * `storeItemId` is whatever identifies this listing to the store's real
 * submission/management API — the thing that actually mutates state.
 * `crxId` exists only for Edge: Partner Center's Submission API requires an
 * internal GUID "Product ID" (storeItemId) that has no query endpoint at
 * all, while the public store-detail page (used as a best-effort getState
 * fallback) is keyed by the store-facing extension id instead — two
 * different Microsoft ID namespaces for the same listing. Every other store
 * uses one id for everything and ignores crxId.
 */
export interface StoreTarget {
  storeItemId: string
  crxId?: string
}

/**
 * One implementation per store (chrome | firefox | edge | safari).
 * Credentials arrive already decrypted (tenant DEK) and must never be logged.
 *
 * `platforms`: stores where one listing spans several independent review
 * timelines declare them here (Safari: macos + ios) and the reconciler runs
 * one full lifecycle per platform, passing it back into every call below.
 * Undefined = one unnamed lifecycle, platform arguments are never passed.
 *
 * `requiresArtifact`: false only for Safari — its binary never travels
 * through extport (the tenant's own pipeline uploads it to App Store Connect
 * directly, docs/safari-pipeline.md), so a push for this store pins a
 * version with no real file. Every other store defaults to true (undefined
 * means true) and a push without a file is rejected before it ever reaches
 * an adapter.
 *
 * `version` on submit: chrome/firefox/edge upload the artifact zip, which
 * carries its own version. Safari needs to be told which queued version it
 * is orchestrating instead.
 *
 * `sourceArtifact`: Firefox only — AMO requires source for bundled/minified
 * submissions, uploaded alongside the main zip in the same version-creation
 * call. Every other adapter ignores it.
 */
export interface StoreAdapter<TCredentials = unknown> {
  readonly store: Store
  readonly platforms?: readonly string[]
  readonly requiresArtifact?: boolean
  verifyCredentials(credentials: TCredentials): Promise<CredentialCheck>
  getState(credentials: TCredentials, target: StoreTarget, platform?: string): Promise<StoreState>
  submit(
    credentials: TCredentials,
    target: StoreTarget,
    artifact: ArrayBuffer,
    version: string,
    platform?: string,
    sourceArtifact?: ArrayBuffer,
    pendingUploadId?: string,
  ): Promise<SubmissionResult>
  /** Only stores that can cancel an in-review submission implement this (Chrome, Safari). */
  withdraw?(credentials: TCredentials, target: StoreTarget, platform?: string): Promise<void>
  /**
   * Authoritatively confirms one specific version does not exist on the
   * store at all — used to recover a local in_review row that shouldn't be
   * (e.g. an adapter bug that flipped a row to in_review before the store
   * actually had a real version). Deliberately narrower than getState():
   * getState()'s "nothing in review" is inferred by diffing two separate
   * reads (current vs. latest-of-N), which for a store fast enough to
   * approve mid-diff can misreport a real, still-propagating version as
   * absent (confirmed against a real incident on Firefox). A direct,
   * single-version lookup sidesteps that inference entirely. Only stores
   * with such a lookup implement this (Firefox); its absence means the
   * caller falls back to a time-based heuristic instead.
   */
  confirmAbsent?(credentials: TCredentials, target: StoreTarget, version: string, platform?: string): Promise<boolean>
}

// Credential payload shapes stored (encrypted) in store_credentials.encrypted_payload.

/**
 * Chrome Web Store Publish API v2 uses a GCP service account (no OAuth
 * consent screen, no refresh-token expiry) — the tenant creates a service
 * account, downloads its JSON key, and adds the service account email as a
 * collaborator on their Chrome Web Store developer account.
 */
export interface ChromeCredentials {
  /** The Chrome Web Store developer/publisher id (from Developer Dashboard settings). */
  publisherId: string
  /** `client_email` from the service account's JSON key. */
  clientEmail: string
  /** `private_key` (PEM, PKCS8) from the service account's JSON key. */
  privateKey: string
}

export interface FirefoxCredentials {
  jwtIssuer: string
  jwtSecret: string
}

export interface EdgeCredentials {
  clientId: string
  apiKey: string
}

export interface SafariCredentials {
  keyId: string
  issuerId: string
  privateKeyP8: string
}
