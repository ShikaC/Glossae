// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SinkReport } from '@contracts/types'
import { KnowledgeBrowser } from '@renderer/surfaces/knowledge/KnowledgeBrowser'
import {
  createMockGlossaeBridge,
  makeDraftView,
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

async function openManualModalAndSubmit(container: HTMLDivElement, term: string, meaning: string) {
  const addBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('添加词条'),
  ) as HTMLButtonElement
  expect(addBtn).toBeDefined()
  await act(async () => {
    addBtn.click()
    await Promise.resolve()
  })

  const dialog = container.querySelector('[role="dialog"]') as HTMLElement | null
  expect(dialog).not.toBeNull()
  const termInput = dialog!.querySelector('input') as HTMLInputElement | null
  const meaningArea = dialog!.querySelector('textarea') as HTMLTextAreaElement | null
  expect(termInput).not.toBeNull()
  expect(meaningArea).not.toBeNull()

  await act(async () => {
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    inputSetter.call(termInput, term)
    termInput!.dispatchEvent(new Event('input', { bubbles: true }))

    const areaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    areaSetter.call(meaningArea, meaning)
    meaningArea!.dispatchEvent(new Event('input', { bubbles: true }))
  })

  const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('确认并收录'),
  ) as HTMLButtonElement
  expect(confirmBtn).toBeDefined()
  await act(async () => {
    confirmBtn.click()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('KnowledgeBrowser 手动收录 SinkReport 状态校验回归', () => {
  it.each([
    {
      name: '全部目标写入成功时切至已收录并提示手动收录成功',
      report: {
        entryId: 'entry-ok',
        draftId: 'draft-manual-1',
        updatedAt: '2026-12-07T00:00:00.000Z',
        results: [
          {
            sink: 'jsonl',
            status: 'ok',
            attempts: 1,
            updatedAt: '2026-12-07T00:00:00.000Z',
            retryQueued: false,
          },
        ],
      } satisfies SinkReport,
      expectToast: '已手动收录词条「QUIC」',
      forbidToast: '写入知识库失败',
    },
    {
      name: 'JSONL 主库写入失败时切至待审核队列并明确提示写入失败，不谎报成功',
      report: {
        entryId: 'entry-fail',
        draftId: 'draft-manual-1',
        updatedAt: '2026-12-07T00:00:00.000Z',
        results: [
          {
            sink: 'jsonl',
            status: 'failed',
            code: 'E_SINK_WRITE_FAILED',
            attempts: 1,
            updatedAt: '2026-12-07T00:00:00.000Z',
            retryQueued: true,
          },
        ],
      } satisfies SinkReport,
      expectToast: '词条「QUIC」写入知识库失败',
      forbidToast: '已手动收录词条',
    },
    {
      name: 'Obsidian 派生目标部分失败时切至待审核队列并提示部分目标同步失败',
      report: {
        entryId: 'entry-partial',
        draftId: 'draft-manual-1',
        updatedAt: '2026-12-07T00:00:00.000Z',
        results: [
          {
            sink: 'jsonl',
            status: 'ok',
            attempts: 1,
            updatedAt: '2026-12-07T00:00:00.000Z',
            retryQueued: false,
          },
          {
            sink: 'obsidian',
            status: 'failed',
            code: 'E_SINK_WRITE_FAILED',
            attempts: 1,
            updatedAt: '2026-12-07T00:00:00.000Z',
            retryQueued: true,
          },
        ],
      } satisfies SinkReport,
      expectToast: '部分目标同步失败（1/2）',
      forbidToast: '已手动收录词条',
    },
  ])('$name', async ({ report, expectToast, forbidToast }) => {
    const manualDraft = makeDraftView('draft-manual-1', 'QUIC')
    createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'knowledge:getStatus') {
        return {
          jsonlPath: '/tmp/glossary.jsonl',
          jsonlOk: true,
          draftStoreOk: true,
          sinkRetryOk: true,
          sqliteEnabled: true,
          sqlitePath: '/tmp/glossary.db',
          indexVersion: 1,
          entryCount: 0,
          draftCount: 1,
          incompleteSinkCount: 0,
          lastRebuiltAt: null,
        }
      }
      if (channel === 'knowledge:list') return []
      if (channel === 'draft:list') {
        return (payload as { status?: string } | undefined)?.status === 'draft' ? [manualDraft] : []
      }
      if (channel === 'knowledge:getSinkStatus') return report
      if (channel === 'draft:createManual') {
        return { draftId: manualDraft.id, draft: manualDraft }
      }
      if (channel === 'knowledge:approve') {
        return { reports: [report], invalid: [], skipped: 0 }
      }
      return null
    })

    await act(async () => {
      harness.root.render(<KnowledgeBrowser isZh />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await openManualModalAndSubmit(harness.container, 'QUIC', '基于 UDP 的低延迟传输协议')
    expect(harness.container.textContent).toContain(expectToast)
    expect(harness.container.textContent).not.toContain(forbidToast)
  })
})
