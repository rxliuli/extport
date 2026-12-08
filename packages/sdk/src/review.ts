/**
 * @extport/sdk/review — headless, reactive, policy-safe in-usage review prompt
 * store for browser extensions.
 *
 * Eligibility is controlled by three orthogonal thresholds (combined with AND):
 * `minInstallDays` (default `7`), `minActions`, and `minActiveDays`. When
 * neither `minActions` nor `minActiveDays` is specified, `minActions` defaults
 * to `15`.
 *
 * Persists per-device progress in `browser.storage.local` (`extport-review-usage`)
 * and syncs user dismissal / snooze / reviewed state in `browser.storage.sync`
 * (`extport-review-state`, falling back to `browser.storage.local`). Subscribes
 * to `browser.storage.onChanged` while render-layer listeners are active so UI
 * updates immediately when actions complete in this context or in the background
 * service worker.
 */

import { getStorageLocal, getStorageOnChanged, getStorageSync, type StorageLocalApi } from './storage'

export type ReviewStoreTarget = 'chrome' | 'edge' | 'firefox' | 'safari'
export type StoreReviewUrls = Partial<Record<ReviewStoreTarget, string>>

const USAGE_KEY = 'extport-review-usage'
const STATE_KEY = 'extport-review-state'

// Legacy pre-SDK keys from hand-written fleet implementations (redirector,
// input-translator, clean-twitter). Migrated lazily on first read and cleared
// on write — safe to remove once existing installs roll over.
const LEGACY_USAGE_KEY = 'review-usage'
const LEGACY_STATE_KEY = 'review-state'
const LEGACY_ACTION_FIELDS = ['count', 'redirectCount', 'translationCount'] as const

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_MIN_INSTALL_DAYS = 7
const DEFAULT_MIN_ACTIONS = 15
const SNOOZE_MS = 14 * DAY_MS
const MAX_SNOOZES = 1

export interface ReviewUsage {
  installedAt: number
  actions: number
  activeDays: string[]
}

export interface ReviewPromptState {
  status: 'reviewed' | 'dismissed' | 'snoozed'
  snoozedUntil?: number
  snoozeCount?: number
}

export interface ReviewPromptMeta {
  /** Whether the inline review prompt should be shown right now. */
  visible: boolean
  /** Whether a "Later" snooze action should be offered. */
  canSnooze: boolean
  /** Recorded successful action count. */
  actions: number
  /** Recorded distinct local active days count. */
  activeDays: number
  /** Resolved review page URL for the current browser target, or `null` if unconfigured. */
  reviewUrl: string | null
  /** Resolved browser store target. */
  browser: ReviewStoreTarget
}

export type ReviewPromptListener = (meta: ReviewPromptMeta, prev: ReviewPromptMeta) => void

export interface ReviewPromptOptions {
  /**
   * Store review URLs keyed by browser target. When the resolved target has no
   * URL configured (e.g. an exporter not shipped on Safari), the prompt stays
   * hidden rather than rendering a dead link.
   */
  urls: StoreReviewUrls
  /** Minimum days elapsed since `installedAt`. Default: `7`. */
  minInstallDays?: number
  /**
   * Minimum number of `recordAction()` calls required before showing.
   * Defaults to `15` when neither `minActions` nor `minActiveDays` is specified.
   */
  minActions?: number
  /** Minimum number of distinct local calendar days (`YYYY-MM-DD`) with `recordAction()`. */
  minActiveDays?: number
}

export interface ReviewPromptController {
  /**
   * Synchronous snapshot for render layers like `useSyncExternalStore`.
   * Returns hidden until the initial load completes; reference stays stable
   * while no fields change.
   */
  getSnapshot(): ReviewPromptMeta
  /**
   * Subscribe to eligibility changes — both in-context calls (`recordAction`,
   * `markReviewed`, `snooze`, `dismiss`) and cross-context writes via
   * `browser.storage.onChanged`. The first subscriber triggers an initial load.
   */
  subscribe(listener: ReviewPromptListener): () => void
  /** Stamp `installedAt` on first sight (idempotent). Never throws. */
  ensureInstalled(now?: number): Promise<ReviewUsage | undefined>
  /**
   * Record one completed core action / task (and today's local active day when
   * `minActiveDays` is configured). Concurrent calls are serialized, and writes
   * short-circuit in-session once all configured usage thresholds are satisfied.
   * Never throws.
   */
  recordAction(now?: number): Promise<void>
  /** Evaluate current eligibility fresh from storage and update subscribers. Never throws. */
  getMeta(now?: number): Promise<ReviewPromptMeta>
  /** Persist permanent `'reviewed'` state and immediately hide the prompt. */
  markReviewed(): Promise<void>
  /** Snooze for 14 days, or permanently dismiss once the snooze limit is exceeded. */
  snooze(now?: number): Promise<void>
  /** Persist permanent `'dismissed'` state and immediately hide the prompt. */
  dismiss(): Promise<void>
  /** Resolve the configured store review URL for the current browser target. */
  getStoreReviewUrl(): string | null
  /** Clear in-session short-circuit caches (primarily for unit tests). */
  resetSessionCache(): void
}

