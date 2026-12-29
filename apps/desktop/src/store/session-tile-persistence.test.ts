// @vitest-environment jsdom
/**
 * Refreshing a web view must restore the latest open tabs and their order,
 * never a stale snapshot clobbered by another tab's runtime/error patch,
 * cross-bucket write, unpersisted drag reorder, or pre-connection boot prune
 * (#178649).
 */

import '@/app/chat/pane-mirror'
import '@/components/pane-shell/tree/model'
import '@/components/pane-shell/tree/store'
import '@/store/profile'
import '@/store/session'
import '@/store/session-states'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesConnection } from '@/global'

const TILES_KEY = 'hermes.desktop.sessionTiles.v2'
const BOTS_BUCKET = '__bots_workspace__'

const botScope = (name: string) => ({
  ownerRoute: { connectionId: 'local', profile: name },
  workspaceMode: 'bots' as const,
  workspaceOwnerKey: `bot:local::${name}`,
  workspaceTabTitle: 'Bot Chat'
})

beforeEach(() => {
  window.localStorage.clear()
})

describe('session tile persistence against stale layouts (#178649)', () => {
  it('ephemeral runtimeId/error patches never rewrite sessionTiles.v2 or clobber tabs opened in another tab', async () => {
    vi.resetModules()
    const states = await import('./session-states')

    states.openSessionTile('hermes-chat', 'center', undefined, undefined, botScope('default'))
    states.openSessionTile('atlas-chat', 'center', undefined, undefined, botScope('atlas'))

    // Simulate a second web-view tab on the same origin opening Plato and Kine.
    const newer = JSON.parse(window.localStorage.getItem(TILES_KEY) || '{}')
    newer[BOTS_BUCKET].push(
      { dir: 'center', storedSessionId: 'plato-chat', ...botScope('plato') },
      { dir: 'center', storedSessionId: 'kine-chat', ...botScope('kine') }
    )
    window.localStorage.setItem(TILES_KEY, JSON.stringify(newer))

    // This older tab resumes a tile or clears a reconnect error — ephemeral fields only.
    states.patchSessionTile('hermes-chat', { error: undefined, runtimeId: 'rt-1' })
    states.patchSessionTile('atlas-chat', { error: 'transient' })

    const after = JSON.parse(window.localStorage.getItem(TILES_KEY) || '{}')
    expect(after[BOTS_BUCKET].map((tile: { storedSessionId: string }) => tile.storedSessionId)).toEqual([
      'hermes-chat',
      'atlas-chat',
      'plato-chat',
      'kine-chat'
    ])
  })

  it('merges untouched profile buckets on save and adopts cross-tab storage updates on scope switch', async () => {
    vi.resetModules()
    const profile = await import('./profile')
    const states = await import('./session-states')

    profile.$activeGatewayProfile.set('default')
    states.openSessionTile('default-1', 'center', undefined, undefined, { workspaceMode: 'sessions' })

    // Another tab on profile `work` persists its own session tab.
    const fromOtherTab = JSON.parse(window.localStorage.getItem(TILES_KEY) || '{}')
    fromOtherTab.work = [{ dir: 'center', storedSessionId: 'work-1', workspaceMode: 'sessions' }]
    const encoded = JSON.stringify(fromOtherTab)
    window.localStorage.setItem(TILES_KEY, encoded)
    window.dispatchEvent(new StorageEvent('storage', { key: TILES_KEY, newValue: encoded }))

    // Saving in `default` must preserve `work`'s bucket in localStorage.
    states.openSessionTile('default-2', 'center', undefined, undefined, { workspaceMode: 'sessions' })
    const persisted = JSON.parse(window.localStorage.getItem(TILES_KEY) || '{}')
    expect(persisted.work?.map((tile: { storedSessionId: string }) => tile.storedSessionId)).toEqual(['work-1'])

    // Switching this tab to `work` must surface the tile opened in the other tab, not an empty stale snapshot.
    profile.$activeGatewayProfile.set('work')
    expect(states.$sessionTiles.get().map(tile => tile.storedSessionId)).toEqual(['work-1'])
  })

  it('persists tab drag reorders into sessionTiles.v2 so re-adoption keeps the user order', async () => {
    vi.resetModules()
    const model = await import('@/components/pane-shell/tree/model')
    const tree = await import('@/components/pane-shell/tree/store')
    const { registry } = await import('@/contrib/registry')
    const states = await import('./session-states')
    const { paneMirror } = await import('@/app/chat/pane-mirror')

    registry.register({
      area: 'panes',
      data: { placement: 'main', uncloseable: true },
      id: 'workspace',
      render: () => null,
      title: 'Chat'
    })
    tree.declareDefaultTree(model.group(['workspace'], { active: 'workspace', id: 'grp-main' }))
    tree.watchContributedPanes()
    paneMirror({
      source: states.$sessionTiles,
      key: tile => tile.storedSessionId,
      prefix: 'session-tile',
      dir: tile => tile.dir,
      anchor: tile => tile.anchor,
      before: tile => tile.before,
      minWidth: '10rem',
      title: id => id,
      render: () => null,
      close: states.closeSessionTile
    })()

    states.openSessionTile('bot-a', 'center', 'workspace', undefined, botScope('a'))
    states.openSessionTile('bot-b', 'center', 'workspace', undefined, botScope('b'))
    states.openSessionTile('bot-c', 'center', 'workspace', undefined, botScope('c'))

    tree.reorderTreePanes('grp-main', ['session-tile:bot-c'], 1)

    const persisted = JSON.parse(window.localStorage.getItem(TILES_KEY) || '{}')
    expect(persisted[BOTS_BUCKET].map((tile: { storedSessionId: string }) => tile.storedSessionId)).toEqual([
      'bot-c',
      'bot-a',
      'bot-b'
    ])
  })

  it('does not prune remote-connection tiles from layoutTree.v2 at boot before $connection settles', async () => {
    const remote = {
      baseUrl: 'https://cloud.example',
      connectionId: 'cloud-1',
      mode: 'remote',
      profile: 'default'
    } as unknown as HermesConnection

    window.localStorage.setItem('hermes.desktop.agentShell.v1', 'false')
    window.localStorage.setItem(
      TILES_KEY,
      JSON.stringify({
        'conn:cloud-1::default': [
          {
            anchor: 'workspace',
            dir: 'center',
            ownerRoute: { connectionId: 'cloud-1', mode: 'remote', profile: 'default' },
            storedSessionId: 'remote-tab-1',
            workspaceMode: 'sessions'
          }
        ]
      })
    )

    vi.resetModules()
    const model = await import('@/components/pane-shell/tree/model')
    const initialTree = model.group(['workspace', 'session-tile:remote-tab-1'], {
      active: 'session-tile:remote-tab-1',
      id: 'grp-main'
    })
    window.localStorage.setItem('hermes.desktop.layoutTree.v2', JSON.stringify(initialTree))

    const session = await import('./session')
    const tree = await import('@/components/pane-shell/tree/store')
    const { registry } = await import('@/contrib/registry')
    const states = await import('./session-states')
    const { paneMirror } = await import('@/app/chat/pane-mirror')

    registry.register({
      area: 'panes',
      data: { placement: 'main', uncloseable: true },
      id: 'workspace',
      render: () => null,
      title: 'Chat'
    })
    tree.declareDefaultTree(model.group(['workspace'], { active: 'workspace', id: 'grp-main' }))
    tree.hydrateContributedPanes()

    // Boot import runs the session-tile mirror while $connection is still null.
    expect(session.$connection.get()).toBeNull()
    paneMirror({
      source: states.$sessionTiles,
      key: tile => tile.storedSessionId,
      prefix: 'session-tile',
      dir: tile => tile.dir,
      anchor: tile => tile.anchor,
      before: tile => tile.before,
      minWidth: '10rem',
      title: id => id,
      render: () => null,
      close: states.closeSessionTile,
      keepUnwanted: id => !session.$connection.get() && states.hasSessionTile(id)
    })()

    // Persisted layout must keep the remote tab's slot and active state until $connection arrives.
    const storedAfterBoot = JSON.parse(window.localStorage.getItem('hermes.desktop.layoutTree.v2') || 'null')
    expect(storedAfterBoot.panes).toContain('session-tile:remote-tab-1')
    expect(storedAfterBoot.active).toBe('session-tile:remote-tab-1')

    session.setConnection(remote)
    const liveGroup = model.findGroupOfPane(tree.$layoutTree.get()!, 'session-tile:remote-tab-1')
    expect(liveGroup?.active).toBe('session-tile:remote-tab-1')
  })
})
