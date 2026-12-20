import type { TargetError, TenantSettings } from '@extport/shared'
import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

// No SQL-level FOREIGN KEY constraints anywhere in this schema — every
// "references" relationship below (tenantId, extensionId, artifactId, etc.)
// is enforced by the write paths in routes/ and reconcile/, the same way ids
// and default values already are. Two reasons: D1's remote backend doesn't
// reliably defer FK checks across the DROP-TABLE-and-rename SQLite normally
// uses to change a column (nullability, type, adding a constraint) — see the
// migration 0007 postmortem and migration 0008, which hit and then removed
// this entirely — so every future schema change to a referenced table was a
// landmine. And the cascade behavior FKs would normally buy isn't even in
// use: D1 doesn't enforce it either way, so dependent cleanup (e.g.
// extensions' DELETE handler) was already hand-written application code.
const now = () => new Date().toISOString()

const timestamps = {
  createdAt: text('created_at').notNull().$defaultFn(now),
  updatedAt: text('updated_at').notNull().$defaultFn(now).$onUpdateFn(now),
}

// ===== 租户与账户 =====

export const tenants = sqliteTable('tenants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  plan: text('plan', { enum: ['free', 'starter', 'pro'] })
    .notNull()
    .$defaultFn(() => 'free'),
  // Open signup: new tenants are active immediately. 'pending' remains as
  // the moderation lever — flip an abusive tenant back and
  // requireActiveTenant shuts them out. (It started life as the closed
  // beta's manual-approval gate; open signup inverted the default from
  // approve-before to revoke-after. Platform-side abuse is bounded by the
  // 64 MB artifact cap and the free plan's 3-extension limit.)
  status: text('status', { enum: ['pending', 'active'] })
    .notNull()
    .$defaultFn(() => 'active'),
  settings: text('settings', { mode: 'json' })
    .$type<TenantSettings>()
    .notNull()
    .$defaultFn(() => ({})),
  // Envelope encryption: per-tenant DEK, wrapped by the versioned master KEK.
  dekEncrypted: text('dek_encrypted').notNull(),
  dekKeyVersion: integer('dek_key_version')
    .notNull()
    .$defaultFn(() => 1),
  ...timestamps,
})

export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    email: text('email').notNull(),
    displayName: text('display_name'),
    authProvider: text('auth_provider').notNull(),
    authSubject: text('auth_subject').notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex('users_auth_idx').on(t.authProvider, t.authSubject), index('users_tenant_idx').on(t.tenantId)],
)

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  (t) => [uniqueIndex('sessions_token_idx').on(t.tokenHash)],
)

export const apiKeys = sqliteTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull(),
    last4: text('last4').notNull(),
    lastUsedAt: text('last_used_at'),
    revokedAt: text('revoked_at'),
    ...timestamps,
  },
  (t) => [uniqueIndex('api_keys_hash_idx').on(t.keyHash), index('api_keys_tenant_idx').on(t.tenantId)],
)

// `extport login`'s loopback flow: the dashboard mints a real API key and a
// short-lived one-time code standing in for it (POST /cli-auth/start), the
// CLI's local callback server receives the code from the browser redirect
// and exchanges it server-side for the real key (POST /cli-auth/exchange) —
// the key itself never appears in a URL a browser would keep in history.
// Deliberately holds the plaintext key, unlike api_keys' hash-only storage:
// this row's whole job is to hand that plaintext back out, exactly once,
// within minutes, then it's deleted.
export const cliAuthExchanges = sqliteTable('cli_auth_exchanges', {
  code: text('code').primaryKey(),
  apiKey: text('api_key').notNull(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull().$defaultFn(now),
})

// ===== 扩展(一等实体) =====

export const extensions = sqliteTable(
  'extensions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    name: text('name').notNull(),
    iconUrl: text('icon_url'),
    // Publishing has no extension-level switch: configuring a store target IS
    // the opt-in, and pausing is per-target (publish_targets.enabled).
    // Licensing stays opt-in because it changes end-user runtime behavior.
    licensingEnabled: integer('licensing_enabled', { mode: 'boolean' })
      .notNull()
      .$defaultFn(() => false),
    // Mutually exclusive monetization model per extension: 'license' (one-time
    // activation codes) or 'subscription' (account-based recurring billing).
    // Null while monetization has never been configured (treated as 'license'
    // for pre-0033 extensions that already had licensingEnabled = true).
    billingMode: text('billing_mode', { enum: ['license', 'subscription'] }),
    ...timestamps,
  },
  (t) => [
    // Display name, unique per tenant for tidy listings. Purely cosmetic:
    // the licensing identity is the immutable ext_… id (see docs/licensing.md).
    uniqueIndex('extensions_name_idx').on(t.tenantId, t.name),
    index('extensions_tenant_idx').on(t.tenantId),
  ],
)