interface AmbientRuntime {
  id?: string
  getURL?(path: string): string
}

function getAmbientRuntime(): AmbientRuntime | undefined {
  const g = globalThis as unknown as Record<string, { runtime?: AmbientRuntime } | undefined>
  return g['browser']?.runtime ?? g['chrome']?.runtime
}

function getAmbientUserAgent(): string {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator
  return typeof nav?.userAgent === 'string' ? nav.userAgent : ''
}

/** Format a timestamp into a local `YYYY-MM-DD` calendar key. */
export function toLocalDateKey(now = Date.now()): string {
  const date = new Date(now)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Extract the 32-char Edge Add-ons CRX ID embedded in an Edge store URL, if present. */
function extractEdgeExtensionId(edgeUrl: string | undefined): string | undefined {
  if (!edgeUrl) return undefined
  const match = /\/([a-p]{32})(?:\/|$|\?|#)/i.exec(edgeUrl)
  return match?.[1]?.toLowerCase()
}

/**
 * Detect which browser store the extension is running in without relying on
 * build-time bundler defines (`import.meta.env.*`), which are unavailable
 * inside pre-built npm packages.
 */
export function detectReviewBrowser(edgeExtensionId?: string): ReviewStoreTarget {
  const runtime = getAmbientRuntime()
  const runtimeId = runtime?.id?.toLowerCase()
  const ua = getAmbientUserAgent()

  let runtimeUrl: string | undefined
  if (typeof runtime?.getURL === 'function') {
    try {
      runtimeUrl = runtime.getURL('')
    } catch {
      runtimeUrl = undefined
    }
  }

  if (typeof runtimeUrl === 'string') {
    if (runtimeUrl.startsWith('moz-extension:')) return 'firefox'
    if (runtimeUrl.startsWith('safari-web-extension:')) return 'safari'
    if (runtimeUrl.startsWith('chrome-extension:')) {
      if ((edgeExtensionId && runtimeId === edgeExtensionId) || /\bEdg\//.test(ua)) {
        return 'edge'
      }
      return 'chrome'
    }
  }

  if (edgeExtensionId && runtimeId === edgeExtensionId) {
    return 'edge'
  }
  if (/\bFirefox\//.test(ua)) {
    return 'firefox'
  }
  if (/\bEdg\//.test(ua)) {
    return 'edge'
  }
  if (/\bSafari\//.test(ua) && !/\b(Chrome|Chromium|Edg|OPR|CriOS|FxiOS)\//.test(ua)) {
    return 'safari'
  }
  return 'chrome'
}

function normalizeUrl(url: string | undefined): string | null {
  const trimmed = url?.trim()
  return trimmed ? trimmed : null
}

function parseReviewState(raw: unknown): ReviewPromptState | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const status = record['status']
  if (status !== 'reviewed' && status !== 'dismissed' && status !== 'snoozed') {
    return undefined
  }
  const snoozedUntil = typeof record['snoozedUntil'] === 'number' ? record['snoozedUntil'] : undefined
  const snoozeCount = typeof record['snoozeCount'] === 'number' ? record['snoozeCount'] : undefined
  return {
    status,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
    ...(snoozeCount !== undefined ? { snoozeCount } : {}),
  }
}

function dedupeDays(rawDays: unknown): string[] {
  if (!Array.isArray(rawDays)) return []
  const seen = new Set<string>()
  const activeDays: string[] = []
  for (const item of rawDays) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item)
      activeDays.push(item)
    }
  }
  return activeDays
}

