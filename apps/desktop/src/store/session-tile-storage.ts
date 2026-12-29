import { backendScopeKey } from '@hermes/shared'

import { readJson, writeJson } from '@/lib/storage'

import { normalizeProfileKey } from './profile'
import type { SessionTile } from './session-states'
import { mergeSessionTile, parseTileList, type StoredTile, tilesShareOwner, toStoredTile } from './session-tile-identity'

export const TILES_KEY = 'hermes.desktop.sessionTiles.v2'
const LEGACY_TILES_KEY = 'hermes.desktop.sessionTiles.v1'
export const BOTS_TILE_BUCKET = '__bots_workspace__'

function parseTileBuckets(parsed: unknown): Record<string, StoredTile[]> {
  const byProfile: Record<string, StoredTile[]> = Object.create(null)

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [profile, list] of Object.entries(parsed as Record<string, unknown>)) {
      const tiles = parseTileList(list)
      // Existing profile-only buckets belong to the local connection. New
      // remote buckets carry the same backend scope key as the socket pool;
      // never collapse them back into a same-named local profile on reload.
      const separator = profile.lastIndexOf('::')
      const isScopedBucket = profile.startsWith('conn:') && separator > 'conn:'.length

      const key =
        profile === BOTS_TILE_BUCKET
          ? BOTS_TILE_BUCKET
          : isScopedBucket
            ? backendScopeKey(
                profile.slice('conn:'.length, separator),
                normalizeProfileKey(profile.slice(separator + 2))
              )
            : normalizeProfileKey(profile)

      if (tiles.length > 0) {
        const sessionTiles = tiles.filter(tile => tile.workspaceMode !== 'bots')
        const botTiles = tiles.filter(tile => tile.workspaceMode === 'bots')

        for (const tile of sessionTiles) {
          // Old profile-only buckets can contain remote tiles whose owner was
          // already recorded. Preserve those tabs on upgrade; unknown owners
          // stay local rather than being guessed onto another backend.
          const scope = isScopedBucket ? key : backendScopeKey(tile.ownerRoute?.connectionId, key)
          byProfile[scope] = [...(byProfile[scope] ?? []), tile]
        }

        if (botTiles.length > 0) {
          byProfile[BOTS_TILE_BUCKET] = [...(byProfile[BOTS_TILE_BUCKET] ?? []), ...botTiles]
        }
      }
    }
  }

  return byProfile
}

function dedupeBotsBucket(byProfile: Record<string, StoredTile[]>): void {
  if (byProfile[BOTS_TILE_BUCKET]?.length) {
    byProfile[BOTS_TILE_BUCKET] = [
      ...new Map(byProfile[BOTS_TILE_BUCKET].map(tile => [tile.storedSessionId, tile])).values()
    ]
  }
}

export function loadTilesByProfile(migrateLegacy = true): Record<string, StoredTile[]> {
  const byProfile = parseTileBuckets(readJson<unknown>(TILES_KEY))

  if (migrateLegacy) {
    // Migrate a v1 flat list into the default profile, then retire the key.
    const legacy = parseTileList(readJson<unknown>(LEGACY_TILES_KEY))

    if (legacy.length > 0) {
      const key = normalizeProfileKey('default')
      const sessionTiles = legacy.filter(tile => tile.workspaceMode !== 'bots')
      const botTiles = legacy.filter(tile => tile.workspaceMode === 'bots')

      byProfile[key] = [...(byProfile[key] ?? []), ...sessionTiles]
      byProfile[BOTS_TILE_BUCKET] = [...(byProfile[BOTS_TILE_BUCKET] ?? []), ...botTiles]
    }

    dedupeBotsBucket(byProfile)
    writeJson(LEGACY_TILES_KEY, null)
  } else {
    dedupeBotsBucket(byProfile)
  }

  return byProfile
}

/** True when `a` and `b` serialize to the exact same persisted `StoredTile`.
 *  Ephemeral fields (`runtimeId`, `error`) are ignored so resuming a tile or
 *  clearing a transient error never rewrites `sessionTiles.v2` (#178649). */
