import { readJson, writeJson } from '@/lib/storage'

import type { SessionOwnerRoute } from './session-request-router'
import type { SessionTile, SessionTileWorkspaceScope } from './session-states'

/** Persisted Bot Mode scope per stored session id. Presentation and routing
 *  metadata only (never canonical Bot Chat identity, which the gateway always
 *  resolves by exact title). Keeps main-tab Bot Chats captioned and identified
 *  across reloads, tile-to-main promotions, and compression rekeys (#178649). */
export const BOT_CHAT_SCOPE_STORAGE_KEY = 'hermes.desktop.botChatScopeByStoredSession.v2'

/** Superseded: bare stored ids without owner or tab title. */
const LEGACY_BOT_CHAT_SESSIONS_KEY = 'hermes.desktop.botChatSessions.v1'

type StoredBotChatScope = Pick<SessionTileWorkspaceScope, 'ownerRoute' | 'workspaceOwnerKey' | 'workspaceTabTitle'>

export interface BotChatScopeState {
  ids: ReadonlySet<string>
  scopes: Readonly<Record<string, SessionTileWorkspaceScope>>
}

function parseOwnerRoute(raw: unknown): SessionOwnerRoute | undefined {
  const route = raw as Partial<SessionOwnerRoute> | null | undefined

  return route && typeof route.connectionId === 'string' && typeof route.profile === 'string'
    ? {
        connectionId: route.connectionId,
        ...(route.mode === 'local' || route.mode === 'remote' ? { mode: route.mode } : {}),
        profile: route.profile,
        ...(typeof route.targetProfile === 'string' ? { targetProfile: route.targetProfile } : {})
      }
    : undefined
}

function parseScope(raw: unknown): SessionTileWorkspaceScope | undefined {
  const stored = raw as null | StoredBotChatScope | undefined

  if (!stored || typeof stored.workspaceOwnerKey !== 'string' || !stored.workspaceOwnerKey) {
    return undefined
  }

  const ownerRoute = parseOwnerRoute(stored.ownerRoute)

  return {
    workspaceMode: 'bots',
    workspaceOwnerKey: stored.workspaceOwnerKey,
    ...(typeof stored.workspaceTabTitle === 'string' ? { workspaceTabTitle: stored.workspaceTabTitle } : {}),
    ...(ownerRoute ? { ownerRoute } : {})
  }
}

export function isCanonicalBotScope(
  scope: { workspaceMode?: SessionTileWorkspaceScope['workspaceMode']; workspaceTabTitle?: string } | undefined
): boolean {
  return scope?.workspaceMode === 'bots' && scope.workspaceTabTitle === 'Bot Chat'
}

function tileBotScope(tile: SessionTile): SessionTileWorkspaceScope | undefined {
  if (tile.workspaceMode !== 'bots' || !tile.workspaceOwnerKey) {
    return undefined
  }

  return {
    ...(tile.ownerRoute ? { ownerRoute: tile.ownerRoute } : {}),
    workspaceMode: 'bots',
    workspaceOwnerKey: tile.workspaceOwnerKey,
    ...(tile.workspaceTabTitle === undefined ? {} : { workspaceTabTitle: tile.workspaceTabTitle })
  }
}

export function loadBotChatScopes(restoredTiles: readonly SessionTile[] = []): BotChatScopeState {
  const stored = readJson<unknown>(BOT_CHAT_SCOPE_STORAGE_KEY)
  const ids = new Set<string>()
  const scopes: Record<string, SessionTileWorkspaceScope> = {}

  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [id, raw] of Object.entries(stored as Record<string, unknown>)) {
      ids.add(id)
      const scope = parseScope(raw)

      if (scope) {
        scopes[id] = scope
      }
    }
  } else {
    const legacy = readJson<unknown>(LEGACY_BOT_CHAT_SESSIONS_KEY)

    if (Array.isArray(legacy)) {
      for (const id of legacy) {
        if (typeof id === 'string' && id) {
          ids.add(id)
        }
      }
    }
  }

  // Hydrate missing scopes from restored Bot Mode tiles so promoting a
  // restored tile into main keeps its owner/caption even on first upgrade.
  for (const tile of restoredTiles) {
    const scope = tileBotScope(tile)

    if (scope && !scopes[tile.storedSessionId]) {
      ids.add(tile.storedSessionId)
      scopes[tile.storedSessionId] = scope
    }
  }

  return { ids, scopes }
}

function serializeBotChatScopes({ ids, scopes }: BotChatScopeState): Record<string, StoredBotChatScope> {
  const stored: Record<string, StoredBotChatScope> = {}

  for (const id of ids) {
    const scope = scopes[id]

    stored[id] = scope
      ? {
          ...(scope.ownerRoute ? { ownerRoute: scope.ownerRoute } : {}),
          workspaceOwnerKey: scope.workspaceOwnerKey,
          ...(scope.workspaceTabTitle === undefined ? {} : { workspaceTabTitle: scope.workspaceTabTitle })
        }
      : {}
  }

  return stored
}

export function saveBotChatScopes(state: BotChatScopeState, removedIds: readonly string[] = []): void {
  const latest = loadBotChatScopes()
  const mergedIds = new Set(latest.ids)
  const mergedScopes: Record<string, SessionTileWorkspaceScope> = { ...latest.scopes }

  for (const id of removedIds) {
    mergedIds.delete(id)
    delete mergedScopes[id]
  }

  for (const id of state.ids) {
    mergedIds.add(id)

    if (state.scopes[id]) {
      mergedScopes[id] = state.scopes[id]
    }
  }

  const stored = serializeBotChatScopes({ ids: mergedIds, scopes: mergedScopes })
  writeJson(BOT_CHAT_SCOPE_STORAGE_KEY, mergedIds.size ? stored : null)
  writeJson(LEGACY_BOT_CHAT_SESSIONS_KEY, null)
}