function parseUsage(raw: unknown, allowLegacyFields: boolean): ReviewUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const installedAt = record['installedAt']
  if (typeof installedAt !== 'number' || !Number.isFinite(installedAt)) return undefined

  let actions: number | undefined
  if (typeof record['actions'] === 'number' && Number.isFinite(record['actions'])) {
    actions = Math.max(0, record['actions'])
  } else if (allowLegacyFields) {
    for (const field of LEGACY_ACTION_FIELDS) {
      const legacy = record[field]
      if (typeof legacy === 'number' && Number.isFinite(legacy)) {
        actions = Math.max(0, legacy)
        break
      }
    }
  }

  const hasActiveDays = Array.isArray(record['activeDays'])
  if (actions === undefined && !hasActiveDays) return undefined

  return {
    installedAt,
    actions: actions ?? 0,
    activeDays: hasActiveDays ? dedupeDays(record['activeDays']) : [],
  }
}

async function safeRemove(area: StorageLocalApi | undefined, key: string): Promise<void> {
  if (!area?.remove) return
  try {
    await area.remove([key])
  } catch {
    // Best-effort cleanup only.
  }
}

async function readUsageWithMigration(local: StorageLocalApi): Promise<ReviewUsage | undefined> {
  const result = await local.get([USAGE_KEY, LEGACY_USAGE_KEY])
  const parsed = parseUsage(result[USAGE_KEY], false)
  if (parsed) {
    if (result[LEGACY_USAGE_KEY] !== undefined) {
      await safeRemove(local, LEGACY_USAGE_KEY)
    }
    return parsed
  }

  // Lazy migration from legacy `review-usage`
  const migrated = parseUsage(result[LEGACY_USAGE_KEY], true)
  if (!migrated) return undefined

  await local.set({ [USAGE_KEY]: migrated })
  await safeRemove(local, LEGACY_USAGE_KEY)
  return migrated
}

async function writeUsage(local: StorageLocalApi, usage: ReviewUsage): Promise<void> {
  await local.set({ [USAGE_KEY]: usage })
  await safeRemove(local, LEGACY_USAGE_KEY)
}

async function readStatePairFromArea(area: StorageLocalApi): Promise<{
  current: ReviewPromptState | undefined
  hasLegacyRaw: boolean
  legacy: ReviewPromptState | undefined
}> {
  try {
    const result = await area.get([STATE_KEY, LEGACY_STATE_KEY])
    return {
      current: parseReviewState(result[STATE_KEY]),
      hasLegacyRaw: result[LEGACY_STATE_KEY] !== undefined,
      legacy: parseReviewState(result[LEGACY_STATE_KEY]),
    }
  } catch {
    return { current: undefined, hasLegacyRaw: false, legacy: undefined }
  }
}

async function writeStateToSyncOrLocal(
  sync: StorageLocalApi | undefined,
  local: StorageLocalApi | undefined,
  state: ReviewPromptState,
): Promise<void> {
  if (sync) {
    try {
      await sync.set({ [STATE_KEY]: state })
      await safeRemove(sync, LEGACY_STATE_KEY)
      await safeRemove(local, STATE_KEY)
      await safeRemove(local, LEGACY_STATE_KEY)
      return
    } catch {
      // Fall back to local storage if sync is unavailable or quota-limited.
    }
  }
  if (local) {
    await local.set({ [STATE_KEY]: state })
    await safeRemove(local, LEGACY_STATE_KEY)
  }
}

async function readStateWithMigration(
  sync: StorageLocalApi | undefined,
  local: StorageLocalApi | undefined,
): Promise<ReviewPromptState | undefined> {
  const syncPair = sync ? await readStatePairFromArea(sync) : undefined
  if (syncPair?.current) {
    if (syncPair.hasLegacyRaw) {
      await safeRemove(sync, LEGACY_STATE_KEY)
    }
    return syncPair.current
  }

  const localPair = local ? await readStatePairFromArea(local) : undefined
  if (localPair?.current) {
    if (localPair.hasLegacyRaw) {
      await safeRemove(local, LEGACY_STATE_KEY)
    }
    return localPair.current
  }

  // Lazy migration from legacy `review-state`
  const legacy = syncPair?.legacy ?? localPair?.legacy
  if (!legacy) return undefined

  await writeStateToSyncOrLocal(sync, local, legacy)
  return legacy
}

function sameMeta(a: ReviewPromptMeta, b: ReviewPromptMeta): boolean {
  return (
    a.visible === b.visible &&
    a.canSnooze === b.canSnooze &&
    a.actions === b.actions &&
    a.activeDays === b.activeDays &&
    a.reviewUrl === b.reviewUrl &&
    a.browser === b.browser
  )
}

