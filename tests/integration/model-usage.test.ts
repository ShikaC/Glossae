import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GlossaeError } from '@contracts/errors'
import type { ProviderDelta, ProviderPort, SecretPort, WindowPort } from '@core/ports/index'
import { aggregateModelUsage } from '@core/routing/index'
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

describe('模型使用量统计集成测试（持久化、真实 Token 与 IPC）', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    vi.restoreAllMocks()
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('请求管线记录真实 usage，持久化至磁盘并支持 model:getUsage / model:resetUsage', async () => {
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
    }
  })

  it('多模型按次序自动故障转移、全局用量汇总与未保存表单 model:list 发现可用模型', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-failover-'))
    tmpDirs.push(userDataDir)

    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    settingsService.updateSettings({
      profiles: [
        {
          id: 'p-first',
          name: 'Primary Model',
          protocol: 'openai',
          baseUrl: 'https://primary.example.com/v1',
          model: 'model-primary',
          contextWindow: 32768,
          maxOutputTokens: 2048,
          vision: false,
          temperature: 0.7,
          jsonMode: false,
        },
        {
          id: 'p-second',
          name: 'Backup Model',
          protocol: 'openai',
          baseUrl: 'https://backup.example.com/v1',
          model: 'model-backup',
          contextWindow: 32768,
          maxOutputTokens: 2048,
          vision: false,
          temperature: 0.7,
          jsonMode: false,
        },
      ],
      activeProfileId: 'p-first',
      apiKeyWrites: [
        { profileId: 'p-first', apiKey: 'sk-first-1111' },
        { profileId: 'p-second', apiKey: 'sk-second-2222' },
      ],
    })

    const usageService = new ModelUsageService({ userDataDir })
    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    const attemptedModels: string[] = []
    let doneResolve: (() => void) | null = null
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })

    const providerPort: ProviderPort = {
      async *stream(req): AsyncIterable<ProviderDelta> {
        attemptedModels.push(req.profile.model)
        if (req.profile.id === 'p-first') {
          throw new GlossaeError('E_PROVIDER_RATE_LIMIT', '429 rate limited')
        }
        yield {
          type: 'text',
          text: JSON.stringify({
            coreMeaning: '由备选模型成功返回的解释',
            keyPoints: ['自动切换生效'],
            evidenceSpan: 'failover test',
            title: 'failover',
            kind: 'term',
            confidence: 'high',
            alternatives: [],
            domain: null,
          }),
        }
        yield { type: 'usage', promptTokens: 400, completionTokens: 120, totalTokens: 520 }
        yield { type: 'done' }
      },
      async listModels(_profile, apiKeyOverride) {
        return apiKeyOverride ? ['deepseek-v4.1-flash', 'gpt-4o-mini'] : []
      },
      async test() {
        return { ok: true, latencyMs: 10 }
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
      id: 'sel-failover-1',
      text: 'failover test',
      sourceApp: 'Browser',
      windowTitle: 'Test',
      surface: 'external',
      bounds: { x: 10, y: 10, width: 60, height: 20 },
      capturedAt: new Date().toISOString(),
    })
    const reqId = requestPipeline.runToolbarAction({
      selectionId: 'sel-failover-1',
      actionId: 'explain',
    })
    requestPipeline.handleResultReady(reqId)
    await donePromise

    // 1. 验证按顺序先试 p-first，失败后自动切换至 p-second 并成功
    expect(attemptedModels).toEqual(['model-primary', 'model-backup'])

    // 2. 验证全局用量汇总覆盖失败的 #1 与成功的 #2
    const globalSummary = aggregateModelUsage(usageService.getAll())
    expect(globalSummary.totalRequests).toBe(2)
    expect(globalSummary.failedRequests).toBe(1)
    expect(globalSummary.successRequests).toBe(1)
    expect(globalSummary.totalTokens).toBe(520)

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
    // 3. 验证未保存表单直接凭 URL + API Key 调用 model:list
    const discovered = await router.dispatch(
      'model:list',
      {
        protocol: 'openai',
        baseUrl: 'https://opencode.ai/zen/v1',
        apiKey: 'sk-draft-key-1234',
      },
      sender,
    )
    expect(discovered.ok).toBe(true)
    if (discovered.ok) {
      expect(discovered.data).toEqual(['deepseek-v4.1-flash', 'gpt-4o-mini'])
    }

    // 4. 验证全局清零 model:resetUsage（不传 profileId）清空全部档案用量
    const resetAllRes = await router.dispatch('model:resetUsage', undefined, sender)
    expect(resetAllRes.ok).toBe(true)
    expect(aggregateModelUsage(usageService.getAll()).totalRequests).toBe(0)
  })

  it('safeStorage 密文解密失败时抛出 E_PROVIDER_AUTH 并允许故障转移至后续可用模型', () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-decrypt-fail-'))
    tmpDirs.push(userDataDir)

    const corruptCipher = 'b64:corrupt-from-other-keychain'
    const partialBrokenSecretPort: SecretPort = {
      isAvailable: () => true,
      encrypt: (p: string) =>
        p === 'sk-broken-1111' ? corruptCipher : `b64:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: (c: string) => {
        if (c === corruptCipher) {
          throw new Error(
            'Error while decrypting the ciphertext provided to safeStorage.decryptString.',
          )
        }
        return Buffer.from(c.slice(4), 'base64').toString('utf8')
      },
    }

    const settingsService = new SettingsService({
      userDataDir,
      secretPort: partialBrokenSecretPort,
    })

    settingsService.updateSettings({
      profiles: [
        {
          id: 'p-broken',
          name: 'Broken Key Model',
          protocol: 'openai',
          baseUrl: 'https://broken.example.com/v1',
          model: 'broken-model',
          contextWindow: 16384,
          maxOutputTokens: 1024,
          vision: false,
          temperature: 0.7,
          jsonMode: false,
        },
        {
          id: 'p-good',
          name: 'Good Key Model',
          protocol: 'openai',
          baseUrl: 'https://good.example.com/v1',
          model: 'good-model',
          contextWindow: 16384,
          maxOutputTokens: 1024,
          vision: false,
          temperature: 0.7,
          jsonMode: false,
        },
      ],
      activeProfileId: 'p-broken',
      apiKeyWrites: [
        { profileId: 'p-broken', apiKey: 'sk-broken-1111' },
        { profileId: 'p-good', apiKey: 'sk-good-2222' },
      ],
      webSearchApiKeyWrite: { apiKey: 'sk-broken-1111' },
    })

    // 1. 失效模型密钥返回明确 E_PROVIDER_AUTH（而非被误判为 E_PROVIDER_TIMEOUT）
    let caught: unknown
    try {
      settingsService.getDecryptedApiKey('p-broken')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(GlossaeError)
    expect((caught as GlossaeError).appError.code).toBe('E_PROVIDER_AUTH')
    expect((caught as GlossaeError).appError.message).toContain('Broken Key Model')

    // 2. 后续有效模型密钥正常解密，可供故障转移接管
    expect(settingsService.getDecryptedApiKey('p-good')).toBe('sk-good-2222')

    // 3. 联网搜索密文损坏时降级返回 null，不中断主问答流程
    expect(settingsService.getDecryptedWebSearchApiKey()).toBeNull()
  })

  it('resetProfile 与 resetAll 在写盘失败时回滚内存并抛出 E_STORE_CORRUPT，恢复后正常清零', () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-usage-fail-'))
    tmpDirs.push(userDataDir)
    const usage = new ModelUsageService({ userDataDir })
    usage.recordSuccess({
      profileId: 'p-1',
      promptTokens: 100,
      completionTokens: 50,
      estimated: false,
    })
    expect(usage.getForProfile('p-1').totalTokens).toBe(150)

    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    })
    try {
      expect(() => usage.resetProfile('p-1')).toThrow(GlossaeError)
      expect(usage.getForProfile('p-1').totalTokens).toBe(150)
      expect(() => usage.resetAll()).toThrow(GlossaeError)
      expect(usage.getForProfile('p-1').totalTokens).toBe(150)
    } finally {
      spy.mockRestore()
    }

    usage.resetAll()
    expect(usage.getForProfile('p-1').totalTokens).toBe(0)
  })
})
