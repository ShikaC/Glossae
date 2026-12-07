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
})