// ===== Publishing 模块 =====

export const storeCredentials = sqliteTable(
  'store_credentials',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    store: text('store', { enum: ['chrome', 'firefox', 'edge', 'safari'] }).notNull(),
    label: text('label')
      .notNull()
      .$defaultFn(() => ''),
    // Last four characters of the most identifying secret field — the only
    // plaintext-derived value ever stored; the UI shows nothing else.
    hint: text('hint')
      .notNull()
      .$defaultFn(() => ''),
    // Credential JSON encrypted with the tenant DEK; plaintext never touches D1.
    encryptedPayload: text('encrypted_payload').notNull(),
    keyVersion: integer('key_version')
      .notNull()
      .$defaultFn(() => 1),
    // Edge API keys expire — used to drive rotation reminders.
    expiresAt: text('expires_at'),
    lastVerifiedAt: text('last_verified_at'),
    status: text('status', { enum: ['active', 'invalid', 'expiring'] })
      .notNull()
      .$defaultFn(() => 'active'),
    ...timestamps,
  },
  (t) => [index('store_credentials_tenant_idx').on(t.tenantId)],
)

export const publishTargets = sqliteTable(
  'publish_targets',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    store: text('store', { enum: ['chrome', 'firefox', 'edge', 'safari'] }).notNull(),
    storeItemId: text('store_item_id').notNull(),
    // Edge only: Partner Center's Submission API needs storeItemId to be the
    // internal GUID Product ID, but its public store-detail page (used as a
    // getState fallback, since the Submission API can't query status at all)
    // is keyed by the store-facing crx id instead — two different Microsoft
    // ID namespaces for the same listing. Unused by every other store.
    crxId: text('crx_id'),
    // Safari only: the platforms this target's App Store Connect app
    // actually has (e.g. ['macos'] for a macOS-only app). Null = every
    // platform the adapter declares (StoreAdapter.platforms) — the
    // historical default, still correct for every universal Safari app.
    // Set explicitly so reconcile stops polling appStoreVersions for a
    // platform that will never have one; see docs/safari-pipeline.md.
    platforms: text('platforms', { mode: 'json' }).$type<string[]>(),
    credentialId: text('credential_id').notNull(),
    enabled: integer('enabled', { mode: 'boolean' })
      .notNull()
      .$defaultFn(() => true),
    // Who flipped enabled off and why — 'auto' is reconcile pausing after
    // two back-to-back rejections (repeat submissions of an unaddressed
    // violation risk store-account strikes), 'manual' is the tenant. All
    // three clear on re-enable; the reason is shown in the dashboard and
    // in the new-version-while-disabled warning email.
    disabledSource: text('disabled_source', { enum: ['manual', 'auto'] }),
    disabledReason: text('disabled_reason'),
    disabledAt: text('disabled_at'),
    // Operational health, not business state — never touches a specific
    // version's lifecycle. Cleared on the next tick that gets past getState().
    lastReconciledAt: text('last_reconciled_at'),
    lastErrorDetail: text('last_error_detail'),
    lastErrorAt: text('last_error_at'),
    // When the current erroring episode began (pinned across consecutive
    // failing ticks, cleared on recovery) and when an alert email was sent for
    // it. Together they let transient upstream errors (5xx/429/TIMEOUT) wait
    // past a grace window before emailing while guaranteeing at-most-once
    // alerting per episode. Pre-migration rows with lastErrorDetail != null
    // and errorSince == null are treated as already notified.
    errorSince: text('error_since'),
    errorNotifiedAt: text('error_notified_at'),
    // The same failure as lastErrorDetail, one entry per failing lifecycle,
    // as data (store HTTP status + error code) — for the dashboard only.
    // lastErrorDetail stays the erroring flag every reconcile decision keys
    // on. Null on rows that started erroring before this column existed;
    // readers fall back to the text.
    lastErrors: text('last_errors', { mode: 'json' }).$type<TargetError[]>(),
    // Claimed by whichever reconcile invocation (cron, post-push, "reconcile
    // now", post-add-target — see runReconciliation's doc comment) gets to
    // this target first, so a second concurrent invocation doesn't also
    // submit to the real store or double-send the error email. Cleared when
    // that invocation finishes; treated as stale and reclaimable after
    // RECONCILE_LOCK_STALE_MS if a Worker died mid-reconcile without
    // clearing it.
    reconcilingSince: text('reconciling_since'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('publish_targets_ext_store_idx').on(t.extensionId, t.store),
    index('publish_targets_tenant_idx').on(t.tenantId),
  ],
)

