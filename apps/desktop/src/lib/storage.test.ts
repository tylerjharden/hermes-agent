// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { chosenBoolean, persistBoolean, persistStringArray, storedStringArray, writeKey } from './storage'

describe('string array storage', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('removes the key for an empty array', () => {
    window.localStorage.setItem('test.order', JSON.stringify(['a']))

    persistStringArray('test.order', [])

    expect(window.localStorage.getItem('test.order')).toBeNull()
    expect(storedStringArray('test.order')).toEqual([])
  })
})

describe('a shared preference whose default changed', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('follows the new default where only the old one was stored, and keeps a user pick', () => {
    // A key the machine store shares between Desktop and the Webapp (ui-preferences/keys.ts).
    const key = 'hermes.desktop.reasoning.collapsedByDefault'

    // An older build wrote its default (off) without the user ever choosing it.
    persistBoolean(key, false, { isDefault: true, provisional: true })
    expect(chosenBoolean(key, true)).toBe(true)

    // The user turned it off themselves.
    persistBoolean(key, false)
    expect(chosenBoolean(key, true)).toBe(false)
  })
})

describe('quota recovery for durable layout and tab writes (#178649)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function installCappedStorage(maxChars: number) {
    const data = new Map<string, string>()
    const totalSize = () => [...data.entries()].reduce((sum, [k, v]) => sum + k.length + v.length, 0)

    const mock: Storage = {
      get length() {
        return data.size
      },
      clear: () => data.clear(),
      getItem: (key: string) => data.get(key) ?? null,
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: (key: string) => void data.delete(key),
      setItem: (key: string, value: string) => {
        const prev = data.get(key)
        const nextTotal = totalSize() - (prev === undefined ? 0 : key.length + prev.length) + key.length + value.length

        if (nextTotal > maxChars) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        }

        data.set(key, value)
      }
    }

    vi.stubGlobal('localStorage', mock)

    return data
  }

  it('reclaims disposable caches so durable layout/tab/pin writes do not silently leave stale state', () => {
    const data = installCappedStorage(600)
    data.set('hermes.desktop.pinnedSessions', '["keep-pin"]')
    data.set('hermes.desktop.layoutTree.v2', '{"old":true}')
    data.set('hermes.transcript-tail.v2:local::chat-1', 'x'.repeat(240))
    data.set('hermes.transcript-tail.v2-index', '["local::chat-1"]')
    data.set('hermes.desktop.sidebar.snapshot.v1.local|default', 'y'.repeat(180))
    data.set('hermes.desktop.sidebar.snapshot.v1.index', '[{"key":"local|default","at":1}]')

    const nextLayout = JSON.stringify({ panes: ['workspace', 'session-tile:a', 'session-tile:b', 'session-tile:c'] })
    expect(writeKey('hermes.desktop.layoutTree.v2', nextLayout)).toBe(true)
    expect(window.localStorage.getItem('hermes.desktop.layoutTree.v2')).toBe(nextLayout)
    // Durable user state is never touched; only disposable caches were evicted.
    expect(window.localStorage.getItem('hermes.desktop.pinnedSessions')).toBe('["keep-pin"]')
    expect(window.localStorage.getItem('hermes.transcript-tail.v2:local::chat-1')).toBeNull()
  })

  it('does not evict other caches when a disposable cache write itself hits quota', () => {
    const data = installCappedStorage(400)
    data.set('hermes.desktop.sidebar.snapshot.v1.local|default', 'y'.repeat(220))
    data.set('hermes.desktop.layoutTree.v2', '{"live":true}')

    expect(writeKey('hermes.transcript-tail.v2:local::chat-2', 'x'.repeat(300))).toBe(false)
    expect(window.localStorage.getItem('hermes.desktop.sidebar.snapshot.v1.local|default')).toBe('y'.repeat(220))
    expect(window.localStorage.getItem('hermes.desktop.layoutTree.v2')).toBe('{"live":true}')
  })

  it('does not evict caches on non-quota storage errors', () => {
    const data = new Map<string, string>([['hermes.transcript-tail.v2:local::chat-1', 'cached']])
    vi.stubGlobal('localStorage', {
      get length() {
        return data.size
      },
      clear: () => data.clear(),
      getItem: (key: string) => data.get(key) ?? null,
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: (key: string) => void data.delete(key),
      setItem: () => {
        throw new DOMException('Denied', 'SecurityError')
      }
    } as Storage)

    expect(writeKey('hermes.desktop.layoutTree.v2', '{"next":true}')).toBe(false)
    expect(data.get('hermes.transcript-tail.v2:local::chat-1')).toBe('cached')
  })
})
