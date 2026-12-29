import { readJson, writeKey } from '@/lib/storage'

import { normalizeProfileKey } from './profile'

export const TABS_STORAGE_KEY = 'hermes.desktop.previewTabs.v2'

export type PreviewTabsByProfile<T> = Map<string, T[]>

export interface LoadedPreviewBuckets<T> {
  byProfile: PreviewTabsByProfile<T>
  legacy: T[] | null
}

/** Read every profile's preview-tab bucket from storage. A legacy single-array
 *  payload is returned separately so the first arriving scope adopts it. */
export function loadPreviewTabBuckets<T>(parseTabList: (value: unknown) => T[]): LoadedPreviewBuckets<T> {
  const stored = readJson<unknown>(TABS_STORAGE_KEY)

  if (Array.isArray(stored)) {
    return { byProfile: new Map(), legacy: parseTabList(stored) }
  }

  const byProfile: PreviewTabsByProfile<T> = new Map()

  if (stored && typeof stored === 'object') {
    for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
      byProfile.set(normalizeProfileKey(key), parseTabList(value))
    }
  }

  return { byProfile, legacy: null }
}

/** Merge only `touchedKeys` into what `localStorage` currently holds so a
 *  write in one profile/tab never erases tabs (incl. pinned workspace tabs)
 *  opened in another browser tab (#178649). */
export function persistMergedPreviewTabBuckets<T>(
  inMemory: PreviewTabsByProfile<T>,
  touchedKeys: readonly string[],
  parseTabList: (value: unknown) => T[],
  persistableTabs: (tabs: T[]) => T[]
): void {
  const latest = loadPreviewTabBuckets(parseTabList).byProfile

  for (const rawKey of touchedKeys) {
    const key = normalizeProfileKey(rawKey)
    const next = inMemory.get(key)

    if (next) {
      latest.set(key, next)
    } else {
      latest.delete(key)
    }
  }

  // Keep untouched buckets in memory in sync with storage.
  for (const [key, tabs] of latest) {
    if (!touchedKeys.includes(key)) {
      inMemory.set(key, tabs)
    }
  }

  for (const key of [...inMemory.keys()]) {
    if (!latest.has(key) && !touchedKeys.includes(key)) {
      inMemory.delete(key)
    }
  }

  // Built with defineProperty semantics: a profile key like `__proto__` stays an own key.
  const buckets = Object.fromEntries(
    [...latest]
      .map(([key, tabs]) => [key, persistableTabs(tabs)] as const)
      .filter(([, tabs]) => tabs.length > 0)
  )

  // `dataUrl` holds inline bytes that cannot be restored; drop the key wherever
  // it survives the filter above (an image tab). An empty map removes the key
  // rather than storing `{}`, matching the tiles store.
  writeKey(
    TABS_STORAGE_KEY,
    Object.keys(buckets).length === 0
      ? null
      : JSON.stringify(buckets, (key, value) => (key === 'dataUrl' ? undefined : value))
  )
}

/** Refresh `inMemory` profile buckets from `localStorage` on a cross-tab `storage` event. */
export function refreshPreviewTabBucketsFromStorage<T>(
  inMemory: PreviewTabsByProfile<T>,
  parseTabList: (value: unknown) => T[]
): void {
  const latest = loadPreviewTabBuckets(parseTabList).byProfile

  for (const key of [...inMemory.keys()]) {
    if (!latest.has(key)) {
      inMemory.delete(key)
    }
  }

  for (const [key, tabs] of latest) {
    inMemory.set(key, tabs)
  }
}
