import { host } from '@hermes/plugin-sdk'

import { canonicalChatIds } from './canonical-chat'
import { displayName } from './labels'
import { botRosterMeta, botWorkspaceOwnerKey } from './routing'
import type { BotMeta, RosterRow } from './types'

/** Issue time of the snapshot that last published tab owner metadata per owner
 *  key. A cancelled/superseded roster poll can still finish after a newer poll
 *  landed; fencing on `fetchedAt` keeps the older snapshot from overwriting a
 *  newer bot name or canonical chat id list. */
const ownerMetaIssuedAt = new Map<string, number>()
const publishedBareOwnerKeys = new Set<string>()

/** Publish tab captions and canonical chat ids for every bot in a roster
 *  snapshot — from `reconcileBotMeta` (even when `BotsPane` is lazy-unmounted
 *  in Classic shell) as well as from `publishRosterSnapshot` (#178649). */
export function publishWorkspaceOwnerMeta(
  rows: readonly RosterRow[],
  meta: Record<string, BotMeta>,
  fetchedAt?: number
): void {
  const timed = typeof fetchedAt === 'number' && Number.isFinite(fetchedAt) && fetchedAt > 0

  for (const bot of rows) {
    const ownerKey = botWorkspaceOwnerKey(bot)
    const bareKey = `bot:${String(bot?.name || 'default')}`

    if (timed) {
      const previous = ownerMetaIssuedAt.get(ownerKey) ?? 0

      if (fetchedAt < previous) {
        continue
      }

      ownerMetaIssuedAt.set(ownerKey, fetchedAt)
    }

    // If an earlier unscoped snapshot published this bot under its bare key
    // before its route resolved, clear that bare chat-id claim so the bot
    // never collides with itself in workspaceOwnerOfChat.
    if (ownerKey !== bareKey && publishedBareOwnerKeys.delete(bareKey)) {
      host.setWorkspaceOwnerChats?.(bareKey, [])
    } else if (ownerKey === bareKey) {
      publishedBareOwnerKeys.add(bareKey)
    }

    host.setWorkspaceOwnerLabel?.(ownerKey, displayName(bot, botRosterMeta(bot, meta)))
    host.setWorkspaceOwnerChats?.(ownerKey, canonicalChatIds(bot))
  }
}
