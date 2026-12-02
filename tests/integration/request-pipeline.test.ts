import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AiDeltaPayload,
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  ResultOpenPayload,
} from '@contracts/types'
import type {
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  SecretPort,
  WindowPort,
} from '@core/ports/index'
import { createAppIpcRouter } from '@main/ipc/handlers'
import { RequestPipelineService } from '@main/services/requests'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'

class FakeSecretPort implements SecretPort {
  isAvailable = () => true
  encrypt = (p: string) => `enc:${p}`
  decrypt = (c: string) => c.slice(4)
}

class FakeWindowPort implements WindowPort {
  activatedHandles: unknown[] = []
  allowActivate = true

  async getActiveWindow() {
    return null
  }

  async activateWindow(handle: unknown): Promise<boolean> {
    if (!this.allowActivate) return false
    this.activatedHandles.push(handle)
    return true
  }
}

class ScriptedProvider implements ProviderPort {
  private readonly scripts: Array<
    (req: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderDelta>
  >
  callCount = 0
  requests: ProviderRequest[] = []

  constructor(
    scripts: Array<(req: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderDelta>>,
  ) {
    this.scripts = scripts
  }

  async *stream(req: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderDelta> {
    this.requests.push(req)
    const idx = Math.min(this.callCount, this.scripts.length - 1)
    this.callCount += 1
    const fn = this.scripts[idx]
    if (!fn) return
    yield* fn(req, signal)
  }

  async listModels() {
    return ['fake-model']
  }

  async test() {
    return { ok: true, latencyMs: 5, models: ['fake-model'] }
  }
}

const tempDirs: string[] = []

function setupHarness(
  scripts: Array<(req: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderDelta>>,
  options?: { readyTimeoutMs?: number },
) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-m1a-'))
  tempDirs.push(userDataDir)

  const settingsService = new SettingsService({
    userDataDir,
    secretPort: new FakeSecretPort(),
  })

  settingsService.updateSettings({
    profiles: [
      {
        id: 'p1',
        name: 'Fake Model',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'fake-model',
        contextWindow: 8192,
        maxOutputTokens: 2048,
        vision: false,
        temperature: 0.7,
        jsonMode: false,
      },
    ],
    activeProfileId: 'p1',
    apiKeyWrites: [{ profileId: 'p1', apiKey: 'sk-fake-1234' }],
  })

  const events = {
    opens: [] as ResultOpenPayload[],
    started: [] as AiStartedPayload[],
    deltas: [] as AiDeltaPayload[],
    done: [] as AiDonePayload[],
    errors: [] as AiErrorPayload[],
    panelClosed: 0,
    clipboard: [] as string[],
  }

  const selectionService = new SelectionContextService({
    settingsService,
    onSelectionShow: () => undefined,
    onContextChanged: () => undefined,
    onToolbarHide: () => undefined,
  })

  const provider = new ScriptedProvider(scripts)
  const windowPort = new FakeWindowPort()

  const requestPipeline = new RequestPipelineService({
    settingsService,
    selectionService,
    providerPort: provider,
    windowPort,
    readyTimeoutMs: options?.readyTimeoutMs ?? 500,
    callbacks: {
      openResultPanel: (payload) => events.opens.push(payload),
      closeResultPanel: () => {
        events.panelClosed += 1
      },
      hideToolbar: () => undefined,
      sendAiStarted: (p) => events.started.push(p),
      sendAiDelta: (p) => events.deltas.push(p),
      sendAiDone: (p) => events.done.push(p),
      sendAiError: (p) => events.errors.push(p),
      writeClipboardText: (t) => events.clipboard.push(t),
      openExternalUrl: async () => undefined,
    },
  })

  const router = createAppIpcRouter({
    userDataDir,
    settingsService,
    permissionPort: {
      getStatus: () => ({ accessibility: 'granted', screen: 'granted' }),
      request: async () => ({ accessibility: 'granted', screen: 'granted' }),
    },
    providerPort: provider,
    selectionService,
    requestPipeline,
    openSettingsWindow: () => undefined,
    openPath: async () => '',
    openExternal: async () => undefined,
    writeClipboardText: (t) => events.clipboard.push(t),
    pickDirectory: async () => null,
  })

  return {
    settingsService,
    selectionService,
    requestPipeline,
    provider,
    windowPort,
    router,
    events,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('M1a 统一请求管线集成测试', () => {
  it('AC-59/AC-65/AC-58/AC-39/AC-55: 语境更新 -> 冻结 -> result:ready 握手 -> 流式完成 -> 追问 -> 来源定位', async () => {
    const firstJson = JSON.stringify({
      title: 'muse',
      kind: 'term',
      coreMeaning: '指代某款编码模型',
      keyPoints: ['出现于 Linux.do 论坛'],
      evidenceSpan: '最近在用 muse 写代码',
      confidence: 'high',
      alternatives: [],
      domain: 'linux.do',
    })
    const followUpJson = JSON.stringify({
      title: 'muse',
      kind: 'term',
      coreMeaning: '补充说明：支持长上下文',
      keyPoints: [],
      evidenceSpan: '最近在用 muse 写代码',
      confidence: 'high',
      alternatives: [],
      domain: 'linux.do',
    })

    const { selectionService, router, events, windowPort } = setupHarness([
      async function* () {
        yield { type: 'text', text: firstJson.slice(0, 30) }
        yield { type: 'text', text: firstJson.slice(30) }
        yield { type: 'done' }
      },
      async function* () {
        yield { type: 'text', text: followUpJson }
        yield { type: 'done' }
      },
    ])

    const toolbar = { senderId: 1, surface: 'toolbar' as const }
    const result = { senderId: 2, surface: 'result' as const }

    // 1. 选区触发并修改 L1
    selectionService.handleSelectionDetected(
      {
        id: 'sel-1',
        text: '最近在用 muse 写代码',
        sourceApp: 'Safari',
        windowTitle: 'Linux.do 讨论区',
        surface: 'external',
        capturedAt: '2026-12-01T00:00:00Z',
      },
      { pid: 1234, windowId: 99 },
    )

    const updOk = await router.dispatch(
      'context:update',
      { selectionId: 'sel-1', layer: 'l1', windowTitle: 'Linux.do AI 版块' },
      toolbar,
    )
    expect(updOk.ok).toBe(true)

    // 2. 点击解释动作 -> 语境冻结；result:ready 前不发送 ai:*
    const runRes = await router.dispatch(
      'toolbar:run',
      { actionId: 'explain', selectionId: 'sel-1' },
      toolbar,
    )
    expect(runRes.ok).toBe(true)
    expect(events.opens).toHaveLength(1)
    expect(events.started).toHaveLength(0)

    const frozenUpd = await router.dispatch(
      'context:update',
      { selectionId: 'sel-1', layer: 'l0', text: '被篡改' },
      toolbar,
    )
    expect(frozenUpd.ok).toBe(false)
    if (!frozenUpd.ok) expect(frozenUpd.error.code).toBe('E_CONTEXT_FROZEN')

    // 3. 发送 result:ready 启动流式并完成
    const firstReqId = events.opens[0]!.requestId
    await router.dispatch('result:ready', { requestId: firstReqId }, result)
    await waitFor(() => events.done.length === 1)

    expect(events.started).toHaveLength(1)
    expect(events.deltas.length).toBeGreaterThanOrEqual(2)
    expect(events.done[0]!.answer.coreMeaning).toBe('指代某款编码模型')

    // 4. 追问复用首轮语境与历史（AC-58）
    const fuRes = await router.dispatch(
      'result:followUp',
      { baseRequestId: firstReqId, instruction: '它支持多大上下文？' },
      result,
    )
    expect(fuRes.ok).toBe(true)
    expect(events.opens).toHaveLength(2)
    expect(events.opens[1]!.requestKind).toBe('followUp')

    const followUpReqId = events.opens[1]!.requestId
    await router.dispatch('result:ready', { requestId: followUpReqId }, result)
    await waitFor(() => events.done.length === 2)
    expect(events.done[1]!.answer.coreMeaning).toContain('长上下文')

    // 5. 定位原文与回到原文（AC-39 / AC-55）
    const copyEv = await router.dispatch(
      'result:revealSource',
      { requestId: firstReqId, mode: 'copyEvidence' },
      result,
    )
    expect(copyEv).toEqual({ ok: true, data: { target: 'clipboard' } })
    expect(events.clipboard).toContain('最近在用 muse 写代码')

    const activateRes = await router.dispatch(
      'result:revealSource',
      { requestId: firstReqId, mode: 'activate' },
      result,
    )
    expect(activateRes).toEqual({ ok: true, data: { target: 'window' } })
    expect(windowPort.activatedHandles).toHaveLength(1)

    // 来源窗口已关闭时返回 E_SOURCE_WINDOW_UNAVAILABLE
    windowPort.allowActivate = false
    const unavailable = await router.dispatch(
      'result:revealSource',
      { requestId: firstReqId, mode: 'openOriginal' },
      result,
    )
    expect(unavailable.ok).toBe(false)
    if (!unavailable.ok) expect(unavailable.error.code).toBe('E_SOURCE_WINDOW_UNAVAILABLE')
  })

  it('AC-12 & AC-70: 取消生成返回 interrupted=true，支持 result:retry 复用同一 requestId；面板重载不自动 retry', async () => {
    const completeJson = JSON.stringify({
      title: 'muse',
      kind: 'term',
      coreMeaning: '重试后的完整释义',
      keyPoints: [],
      evidenceSpan: 'muse',
      confidence: 'high',
      alternatives: [],
      domain: null,
    })

    const { selectionService, requestPipeline, router, events } = setupHarness([
      async function* (_req, signal) {
        yield { type: 'text', text: '{"title":"muse","coreMeaning":"已生成一半' }
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
      async function* () {
        yield { type: 'text', text: completeJson }
        yield { type: 'done' }
      },
    ])

    const toolbar = { senderId: 1, surface: 'toolbar' as const }
    const result = { senderId: 2, surface: 'result' as const }

    selectionService.handleSelectionDetected({
      id: 'sel-cancel',
      text: 'muse',
      sourceApp: 'Notes',
      surface: 'external',
      capturedAt: '2026-12-01T00:00:00Z',
    })

    await router.dispatch(
      'toolbar:run',
      { actionId: 'explain', selectionId: 'sel-cancel' },
      toolbar,
    )
    const reqId = events.opens[0]!.requestId
    await router.dispatch('result:ready', { requestId: reqId }, result)
    await waitFor(() => events.deltas.length === 1)

    // 取消流式生成 -> 下发 interrupted = true 的 ai:done
    await router.dispatch('ai:cancel', { requestId: reqId }, result)
    expect(events.done).toHaveLength(1)
    expect(events.done[0]!.answer.interrupted).toBe(true)
    expect(events.done[0]!.answer.coreMeaning).toBe('已生成一半')

    // 重载结果面板 -> 重发 result:open，再次 result:ready 后重发同一个 interrupted=true 的 ai:done，不自动 retry
    requestPipeline.handleResultPanelReloaded()
    expect(events.opens).toHaveLength(2)
    await router.dispatch('result:ready', { requestId: reqId }, result)
    expect(events.done).toHaveLength(2)
    expect(events.done[1]!.answer.interrupted).toBe(true)

    // 用户显式点击 result:retry -> 沿用同一 requestId 并清除 interrupted
    const retryRes = await router.dispatch('result:retry', { requestId: reqId }, result)
    expect(retryRes.ok).toBe(true)
    await waitFor(() => events.done.length === 3)
    expect(events.done[2]!.requestId).toBe(reqId)
    expect(events.done[2]!.answer.interrupted).toBeUndefined()
    expect(events.done[2]!.answer.coreMeaning).toBe('重试后的完整释义')

    // 已正常完成的请求不允许再次 retry
    const retryAfterDone = await router.dispatch('result:retry', { requestId: reqId }, result)
    expect(retryAfterDone.ok).toBe(false)
    if (!retryAfterDone.ok) expect(retryAfterDone.error.code).toBe('E_REQUEST_STATE')
  })

  it('AC-59: result:ready 握手超时后自动释放对话并关闭结果面板', async () => {
    const { selectionService, router, events } = setupHarness([], { readyTimeoutMs: 40 })
    const toolbar = { senderId: 1, surface: 'toolbar' as const }
    const result = { senderId: 2, surface: 'result' as const }

    selectionService.handleSelectionDetected({
      id: 'sel-timeout',
      text: 'timeout-term',
      sourceApp: 'Notes',
      surface: 'external',
      capturedAt: '2026-12-01T00:00:00Z',
    })

    await router.dispatch(
      'toolbar:run',
      { actionId: 'explain', selectionId: 'sel-timeout' },
      toolbar,
    )
    const reqId = events.opens[0]!.requestId

    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(events.panelClosed).toBe(1)

    const lateReady = await router.dispatch('result:ready', { requestId: reqId }, result)
    expect(lateReady.ok).toBe(false)
    if (!lateReady.ok) expect(lateReady.error.code).toBe('E_REQUEST_STATE')
  })

  it('证据不匹配时触发最多 1 次模型修复重试；仍不匹配时降为低置信度并标记 evidenceUnverified', async () => {
    const badEvidence = JSON.stringify({
      title: 'muse',
      kind: 'term',
      coreMeaning: '含义',
      keyPoints: [],
      evidenceSpan: '这段原文根本不存在于语境中',
      confidence: 'high',
      alternatives: [],
      domain: null,
    })

    const { selectionService, provider, router, events } = setupHarness([
      async function* () {
        yield { type: 'text', text: badEvidence }
        yield { type: 'done' }
      },
      async function* () {
        yield { type: 'text', text: badEvidence }
        yield { type: 'done' }
      },
    ])

    const toolbar = { senderId: 1, surface: 'toolbar' as const }
    const result = { senderId: 2, surface: 'result' as const }

    selectionService.handleSelectionDetected({
      id: 'sel-ev',
      text: '真实原文只有 muse',
      sourceApp: 'Notes',
      surface: 'external',
      capturedAt: '2026-12-01T00:00:00Z',
    })

    await router.dispatch('toolbar:run', { actionId: 'explain', selectionId: 'sel-ev' }, toolbar)
    const reqId = events.opens[0]!.requestId
    await router.dispatch('result:ready', { requestId: reqId }, result)
    await waitFor(() => events.done.length === 1)

    expect(provider.callCount).toBe(2)
    expect(events.done[0]!.answer.confidence).toBe('low')
    expect(events.done[0]!.answer.evidenceUnverified).toBe(true)
  })

  it('selectionTriggerMode 正确门控自动划词与快捷键触发', () => {
    const { settingsService, selectionService } = setupHarness([])
    const snap = {
      id: 'sel-mode',
      text: 'muse',
      sourceApp: 'Safari',
      surface: 'external' as const,
      capturedAt: '2026-12-02T00:00:00Z',
    }

    settingsService.updateSettings({ selectionTriggerMode: 'hotkey' })
    expect(selectionService.handleSelectionDetected(snap)).toBe(false)
    expect(selectionService.handleSelectionDetected(snap, undefined, { viaHotkey: true })).toBe(
      true,
    )

    settingsService.updateSettings({ selectionTriggerMode: 'auto' })
    expect(selectionService.handleSelectionDetected(snap, undefined, { viaHotkey: true })).toBe(
      false,
    )
    expect(selectionService.handleSelectionDetected(snap)).toBe(true)

    settingsService.updateSettings({ selectionTriggerMode: 'both' })
    expect(selectionService.handleSelectionDetected(snap)).toBe(true)
    expect(selectionService.handleSelectionDetected(snap, undefined, { viaHotkey: true })).toBe(
      true,
    )
  })
})

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for async pipeline condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