function sameBotChatScope(a: SessionTileWorkspaceScope | undefined, b: SessionTileWorkspaceScope): boolean {
  return (
    a?.workspaceOwnerKey === b.workspaceOwnerKey &&
    a?.workspaceTabTitle === b.workspaceTabTitle &&
    a?.ownerRoute?.connectionId === b.ownerRoute?.connectionId &&
    a?.ownerRoute?.profile === b.ownerRoute?.profile &&
    a?.ownerRoute?.targetProfile === b.ownerRoute?.targetProfile
  )
}

/** Record an explicit open scope. A non-roster `sessions` open never strips a
 *  canonical Bot Chat's scope (canonical chats are hidden forever-chats, never
 *  working sessions), while a Bot Mode side-chat (no `workspaceTabTitle`) can
 *  still return to Sessions cleanly. */
export function withBotChatScope(
  state: BotChatScopeState,
  storedSessionId: string,
  scope: SessionTileWorkspaceScope,
  existingTile?: SessionTile
): BotChatScopeState | null {
  const isBotChat = scope.workspaceMode === 'bots'
  const { [storedSessionId]: previous, ...rest } = state.scopes

  if (!isBotChat && (isCanonicalBotScope(previous) || isCanonicalBotScope(existingTile))) {
    const preserved = previous ?? (existingTile ? tileBotScope(existingTile) : undefined)

    if (preserved && (!previous || !state.ids.has(storedSessionId))) {
      const nextIds = new Set(state.ids)
      nextIds.add(storedSessionId)

      return { ids: nextIds, scopes: { ...rest, [storedSessionId]: preserved } }
    }

    return null
  }

  const scopeChanged = isBotChat ? !sameBotChatScope(previous, scope) : Boolean(previous)
  const marked = state.ids.has(storedSessionId) === isBotChat

  if (!scopeChanged && marked) {
    return null
  }

  const nextIds = new Set(state.ids)

  if (isBotChat) {
    nextIds.add(storedSessionId)
  } else {
    nextIds.delete(storedSessionId)
  }

  return {
    ids: marked ? state.ids : nextIds,
    scopes: scopeChanged ? (isBotChat ? { ...rest, [storedSessionId]: scope } : rest) : state.scopes
  }
}

/** Preserve a bot tile's scope in `$botChatScopes` when its tile is removed
 *  (e.g. promoted into main via `closeWorkspaceTab` or `resumeSession`). */
export function rememberClosedBotTileScope(state: BotChatScopeState, tile: SessionTile | undefined): BotChatScopeState | null {
  const scope = tile ? tileBotScope(tile) : undefined

  if (!scope || !tile) {
    return null
  }

  return withBotChatScope(state, tile.storedSessionId, scope, tile)
}

/** Migrate remembered bot scope across an auto-compression id rotation. */
export function rekeyBotChatScopes(
  state: BotChatScopeState,
  previousId: string,
  nextId: string,
  existingTile?: SessionTile
): BotChatScopeState | null {
  if (!previousId || !nextId || previousId === nextId) {
    return null
  }

  const hadId = state.ids.has(previousId)
  const previousScope = state.scopes[previousId] ?? (existingTile ? tileBotScope(existingTile) : undefined)

  if (!hadId && !previousScope) {
    return null
  }

  const nextIds = new Set(state.ids)
  nextIds.delete(previousId)
  nextIds.add(nextId)

  const { [previousId]: _removed, ...rest } = state.scopes
  const nextScopes = previousScope ? { ...rest, [nextId]: state.scopes[nextId] ?? previousScope } : rest

  return { ids: nextIds, scopes: nextScopes }
}

export function dropBotChatScopesForProfile(
  state: BotChatScopeState,
  ownerMatches: (owner: SessionOwnerRoute | undefined) => boolean
): BotChatScopeState | null {
  let changed = false
  const nextIds = new Set(state.ids)
  const nextScopes: Record<string, SessionTileWorkspaceScope> = {}

  for (const [id, scope] of Object.entries(state.scopes)) {
    if (ownerMatches(scope.ownerRoute)) {
      nextIds.delete(id)
      changed = true
    } else {
      nextScopes[id] = scope
    }
  }

  return changed ? { ids: nextIds, scopes: nextScopes } : null
}

function renameLocalWorkspaceOwnerKey(ownerKey: string | undefined, from: string, to: string): string | undefined {
  if (!ownerKey) {
    return ownerKey
  }

  if (ownerKey === `bot:local::${from}`) {
    return `bot:local::${to}`
  }

  return ownerKey === `bot:${from}` ? `bot:${to}` : ownerKey
}

export function migrateBotChatScopesForProfile(
  state: BotChatScopeState,
  from: string,
  to: string,
  renamedOwner: (owner: SessionOwnerRoute | undefined) => SessionOwnerRoute | undefined
): BotChatScopeState | null {
  let changed = false
  const nextScopes: Record<string, SessionTileWorkspaceScope> = {}

  for (const [id, scope] of Object.entries(state.scopes)) {
    const ownerRoute = renamedOwner(scope.ownerRoute)
    const workspaceOwnerKey = renameLocalWorkspaceOwnerKey(scope.workspaceOwnerKey, from, to)

    if (ownerRoute !== scope.ownerRoute || workspaceOwnerKey !== scope.workspaceOwnerKey) {
      changed = true
      nextScopes[id] = {
        ...scope,
        ...(ownerRoute ? { ownerRoute } : {}),
        ...(workspaceOwnerKey ? { workspaceOwnerKey } : {})
      }
    } else {
      nextScopes[id] = scope
    }
  }

  return changed ? { ids: state.ids, scopes: nextScopes } : null
}
