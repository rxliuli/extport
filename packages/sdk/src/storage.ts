import { del, get, set } from 'idb-keyval'

export interface StorageAdapter {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  del(key: string): Promise<void>
}

/** The default idb-keyval store (keyval-store/keyval), matching where existing extensions already store it. */
export const idbStorage: StorageAdapter = { get, set, del }

export interface StorageLocalApi {
  get(keys: string[]): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove?(keys: string[]): Promise<void>
}

export function getStorageLocal(options?: { requireRemove?: boolean }): StorageLocalApi | undefined {
  const g = globalThis as unknown as Record<string, { storage?: { local?: StorageLocalApi } } | undefined>
  const local = g['browser']?.storage?.local ?? g['chrome']?.storage?.local
  if (
    local &&
    typeof local.get === 'function' &&
    typeof local.set === 'function' &&
    (!options?.requireRemove || typeof local.remove === 'function')
  ) {
    return local
  }
  return undefined
}

export function getStorageSync(options?: { requireRemove?: boolean }): StorageLocalApi | undefined {
  const g = globalThis as unknown as Record<string, { storage?: { sync?: StorageLocalApi } } | undefined>
  const sync = g['browser']?.storage?.sync ?? g['chrome']?.storage?.sync
  if (
    sync &&
    typeof sync.get === 'function' &&
    typeof sync.set === 'function' &&
    (!options?.requireRemove || typeof sync.remove === 'function')
  ) {
    return sync
  }
  return undefined
}

export type StorageChangedListener = (changes: Record<string, unknown>, areaName: string) => void

export interface StorageOnChangedApi {
  addListener(listener: StorageChangedListener): void
  removeListener(listener: StorageChangedListener): void
}

export function getStorageOnChanged(): StorageOnChangedApi | undefined {
  const g = globalThis as unknown as Record<string, { storage?: { onChanged?: StorageOnChangedApi } } | undefined>
  const onChanged = g['browser']?.storage?.onChanged ?? g['chrome']?.storage?.onChanged
  if (onChanged && typeof onChanged.addListener === 'function' && typeof onChanged.removeListener === 'function') {
    return onChanged
  }
  return undefined
}

export function browserStorageAdapter(local: StorageLocalApi): StorageAdapter {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      const result = await local.get([key])
      return result[key] as T | undefined
    },
    async set(key: string, value: unknown): Promise<void> {
      await local.set({ [key]: value })
    },
    async del(key: string): Promise<void> {
      await local.remove?.([key])
    },
  }
}

/**
 * Wraps `browser.storage.local` with transparent lazy migration from a legacy
 * store (default `idb-keyval`). On first read miss, falls back to `legacy`,
 * copies the value into `primary`, and deletes the legacy entry only after
 * `primary.set` succeeds. `set` and `del` always clean up `legacy` as well so
 * revoked or overwritten records can never resurrect.
 */
export function createMigratingStorage(
  primary: StorageAdapter,
  legacy: StorageAdapter,
  legacyKey: (key: string) => string = (key) => key,
): StorageAdapter {
  const epochs = new Map<string, number>()
  const inflight = new Map<string, Promise<unknown>>()

  const bumpEpoch = (key: string) => {
    const next = (epochs.get(key) ?? 0) + 1
    epochs.set(key, next)
    return next
  }

  return {
    async get<T>(key: string): Promise<T | undefined> {
      const value = await primary.get<T>(key)
      if (value !== undefined) return value

      const existing = inflight.get(key)
      if (existing) return existing as Promise<T | undefined>

      const startEpoch = epochs.get(key) ?? 0
      const oldKey = legacyKey(key)
      const task = (async () => {
        let legacyValue: T | undefined
        try {
          legacyValue = await legacy.get<T>(oldKey)
        } catch {
          return undefined
        }
        if (legacyValue === undefined) return undefined
        if ((epochs.get(key) ?? 0) !== startEpoch) {
          return primary.get<T>(key)
        }
        await primary.set(key, legacyValue)
        await legacy.del(oldKey).catch(() => {})
        return legacyValue
      })().finally(() => {
        if (inflight.get(key) === task) inflight.delete(key)
      })

      inflight.set(key, task)
      return task as Promise<T | undefined>
    },

    async set(key: string, value: unknown): Promise<void> {
      bumpEpoch(key)
      await primary.set(key, value)
      await legacy.del(legacyKey(key)).catch(() => {})
    },

    async del(key: string): Promise<void> {
      bumpEpoch(key)
      await primary.del(key)
      await legacy.del(legacyKey(key)).catch(() => {})
    },
  }
}