/**
 * Create a reactive, headless review-prompt controller for an extension.
 *
 * ```ts
 * // Everyday utility (default: 7 install days + 15 actions)
 * export const reviewPrompt = createReviewPrompt({ urls })
 *
 * // Passive / page-cleanup extension (7 install days + 5 distinct active days)
 * export const reviewPrompt = createReviewPrompt({ urls, minActiveDays: 5 })
 *
 * // Task-based exporter (7 install days + 3 completed tasks)
 * export const reviewPrompt = createReviewPrompt({ urls, minActions: 3 })
 * ```
 */
export function createReviewPrompt(options: ReviewPromptOptions): ReviewPromptController {
  const minInstallDays = Math.max(0, options.minInstallDays ?? DEFAULT_MIN_INSTALL_DAYS)
  const minAgeMs = minInstallDays * DAY_MS
  const hasExplicitUsageThreshold = options.minActions !== undefined || options.minActiveDays !== undefined
  const requiredActions = hasExplicitUsageThreshold ? Math.max(0, options.minActions ?? 0) : DEFAULT_MIN_ACTIONS
  const requiredActiveDays = Math.max(0, options.minActiveDays ?? 0)
  const edgeExtensionId = extractEdgeExtensionId(options.urls.edge)

  let thresholdsReachedInSession = false
  let actionsReachedInSession = requiredActions === 0
  let lastRecordedDayInSession: string | null = null
  let pendingRecord: Promise<void> = Promise.resolve()
  let detachStorageListener: (() => void) | null = null

  const listeners = new Set<ReviewPromptListener>()

  function resolveTarget(): { browser: ReviewStoreTarget; reviewUrl: string | null } {
    const browser = detectReviewBrowser(edgeExtensionId)
    return { browser, reviewUrl: normalizeUrl(options.urls[browser]) }
  }

  function hiddenMeta(): ReviewPromptMeta {
    const { browser, reviewUrl } = resolveTarget()
    return Object.freeze({
      visible: false,
      canSnooze: false,
      actions: 0,
      activeDays: 0,
      reviewUrl,
      browser,
    })
  }

  let snapshot: ReviewPromptMeta = hiddenMeta()

  function commit(next: ReviewPromptMeta): ReviewPromptMeta {
    const prev = snapshot
    if (sameMeta(next, prev)) return prev
    snapshot = Object.freeze(next)
    for (const listener of listeners) {
      listener(snapshot, prev)
    }
    return snapshot
  }

  function attachStorageListener(): void {
    if (detachStorageListener) return
    const onChanged = getStorageOnChanged()
    if (!onChanged) return

    const handleChange = (changes: Record<string, unknown>, areaName: string) => {
      if (areaName !== 'local' && areaName !== 'sync') return
      if (USAGE_KEY in changes || STATE_KEY in changes || LEGACY_USAGE_KEY in changes || LEGACY_STATE_KEY in changes) {
        void getMeta()
      }
    }

    onChanged.addListener(handleChange)
    detachStorageListener = () => {
      onChanged.removeListener(handleChange)
      detachStorageListener = null
    }
  }

  async function ensureInstalled(now = Date.now()): Promise<ReviewUsage | undefined> {
    const local = getStorageLocal()
    if (!local) return undefined
    try {
      const existing = await readUsageWithMigration(local)
      if (existing) return existing
      const initial: ReviewUsage = { installedAt: now, actions: 0, activeDays: [] }
      await writeUsage(local, initial)
      return initial
    } catch {
      return undefined
    }
  }

  function recordAction(now = Date.now()): Promise<void> {
    if (thresholdsReachedInSession) return Promise.resolve()
    const dayKey = requiredActiveDays > 0 ? toLocalDateKey(now) : null
    if (actionsReachedInSession && (dayKey === null || lastRecordedDayInSession === dayKey)) {
      return Promise.resolve()
    }
    const local = getStorageLocal()
    if (!local) return Promise.resolve()

    let mutated = false
    pendingRecord = pendingRecord
      .then(async () => {
        if (thresholdsReachedInSession) return
        if (actionsReachedInSession && (dayKey === null || lastRecordedDayInSession === dayKey)) return

        const existing = await readUsageWithMigration(local)
        const currentActions = existing?.actions ?? 0
        const currentDays = existing?.activeDays ?? []

        const needsAction = requiredActions > 0 && currentActions < requiredActions
        const needsDay =
          dayKey !== null &&
          requiredActiveDays > 0 &&
          currentDays.length < requiredActiveDays &&
          !currentDays.includes(dayKey)

        if (!needsAction && !needsDay) {
          if (currentActions >= requiredActions) actionsReachedInSession = true
          if (dayKey !== null && currentDays.includes(dayKey)) lastRecordedDayInSession = dayKey
          if (currentActions >= requiredActions && currentDays.length >= requiredActiveDays) {
            thresholdsReachedInSession = true
          }
          return
        }

        const nextActions = needsAction ? currentActions + 1 : currentActions
        const nextDays = needsDay && dayKey !== null ? [...currentDays, dayKey] : currentDays
        const next: ReviewUsage = {
          installedAt: existing?.installedAt ?? now,
          actions: nextActions,
          activeDays: nextDays,
        }
        await writeUsage(local, next)
        mutated = true

        if (nextActions >= requiredActions) actionsReachedInSession = true
        if (dayKey !== null && nextDays.includes(dayKey)) lastRecordedDayInSession = dayKey
        if (nextActions >= requiredActions && nextDays.length >= requiredActiveDays) {
          thresholdsReachedInSession = true
        }
      })
      .then(async () => {
        if (mutated && listeners.size > 0) {
          await evaluateMeta(now)
        }
      })
      .catch(() => {
        // Review tracking must never break host extension functionality.
      })
    return pendingRecord
  }

  async function evaluateMeta(now = Date.now()): Promise<ReviewPromptMeta> {
    const { browser, reviewUrl } = resolveTarget()
    const hidden: ReviewPromptMeta = {
      visible: false,
      canSnooze: false,
      actions: 0,
      activeDays: 0,
      reviewUrl,
      browser,
    }
    if (!reviewUrl) {
      return commit(hidden)
    }

    const local = getStorageLocal()
    const sync = getStorageSync()
    if (!local) {
      return commit(hidden)
    }

    try {
      const state = await readStateWithMigration(sync, local)
      if (state?.status === 'reviewed' || state?.status === 'dismissed') {
        return commit(hidden)
      }
      if (state?.status === 'snoozed' && typeof state.snoozedUntil === 'number' && now < state.snoozedUntil) {
        return commit(hidden)
      }

      const usage = await ensureInstalled(now)
      if (!usage) {
        return commit(hidden)
      }

      const eligible =
        now - usage.installedAt >= minAgeMs &&
        usage.actions >= requiredActions &&
        usage.activeDays.length >= requiredActiveDays
      const snoozeCount = state?.snoozeCount ?? 0

      return commit({
        visible: eligible,
        canSnooze: snoozeCount < MAX_SNOOZES,
        actions: usage.actions,
        activeDays: usage.activeDays.length,
        reviewUrl,
        browser,
      })
    } catch {
      return commit(hidden)
    }
  }

  async function getMeta(now = Date.now()): Promise<ReviewPromptMeta> {
    await pendingRecord
    return evaluateMeta(now)
  }

  async function persistState(state: ReviewPromptState): Promise<void> {
    commit(hiddenMeta())
    const local = getStorageLocal()
    const sync = getStorageSync()
    if (!local && !sync) return
    try {
      await writeStateToSyncOrLocal(sync, local, state)
    } catch {
      // Never throw into host UI.
    }
  }

  async function markReviewed(): Promise<void> {
    await persistState({ status: 'reviewed' })
  }

  async function dismiss(): Promise<void> {
    await persistState({ status: 'dismissed' })
  }

  async function snooze(now = Date.now()): Promise<void> {
    commit(hiddenMeta())
    const local = getStorageLocal()
    const sync = getStorageSync()
    if (!local && !sync) return
    try {
      const existing = await readStateWithMigration(sync, local)
      const nextCount = (existing?.snoozeCount ?? 0) + 1
      if (nextCount > MAX_SNOOZES) {
        await writeStateToSyncOrLocal(sync, local, { status: 'dismissed', snoozeCount: nextCount })
        return
      }
      await writeStateToSyncOrLocal(sync, local, {
        status: 'snoozed',
        snoozedUntil: now + SNOOZE_MS,
        snoozeCount: nextCount,
      })
    } catch {
      // Never throw into host UI.
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: ReviewPromptListener) {
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty) {
        attachStorageListener()
        void getMeta()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          detachStorageListener?.()
        }
      }
    },
    ensureInstalled,
    recordAction,
    getMeta,
    markReviewed,
    snooze,
    dismiss,
    getStoreReviewUrl: () => resolveTarget().reviewUrl,
    resetSessionCache() {
      thresholdsReachedInSession = false
      actionsReachedInSession = requiredActions === 0
      lastRecordedDayInSession = null
      snapshot = hiddenMeta()
    },
  }
}