export function sameStoredTile(a: SessionTile, b: SessionTile): boolean {
  const left = toStoredTile(a)
  const right = toStoredTile(b)

  return (
    left.storedSessionId === right.storedSessionId &&
    left.anchor === right.anchor &&
    left.before === right.before &&
    left.dir === right.dir &&
    left.ownerProfile === right.ownerProfile &&
    left.workspaceMode === right.workspaceMode &&
    left.workspaceOwnerKey === right.workspaceOwnerKey &&
    left.workspaceTabTitle === right.workspaceTabTitle &&
    left.ownerRoute?.connectionId === right.ownerRoute?.connectionId &&
    left.ownerRoute?.mode === right.ownerRoute?.mode &&
    left.ownerRoute?.profile === right.ownerRoute?.profile &&
    left.ownerRoute?.targetProfile === right.ownerRoute?.targetProfile
  )
}

/** Persist only the bucket keys this window intentionally updated, merged over
 *  what `localStorage` currently holds so sibling tabs/windows on other
 *  profiles never lose their buckets (#178649). */
export function persistMergedTileBuckets(
  inMemory: Record<string, StoredTile[]>,
  touchedBuckets: readonly string[]
): void {
  const latest = loadTilesByProfile(false)

  for (const bucket of touchedBuckets) {
    const next = inMemory[bucket]

    if (next && next.length > 0) {
      latest[bucket] = next
    } else {
      delete latest[bucket]
    }
  }

  // Keep in-memory map aligned with untouched buckets discovered in storage.
  for (const key of Object.keys(inMemory)) {
    if (!(key in latest)) {
      delete inMemory[key]
    }
  }

  for (const [key, tiles] of Object.entries(latest)) {
    inMemory[key] = tiles
  }

  writeJson(TILES_KEY, Object.keys(latest).length === 0 ? null : latest)
}

/** Apply a partial patch to one tile, flagging whether any persisted field changed. */
export function patchTileList(
  current: readonly SessionTile[],
  storedSessionId: string,
  patch: Partial<SessionTile>
): { next: SessionTile[]; persistedChanged: boolean } | null {
  let matched = false
  let persistedChanged = false

  const next = current.map(tile => {
    if (tile.storedSessionId !== storedSessionId) {
      return tile
    }

    matched = true
    const updated = { ...tile, ...patch }

    if (!sameStoredTile(tile, updated)) {
      persistedChanged = true
    }

    return updated
  })

  return matched ? { next, persistedChanged } : null
}

/** Update a tile list after auto-compression rotates a session's stored id. */
export function rekeyStoredTileList(
  tiles: readonly SessionTile[],
  previousStoredSessionId: string,
  nextStoredSessionId: string,
  mainOwnsRotation: (stale: SessionTile) => boolean
): SessionTile[] | null {
  const stale = tiles.find(tile => tile.storedSessionId === previousStoredSessionId)

  if (!stale) {
    return null
  }

  if (mainOwnsRotation(stale)) {
    return tiles.filter(tile => tile !== stale)
  }

  const nextTile = tiles.find(tile => tile.storedSessionId === nextStoredSessionId && tilesShareOwner(stale, tile))

  if (nextTile) {
    return tiles
      .map(tile => (tile === nextTile ? mergeSessionTile(stale, tile, nextStoredSessionId) : tile))
      .filter(tile => tile !== stale)
  }

  return tiles.map(tile => (tile === stale ? { ...tile, storedSessionId: nextStoredSessionId } : tile))
}

/** Refresh `inMemory` buckets from `localStorage` after a sibling tab wrote `TILES_KEY`. */
export function refreshTileBucketsFromStorage(inMemory: Record<string, StoredTile[]>): void {
  const latest = loadTilesByProfile(false)

  for (const key of Object.keys(inMemory)) {
    if (!(key in latest)) {
      delete inMemory[key]
    }
  }

  for (const [key, tiles] of Object.entries(latest)) {
    inMemory[key] = tiles
  }
}
