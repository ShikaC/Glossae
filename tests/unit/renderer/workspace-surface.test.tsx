// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ArchivedConversationRecord } from '@contracts/types'
import { WorkspaceSurface } from '@renderer/surfaces/workspace/WorkspaceSurface'
import {
  createMockGlossaeBridge,
  makeSettingsView,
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

function makeEmptyConversation(id: string, title: string): ArchivedConversationRecord {
  return {
    id,
    title,
    origin: 'chat',
    turnCount: 0,
    hasCaptureImage: false,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    turns: [],
  }
}

function toSummary(conv: ArchivedConversationRecord) {
  return {
    id: conv.id,
    title: conv.title,
    origin: conv.origin,
    ...(conv.primaryAction ? { primaryAction: conv.primaryAction } : {}),
    turnCount: conv.turnCount,
    hasCaptureImage: conv.hasCaptureImage,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
  }
}

async function typeAndSendMessage(container: HTMLDivElement, text: string) {
  const textarea = container.querySelector('textarea') as HTMLTextAreaElement
  expect(textarea).not.toBeNull()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(textarea, text)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const sendBtn = Array.from(container.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === '发送' || b.textContent?.includes('发送'),
  ) as HTMLButtonElement
  expect(sendBtn).toBeDefined()
  await act(async () => {
    sendBtn.click()
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('WorkspaceSurface 发送与归档竞态回归', () => {
  it.each([
    {
      name: '已有会话在 sendMessage 往返期间归档，取消在途请求且不锁死剩余会话输入',
      initialMode: 'existing' as const,
      archivedId: 'conv-a',
      requestId: 'req-archived-race',
    },
    {
      name: '空白态首条创建后在 sendMessage 返回前归档，取消在途请求且不锁死输入框',
      initialMode: 'empty' as const,
      archivedId: 'conv-new',
      requestId: 'req-new-archived',
    },
  ])('$name', async ({ initialMode, archivedId, requestId }) => {
    const convA = makeEmptyConversation('conv-a', '会话 A')
    const convB = makeEmptyConversation('conv-b', '会话 B')
    const convNew = makeEmptyConversation('conv-new', '首条新建')
    let resolveSend!: (val: { conversationId: string; requestId: string }) => void
    const cancelledRequests: string[] = []

    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'settings:get') {
        return makeSettingsView({
          activeProfileId: 'p-1',
          profiles: [
            {
              id: 'p-1',
              name: 'Model 1',
              protocol: 'openai',
              baseUrl: 'https://api.example.com/v1',
              model: 'model-1',
              vision: false,
              jsonMode: true,
              contextWindow: 16000,
              maxOutputTokens: 1024,
              temperature: 0.2,
              apiKeyLastFour: '1111',
            },
          ],
        })
      }
      if (channel === 'conversations:list') {
        return initialMode === 'existing' ? [toSummary(convA), toSummary(convB)] : []
      }
      if (channel === 'conversations:get') {
        const id = (payload as { conversationId: string }).conversationId
        return { conversation: id === 'conv-a' ? convA : convB }
      }
      if (channel === 'conversations:create') return { conversation: convNew }
      if (channel === 'conversations:sendMessage') {
        return new Promise((res) => {
          resolveSend = res as typeof resolveSend
        })
      }
      if (channel === 'conversations:archive') {
        emit('conversations:changed', initialMode === 'existing' ? [toSummary(convB)] : [])
        return null
      }
      if (channel === 'conversations:cancelMessage') {
        cancelledRequests.push((payload as { requestId: string }).requestId)
        return null
      }
      return null
    })

    await act(async () => {
      harness.root.render(<WorkspaceSurface />)
      await Promise.resolve()
      await Promise.resolve()
    })

    await typeAndSendMessage(harness.container, '测试消息')

    const archiveBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('归档会话'),
    ) as HTMLButtonElement
    expect(archiveBtn).toBeDefined()
    await act(async () => {
      archiveBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      resolveSend({ conversationId: archivedId, requestId })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(cancelledRequests).toContain(requestId)
    const textareaAfter = harness.container.querySelector('textarea') as HTMLTextAreaElement
    expect(textareaAfter.disabled).toBe(false)
  })

  it('归档写盘失败返回 E_STORE_CORRUPT 时撤销最近归档标记，该会话后续仍可正常发送消息', async () => {
    const convA = makeEmptyConversation('conv-a', '会话 A')
    const cancelledRequests: string[] = []
    let sentCount = 0

    createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'settings:get') {
        return makeSettingsView({
          activeProfileId: 'p-1',
          profiles: [
            {
              id: 'p-1',
              name: 'Model 1',
              protocol: 'openai',
              baseUrl: 'https://api.example.com/v1',
              model: 'model-1',
              vision: false,
              jsonMode: true,
              contextWindow: 16000,
              maxOutputTokens: 1024,
              temperature: 0.2,
              apiKeyLastFour: '1111',
            },
          ],
        })
      }
      if (channel === 'conversations:list') return [toSummary(convA)]
      if (channel === 'conversations:get') return { conversation: convA }
      if (channel === 'conversations:archive') {
        throw { code: 'E_STORE_CORRUPT', message: '磁盘只读', retryable: false }
      }
      if (channel === 'conversations:sendMessage') {
        sentCount += 1
        return { conversationId: 'conv-a', requestId: 'req-after-failed-archive' }
      }
      if (channel === 'conversations:cancelMessage') {
        cancelledRequests.push((payload as { requestId: string }).requestId)
        return null
      }
      return null
    })

    await act(async () => {
      harness.root.render(<WorkspaceSurface />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const archiveBtn = Array.from(harness.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('归档会话'),
    ) as HTMLButtonElement
    expect(archiveBtn).toBeDefined()
    await act(async () => {
      archiveBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    await typeAndSendMessage(harness.container, '归档失败后继续提问')
    expect(sentCount).toBe(1)
    expect(cancelledRequests).toEqual([])
  })

  it('主窗口按首轮动作对非主页面会话分类（解释/总结/润色/对话）并支持胶囊筛选与气泡下方图标复制', async () => {
    const convExplain: ArchivedConversationRecord = {
      id: 'conv-explain',
      title: '解释 RAG',
      origin: 'selection',
      primaryAction: 'explain',
      sourceApp: 'Chrome',
      turnCount: 1,
      hasCaptureImage: false,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:03:00.000Z',
      turns: [
        {
          requestId: 'r-exp',
          requestKind: 'first',
          actionId: 'explain',
          promptText: 'RAG',
          answer: {
            title: 'RAG',
            kind: 'term',
            coreMeaning: 'RAG 是检索增强生成。',
            keyPoints: [],
            evidenceSpan: 'RAG',
            confidence: 'high',
            alternatives: [],
            domain: 'AI',
          },
          createdAt: '2026-12-07T00:03:00.000Z',
        },
      ],
    }
    const convSummarize: ArchivedConversationRecord = {
      id: 'conv-summarize',
      title: '总结长文架构',
      origin: 'selection',
      primaryAction: 'summarize',
      sourceApp: 'Chrome',
      turnCount: 1,
      hasCaptureImage: false,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:02:00.000Z',
      turns: [
        {
          requestId: 'r-sum',
          requestKind: 'first',
          actionId: 'summarize',
          promptText: '长文',
          answer: {
            title: '架构',
            kind: 'document',
            coreMeaning: '总结全文要点。',
            keyPoints: ['要点 1'],
            evidenceSpan: '',
            confidence: 'high',
            alternatives: [],
            domain: null,
          },
          createdAt: '2026-12-07T00:02:00.000Z',
        },
      ],
    }
    const convPolish: ArchivedConversationRecord = {
      id: 'conv-polish',
      title: '润色项目介绍',
      origin: 'selection',
      primaryAction: 'polish',
      sourceApp: 'Chrome',
      turnCount: 1,
      hasCaptureImage: false,
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:01:00.000Z',
      turns: [
        {
          requestId: 'r-pol',
          requestKind: 'first',
          actionId: 'polish',
          promptText: '原始文本',
          answer: {
            title: '润色',
            kind: 'passage',
            coreMeaning: '第一段润色文本。\n\n第二段润色文本。',
            keyPoints: [],
            evidenceSpan: '',
            confidence: 'high',
            alternatives: [],
            domain: null,
          },
          createdAt: '2026-12-07T00:01:00.000Z',
        },
      ],
    }

    const byId = new Map([
      [convExplain.id, convExplain],
      [convSummarize.id, convSummarize],
      [convPolish.id, convPolish],
    ])
    const copiedTexts: string[] = []

    createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'settings:get') {
        return makeSettingsView({
          onboardingCompleted: true,
          activeProfileId: 'p1',
          profiles: [
            {
              id: 'p1',
              name: 'Model 1',
              protocol: 'openai',
              baseUrl: 'https://api.example.com/v1',
              model: 'model-1',
              vision: false,
              jsonMode: true,
              contextWindow: 16000,
              maxOutputTokens: 1024,
              temperature: 0.2,
              apiKeyLastFour: '1111',
            },
          ],
        })
      }
      if (channel === 'conversations:list') {
        return [toSummary(convExplain), toSummary(convSummarize), toSummary(convPolish)]
      }
      if (channel === 'conversations:get') {
        const id = (payload as { conversationId: string }).conversationId
        return { conversation: byId.get(id) ?? null }
      }
      if (channel === 'clipboard:writeText') {
        copiedTexts.push((payload as { text: string }).text)
        return null
      }
      return null
    })

    await act(async () => {
      harness.root.render(<WorkspaceSurface />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const listEl = harness.container.querySelector('[aria-label="历史会话列表"]')!
    expect(listEl.textContent).toContain('解释')
    expect(listEl.textContent).toContain('总结')
    expect(listEl.textContent).toContain('润色')
    expect(listEl.textContent).not.toContain('划词')

    // 点击“总结”分类胶囊，仅展示总结类会话
    const filterBar = harness.container.querySelector('[aria-label="按类型筛选会话"]')!
    const summarizePill = Array.from(filterBar.querySelectorAll('button')).find(
      (b) => b.textContent === '总结',
    ) as HTMLButtonElement | undefined
    expect(summarizePill).toBeDefined()
    await act(async () => {
      summarizePill!.click()
      await Promise.resolve()
    })
    expect(listEl.textContent).toContain('总结长文架构')
    expect(listEl.textContent).not.toContain('解释 RAG')
    expect(listEl.textContent).not.toContain('润色项目介绍')

    // 切回“全部”并点击当前选中会话的回答气泡正下方复制图标
    const allPill = Array.from(filterBar.querySelectorAll('button')).find(
      (b) => b.textContent === '全部',
    ) as HTMLButtonElement
    await act(async () => {
      allPill.click()
      await Promise.resolve()
    })
    const copyBtn = harness.container.querySelector(
      'button[aria-label="复制结果"]',
    ) as HTMLButtonElement | null
    expect(copyBtn).not.toBeNull()
    await act(async () => {
      copyBtn!.click()
      await Promise.resolve()
    })
    expect(copiedTexts).toEqual(['RAG 是检索增强生成。'])
  })
})
