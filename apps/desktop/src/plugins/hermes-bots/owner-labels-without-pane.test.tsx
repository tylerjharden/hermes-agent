// @vitest-environment jsdom
/**
 * Restored Bot Chat tabs must resolve their bot's name and canonical chat ids
 * from roster fetches even when the Bots sidebar pane has not mounted (Classic
 * shell restored on the Sessions tab, where `BotsPane` mounts lazily) (#178649).
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  $workspaceOwnerChats,
  $workspaceOwnerLabels,
  setWorkspaceOwnerChats,
  setWorkspaceOwnerLabel,
  workspaceOwnerTitle
} from '@/components/pane-shell/workspace-scope'

import type { RosterRow } from './types'

const { hostMock } = vi.hoisted(() => ({
  hostMock: {
    agents: vi.fn(),
    profileRoutes: undefined as unknown,
    request: vi.fn(),
    requestProfile: vi.fn(),
    setWorkspaceOwnerChats: undefined as unknown,
    setWorkspaceOwnerLabel: undefined as unknown,
    state: { connectionId: { get: vi.fn(() => 'local') }, profile: { get: () => 'default' } }
  }
}))

vi.mock('@hermes/plugin-sdk', async () => {
  const { atom } = await import('nanostores')
  const { QueryClient: Client, useQuery } = await import('@tanstack/react-query')

  return {
    atom,
    host: hostMock,
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    useQuery,
    useValue: (store: { get: () => unknown }) => store.get()
  }
})

vi.mock('./shared', () => ({
  getPluginCtx: () => null,
  ID: 'hermes-bots',
  isRelayedBrowserSecondaryWindow: () => false
}))

import { queryClient } from '@hermes/plugin-sdk'

import { $botMeta, $lastRoster, primeRoster, useRoster } from './data'

function bot(name: string, title: string, chatId?: string): RosterRow {
  return {
    name,
    ...(chatId ? { canonical_session: { id: chatId, resolved_id: `${chatId}-tip` } } : {}),
    ui_meta: { 'hermes-bots': { title } }
  } as RosterRow
}

function localUnion(profiles: string[]) {
  return {
    agents: profiles.map(profile => ({
      connectionId: 'local',
      connectionKind: 'local',
      connectionLabel: 'This device',
      handle: profile,
      profile
    })),
    primaryConnectionId: 'local',
    sources: [{ connectionId: 'local', kind: 'local', reachable: true }]
  }
}

function restoredTile(ownerKey: string) {
  return { workspaceMode: 'bots' as const, workspaceOwnerKey: ownerKey, workspaceTabTitle: 'Bot Chat' }
}

beforeEach(() => {
  vi.clearAllMocks()
  queryClient.clear()
  $lastRoster.set([])
  $botMeta.set({})
  $workspaceOwnerLabels.set({})
  $workspaceOwnerChats.set({})
  hostMock.setWorkspaceOwnerLabel = setWorkspaceOwnerLabel
  hostMock.setWorkspaceOwnerChats = setWorkspaceOwnerChats
  hostMock.agents.mockResolvedValue(localUnion(['default', 'plato']))
})

describe('bot tab captions and canonical chat ids without the Bots pane', () => {
  it('publishes owner labels and canonical chat ids from primeRoster without mounting BotsPane', async () => {
    hostMock.request.mockResolvedValue({
      profiles: [bot('default', 'Hermes', 'hermes-chat'), bot('plato', 'Plato', 'plato-chat')]
    })

    expect(workspaceOwnerTitle('Bot Chat', restoredTile('bot:local::plato'), 'plato-chat')).toBe('Bot Chat')

    await primeRoster()

    expect(workspaceOwnerTitle('Bot Chat', restoredTile('bot:local::default'), 'hermes-chat')).toBe('Hermes')
    expect(workspaceOwnerTitle('Bot Chat', restoredTile('bot:local::plato'), 'plato-chat')).toBe('Plato')
    // Canonical chat ids are published too so even a scope-less restored main tab resolves its bot.
    expect($workspaceOwnerChats.get()['bot:local::plato']).toEqual(['plato-chat', 'plato-chat-tip'])
    expect(workspaceOwnerTitle('Bot Chat', undefined, 'plato-chat-tip')).toBe('Plato')
  })

  it('prevents an older cancelled roster poll from overwriting a newer bot name', async () => {
    const deferred: Array<(value: unknown) => void> = []

    hostMock.request.mockImplementation(
      () =>
        new Promise(resolve => {
          deferred.push(resolve)
        })
    )

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    const { result } = renderHook(() => useRoster(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    })

    await waitFor(() => expect(deferred).toHaveLength(1))
    deferred[0]!({ profiles: [bot('plato', 'Plato', 'plato-chat')] })
    await waitFor(() => expect(result.current.data?.profiles).toHaveLength(1))

    await new Promise(resolve => setTimeout(resolve, 5))
    void result.current.refetch()
    await waitFor(() => expect(deferred).toHaveLength(2))
    await new Promise(resolve => setTimeout(resolve, 5))
    void result.current.refetch({ cancelRefetch: true })
    await waitFor(() => expect(deferred).toHaveLength(3))

    deferred[2]!({ profiles: [bot('plato', 'Plato (renamed)', 'plato-chat')] })
    await waitFor(() =>
      expect(workspaceOwnerTitle('Bot Chat', restoredTile('bot:local::plato'), 'plato-chat')).toBe('Plato (renamed)')
    )

    deferred[1]!({ profiles: [bot('plato', 'Plato', 'plato-chat')] })
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(workspaceOwnerTitle('Bot Chat', restoredTile('bot:local::plato'), 'plato-chat')).toBe('Plato (renamed)')
  })
})