export const artifacts = sqliteTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    version: text('version').notNull(),
    // null = universal zip for all stores; set = store-specific build.
    store: text('store', { enum: ['chrome', 'firefox', 'edge', 'safari'] }),
    source: text('source', { enum: ['github_release', 'cli_upload'] }).notNull(),
    // Empty string (never null — see migration 0007's comment for why) for a
    // store whose adapter declares requiresArtifact: false (Safari — its
    // binary reaches the store directly; this row only pins the version).
    // sha256 stays '' right alongside it; size is 0.
    r2Key: text('r2_key').notNull(),
    sha256: text('sha256').notNull(),
    size: integer('size').notNull(),
    // Firefox only: AMO requires source for bundled/minified submissions —
    // a companion zip alongside the main one, both pinned to the same push.
    sourceR2Key: text('source_r2_key'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('artifacts_ext_version_store_idx').on(t.extensionId, t.version, t.store),
    index('artifacts_tenant_idx').on(t.tenantId),
    index('artifacts_ext_idx').on(t.extensionId),
  ],
)

// One row per (extension, store, version) push — the row's status moves
// through its lifecycle in place instead of being reconstructed from a
// separate event log. At most one 'queued' and one 'in_review' row may be
// active at a time per (extension, store); that invariant is enforced by the
// write path (see routes/artifacts.ts and reconcile/run.ts), not by SQLite.
//
//   queued ──submit succeeds──▶ in_review ──store confirms live──▶ online
//     │                            │
//     │                            └──store rejects──▶ rejected
//     │
//     └──superseded by a newer push, or already older than what's
//        live/in-review at push time──▶ skipped
//
// This table is the single source of truth for both "what's happening now"
// (query the active rows) and "what happened" (the Timeline is just this
// table ordered by time) — there is no separate current-state cache to keep
// in sync.
export const deploymentVersions = sqliteTable(
  'deployment_versions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    store: text('store', { enum: ['chrome', 'firefox', 'edge', 'safari'] }).notNull(),
    version: text('version').notNull(),
    // Safari only: one App Store Connect app spans macOS and iOS with fully
    // independent review timelines, so each platform runs its own lifecycle
    // (docs/safari-pipeline.md). Null for every single-lifecycle store. The
    // "at most one active queued + one in_review" invariant is per
    // (extension, store, platform).
    platform: text('platform', { enum: ['macos', 'ios'] }),
    // null = this row wasn't pushed through extport — it's a baseline the
    // reconciler observed already live when a store target was first added
    // (or a manual publish that happened outside extport).
    artifactId: text('artifact_id'),
    status: text('status', {
      enum: ['queued', 'in_review', 'online', 'rejected', 'skipped'],
    })
      .notNull()
      .$defaultFn(() => 'queued'),
    statusDetail: text('status_detail'),
    // Store-side in-flight upload handle persisted across reconcile ticks when
    // async store validation outlasts a single submit() poll window (Firefox:
    // AMO's upload UUID). Reused on the next tick instead of re-uploading a
    // fresh archive every 30 minutes and burning AMO's daily upload quota.
    pendingUploadId: text('pending_upload_id'),
    // Set once, when the row enters in_review — drives the stale_review
    // threshold and is never overwritten by later transitions.
    submittedAt: text('submitted_at'),
    ...timestamps,
  },
  (t) => [
    index('deployment_versions_ext_store_idx').on(t.extensionId, t.store),
    index('deployment_versions_ext_store_status_idx').on(t.extensionId, t.store, t.status),
    index('deployment_versions_tenant_idx').on(t.tenantId),
    index('deployment_versions_tenant_status_idx').on(t.tenantId, t.status),
    index('deployment_versions_tenant_version_idx').on(t.tenantId, t.version),
  ],
)

