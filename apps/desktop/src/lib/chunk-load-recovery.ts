// A Webapp tab opened before a cloud agent upgrade or `hermes update` rebuilt
// `dist-webapp` still references the old hashed chunks; the rebuild deleted
// them, so the first lazy surface the user opens (e.g. New agent) 404s and
// traps its boundary on a permanently rejected React.lazy promise (#172559).
// Reloading picks up the new index.html, which is served uncached.
//
// A failed chunk request looks the same whether the build changed or the
// network dropped, so the reload happens only on HTTP(S) Webapp origins when a
// fresh index.html names a different entry than the one running. Each build
// reloads at most once per tab session: a reload that lands on the same build
// again keeps the error visible instead of looping, while a later build can
// still recover. Electron's `file:` windows are untouched.

const RELOADED_FROM_KEY = 'hermes.desktop.chunkLoadReloadedFrom'

const CHUNK_LOAD_ERROR =
  /^(?:Unable to preload CSS for |Failed to fetch dynamically imported module|error loading (?:a )?dynamically imported module|Importing a module script failed)|Dynamically imported module .*couldn't be instantiated/u

const SCRIPT_TAG = /<script\b([^>]*)>/giu
const MODULE_TYPE = /\btype=["']module["']/iu
const SRC_ATTR = /\bsrc=["']([^"']+)["']/iu

type ReloadStorage = Pick<Storage, 'getItem' | 'setItem'>

export interface ChunkLoadRecoveryDeps {
  online?: () => boolean
  protocol?: () => string
  /** Absolute URL of the entry script a fresh index.html names; null when unknown. */
  publishedEntry?: () => Promise<string | null>
  reload?: () => void
  /** Absolute URL of the entry script this document runs. */
  runningEntry?: () => string | null
  storage?: ReloadStorage | null
}

/** A failed load of one of our own build chunks. Safari's message carries no
 *  URL; the others must point at the build's `/assets/`, so a broken plugin
 *  bundle never triggers an app reload. */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error) || !CHUNK_LOAD_ERROR.test(error.message)) {
    return false
  }

  const url = /https?:\/\/\S+|file:\/\/\S+|\/\S+/u.exec(error.message)?.[0]

  return !url || url.includes('/assets/')
}

/** The built module entry an index.html references, resolved against `base`. */
export function entryFromIndexHtml(html: string, base: string): string | null {
  for (const match of html.matchAll(SCRIPT_TAG)) {
    const attrs = match[1] ?? ''

    if (!MODULE_TYPE.test(attrs)) {
      continue
    }

    const src = SRC_ATTR.exec(attrs)?.[1]

    if (!src) {
      continue
    }

    try {
      const resolved = new URL(src, base).href

      if (resolved.includes('/assets/')) {
        return resolved
      }
    } catch {
      continue
    }
  }

  return null
}

function isHttpProtocol(protocol: string): boolean {
  return protocol === 'http:' || protocol === 'https:'
}

function sessionStore(): ReloadStorage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function documentEntry(): string | null {
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    if (script.src && script.src.includes('/assets/')) {
      return script.src
    }
  }

  return null
}

/** Fetches the URL a reload would load, so both see the same index.html. */
async function freshIndexEntry(): Promise<string | null> {
  const url = window.location.href.split('#')[0]

  try {
    const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' })

    return res.ok ? entryFromIndexHtml(await res.text(), res.url || url) : null
  } catch {
    return null
  }
}

/** The entry this tab last reloaded away from; undefined when storage throws. */
function reloadedFrom(storage: ReloadStorage): string | null | undefined {
  try {
    return storage.getItem(RELOADED_FROM_KEY)
  } catch {
    return undefined
  }
}

function markReloadedFrom(storage: ReloadStorage, entry: string): boolean {
  try {
    storage.setItem(RELOADED_FROM_KEY, entry)

    return true
  } catch {
    return false
  }
}

/** Reload into a newer Webapp build after a chunk load failure. Resolves to
 *  whether a reload started. */
export async function reloadForChunkLoadError(
  error: unknown,
  {
    online = () => navigator.onLine !== false,
    protocol = () => window.location.protocol,
    publishedEntry = freshIndexEntry,
    reload = () => window.location.reload(),
    runningEntry = documentEntry,
    storage = sessionStore()
  }: ChunkLoadRecoveryDeps = {}
): Promise<boolean> {
  // Only HTTP(S) Webapp origins can fetch a newer index.html; Electron's `file:`
  // bundle is untouched. Without storage there is no loop guard, so keep the
  // error visible instead.
  if (!isHttpProtocol(protocol()) || !storage || !isChunkLoadError(error) || !online()) {
    return false
  }

  const running = runningEntry()

  if (!running) {
    return false
  }

  const guard = reloadedFrom(storage)

  if (guard === undefined || guard === running) {
    return false
  }

  const published = await publishedEntry()

  if (!published || published === running) {
    return false
  }

  // Re-check after the fetch: a concurrent failure may already be reloading.
  if (reloadedFrom(storage) === running || !markReloadedFrom(storage, running)) {
    return false
  }

  reload()

  return true
}

/** Vite dispatches `vite:preloadError` for every failed lazy import and chunk
 *  CSS preload, including imports nobody awaits. The event is not cancelled,
 *  so the import still rejects as before when no reload happens. */
export function startChunkLoadRecovery(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
  deps: ChunkLoadRecoveryDeps = {}
): () => void {
  const onPreloadError = (event: Event) => {
    void reloadForChunkLoadError((event as Event & { payload?: unknown }).payload, deps)
  }

  target.addEventListener('vite:preloadError', onPreloadError)

  return () => {
    target.removeEventListener('vite:preloadError', onPreloadError)
  }
}
