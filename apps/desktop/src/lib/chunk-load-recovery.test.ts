// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import {
  type ChunkLoadRecoveryDeps,
  entryFromIndexHtml,
  isChunkLoadError,
  reloadForChunkLoadError,
  startChunkLoadRecovery
} from './chunk-load-recovery'

function memoryStorage() {
  const data = new Map<string, string>()

  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    }
  }
}

const staleChunk = () =>
  new TypeError(
    'Failed to fetch dynamically imported module: https://hermes-0592.agents.nousresearch.com/assets/new-agent-dialog-Do5OPMrU.js'
  )

const entry = (build: string) => `https://hermes-0592.agents.nousresearch.com/assets/index-${build}.js`

/** A Webapp tab running build `running` while the server publishes build `published`. */
function builds(running: string, published: string | null, extra: ChunkLoadRecoveryDeps = {}) {
  const reload = vi.fn()
  const deps: ChunkLoadRecoveryDeps = {
    online: () => true,
    protocol: () => 'https:',
    publishedEntry: vi.fn(async () => (published ? entry(published) : null)),
    reload,
    runningEntry: () => entry(running),
    storage: memoryStorage(),
    ...extra
  }

  return { deps, reload }
}

describe('reloadForChunkLoadError (#172559)', () => {
  it('reloads once per running build: a repeat on the same build is suppressed', async () => {
    const { deps, reload } = builds('A', 'B')

    expect(await reloadForChunkLoadError(staleChunk(), deps)).toBe(true)
    expect(await reloadForChunkLoadError(staleChunk(), deps)).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('never reloads Electron file: windows', async () => {
    const { deps, reload } = builds('A', 'B', { protocol: () => 'file:' })

    expect(await reloadForChunkLoadError(staleChunk(), deps)).toBe(false)
    expect(deps.publishedEntry).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('ignores plugin bundles, ordinary errors, and tabs without session storage', async () => {
    const { deps, reload } = builds('A', 'B')
    const plugin = new Error(
      'Failed to fetch dynamically imported module: https://hermes-0592.agents.nousresearch.com/dashboard-plugins/kanban/dist/index.js'
    )

    expect(await reloadForChunkLoadError(plugin, { ...deps, storage: memoryStorage() })).toBe(false)
    expect(await reloadForChunkLoadError(new Error('boom'), { ...deps, storage: memoryStorage() })).toBe(false)
    expect(await reloadForChunkLoadError(staleChunk(), { ...deps, storage: null })).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload for a network failure when the build has not changed', async () => {
    const { deps, reload } = builds('A', 'A')

    expect(await reloadForChunkLoadError(staleChunk(), deps)).toBe(false)
    expect(deps.publishedEntry).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload when the fresh index cannot be fetched (e.g. auth redirect or outage)', async () => {
    const { deps, reload } = builds('A', null)

    expect(await reloadForChunkLoadError(staleChunk(), deps)).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })

  it('does not reload, or even ask the server, while offline', async () => {
    const { deps, reload } = builds('A', 'B', { online: () => false })

    expect(await reloadForChunkLoadError(staleChunk(), deps)).toBe(false)
    expect(deps.publishedEntry).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
  })

  it('recovers again when a later build lands inside the same session (A -> B -> C)', async () => {
    const storage = memoryStorage()
    const onA = builds('A', 'B', { storage })

    expect(await reloadForChunkLoadError(staleChunk(), onA.deps)).toBe(true)

    const onB = builds('B', 'C', { storage })

    expect(await reloadForChunkLoadError(staleChunk(), onB.deps)).toBe(true)
    expect(await reloadForChunkLoadError(staleChunk(), onB.deps)).toBe(false)
    expect(onA.reload).toHaveBeenCalledTimes(1)
    expect(onB.reload).toHaveBeenCalledTimes(1)
  })

  it('does not loop when the reload lands on the same build again', async () => {
    const storage = memoryStorage()

    expect(await reloadForChunkLoadError(staleChunk(), builds('A', 'B', { storage }).deps)).toBe(true)

    const again = builds('A', 'B', { storage })

    expect(await reloadForChunkLoadError(staleChunk(), again.deps)).toBe(false)
    expect(again.reload).not.toHaveBeenCalled()
  })

  it('starts one reload for concurrent failures on the same build', async () => {
    const { deps, reload } = builds('A', 'B')
    const results = await Promise.all([
      reloadForChunkLoadError(staleChunk(), deps),
      reloadForChunkLoadError(staleChunk(), deps)
    ])

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('entryFromIndexHtml', () => {
  it('resolves relative ./assets/ and subpath entries from dist-webapp index.html', () => {
    const relativeHtml =
      '<script>localStorage.getItem("hermes-boot-background")</script>' +
      '<script type="module" crossorigin src="./assets/index-4BCtUHdJ.js"></script>'

    expect(entryFromIndexHtml(relativeHtml, 'https://hermes-0592.agents.nousresearch.com/')).toBe(
      'https://hermes-0592.agents.nousresearch.com/assets/index-4BCtUHdJ.js'
    )

    const subpathHtml = '<script crossorigin src="/hermes/assets/index-Bx1.js" type="module"></script>'

    expect(entryFromIndexHtml(subpathHtml, 'https://host/hermes/sessions')).toBe(
      'https://host/hermes/assets/index-Bx1.js'
    )
    expect(entryFromIndexHtml('<p>sign in</p>', 'https://host/auth/login')).toBeNull()
  })
})

describe('startChunkLoadRecovery', () => {
  function preloadError(payload: unknown) {
    return Object.assign(new Event('vite:preloadError'), { payload })
  }

  it('turns vite:preloadError into one reload, then suppresses repeats', async () => {
    const target = new EventTarget()
    const { deps, reload } = builds('A', 'B')
    const stop = startChunkLoadRecovery(target as unknown as Window, deps)

    target.dispatchEvent(preloadError(staleChunk()))
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    target.dispatchEvent(preloadError(staleChunk()))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(reload).toHaveBeenCalledTimes(1)
    stop()
  })

  it.each([
    ['chunk CSS', 'Unable to preload CSS for /assets/new-agent-dialog-Do5OPMrU.css'],
    ['Safari, no URL', 'Importing a module script failed.'],
    [
      'Safari instantiate',
      "Dynamically imported module https://host/assets/new-agent-dialog-Do5OPMrU.js couldn't be instantiated"
    ],
    ['Firefox', 'error loading dynamically imported module: https://host/assets/new-agent-dialog-Do5OPMrU.js']
  ])('reloads for a %s failure', async (_name, message) => {
    expect(isChunkLoadError(new Error(message))).toBe(true)

    const target = new EventTarget()
    const { deps, reload } = builds('A', 'B')

    startChunkLoadRecovery(target as unknown as Window, deps)
    target.dispatchEvent(preloadError(new Error(message)))
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  })

  it('never reloads when session storage throws', async () => {
    const target = new EventTarget()
    const throwing = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError')
      },
      setItem: () => {
        throw new DOMException('denied', 'SecurityError')
      }
    }
    const { deps, reload } = builds('A', 'B', { storage: throwing })

    startChunkLoadRecovery(target as unknown as Window, deps)
    target.dispatchEvent(preloadError(staleChunk()))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(reload).not.toHaveBeenCalled()
  })
})