// Everything that's NOT about a specific version's lifecycle — that lives on
// deployment_versions.status instead. Only two things are left here.
export const publishEvents = sqliteTable(
  'publish_events',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    store: text('store', { enum: ['chrome', 'firefox', 'edge', 'safari'] }).notNull(),
    type: text('type', { enum: ['error', 'recovered', 'stale_review', 'paused', 'interrupted'] }).notNull(),
    payload: text('payload', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .$defaultFn(() => ({})),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  (t) => [
    index('publish_events_tenant_idx').on(t.tenantId),
    index('publish_events_ext_idx').on(t.extensionId, t.createdAt),
  ],
)

// A release = one (extension, version) reaching its baseline store: Chrome
// when the extension has a Chrome target (the store announcements are
// written against), else whichever store got it live first. Derived from
// deployment_versions on read, never stored — this table only records that
// the tenant has announced it (Discord etc.), so the dashboard can list
// what's live but not yet announced. Migration 0030 backfilled every
// release already live at the time as announced.
export const announcedReleases = sqliteTable(
  'announced_releases',
  {
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    version: text('version').notNull(),
    announcedAt: text('announced_at').notNull().$defaultFn(now),
  },
  (t) => [primaryKey({ columns: [t.extensionId, t.version] }), index('announced_releases_tenant_idx').on(t.tenantId)],
)

// ===== Licensing 模块(Phase 2 实现,schema 先落地) =====

export const plans = sqliteTable(
  'plans',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    // 'basic' / 'pro' / ... — 'free' is reserved for the SDK's unpaid tier.
    // A plan has no name of its own — the extension (ext_… id) is its
    // identity; see docs/licensing.md.
    tier: text('tier').notNull(),
    entitlementType: text('entitlement_type', {
      enum: ['perpetual', 'balance', 'recurring'],
    })
      .notNull()
      .$defaultFn(() => 'perpetual'),
    // Billing cadence: 'one_time' for perpetual plans, 'month' or 'year' for
    // recurring subscription plans. Part of the unique index so one tier (e.g.
    // 'pro') can have separate monthly and yearly plan rows (1 row = 1 Stripe Price).
    billingInterval: text('billing_interval', {
      enum: ['one_time', 'month', 'year'],
    })
      .notNull()
      .default('one_time')
      .$defaultFn(() => 'one_time'),
    maxActivations: integer('max_activations')
      .notNull()
      .$defaultFn(() => 3),
    // Pricing metadata (always populated; Stripe IDs are populated when synced
    // via a tenant's Restricted Key or linked manually).
    currency: text('currency')
      .notNull()
      .default('usd')
      .$defaultFn(() => 'usd'),
    amount: integer('amount').notNull(),
    // Soft-disable toggle: inactive plans remain readable for existing
    // subscribers/licenses, but are hidden from new checkouts and Change plan.
    active: integer('active', { mode: 'boolean' })
      .notNull()
      .default(true)
      .$defaultFn(() => true),
    stripeProductId: text('stripe_product_id'),
    stripePriceId: text('stripe_price_id'),
    ...timestamps,
  },
  (t) => [
    index('plans_tenant_idx').on(t.tenantId),
    uniqueIndex('plans_ext_tier_idx').on(t.extensionId, t.tier, t.entitlementType, t.billingInterval),
  ],
)

