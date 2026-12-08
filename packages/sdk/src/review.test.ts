import { afterEach, describe, expect, it, vi } from 'vitest'
import { createReviewPrompt, detectReviewBrowser, toLocalDateKey, type StoreReviewUrls } from './review'
import type { StorageChangedListener } from './storage'

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.UTC(2026, 10, 1, 12, 0, 0)
const EDGE_ID = 'goellcedmbnelaoihnjabagfdajllejl'

const ALL_URLS: StoreReviewUrls = {
  chrome: 'https://chromewebstore.google.com/detail/namibphobdcighbjjojlhcflpnhobjeo/reviews',
  edge: `https://microsoftedge.microsoft.com/addons/detail/${EDGE_ID}`,
  firefox: 'https://addons.mozilla.org/en-US/firefox/addon/demo/reviews/',
  safari: 'https://apps.apple.com/app/id1234567890?action=write-review',
}

interface StubBrowserEnv {
  local: Map<string, unknown>
  sync: Map<string, unknown>
  localSetCalls: number
  syncSetCalls: number
  emitStorageChange: (areaName: 'local' | 'sync', keys: string[]) => void
  storageListenerCount: () => number
}

function stubBrowser(options?: {
  runtimeUrl?: string
  runtimeId?: string
  userAgent?: string
  syncThrows?: boolean
  withSync?: boolean
}): StubBrowserEnv {
  const local = new Map<string, unknown>()
  const sync = new Map<string, unknown>()
  const changeListeners = new Set<StorageChangedListener>()

  const env: StubBrowserEnv = {
    local,
    sync,
    localSetCalls: 0,
    syncSetCalls: 0,
    emitStorageChange(areaName, keys) {
      const changes = Object.fromEntries(
        keys.map((k) => [k, { newValue: (areaName === 'sync' ? sync : local).get(k) }]),
      )
      for (const listener of changeListeners) {
        listener(changes, areaName)
      }
    },
    storageListenerCount: () => changeListeners.size,
  }

  const localApi = {
    get: vi.fn(async (keys: string[]) =>
      Object.fromEntries(keys.filter((k) => local.has(k)).map((k) => [k, local.get(k)])),
    ),
    set: vi.fn(async (items: Record<string, unknown>) => {
      env.localSetCalls++
      for (const [k, v] of Object.entries(items)) local.set(k, v)
    }),
    remove: vi.fn(async (keys: string[]) => {
      for (const k of keys) local.delete(k)
    }),
  }

  const syncApi =
    options?.withSync === false
      ? undefined
      : {
          get: vi.fn(async (keys: string[]) => {
            if (options?.syncThrows) throw new Error('sync unavailable')
            return Object.fromEntries(keys.filter((k) => sync.has(k)).map((k) => [k, sync.get(k)]))
          }),
          set: vi.fn(async (items: Record<string, unknown>) => {
            if (options?.syncThrows) throw new Error('sync unavailable')
            env.syncSetCalls++
            for (const [k, v] of Object.entries(items)) sync.set(k, v)
          }),
          remove: vi.fn(async (keys: string[]) => {
            if (options?.syncThrows) throw new Error('sync unavailable')
            for (const k of keys) sync.delete(k)
          }),
        }

  vi.stubGlobal('browser', {
    runtime: {
      id: options?.runtimeId ?? 'namibphobdcighbjjojlhcflpnhobjeo',
      getURL: () => options?.runtimeUrl ?? 'chrome-extension://namibphobdcighbjjojlhcflpnhobjeo/',
    },
    storage: {
      local: localApi,
      ...(syncApi ? { sync: syncApi } : {}),
      onChanged: {
        addListener: (fn: StorageChangedListener) => changeListeners.add(fn),
        removeListener: (fn: StorageChangedListener) => changeListeners.delete(fn),
      },
    },
  })

  if (options?.userAgent !== undefined) {
    vi.stubGlobal('navigator', { userAgent: options.userAgent })
  } else {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 Chrome/140.0 Safari/537.36' })
  }

  return env
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('detectReviewBrowser', () => {
  it('detects Chrome, Edge, Firefox, and Safari from runtime protocol, Edge ID, and UA', () => {
    stubBrowser({ runtimeUrl: 'moz-extension://uuid-123/' })
    expect(detectReviewBrowser()).toBe('firefox')

    stubBrowser({ runtimeUrl: 'safari-web-extension://uuid-456/' })
    expect(detectReviewBrowser()).toBe('safari')

    stubBrowser({ runtimeUrl: `chrome-extension://${EDGE_ID}/`, runtimeId: EDGE_ID })
    expect(detectReviewBrowser(EDGE_ID)).toBe('edge')

    stubBrowser({
      runtimeUrl: 'chrome-extension://other-id/',
      userAgent: 'Mozilla/5.0 Chrome/140.0 Safari/537.36 Edg/140.0',
    })
    expect(detectReviewBrowser()).toBe('edge')

    stubBrowser({ runtimeUrl: 'chrome-extension://other-id/' })
    expect(detectReviewBrowser()).toBe('chrome')
  })

  it('auto-extracts the Edge ID from urls.edge when resolving the review URL', () => {
    stubBrowser({ runtimeUrl: `chrome-extension://${EDGE_ID}/`, runtimeId: EDGE_ID })
    const review = createReviewPrompt({ urls: ALL_URLS })
    expect(review.getStoreReviewUrl()).toBe(ALL_URLS.edge)
  })
})

describe('createReviewPrompt — orthogonal thresholds (minInstallDays, minActions, minActiveDays)', () => {
  it('defaults to 7 install days and 15 actions using extport-review-usage', async () => {
    const env = stubBrowser()
    const review = createReviewPrompt({ urls: ALL_URLS })

    await review.ensureInstalled(T0)
    for (let i = 0; i < 14; i++) {
      await review.recordAction(T0 + i * 1000)
    }

    expect((await review.getMeta(T0 + 7 * DAY)).visible).toBe(false)
    await review.recordAction(T0 + 6 * DAY)
    expect((await review.getMeta(T0 + 6 * DAY)).visible).toBe(false)

    const meta = await review.getMeta(T0 + 7 * DAY)
    expect(meta).toEqual({
      visible: true,
      canSnooze: true,
      actions: 15,
      activeDays: 0,
      reviewUrl: ALL_URLS.chrome,
      browser: 'chrome',
    })
    expect(env.local.get('extport-review-usage')).toEqual({ installedAt: T0, actions: 15, activeDays: [] })
  })

  it('supports custom minActions (e.g. exporters: 7 install days + 3 tasks)', async () => {
    stubBrowser({ runtimeUrl: 'moz-extension://uuid/' })
    const review = createReviewPrompt({ urls: ALL_URLS, minActions: 3 })

    await review.ensureInstalled(T0)
    await review.recordAction(T0 + DAY)
    await review.recordAction(T0 + 2 * DAY)
    expect((await review.getMeta(T0 + 7 * DAY)).visible).toBe(false)

    await review.recordAction(T0 + 6 * DAY)
    expect((await review.getMeta(T0 + 6 * DAY)).visible).toBe(false)

    const meta = await review.getMeta(T0 + 7 * DAY)
    expect(meta).toEqual({
      visible: true,
      canSnooze: true,
      actions: 3,
      activeDays: 0,
      reviewUrl: ALL_URLS.firefox,
      browser: 'firefox',
    })
  })

  it('supports minActiveDays alone (deduplicating same-day calls without requiring 15 actions)', async () => {
    const env = stubBrowser()
    const review = createReviewPrompt({ urls: ALL_URLS, minActiveDays: 5 })

    await review.recordAction(T0)
    await review.recordAction(T0 + 60_000)
    await review.recordAction(T0 + DAY)
    await review.recordAction(T0 + 2 * DAY)
    await review.recordAction(T0 + 3 * DAY)

    expect((await review.getMeta(T0 + 7 * DAY)).visible).toBe(false)

    await review.recordAction(T0 + 4 * DAY)
    const meta = await review.getMeta(T0 + 7 * DAY)
    expect(meta.visible).toBe(true)
    expect(meta.activeDays).toBe(5)

    const stored = env.local.get('extport-review-usage') as {
      installedAt: number
      actions: number
      activeDays: string[]
    }
    expect(stored.activeDays).toHaveLength(5)
    expect(stored.activeDays[0]).toBe(toLocalDateKey(T0))
  })

  it('combines all three thresholds orthogonally (AND) when specified together', async () => {
    stubBrowser()
    const review = createReviewPrompt({
      urls: ALL_URLS,
      minInstallDays: 3,
      minActions: 4,
      minActiveDays: 2,
    })

    // 4 actions on day 1 satisfies minActions, not minActiveDays
    await review.recordAction(T0)
    await review.recordAction(T0 + 1000)
    await review.recordAction(T0 + 2000)
    await review.recordAction(T0 + 3000)
    expect((await review.getMeta(T0 + 3 * DAY)).visible).toBe(false)

    // Action on day 2 satisfies minActiveDays = 2, still before day 3
    await review.recordAction(T0 + DAY)
    expect((await review.getMeta(T0 + 2 * DAY)).visible).toBe(false)

    // Day 3: all three satisfied
    const meta = await review.getMeta(T0 + 3 * DAY)
    expect(meta.visible).toBe(true)
    expect(meta.actions).toBe(4)
    expect(meta.activeDays).toBe(2)
  })

  it('serializes concurrent recordAction calls and short-circuits once thresholds are met', async () => {
    const env = stubBrowser()
    const review = createReviewPrompt({ urls: ALL_URLS, minActions: 3 })

    await Promise.all([
      review.recordAction(T0),
      review.recordAction(T0 + 1),
      review.recordAction(T0 + 2),
      review.recordAction(T0 + 3),
      review.recordAction(T0 + 4),
    ])

    expect((await review.getMeta(T0 + 7 * DAY)).actions).toBe(3)
    const writesBefore = env.localSetCalls
    await review.recordAction(T0 + 5)
    expect(env.localSetCalls).toBe(writesBefore)
  })
})

describe('createReviewPrompt — reactive subscribe, getSnapshot, and storage.onChanged', () => {
  it('updates subscribers immediately when action #3 completes in-context and cleans up storage listener on unsubscribe', async () => {
    const env = stubBrowser()
    const review = createReviewPrompt({ urls: ALL_URLS, minActions: 3 })
    await review.ensureInstalled(T0)
    await review.recordAction(T0 + DAY)
    await review.recordAction(T0 + 2 * DAY)

    const seen: boolean[] = []
    const unsub = review.subscribe((meta) => seen.push(meta.visible))
    expect(env.storageListenerCount()).toBe(1)

    await review.getMeta(T0 + 7 * DAY)
    expect(review.getSnapshot().visible).toBe(false)

    // Action #3 completes while page is still open -> immediately becomes visible
    await review.recordAction(T0 + 7 * DAY)
    expect(review.getSnapshot().visible).toBe(true)
    expect(seen).toContain(true)

    // Dismissing hides synchronously
    const dismissPromise = review.dismiss()
    expect(review.getSnapshot().visible).toBe(false)
    await dismissPromise

    unsub()
    expect(env.storageListenerCount()).toBe(0)
  })

  it('reacts to cross-context writes via browser.storage.onChanged (e.g. background -> dashboard)', async () => {
    const env = stubBrowser()
    const review = createReviewPrompt({ urls: ALL_URLS, minActions: 3 })
    const now = Date.now()
    env.local.set('extport-review-usage', { installedAt: now - 8 * DAY, actions: 2, activeDays: [] })

    const listener = vi.fn()
    const unsub = review.subscribe(listener)
    await review.getMeta(now)
    expect(review.getSnapshot().visible).toBe(false)

    // Simulate background worker writing the 3rd completed task
    env.local.set('extport-review-usage', { installedAt: now - 8 * DAY, actions: 3, activeDays: [] })
    env.emitStorageChange('local', ['extport-review-usage'])

    await vi.waitFor(() => {
      expect(review.getSnapshot().visible).toBe(true)
    })
    expect(listener).toHaveBeenCalled()

    // Simulate another tab dismissing via sync storage
    env.sync.set('extport-review-state', { status: 'dismissed' })
    env.emitStorageChange('sync', ['extport-review-state'])

    await vi.waitFor(() => {
      expect(review.getSnapshot().visible).toBe(false)
    })

    unsub()
  })
})

describe('createReviewPrompt — legacy migration & state lifecycle', () => {
  it('lazily migrates legacy review-usage (redirectCount / translationCount / activeDays) and review-state into extport-* keys', async () => {
    // 1. Legacy redirectCount + active snoozed state
    const env1 = stubBrowser()
    env1.local.set('review-usage', { installedAt: T0, redirectCount: 15 })
    env1.sync.set('review-state', { status: 'snoozed', snoozedUntil: T0 + 10 * DAY, snoozeCount: 1 })

    const r1 = createReviewPrompt({ urls: ALL_URLS })
    expect((await r1.getMeta(T0 + 8 * DAY)).visible).toBe(false)
    expect(env1.sync.get('extport-review-state')).toEqual({
      status: 'snoozed',
      snoozedUntil: T0 + 10 * DAY,
      snoozeCount: 1,
    })
    expect(env1.sync.has('review-state')).toBe(false)

    const afterSnooze = await r1.getMeta(T0 + 10 * DAY)
    expect(afterSnooze.visible).toBe(true)
    expect(afterSnooze.canSnooze).toBe(false)
    expect(afterSnooze.actions).toBe(15)
    expect(env1.local.get('extport-review-usage')).toEqual({ installedAt: T0, actions: 15, activeDays: [] })
    expect(env1.local.has('review-usage')).toBe(false)

    // 2. Legacy translationCount
    const env2 = stubBrowser()
    env2.local.set('review-usage', { installedAt: T0, translationCount: 15 })
    const r2 = createReviewPrompt({ urls: ALL_URLS })
    expect((await r2.getMeta(T0 + 7 * DAY)).visible).toBe(true)
    expect(env2.local.get('extport-review-usage')).toEqual({ installedAt: T0, actions: 15, activeDays: [] })

    // 3. Legacy activeDays (clean-twitter)
    const env3 = stubBrowser()
    env3.local.set('review-usage', {
      installedAt: T0,
      activeDays: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'],
    })
    const r3 = createReviewPrompt({ urls: ALL_URLS, minActiveDays: 5 })
    expect((await r3.getMeta(T0 + 7 * DAY)).visible).toBe(true)
    expect(env3.local.has('review-usage')).toBe(false)
    expect(env3.local.get('extport-review-usage')).toEqual({
      installedAt: T0,
      actions: 0,
      activeDays: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05'],
    })

    // 4. Interrupted migration (both canonical and legacy keys coexist) cleans up legacy keys
    const env4 = stubBrowser()
    env4.local.set('extport-review-usage', { installedAt: T0, actions: 15, activeDays: [] })
    env4.local.set('review-usage', { installedAt: T0, translationCount: 15 })
    env4.sync.set('extport-review-state', { status: 'dismissed' })
    env4.sync.set('review-state', { status: 'dismissed' })
    const r4 = createReviewPrompt({ urls: ALL_URLS })
    expect((await r4.getMeta(T0 + 7 * DAY)).visible).toBe(false)
    expect(env4.sync.has('review-state')).toBe(false)
    // Clearing state lets usage path run and clean up orphaned legacy review-usage
    env4.sync.delete('extport-review-state')
    expect((await r4.getMeta(T0 + 7 * DAY)).visible).toBe(true)
    expect(env4.local.has('review-usage')).toBe(false)
  })

  it('handles snooze cooldown, max snoozes -> dismissed, markReviewed, and sync->local fallback', async () => {
    const env = stubBrowser({ syncThrows: true })
    const review = createReviewPrompt({ urls: ALL_URLS, minActions: 3 })
    env.local.set('extport-review-usage', { installedAt: T0, actions: 3, activeDays: [] })

    expect((await review.getMeta(T0 + 7 * DAY)).visible).toBe(true)

    // Snooze writes to local fallback because sync throws
    await review.snooze(T0 + 7 * DAY)
    expect(env.local.get('extport-review-state')).toEqual({
      status: 'snoozed',
      snoozedUntil: T0 + 21 * DAY,
      snoozeCount: 1,
    })
    expect((await review.getMeta(T0 + 20 * DAY)).visible).toBe(false)

    // Second snooze transitions permanently to dismissed
    const reappeared = await review.getMeta(T0 + 21 * DAY)
    expect(reappeared.visible).toBe(true)
    expect(reappeared.canSnooze).toBe(false)

    await review.snooze(T0 + 21 * DAY)
    expect(env.local.get('extport-review-state')).toEqual({ status: 'dismissed', snoozeCount: 2 })
    expect((await review.getMeta(T0 + 100 * DAY)).visible).toBe(false)

    // Reset state & test markReviewed
    env.local.delete('extport-review-state')
    await review.markReviewed()
    expect(env.local.get('extport-review-state')).toEqual({ status: 'reviewed' })
    expect((await review.getMeta(T0 + 100 * DAY)).visible).toBe(false)
  })

  it('hides silently when current browser has no configured review URL or storage is unavailable', async () => {
    stubBrowser({ runtimeUrl: 'safari-web-extension://uuid/' })
    const noSafari = createReviewPrompt({
      urls: { chrome: ALL_URLS.chrome, edge: ALL_URLS.edge, firefox: ALL_URLS.firefox },
      minActions: 3,
    })
    expect(noSafari.getStoreReviewUrl()).toBeNull()
    expect(await noSafari.getMeta(T0 + 10 * DAY)).toEqual({
      visible: false,
      canSnooze: false,
      actions: 0,
      activeDays: 0,
      reviewUrl: null,
      browser: 'safari',
    })

    vi.stubGlobal('browser', undefined)
    vi.stubGlobal('chrome', undefined)
    const noStorage = createReviewPrompt({ urls: ALL_URLS, minActions: 3 })
    await expect(noStorage.ensureInstalled(T0)).resolves.toBeUndefined()
    await expect(noStorage.recordAction(T0)).resolves.toBeUndefined()
    await expect(noStorage.markReviewed()).resolves.toBeUndefined()
    await expect(noStorage.snooze(T0)).resolves.toBeUndefined()
    await expect(noStorage.dismiss()).resolves.toBeUndefined()
    await expect(noStorage.getMeta(T0)).resolves.toMatchObject({ visible: false, actions: 0, activeDays: 0 })
  })
})
