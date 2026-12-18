// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ContribBoundary } from './boundary'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function Thrower({ error }: { error: Error }): never {
  throw error
}

describe('ContribBoundary', () => {
  it('reloads the page instead of retrying a permanently rejected lazy chunk (#172559)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onReload = vi.fn()
    const staleChunk = new TypeError(
      'Failed to fetch dynamically imported module: https://hermes-0592.agents.nousresearch.com/assets/new-agent-dialog-Do5OPMrU.js'
    )

    render(
      <ContribBoundary id="sessions" onReload={onReload}>
        <Thrower error={staleChunk} />
      </ContribBoundary>
    )

    expect(screen.getByText('“sessions” failed to render')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('reloads on a stale chunk error in chip variant too', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onReload = vi.fn()
    const staleChunk = new TypeError(
      'Failed to fetch dynamically imported module: https://hermes-0592.agents.nousresearch.com/assets/new-agent-dialog-Do5OPMrU.js'
    )

    render(
      <ContribBoundary id="sessions" onReload={onReload} variant="chip">
        <Thrower error={staleChunk} />
      </ContribBoundary>
    )

    fireEvent.click(screen.getByRole('button', { name: 'sessions' }))
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('keeps Retry reset behavior for ordinary render errors', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onReload = vi.fn()
    let shouldThrow = true

    function Flaky() {
      if (shouldThrow) {
        throw new Error('transient render error')
      }

      return <span>recovered</span>
    }

    render(
      <ContribBoundary id="sessions" onReload={onReload}>
        <Flaky />
      </ContribBoundary>
    )

    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onReload).not.toHaveBeenCalled()
    expect(screen.getByText('recovered')).toBeTruthy()
  })
})