export const licenses = sqliteTable(
  'licenses',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    planId: text('plan_id').notNull(),
    key: text('key').notNull(),
    buyerEmail: text('buyer_email').notNull(),
    // Populated from Stripe Checkout Session `client_reference_id` (or bound
    // via API) for account-based extensions so users don't have to copy-paste
    // activation codes.
    externalUserId: text('external_user_id'),
    entitlementType: text('entitlement_type', {
      enum: ['perpetual', 'balance', 'recurring'],
    })
      .notNull()
      .$defaultFn(() => 'perpetual'),
    // Snapshot at issuance — later plan edits must not retroactively
    // change already-sold licenses.
    maxActivations: integer('max_activations').notNull(),
    status: text('status', { enum: ['active', 'locked', 'refunded'] })
      .notNull()
      .$defaultFn(() => 'active'),
    source: text('source', { enum: ['stripe_webhook', 'manual', 'imported'] }).notNull(),
    // Sale amount snapshot (Stripe's smallest currency unit) — the basis for
    // future percentage-based licensing billing. Null for manual/imported
    // rows until backfilled from the provider.
    amountTotal: integer('amount_total'),
    currency: text('currency'),
    // Billing address country (ISO 3166-1 alpha-2), from the Checkout
    // Session's customer_details — only populated when the tenant's
    // Payment Link collects a billing address. Null for manual/imported
    // rows and for sessions that didn't collect one.
    country: text('country'),
    sourceRef: text('source_ref'),
    // Stripe Checkout Session id (cs_…), stored at fulfillment for the
    // success page's time-boxed lookup — extport holds no tenant API key
    // to resolve cs → pi later. sourceRef stays the PaymentIntent (what
    // refund events reference) for perpetual, or subscription id for recurring.
    checkoutSessionId: text('checkout_session_id'),
    // Stripe Customer id (cus_…), persisted from checkout / subscription events
    // for customer reuse on repeat checkouts and one-click Billing Portal sessions.
    stripeCustomerId: text('stripe_customer_id'),
    // Recurring subscription lifecycle (null / default false for perpetual).
    stripeSubscriptionId: text('stripe_subscription_id'),
    subscriptionStatus: text('subscription_status', {
      enum: ['trialing', 'active', 'past_due', 'canceled', 'expired'],
    }),
    currentPeriodStart: text('current_period_start'),
    currentPeriodEnd: text('current_period_end'),
    cancelAtPeriodEnd: integer('cancel_at_period_end', { mode: 'boolean' }).notNull().default(false),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('licenses_key_idx').on(t.key),
    // Serves tenant-scoped listings (ORDER BY created_at DESC, id DESC + keyset
    // cursor) and /licenses/overview's 60-day range scan without a temp B-tree.
    index('licenses_tenant_created_idx').on(t.tenantId, t.createdAt, t.id),
    // Case-insensitive lookup for the cross-tenant buyer portal (ORDER BY
    // created_at DESC, id DESC) and tenant entitlement/checkout email matches.
    index('licenses_buyer_email_lower_idx').on(sql`lower(${t.buyerEmail})`, t.createdAt, t.id),
    index('licenses_tenant_external_user_idx').on(t.tenantId, t.externalUserId),
    // Keyset pagination for plan-filtered license listings.
    index('licenses_plan_created_idx').on(t.planId, t.createdAt, t.id),
    // Webhook idempotency + refund lookup. SQLite unique indexes admit any
    // number of NULLs, so manual licenses (no sourceRef) are unaffected.
    uniqueIndex('licenses_source_ref_idx').on(t.sourceRef),
    uniqueIndex('licenses_checkout_session_idx').on(t.checkoutSessionId),
    uniqueIndex('licenses_stripe_subscription_idx').on(t.stripeSubscriptionId),
  ],
)

export const activations = sqliteTable(
  'activations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    licenseId: text('license_id').notNull(),
    deviceFingerprint: text('device_fingerprint').notNull(),
    lastHeartbeatAt: text('last_heartbeat_at'),
    activatedAt: text('activated_at').notNull().$defaultFn(now),
    // A seat is an activation with releasedAt IS NULL. Re-activation of a
    // known fingerprint reuses the row (clearing releasedAt) rather than
    // inserting a duplicate.
    releasedAt: text('released_at'),
    ipHint: text('ip_hint'),
    uaHint: text('ua_hint'),
    geoHint: text('geo_hint'),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('activations_license_device_idx').on(t.licenseId, t.deviceFingerprint),
    index('activations_tenant_idx').on(t.tenantId),
  ],
)

