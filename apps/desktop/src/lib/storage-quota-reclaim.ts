/**
 * Quota recovery for durable localStorage writes (`layoutTree.v2`,
 * `sessionTiles.v2`, `pinnedSessions`, `previewTabs.v2`, `botChatScope*`).
 *
 * Paint/tail/index caches share the browser's ~5 MiB origin quota with user
 * layout and tab state. When those caches fill the origin, a durable write
 * threw `QuotaExceededError` and `rawWrite` returned `false` silently — so
 * refreshing the web view loaded the older layout that last fit (#178649).
 *
 * Only strictly disposable, rebuildable cache families are ever evicted here,
 * in tiered order (stopping as soon as the write lands). Writing a cache key
 * itself never evicts another cache family.
 */

const DISPOSABLE_CACHE_TIERS: readonly (readonly string[])[] = [
  ['hermes.transcript-tail.v2:', 'hermes.transcript-tail.v2-index'],
  ['hermes.desktop.sidebar.snapshot.v1.'],
  ['hermes:item-index:v1:', 'hermes:item-index:owners']
]

function matchesPrefix(key: string, prefixes: readonly string[]): boolean {
  return prefixes.some(prefix => key === prefix || key.startsWith(prefix))
}

export function isDisposableCacheKey(key: string): boolean {
  return DISPOSABLE_CACHE_TIERS.some(prefixes => matchesPrefix(key, prefixes))
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }

  const candidate = error as { code?: unknown; name?: unknown }
  const name = typeof candidate.name === 'string' ? candidate.name : ''
  const code = typeof candidate.code === 'number' ? candidate.code : -1

  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014
  )
}

function evictTier(storage: Storage, prefixes: readonly string[]): boolean {
  const keys: string[] = []

  try {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)

      if (key && matchesPrefix(key, prefixes)) {
        keys.push(key)
      }
    }
  } catch {
    return false
  }

  for (const key of keys) {
    try {
      storage.removeItem(key)
    } catch {
      // Best-effort eviction.
    }
  }

  return keys.length > 0
}

/** Attempt to free strictly disposable cache tiers and retry `storage.setItem`. */
export function retrySetItemAfterReclaim(storage: Storage, key: string, value: string, error: unknown): boolean {
  if (!isQuotaExceededError(error) || isDisposableCacheKey(key)) {
    return false
  }

  for (const tier of DISPOSABLE_CACHE_TIERS) {
    if (!evictTier(storage, tier)) {
      continue
    }

    try {
      storage.setItem(key, value)

      return true
    } catch (retryError) {
      if (!isQuotaExceededError(retryError)) {
        return false
      }
    }
  }

  return false
}
