// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResultOpenPayload, SinkReport } from '@contracts/types'
import { ResultSurface } from '@renderer/surfaces/result/ResultSurface'
import { ReviewSurface } from '@renderer/surfaces/review/ReviewSurface'
import {
  createMockGlossaeBridge,
  makeDraftView,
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

describe('ResultSurface 与 ReviewSurface 状态隔离回归', () => {
  it('ResultSurface 在追问开启前立即追平前轮 rAF 逐字推进内容', async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)

    const { emit } = createMockGlossaeBridge(async (channel) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      return null
    })

    await act(async () => {
      harness.root.render(<ResultSurface />)
      await Promise.resolve()
    })

    const longMeaning = '第一轮完整释义内容，包含结尾标记_END_MARKER_1234567890。'
    await act(async () => {
      emit('result:open', {
        requestId: 'req-1',
        baseRequestId: 'req-1',
        requestKind: 'first',
        actionId: 'explain',
        view: {
          mode: 'selection',
          origin: 'selection',
          selectionPreview: 'Term',
          hasDocumentText: false,
          hasImage: false,
          preparation: 'ready',
          layers: { l1: false, l2: false, l3: false, l4: false },
        },
      })
      emit('ai:delta', { requestId: 'req-1', type: 'text', text: '{"coreMeaning":"第一轮' })
      emit('ai:done', {
        requestId: 'req-1',
        answer: {
          title: 'Term',
          kind: 'term',
          coreMeaning: longMeaning,
          keyPoints: [],
          evidenceSpan: 'Term',
          confidence: 'high',
          alternatives: [],
          domain: null,
        },
      })
      emit('result:open', {
        requestId: 'req-2',
        baseRequestId: 'req-1',
        requestKind: 'followUp',
        actionId: 'explain',
        view: {
          mode: 'selection',
          origin: 'selection',
          selectionPreview: 'Term',
          hasDocumentText: false,
          hasImage: false,
          preparation: 'ready',
          layers: { l1: false, l2: false, l3: false, l4: false },
        },
      })
    })
    expect(harness.container.textContent).toContain('_END_MARKER_1234567890')
  })

  it('ResultSurface 追问轮次隔离首轮草稿 sinkStatus 与迟到 draft:create，主动修订入库后展示徽章', async () => {
    const openedDraftIds: string[] = []
    const revisionRequestIds: string[] = []

    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      if (channel === 'draft:createRevision') {
        revisionRequestIds.push((payload as { requestId: string }).requestId)
        return { draftId: 'draft-rev-2' }
      }
      if (channel === 'draft:open') {
        openedDraftIds.push((payload as { draftId: string }).draftId)
        return null
      }
      return null
    })

    await act(async () => {
      harness.root.render(<ResultSurface />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      emit('result:open', {
        requestId: 'req-1',
        requestKind: 'first',
        actionId: 'explain',
        view: {
          origin: 'selection',
          selectionPreview: 'MCP',
          contextBadges: [],
          canLocateSource: false,
        },
      })
      emit('ai:done', {
        requestId: 'req-1',
        answer: {
          title: 'MCP',
          kind: 'term',
          coreMeaning: '首轮释义',
          keyPoints: ['首轮要点'],
          evidenceSpan: 'MCP',
          confidence: 'high',
          alternatives: [],
          domain: 'AI',
        },
      })
      emit('draft:create', {
        requestId: 'req-1',
        draft: makeDraftView('draft-1', 'MCP', 'req-1'),
      })
    })

    await act(async () => {
      emit('result:open', {
        requestId: 'req-2',
        baseRequestId: 'req-1',
        requestKind: 'followUp',
        actionId: 'explain',
        view: {
          origin: 'selection',
          selectionPreview: 'MCP',
          contextBadges: [],
          canLocateSource: false,
        },
      })
      emit('ai:done', {
        requestId: 'req-2',
        answer: {
          title: 'MCP',
          kind: 'term',
          coreMeaning: '追问补充后的完整释义',
          keyPoints: ['追问要点'],
          evidenceSpan: 'MCP',
          confidence: 'high',
          alternatives: [],
          domain: 'AI',
        },
      })
    })

    const draft1PartialReport: SinkReport = {
      entryId: 'entry-1',
      draftId: 'draft-1',
      updatedAt: '2026-12-06T00:00:50.000Z',
      results: [
        {
          sink: 'jsonl',
          status: 'ok',
          attempts: 1,
          updatedAt: '2026-12-06T00:00:50.000Z',
          retryQueued: false,
        },
        {
          sink: 'obsidian',
          status: 'failed',
          code: 'E_SINK_WRITE_FAILED',
          attempts: 1,
          updatedAt: '2026-12-06T00:00:50.000Z',
          retryQueued: true,
        },
      ],
    }
    await act(async () => {
      emit('knowledge:sinkStatus', draft1PartialReport)
    })
    expect(harness.container.textContent).not.toContain('重试写入')

    await act(async () => {
      emit('knowledge:sinkStatus', {
        entryId: 'entry-1',
        draftId: 'draft-1',
        updatedAt: '2026-12-06T00:01:00.000Z',
        results: [
          {
            sink: 'jsonl',
            status: 'ok',
            attempts: 1,
            updatedAt: '2026-12-06T00:01:00.000Z',
            retryQueued: false,
          },
        ],
      } satisfies SinkReport)
      emit('draft:create', {
        requestId: 'req-1',
        draft: makeDraftView('draft-1', 'MCP', 'req-1'),
      })
    })

    expect(harness.container.textContent).not.toContain('已写入知识库')
    expect(harness.container.textContent).not.toContain('已自动收录至知识库')
    const updateTermBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('更新术语'),
    ) as HTMLButtonElement | undefined
    expect(updateTermBtn).toBeDefined()

    await act(async () => {
      updateTermBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(revisionRequestIds).toEqual(['req-2'])
    expect(openedDraftIds).toEqual(['draft-rev-2'])

    await act(async () => {
      emit('knowledge:sinkStatus', {
        entryId: 'entry-1',
        draftId: 'draft-rev-2',
        updatedAt: '2026-12-06T00:02:00.000Z',
        results: [
          {
            sink: 'jsonl',
            status: 'ok',
            attempts: 1,
            updatedAt: '2026-12-06T00:02:00.000Z',
            retryQueued: false,
          },
        ],
      } satisfies SinkReport)
    })
    expect(harness.container.textContent).toContain('已写入知识库')
  })

  it('ReviewSurface 切换新草稿失败时清空旧草稿状态防误批', async () => {
    const draftA = makeDraftView('draft-a', 'OldTermA')
    const emptyReport: SinkReport = {
      entryId: 'e-a',
      draftId: 'draft-a',
      updatedAt: '2026-12-06T00:00:00.000Z',
      results: [
        {
          sink: 'jsonl',
          status: 'pending',
          attempts: 0,
          updatedAt: '2026-12-06T00:00:00.000Z',
          retryQueued: false,
        },
      ],
    }

    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      if (channel === 'knowledge:list') return []
      if (channel === 'draft:get') {
        const id = (payload as { draftId: string }).draftId
        if (id === 'draft-a') return draftA
        throw { code: 'E_DRAFT_NOT_FOUND', message: '草稿 B 已不存在', retryable: false }
      }
      if (channel === 'knowledge:getSinkStatus') return emptyReport
      return null
    })

    await act(async () => {
      harness.root.render(<ReviewSurface />)
      await Promise.resolve()
    })
    await act(async () => {
      emit('draft:init', { draftId: 'draft-a' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      (harness.container.querySelector('input[aria-label="术语"]') as HTMLInputElement).value,
    ).toBe('OldTermA')

    await act(async () => {
      emit('draft:init', { draftId: 'draft-b' })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(harness.container.textContent).toContain('草稿 B 已不存在')
    expect(harness.container.querySelector('input[aria-label="术语"]')).toBeNull()
  })

  it('ResultSurface 润色结果直接展示纯文本片段（不显示分点与证据框），并提供直接复制图标按钮', async () => {
    const copiedTexts: string[] = []
    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'app:getRuntimeConfig') return makeRuntimeConfig()
      if (channel === 'result:ready') return { ok: true }
      if (channel === 'clipboard:writeText') {
        copiedTexts.push((payload as { text: string }).text)
        return null
      }
      return null
    })

    await act(async () => {
      harness.root.render(<ResultSurface />)
      await Promise.resolve()
    })

    const polishedParagraphs = '第一段润色完成的连贯文本。\n\n第二段同样保留原始段落结构。'
    await act(async () => {
      emit('result:open', {
        requestId: 'req-polish-1',
        baseRequestId: 'req-polish-1',
        requestKind: 'first',
        actionId: 'polish',
        selectionId: null,
        view: {
          mode: 'selection',
          origin: 'selection',
          hasDocumentText: false,
          hasOcrText: false,
          selectionPreview: '原始需要润色的文本',
          preparation: 'ready',
        },
      } satisfies ResultOpenPayload)
    })

    await act(async () => {
      emit('ai:done', {
        requestId: 'req-polish-1',
        answer: {
          title: '润色',
          kind: 'passage',
          coreMeaning: polishedParagraphs,
          keyPoints: ['即使兜底传入也不应展示的分点'],
          evidenceSpan: '不应展示的证据片段',
          confidence: 'high',
          alternatives: [],
          domain: '软件',
          site: null,
        },
      })
    })

    expect(harness.container.textContent).toContain('第一段润色完成的连贯文本。')
    expect(harness.container.textContent).toContain('第二段同样保留原始段落结构。')
    expect(harness.container.textContent).not.toContain('修改说明')
    expect(harness.container.textContent).not.toContain('即使兜底传入也不应展示的分点')
    expect(harness.container.textContent).not.toContain('证据片段')
    expect(harness.container.textContent).not.toContain('置信度')

    const copyBtn = harness.container.querySelector(
      'button[aria-label="复制结果"]',
    ) as HTMLButtonElement | null
    expect(copyBtn).not.toBeNull()
    expect(copyBtn!.querySelector('svg')).not.toBeNull()
    // 复制图标按钮位于助手回答气泡正下方，而非输入栏内部
    const followUpInput = harness.container.querySelector('textarea[aria-label="追问输入框"]')
    expect(followUpInput).not.toBeNull()
    expect(followUpInput!.parentElement!.contains(copyBtn)).toBe(false)

    await act(async () => {
      copyBtn!.click()
      await Promise.resolve()
    })
    expect(copiedTexts).toEqual([polishedParagraphs])
  })

  it('ResultSurface 按动作收敛回答标签与左下角快捷按钮：翻译保留单词备选与 token，隐藏置信度/领域/站点/证据及解释专属入口', async () => {
    const { emit } = createMockGlossaeBridge(async (channel) => {
      if (channel === 'app:getRuntimeConfig') {
        const base = makeRuntimeConfig()
        return {
          ...base,
          search: {
            ...base.search,
            webSearch: { mode: 'builtin', trigger: 'auto', provider: 'duckduckgo' },
          },
        }
      }
      if (channel === 'result:ready') return { ok: true }
      return null
    })

    await act(async () => {
      harness.root.render(<ResultSurface />)
      await Promise.resolve()
    })

    // 1. translate 首轮（单词）：展示译文、备选译法与 token 估算；隐藏置信度/领域/站点/说明/证据片段及「联网查证」「查术语库」按钮
    await act(async () => {
      emit('result:open', {
        requestId: 'req-tr-1',
        baseRequestId: 'req-tr-1',
        requestKind: 'first',
        actionId: 'translate',
        selectionId: null,
        view: {
          mode: 'selection',
          origin: 'selection',
          hasDocumentText: false,
          hasOcrText: false,
          selectionPreview: 'glossary',
          preparation: 'ready',
        },
      } satisfies ResultOpenPayload)
      emit('ai:started', {
        requestId: 'req-tr-1',
        modelName: 'gpt-test',
        estimatedInputTokens: 128,
      })
      emit('ai:done', {
        requestId: 'req-tr-1',
        answer: {
          title: 'glossary',
          kind: 'term',
          coreMeaning: '术语表',
          keyPoints: ['兜底传入也不应展示的说明'],
          evidenceSpan: 'glossary',
          confidence: 'high',
          alternatives: ['词汇表', '词典'],
          domain: '语言',
          site: 'github.com',
        },
      })
    })

    expect(harness.container.textContent).toContain('术语表')
    expect(harness.container.textContent).toContain('备选: 词汇表 / 词典')
    expect(harness.container.textContent).toContain('~128 tok')
    expect(harness.container.textContent).not.toContain('置信度')
    expect(harness.container.textContent).not.toContain('领域:')
    expect(harness.container.textContent).not.toContain('站点:')
    expect(harness.container.textContent).not.toContain('证据片段')
    expect(harness.container.textContent).not.toContain('兜底传入也不应展示的说明')
    expect(harness.container.querySelector('button[aria-label="联网查证"]')).toBeNull()
    expect(harness.container.querySelector('button[aria-label="查术语库"]')).toBeNull()
    // 追问区手动联网开关仍保留且在 translate 下默认关闭
    const webToggle = harness.container.querySelector(
      'button[aria-label="联网"]',
    ) as HTMLButtonElement | null
    expect(webToggle).not.toBeNull()
    expect(webToggle!.getAttribute('aria-pressed')).toBe('false')

    // 2. explain 首轮：完整展示置信度、领域、站点、证据片段、token 估算及「联网查证」「查术语库」按钮
    await act(async () => {
      emit('result:open', {
        requestId: 'req-ex-1',
        baseRequestId: 'req-ex-1',
        requestKind: 'first',
        actionId: 'explain',
        selectionId: null,
        view: {
          mode: 'selection',
          origin: 'selection',
          hasDocumentText: false,
          hasOcrText: false,
          selectionPreview: 'MCP',
          preparation: 'ready',
        },
      } satisfies ResultOpenPayload)
      emit('ai:started', {
        requestId: 'req-ex-1',
        modelName: 'gpt-test',
        estimatedInputTokens: 256,
      })
      emit('ai:done', {
        requestId: 'req-ex-1',
        answer: {
          title: 'MCP',
          kind: 'term',
          coreMeaning: 'Model Context Protocol，模型上下文协议。',
          keyPoints: ['用于连接大模型与外部工具'],
          evidenceSpan: 'MCP',
          confidence: 'high',
          alternatives: [],
          domain: 'AI',
          site: 'github.com',
        },
      })
    })

    expect(harness.container.textContent).toContain('置信度: high')
    expect(harness.container.textContent).toContain('领域: AI')
    expect(harness.container.textContent).toContain('站点: github.com')
    expect(harness.container.textContent).toContain('证据片段')
    expect(harness.container.textContent).toContain('~256 tok')
    expect(harness.container.querySelector('button[aria-label="联网查证"]')).not.toBeNull()
    expect(harness.container.querySelector('button[aria-label="查术语库"]')).not.toBeNull()

    // 3. explain 追问轮次：不再重复展示词条级置信度/领域/站点标签
    await act(async () => {
      emit('result:open', {
        requestId: 'req-ex-2',
        baseRequestId: 'req-ex-1',
        requestKind: 'followUp',
        actionId: 'explain',
        selectionId: null,
        view: {
          mode: 'selection',
          origin: 'selection',
          hasDocumentText: false,
          hasOcrText: false,
          selectionPreview: 'MCP',
          preparation: 'ready',
        },
      } satisfies ResultOpenPayload)
      emit('ai:done', {
        requestId: 'req-ex-2',
        answer: {
          title: 'MCP',
          kind: 'term',
          coreMeaning: '进一步说明其传输层支持 stdio 与 SSE。',
          keyPoints: [],
          evidenceSpan: '',
          confidence: 'medium',
          alternatives: ['不应在追问展示的备选'],
          domain: '协议',
          site: 'example.com',
        },
      })
    })

    expect(harness.container.textContent).toContain('进一步说明其传输层支持 stdio 与 SSE。')
    expect(harness.container.textContent).not.toContain('置信度: medium')
    expect(harness.container.textContent).not.toContain('领域: 协议')
    expect(harness.container.textContent).not.toContain('不应在追问展示的备选')
  })
})