export const licenseEvents = sqliteTable(
  'license_events',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    licenseId: text('license_id').notNull(),
    // Heartbeats are deliberately not events.
    type: text('type', {
      enum: [
        'issued',
        'activated',
        'seat_released',
        'revoked',
        'reset',
        'renewed',
        'subscription_updated',
        'payment_failed',
        'canceled',
        'expired',
      ],
    }).notNull(),
    payload: text('payload', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .$defaultFn(() => ({})),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  (t) => [index('license_events_license_idx').on(t.licenseId, t.createdAt)],
)

// ===== Subscriptions 模块(account-based recurring billing) =====

export const subscriptions = sqliteTable(
  'subscriptions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    planId: text('plan_id').notNull(),
    // Populated from Stripe Checkout Session `client_reference_id` for
    // account-based extensions so users don't have to copy-paste activation codes.
    externalUserId: text('external_user_id'),
    buyerEmail: text('buyer_email').notNull(),
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id').notNull(),
    checkoutSessionId: text('checkout_session_id'),
    status: text('status', {
      enum: ['trialing', 'active', 'past_due', 'canceled', 'expired'],
    }).notNull(),
    currentPeriodStart: text('current_period_start'),
    currentPeriodEnd: text('current_period_end'),
    cancelAtPeriodEnd: integer('cancel_at_period_end', { mode: 'boolean' }).notNull().default(false),
    // End-of-period scheduled plan switch via Stripe Subscription Schedules.
    pendingPlanId: text('pending_plan_id'),
    pendingEffectiveAt: text('pending_effective_at'),
    stripeScheduleId: text('stripe_schedule_id'),
    amountTotal: integer('amount_total'),
    currency: text('currency'),
    country: text('country'),
    ...timestamps,
  },
  (t) => [
    index('subscriptions_tenant_created_idx').on(t.tenantId, t.createdAt, t.id),
    index('subscriptions_ext_created_idx').on(t.extensionId, t.createdAt, t.id),
    index('subscriptions_ext_user_idx').on(t.tenantId, t.extensionId, t.externalUserId),
    // Case-insensitive lookup for the cross-tenant buyer portal and
    // server-side entitlement/checkout email matches.
    index('subscriptions_buyer_email_lower_idx').on(sql`lower(${t.buyerEmail})`, t.createdAt, t.id),
    uniqueIndex('subscriptions_stripe_sub_idx').on(t.stripeSubscriptionId),
    uniqueIndex('subscriptions_checkout_session_idx').on(t.checkoutSessionId),
  ],
)

export const subscriptionEvents = sqliteTable(
  'subscription_events',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    subscriptionId: text('subscription_id').notNull(),
    type: text('type', {
      enum: ['created', 'renewed', 'updated', 'payment_failed', 'canceled', 'expired'],
    }).notNull(),
    payload: text('payload', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .$defaultFn(() => ({})),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  (t) => [index('subscription_events_sub_idx').on(t.subscriptionId, t.createdAt)],
)

// Staging buffer for Stripe subscription/invoice webhooks that arrive before
// `checkout.session.completed` (Stripe does not guarantee delivery order, and
// `checkout.session.completed` omits period dates while subscription/invoice
// events omit buyer email and `client_reference_id`). Consumed and deleted when
// `checkout.session.completed` fulfills the subscription.
export const pendingStripeSubscriptions = sqliteTable(
  'pending_stripe_subscriptions',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    stripeSubscriptionId: text('stripe_subscription_id').notNull(),
    stripeCustomerId: text('stripe_customer_id'),
    subscriptionStatus: text('subscription_status', {
      enum: ['trialing', 'active', 'past_due', 'canceled', 'expired'],
    }).notNull(),
    currentPeriodStart: text('current_period_start'),
    currentPeriodEnd: text('current_period_end'),
    cancelAtPeriodEnd: integer('cancel_at_period_end', { mode: 'boolean' }).notNull().default(false),
    lastEventCreated: integer('last_event_created'),
    ...timestamps,
  },
  (t) => [uniqueIndex('pending_stripe_subs_tenant_sub_idx').on(t.tenantId, t.stripeSubscriptionId)],
)

