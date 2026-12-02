import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderDelta, ProviderPort, SecretPort, WindowPort } from '@core/ports/index'
import { createAppIpcRouter } from '@main/ipc/handlers'
import { RequestPipelineService } from '@main/services/requests'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'
import { ModelUsageService } from '@main/services/usage'

class FakeSecretPort implements SecretPort {
  isAvailable = () => true
  encrypt = (p: string) => `enc:${p}`
  decrypt = (c: string) => c.slice(4)
}

class FakeWindowPort implements WindowPort {
  async getActiveWindow() {
    return null
  }

  async activateWindow(): Promise<boolean> {
    return true
  }
}

describe('模型使用量统计集成测试（持久化、真实/估算 Token、费用与 IPC）', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('请求管线记录真实 usage 与按单价估算的费用，持久化至磁盘并支持 model:getUsage / model:resetUsage', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-usage-'))
    tmpDirs.push(userDataDir)

    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    settingsService.updateSettings({
      profiles: [
        {
          id: 'p-main',
          name: 'DeepSeek Flash',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'deepseek-flash',
          contextWindow: 32768,
          maxOutputTokens: 2048,
          vision: false,
          temperature: 0.7,
          jsonMode: false,
          pricing: {
            inputPerMillion: 1,
            outputPerMillion: 4,
            currency: 'USD',
          },
        },
      ],
      activeProfileId: 'p-main',
      apiKeyWrites: [{ profileId: 'p-main', apiKey: 'sk-test-usage-9999' }],
    })

    const usageService = new ModelUsageService({ userDataDir })
    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    let doneResolve: (() => void) | null = null
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })

    const providerPort: ProviderPort = {
      async *stream(): AsyncIterable<ProviderDelta> {
        yield {
          type: 'text',
          text: JSON.stringify({
            coreMeaning: '测试解释内容',
            keyPoints: ['要点一'],
            evidenceSpan: 'hello world',
            title: 'hello',
            kind: 'term',
            confidence: 'high',
            alternatives: [],
            domain: null,
          }),
        }
        yield {
          type: 'usage',
          promptTokens: 2000,
          completionTokens: 500,
          totalTokens: 2500,
        }
        yield { type: 'done' }
      },
      async listModels() {
        return ['deepseek-flash']
      },
      async test() {
        return { ok: true, latencyMs: 5 }
      },
    }

    const requestPipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort,
      windowPort: new FakeWindowPort(),
      usageService,
      callbacks: {
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: () => doneResolve?.(),
        sendAiError: () => doneResolve?.(),
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
      },
    })

    selectionService.handleSelectionDetected({
      id: 'sel-usage-1',
      text: 'hello world',
      sourceApp: 'Safari',
      windowTitle: 'Test',
      surface: 'external',
      bounds: { x: 100, y: 100, width: 80, height: 20 },
      capturedAt: new Date().toISOString(),
    })

    const reqId = requestPipeline.runToolbarAction({
      actionId: 'explain',
      selectionId: 'sel-usage-1',
    })
    requestPipeline.handleResultReady(reqId)
    await donePromise

    // 验证内存与磁盘持久化一致
    const reloadedUsage = new ModelUsageService({ userDataDir })
    const stats = reloadedUsage.getForProfile('p-main')
    expect(stats.totalRequests).toBe(1)
    expect(stats.successRequests).toBe(1)
    expect(stats.failedRequests).toBe(0)
    expect(stats.promptTokens).toBe(2000)
    expect(stats.completionTokens).toBe(500)
    expect(stats.totalTokens).toBe(2500)
    expect(stats.hasEstimatedTokens).toBe(false)
    expect(stats.hasCostData).toBe(true)
    expect(stats.estimatedCost).toBeCloseTo(0.004, 6)

    // 验证 IPC 通道 model:getUsage 与 model:resetUsage
    const router = createAppIpcRouter({
      userDataDir,
      settingsService,
      permissionPort: {
        getStatus: () => ({ accessibility: 'granted', screen: 'granted' }),
        request: async () => ({ accessibility: 'granted', screen: 'granted' }),
      },
      providerPort,
      selectionService,
      requestPipeline,
      usageService,
      openSettingsWindow: () => undefined,
      openPath: async () => '',
      openExternal: async () => undefined,
      writeClipboardText: () => undefined,
      pickDirectory: async () => null,
    })

    const sender = { senderId: 1, surface: 'settings' as const }
    const fetched = await router.dispatch('model:getUsage', undefined, sender)
    expect(fetched.ok).toBe(true)
    if (fetched.ok) {
      expect(fetched.data.byProfile['p-main']?.totalTokens).toBe(2500)
    }

    const reset = await router.dispatch('model:resetUsage', { profileId: 'p-main' }, sender)
    expect(reset.ok).toBe(true)
    if (reset.ok) {
      expect(reset.data.stats.totalRequests).toBe(0)
      expect(reset.data.stats.totalTokens).toBe(0)
      expect(reset.data.stats.estimatedCost).toBe(0)
    }
  })
})
