// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { decodePreviewTabs } from './preview'

describe('persisted preview migration', () => {
  it('upgrades a pre-PDF remote tab from binary to pdf', () => {
    const source = '/remote/.hermes/desktop-attachments/spec.pdf'

    const [restored] = decodePreviewTabs(
      JSON.stringify([
        {
          id: `file:file://${source}`,
          target: {
            binary: true,
            kind: 'file',
            label: 'spec.pdf',
            large: true,
            path: source,
            previewKind: 'binary',
            source,
            url: `file://${source}`
          }
        }
      ])
    )

    expect(restored?.target.previewKind).toBe('pdf')
  })

  it('leaves a persisted non-PDF binary tab unchanged', () => {
    const source = '/work/archive.zip'

    const [restored] = decodePreviewTabs(
      JSON.stringify([
        {
          id: `file:file://${source}`,
          target: {
            binary: true,
            kind: 'file',
            label: 'archive.zip',
            path: source,
            previewKind: 'binary',
            source,
            url: `file://${source}`
          }
        }
      ])
    )

    expect(restored?.target.previewKind).toBe('binary')
  })

  it.each(['report.pdf#notes', 'report.pdf?draft'])('treats %s as a literal filesystem path', sourceName => {
    const source = `/work/${sourceName}`

    const [restored] = decodePreviewTabs(
      JSON.stringify([
        {
          id: `file:file://${encodeURI(source)}`,
          target: {
            binary: true,
            kind: 'file',
            label: sourceName,
            path: source,
            previewKind: 'binary',
            source,
            url: `file:///work/${encodeURIComponent(sourceName)}`
          }
        }
      ])
    )

    expect(restored?.target.previewKind).toBe('binary')
  })

  it('does not overwrite a non-binary PDF preview kind', () => {
    const source = '/work/spec.pdf'

    const [restored] = decodePreviewTabs(
      JSON.stringify([
        {
          id: `file:file://${source}`,
          target: {
            kind: 'file',
            label: 'spec.pdf',
            path: source,
            previewKind: 'text',
            source,
            url: `file://${source}`
          }
        }
      ])
    )

    expect(restored?.target.previewKind).toBe('text')
  })
})

describe('cross-tab preview tab persistence (#178649)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('switching bot preview scopes never echoes stale storage over another tab’s pinned tabs', async () => {
    vi.resetModules()
    const preview = await import('./preview')

    preview.setPreviewScope('atlas')

    // Another web-view tab opens and pins a workspace preview tab on `plato`.
    const pinnedRecord = {
      plato: [
        {
          id: 'url:https://pinned.example',
          pinned: true,
          target: {
            kind: 'url',
            label: 'Pinned Docs',
            source: 'https://pinned.example',
            url: 'https://pinned.example'
          }
        }
      ]
    }
    const encoded = JSON.stringify(pinnedRecord)
    window.localStorage.setItem('hermes.desktop.previewTabs.v2', encoded)

    // Focusing another bot tab in this older window must not overwrite storage with an empty snapshot.
    preview.setPreviewScope('plato')
    const stored = JSON.parse(window.localStorage.getItem('hermes.desktop.previewTabs.v2') || '{}')
    expect(stored.plato?.map((tab: { id: string }) => tab.id)).toEqual(['url:https://pinned.example'])

    // And a storage event from the sibling tab refreshes this window's bucket cache.
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'hermes.desktop.previewTabs.v2', newValue: encoded })
    )
    preview.setPreviewScope('atlas')
    preview.setPreviewScope('plato')
    expect(preview.$previewTabs.get().map(tab => tab.id)).toEqual(['url:https://pinned.example'])
  })
})