// One payment-provider credential per (tenant, provider) — the Stripe
// webhook signing secret and/or Restricted Key, envelope-encrypted
// exactly like store credentials. See docs/licensing.md.
export const paymentCredentials = sqliteTable(
  'payment_credentials',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    provider: text('provider', { enum: ['stripe'] }).notNull(),
    // Last four characters of webhookSecret ('' when only apiKey is stored).
    hint: text('hint')
      .notNull()
      .$defaultFn(() => ''),
    // Last four characters of the Stripe Restricted/Secret Key, when stored.
    apiKeyHint: text('api_key_hint'),
    // Connected Standard Stripe account ID (acct_...) when linked via Stripe
    // Connect OAuth2. Null for legacy manual Restricted Key credentials.
    stripeAccountId: text('stripe_account_id'),
    // { webhookSecret?, apiKey? } encrypted with the tenant DEK.
    encryptedPayload: text('encrypted_payload').notNull(),
    keyVersion: integer('key_version')
      .notNull()
      .$defaultFn(() => 1),
    ...timestamps,
  },
  (t) => [
    uniqueIndex('payment_credentials_tenant_provider_idx').on(t.tenantId, t.provider),
    uniqueIndex('payment_credentials_stripe_account_idx').on(t.stripeAccountId),
  ],
)

// ===== 买家门户(slice C) =====

// Magic-link sign-in for the buyer portal. Identity is just an email —
// licenses already carry buyerEmail, and nothing needs a profile row.
// The emailed link carries a one-time code, hashed at rest exactly like
// session tokens; verifying it mints a buyer session.
export const magicLinks = sqliteTable(
  'magic_links',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    codeHash: text('code_hash').notNull(),
    usedAt: text('used_at'),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  (t) => [
    uniqueIndex('magic_links_code_idx').on(t.codeHash),
    // Serves the per-email magic-link throttle (`WHERE lower(email) = lower(?) AND created_at > ?`).
    index('magic_links_email_lower_created_idx').on(sql`lower(${t.email})`, t.createdAt),
  ],
)

export const buyerSessions = sqliteTable(
  'buyer_sessions',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  (t) => [uniqueIndex('buyer_sessions_token_idx').on(t.tokenHash), index('buyer_sessions_email_idx').on(t.email)],
)

// ===== Analytics =====
// See docs/analytics-design.md. The wire protocol is a single daily ping;
// install/update/active/departure are all server-side inferences over pings.

// One row per install, keyed by the client-generated random UUID — the
// pseudonymous identity, deliberately unlinked from licensing's
// deviceFingerprint. This table is what keeps the exact metrics (installs,
// current version distribution) independent of the raw window, and it is the
// permanent per-install record (first_seen/last_seen) behind them.
export const analyticsInstalls = sqliteTable(
  'analytics_installs',
  {
    extensionId: text('extension_id').notNull(),
    installId: text('install_id').notNull(),
    tenantId: text('tenant_id').notNull(),
    browser: text('browser').notNull(),
    // Day granularity (UTC YYYY-MM-DD) throughout — every metric is daily,
    // and the coarse timestamps are part of the privacy story.
    firstSeen: text('first_seen').notNull(),
    lastSeen: text('last_seen').notNull(),
    lastVersion: text('last_version').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.extensionId, t.installId] }),
    // Covering index for the nightly installs rollup (`WHERE first_seen = ?
    // GROUP BY tenant_id, extension_id, browser`). Replaces the unused
    // (extension_id, first_seen) index — leading with `first_seen` turns a
    // nightly full-table scan of the entire install history into an index-only
    // read of yesterday's new installs, with zero extra write amplification
    // (returning-user daily pings only update last_seen/last_version, which
    // aren't in this index).
    index('analytics_installs_first_seen_idx').on(t.firstSeen, t.tenantId, t.extensionId, t.browser),
  ],
)

