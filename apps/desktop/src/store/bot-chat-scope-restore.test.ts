// @vitest-environment jsdom
/**
 * A canonical Bot Chat keeps its bot scope — and therefore its bot caption,
 * face lead, and non-renameable guard — across reloads, tile-to-main
 * promotions, auto-compression rekeys, and non-roster refocuses (#178649).
 */

import '@/components/chat-agent-tab'
import '@/components/pane-shell/workspace-scope'
import '@/lib/storage'
import '@/store/session-states'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const CANONICAL_TITLE = 'Bot Chat'
const PLATO_ID = '20261229_100001_plato'
const PLATO_KEY = 'bot:local::plato'
const PLATO_ROUTE = { connectionId: 'local', profile: 'plato', targetProfile: 'plato' }

const platoScope = {
  ownerRoute: PLATO_ROUTE,
  workspaceMode: 'bots' as const,
  workspaceOwnerKey: PLATO_KEY,
  workspaceTabTitle: CANONICAL_TITLE
}

async function launch() {
  vi.resetModules()
  const states = await import('./session-states')
  const scope = await import('@/components/pane-shell/workspace-scope')
  const tab = await import('@/components/chat-agent-tab')

  return {
    ...states,
    ...scope,
    ...tab,
    mainTabCaption: (storedId: string, storedTitle: string) =>
      scope.workspaceOwnerTitle(storedTitle, states.$botChatScopes.get()[storedId], storedId)
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

describe('canonical Bot Chat scope persistence and preservation (#178649)', () => {
  it('restores a main-tab canonical Bot Chat scope, caption, and tab identity across reload', async () => {
    const before = await launch()
    before.setSessionTileWorkspaceScope(PLATO_ID, platoScope)
    expect(before.$sessionTiles.get().some(tile => tile.storedSessionId === PLATO_ID)).toBe(false)

    const after = await launch()
    after.setWorkspaceOwnerLabel(PLATO_KEY, 'Plato')

    expect(after.mainTabCaption(PLATO_ID, CANONICAL_TITLE)).toBe('Plato')
    expect(after.isCanonicalBotChatSession(PLATO_ID)).toBe(true)
    expect(after.$botChatSessionIds.get().has(PLATO_ID)).toBe(true)
  })

  it('migrates legacy botChatSessions.v1 ids and recognizes canonical chats via $workspaceOwnerChats', async () => {
    window.localStorage.setItem('hermes.desktop.botChatSessions.v1', JSON.stringify([PLATO_ID, 'other-bot-chat']))

    const upgraded = await launch()
    expect(upgraded.$botChatSessionIds.get().has(PLATO_ID)).toBe(true)
    expect(upgraded.$botChatSessionIds.get().has('other-bot-chat')).toBe(true)

    upgraded.setWorkspaceOwnerLabel(PLATO_KEY, 'Plato')
    upgraded.setWorkspaceOwnerChats(PLATO_KEY, [PLATO_ID])
    expect(upgraded.isCanonicalBotChatSession(PLATO_ID)).toBe(true)

    upgraded.setSessionTileWorkspaceScope(PLATO_ID, platoScope)

    const after = await launch()
    after.setWorkspaceOwnerLabel(PLATO_KEY, 'Plato')
    expect(after.mainTabCaption(PLATO_ID, CANONICAL_TITLE)).toBe('Plato')
    expect(after.$botChatSessionIds.get().has('other-bot-chat')).toBe(true)
    expect(window.localStorage.getItem('hermes.desktop.botChatSessions.v1')).toBeNull()
  })

  it('preserves canonical Bot Chat scope when a restored bot tile is closed/promoted to main', async () => {
    window.localStorage.setItem(
      'hermes.desktop.sessionTiles.v2',
      JSON.stringify({
        __bots_workspace__: [
          {
            dir: 'center',
            ownerRoute: PLATO_ROUTE,
            storedSessionId: PLATO_ID,
            workspaceMode: 'bots',
            workspaceOwnerKey: PLATO_KEY,
            workspaceTabTitle: CANONICAL_TITLE
          }
        ]
      })
    )

    const app = await launch()
    app.setWorkspaceOwnerLabel(PLATO_KEY, 'Plato')
    app.closeSessionTile(PLATO_ID)

    expect(app.$sessionTiles.get()).toEqual([])
    expect(app.mainTabCaption(PLATO_ID, CANONICAL_TITLE)).toBe('Plato')
    expect(app.isCanonicalBotChatSession(PLATO_ID)).toBe(true)
  })

  it('keeps canonical Bot Chat scope when a non-roster Sessions open refocuses one of 5+ bot tabs', async () => {
    const app = await launch()
    app.setWorkspaceOwnerLabel(PLATO_KEY, 'Plato')

    for (const name of ['hermes', 'atlas', 'plato', 'kine', 'chiron', 'daedalus']) {
      app.openSessionTile(name === 'plato' ? PLATO_ID : `chat-${name}`, 'center', undefined, undefined, {
        ownerRoute: { connectionId: 'local', profile: name, targetProfile: name },
        workspaceMode: 'bots',
        workspaceOwnerKey: `bot:local::${name}`,
        workspaceTabTitle: CANONICAL_TITLE
      })
    }

    // Inbox / notification / overlay open passes default workspaceMode: 'sessions'.
    app.setSessionTileWorkspaceScope(PLATO_ID, { ownerRoute: PLATO_ROUTE, workspaceMode: 'sessions' })

    const platoTile = app.$sessionTiles.get().find(tile => tile.storedSessionId === PLATO_ID)
    expect(platoTile).toMatchObject({
      workspaceMode: 'bots',
      workspaceOwnerKey: PLATO_KEY,
      workspaceTabTitle: CANONICAL_TITLE
    })
    expect(app.workspaceOwnerTitle(CANONICAL_TITLE, platoTile, PLATO_ID)).toBe('Plato')
    expect(app.isCanonicalBotChatSession(PLATO_ID)).toBe(true)
    expect(app.$botChatSessionIds.get().has(PLATO_ID)).toBe(true)
  })

  it('still allows a Bot Mode side-chat (no canonical tabTitle) to clear back to Sessions', async () => {
    const app = await launch()
    app.setSessionTileWorkspaceScope('side-1', { ...platoScope, workspaceTabTitle: undefined })
    expect(app.$botChatSessionIds.get().has('side-1')).toBe(true)

    app.setSessionTileWorkspaceScope('side-1', { workspaceMode: 'sessions' })
    expect(app.$botChatSessionIds.get().has('side-1')).toBe(false)
    expect(app.$botChatScopes.get()['side-1']).toBeUndefined()
  })

  it('migrates remembered bot scope when auto-compression rekeys a Bot Chat', async () => {
    const app = await launch()
    app.openSessionTile(PLATO_ID, 'center', undefined, undefined, platoScope)
    app.rekeySessionTile(PLATO_ID, 'plato-tip-2')

    expect(app.$botChatScopes.get()['plato-tip-2']).toMatchObject({
      workspaceMode: 'bots',
      workspaceOwnerKey: PLATO_KEY,
      workspaceTabTitle: CANONICAL_TITLE
    })
    expect(app.$botChatSessionIds.get().has('plato-tip-2')).toBe(true)
    expect(app.$botChatScopes.get()[PLATO_ID]).toBeUndefined()
  })

  it('drops deleted and migrates renamed profile bot scopes across reload', async () => {
    const before = await launch()
    before.setSessionTileWorkspaceScope(PLATO_ID, platoScope)
    before.setSessionTileWorkspaceScope('atlas-id', {
      ownerRoute: { connectionId: 'local', profile: 'atlas', targetProfile: 'atlas' },
      workspaceMode: 'bots',
      workspaceOwnerKey: 'bot:local::atlas',
      workspaceTabTitle: CANONICAL_TITLE
    })

    before.dropTilesForProfile('plato')
    await before.migrateTilesForProfile('atlas', 'atlas-v2')

    const after = await launch()
    expect(after.$botChatScopes.get()[PLATO_ID]).toBeUndefined()
    expect(after.$botChatSessionIds.get().has(PLATO_ID)).toBe(false)
    expect(after.$botChatScopes.get()['atlas-id']?.ownerRoute).toEqual({
      connectionId: 'local',
      profile: 'atlas-v2',
      targetProfile: 'atlas-v2'
    })
    expect(after.$botChatScopes.get()['atlas-id']?.workspaceOwnerKey).toBe('bot:local::atlas-v2')
  })
})
