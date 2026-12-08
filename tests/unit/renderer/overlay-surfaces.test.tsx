// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SelectionSnapshot } from '@contracts/types'
import { CaptureSurface } from '@renderer/surfaces/capture/CaptureSurface'
import { SearchSurface } from '@renderer/surfaces/search/SearchSurface'
import { ToolbarSurface } from '@renderer/surfaces/toolbar/ToolbarSurface'
import {
  createMockGlossaeBridge,
  makeRuntimeConfig,
  setupRendererDom,
  type RendererTestHarness,
} from './_helpers'

let harness: RendererTestHarness

beforeEach(() => {
  harness = setupRendererDom()
})

afterEach(async () => {
  await harness.cleanup()
})

describe('浮层 Surface 交互回归（Toolbar / Search / Capture）', () => {
  it('ToolbarSurface 双击动作按钮仅触发单次 toolbar:run', async () => {
    const runCalls: unknown[] = []
    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      if (channel === 'toolbar:run') {
        runCalls.push(payload)
        return new Promise(() => undefined)
      }
      return null
    })

    await act(async () => {
      harness.root.render(<ToolbarSurface />)
      await Promise.resolve()
    })
    const snap: SelectionSnapshot = {
      id: 'sel-double-click',
      text: 'Glossae',
      sourceApp: 'Browser',
      surface: 'external',
      bounds: { x: 10, y: 10, width: 50, height: 20 },
      capturedAt: '2026-12-06T00:00:00.000Z',
    }
    await act(async () => {
      emit('selection:changed', snap)
    })
    const explainBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('解释'),
    ) as HTMLButtonElement
    act(() => {
      explainBtn.click()
      explainBtn.click()
    })
    expect(runCalls).toHaveLength(1)
  })

  it('SearchSurface 打开提取预览后发生页内跳转时主动补发 closePreview', async () => {
    const closePreviewCalls: unknown[] = []
    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      if (
        channel === 'search:extract' &&
        (payload as { action?: string })?.action === 'closePreview'
      ) {
        closePreviewCalls.push(payload)
      }
      return null
    })

    await act(async () => {
      harness.root.render(<SearchSurface />)
      await Promise.resolve()
    })
    await act(async () => {
      emit('search:state', {
        query: 'test',
        engineId: 'bing',
        url: 'https://example.com/a',
        title: 'Page A',
        canGoBack: false,
        canGoForward: false,
        loading: false,
        failed: false,
        lastUrl: 'https://example.com/a',
      })
      emit('search:extracted', { title: 'Page A', url: 'https://example.com/a', text: 'Body A' })
    })
    await act(async () => {
      emit('search:state', {
        query: 'test',
        engineId: 'bing',
        url: 'https://example.com/b',
        title: 'Page B',
        canGoBack: true,
        canGoForward: false,
        loading: false,
        failed: false,
        lastUrl: 'https://example.com/b',
      })
    })
    expect(closePreviewCalls).toHaveLength(1)
  })

  it('CaptureSurface 框选拖拽途中窗口失焦自动清理悬挂选框', async () => {
    const { emit } = createMockGlossaeBridge(async (channel) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      return null
    })

    await act(async () => {
      harness.root.render(<CaptureSurface />)
      await Promise.resolve()
    })
    await act(async () => {
      emit('capture:start', {
        session: {
          sessionId: 'cap-blur-1',
          mode: 'region',
          displays: [
            {
              displayId: 1,
              bounds: { x: 0, y: 0, width: 1440, height: 900 },
              workArea: { x: 0, y: 0, width: 1440, height: 900 },
              scaleFactor: 1,
              isPrimary: true,
            },
          ],
          startedAt: '2026-12-06T00:00:00.000Z',
        },
      })
      emit('capture:activate', { sessionId: 'cap-blur-1', displayId: 1 })
    })

    const overlay = harness.container.firstElementChild as HTMLElement
    await act(async () => {
      overlay.dispatchEvent(
        new MouseEvent('pointerdown', { button: 0, clientX: 20, clientY: 20, bubbles: true }),
      )
    })
    await act(async () => {
      overlay.dispatchEvent(
        new MouseEvent('pointermove', { clientX: 160, clientY: 140, bubbles: true }),
      )
    })
    expect(harness.container.textContent).toContain('140 × 120')

    await act(async () => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(harness.container.textContent).not.toContain('140 × 120')
  })
})