// Raw accepted pings, kept 90 days (pruned by our own cron) so rollups can
// be recomputed after a bucketing bug — never read by product features.
export const analyticsPings = sqliteTable(
  'analytics_pings',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    installId: text('install_id').notNull(),
    date: text('date').notNull(),
    browser: text('browser').notNull(),
    version: text('version').notNull(),
    os: text('os'),
    country: text('country'),
    language: text('language'),
    createdAt: text('created_at').notNull().$defaultFn(now),
  },
  // The nightly rollup and the 90-day prune both scan by day.
  (t) => [index('analytics_pings_date_idx').on(t.date)],
)

// Permanent single-dimension daily series — what every chart reads.
// dim 'total' rows carry the headline metrics; dimension rows carry
// dau + wau only (store consoles never cross dimensions, so neither do we).
export const analyticsDaily = sqliteTable(
  'analytics_daily',
  {
    tenantId: text('tenant_id').notNull(),
    extensionId: text('extension_id').notNull(),
    date: text('date').notNull(),
    browser: text('browser').notNull(),
    dim: text('dim', { enum: ['total', 'version', 'country', 'language', 'os'] }).notNull(),
    dimValue: text('dim_value').notNull(),
    dau: integer('dau').notNull().default(0),
    // Rolling 7-day distinct actives ending on `date`, computed from raw
    // pings (immutable, so exact — no snapshot drift). The headline
    // activity metric: matches the CWS console's weekly users, and a 7-day
    // window absorbs the day-level undercount inherent to event-driven
    // pings (a running-but-idle browser can miss a day, rarely a week).
    wau: integer('wau').notNull().default(0),
    installs: integer('installs').notNull().default(0),
    // Two headline columns were removed on 2026-09-11 (see
    // docs/analytics-design.md), and neither is missed:
    //
    // - `departures` (inferred departure, written 31 days after the fact)
    //   could only ever describe days ≥31 days old, so a fixed-width chart's
    //   newest month was structurally blank. The per-install rows above still
    //   hold the first_seen/last_seen it was derived from, so nothing is lost.
    // - `mau` (rolling 30-day actives) was already dead weight: the rollup
    //   stopped computing it when the same-day snapshot undercount was fixed
    //   in favour of wau, so every row carried the default 0.
    // A half-populated column is worse than no column — the next reader has
    // to work out which dates it means something for.
  },
  (t) => [
    primaryKey({ columns: [t.extensionId, t.date, t.browser, t.dim, t.dimValue] }),
    index('analytics_daily_series_idx').on(t.extensionId, t.dim, t.date),
    // The /fleet/* endpoints filter by tenant, not extension — without this
    // every fleet-dashboard query was a full-table scan of a table that
    // grows nightly (measured ~50k rows read per query, ~70% of daily D1
    // row reads from a handful of dashboard visits).
    index('analytics_daily_tenant_idx').on(t.tenantId, t.dim, t.date),
  ],
)

export type Tenant = typeof tenants.$inferSelect
export type User = typeof users.$inferSelect
export type Session = typeof sessions.$inferSelect
export type ApiKey = typeof apiKeys.$inferSelect
export type Extension = typeof extensions.$inferSelect
export type StoreCredential = typeof storeCredentials.$inferSelect
export type PublishTarget = typeof publishTargets.$inferSelect
export type Artifact = typeof artifacts.$inferSelect
export type DeploymentVersion = typeof deploymentVersions.$inferSelect
export type PublishEvent = typeof publishEvents.$inferSelect
export type Plan = typeof plans.$inferSelect
export type License = typeof licenses.$inferSelect
export type Activation = typeof activations.$inferSelect
export type LicenseEvent = typeof licenseEvents.$inferSelect
export type Subscription = typeof subscriptions.$inferSelect
export type SubscriptionEvent = typeof subscriptionEvents.$inferSelect
export type PaymentCredential = typeof paymentCredentials.$inferSelect
export type PendingStripeSubscription = typeof pendingStripeSubscriptions.$inferSelect
export type MagicLink = typeof magicLinks.$inferSelect
export type BuyerSession = typeof buyerSessions.$inferSelect
export type AnalyticsInstall = typeof analyticsInstalls.$inferSelect
export type AnalyticsPing = typeof analyticsPings.$inferSelect
export type AnalyticsDailyRow = typeof analyticsDaily.$inferSelect
