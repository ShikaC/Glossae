import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GlossaeError } from '@contracts/errors'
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
import { ConversationArchiveService } from '@main/services/conversations'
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
      { pid: 1234, windowId: '99' },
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

  it('SelectionContextService 跨平台归一化隐私黑名单，并在异步 L2、编辑层、冻结与 Abort 竞态下保持一致', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-sel-race-'))
    tempDirs.push(userDataDir)
    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })
    settingsService.updateSettings({
      excludedApps: ['1Password', 'Bitwarden.app', 'keepassxc.exe'],
    })

    let shownCount = 0
    let resolveL2!: (val: { surrounding: string | null }) => void
    const contextChanges: string[] = []
    let activeDuringCapture = false

    const svc = new SelectionContextService({
      settingsService,
      onSelectionShow: () => {
        shownCount += 1
      },
      onContextChanged: (ctx) => {
        if (ctx.surrounding) contextChanges.push(ctx.surrounding)
      },
      onToolbarHide: () => undefined,
      captureSurroundingL2: (sel) => {
        activeDuringCapture = svc.isSelectionActive(sel.id)
        return new Promise((resolve) => {
          resolveL2 = resolve
        })
      },
    })

    // 1. 隐私黑名单跨平台归一化
    expect(
      svc.isExcludedWindowInfo({
        appName: '1Password Password Manager',
        executableName: '1Password.exe',
      }),
    ).toBe(true)
    expect(svc.isExcludedWindowInfo({ appName: 'KeePassXC', executableName: 'KeePassXC' })).toBe(
      true,
    )
    expect(
      svc.handleSelectionDetected({
        id: 'sel-blocked',
        text: 'secret',
        sourceApp: 'Bitwarden',
        surface: 'external',
        capturedAt: new Date().toISOString(),
      }),
    ).toBe(false)
    expect(shownCount).toBe(0)

    // 2. 启动 L2 时 isSelectionActive 立即为 true，编辑 L1 后不丢失 L2 回填
    svc.handleSelectionDetected({
      id: 'sel-1',
      text: 'Kubernetes',
      surface: 'external',
      sourceApp: 'Safari',
      windowTitle: 'Docs',
      capturedAt: new Date().toISOString(),
    })
    expect(activeDuringCapture).toBe(true)
    svc.updateContextLayer({ selectionId: 'sel-1', layer: 'l1', enabled: false })
    resolveL2({ surrounding: 'Kubernetes schedules containerized workloads.' })
    await waitFor(() => contextChanges.includes('Kubernetes schedules containerized workloads.'))

    // 3. freezeForRun 后 L2 完成仍可被 waitForPendingL2 取回
    svc.handleSelectionDetected({
      id: 'sel-2',
      text: 'Raft',
      surface: 'external',
      sourceApp: 'Safari',
      windowTitle: 'Paper',
      capturedAt: new Date().toISOString(),
    })
    svc.freezeForRun('sel-2')
    resolveL2({ surrounding: 'Raft is a consensus algorithm.' })
    const waited = await svc.waitForPendingL2('sel-2', 500)
    expect(waited.timedOut).toBe(false)
    expect(waited.surrounding).toBe('Raft is a consensus algorithm.')

    // 4. 用户手写 L2 后清除挂起态；AbortSignal 立即唤醒等待
    svc.handleSelectionDetected({
      id: 'sel-3',
      text: 'Zero-Copy',
      sourceApp: 'Safari',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    svc.updateContextLayer({
      selectionId: 'sel-3',
      layer: 'l2',
      enabled: true,
      surrounding: '用户手写的前后文',
    })
    expect(svc.hasPendingL2('sel-3')).toBe(false)

    svc.handleSelectionDetected({
      id: 'sel-4',
      text: 'Consensus',
      sourceApp: 'Safari',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    const ac = new AbortController()
    const t0 = performance.now()
    setTimeout(() => ac.abort(), 30)
    const abortedWait = await svc.waitForPendingL2('sel-4', 2000, ac.signal)
    expect(abortedWait.timedOut).toBe(false)
    expect(performance.now() - t0).toBeLessThan(500)
    resolveL2({ surrounding: null })
  })

  it('视觉 failover 隔离失败候选 OCR 原文，工作台续聊保留历史文档并在纯文本 failover 时剥离截图', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-failover-ws-'))
    tempDirs.push(dir)
    const settingsService = new SettingsService({
      userDataDir: dir,
      secretPort: new FakeSecretPort(),
    })
    settingsService.updateSettings({
      onboardingCompleted: true,
      archive: { enabled: true, saveCaptureImages: true },
      profiles: [
        {
          id: 'p-non-vision',
          name: 'TextOnly',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'text-only',
          vision: false,
          jsonMode: true,
          contextWindow: 16000,
          maxOutputTokens: 1024,
          temperature: 0.2,
        },
        {
          id: 'p-vision',
          name: 'VisionModel',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'vision-pro',
          vision: true,
          jsonMode: true,
          contextWindow: 16000,
          maxOutputTokens: 1024,
          temperature: 0.2,
        },
      ],
      apiKeyWrites: [
        { profileId: 'p-non-vision', apiKey: 'sk-text-only-123456' },
        { profileId: 'p-vision', apiKey: 'sk-vision-pro-123456' },
      ],
      activeProfileId: 'p-non-vision',
    })

    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })
    const archive = new ConversationArchiveService({ userDataDir: dir, settingsService })

    // 1. 截图解释：候选 A（非视觉）拉起 OCR 后失败 -> failover 到候选 B（视觉）成功，最终答案不含候选 A 的 OCR 文本
    const seenModels: string[] = []
    let doneAnswer: { ocrText?: string; coreMeaning: string } | null = null
    const captureProvider: ProviderPort = {
      async *stream(req) {
        seenModels.push(req.profile.model)
        if (req.profile.model === 'text-only') {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', 'text-only failed', { retryable: true })
        }
        yield {
          type: 'text',
          text: JSON.stringify({
            title: '视觉解析',
            kind: 'term',
            coreMeaning: '来自视觉模型的直接解析结果',
            keyPoints: ['要点'],
            evidenceSpan: '视觉解析',
            confidence: 'high',
            alternatives: [],
            domain: '技术',
          }),
        }
        yield { type: 'done' }
      },
      async listModels() {
        return []
      },
      async test() {
        return { ok: true, latencyMs: 5 }
      },
    }

    const capturePipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort: captureProvider,
      windowPort: new FakeWindowPort(),
      callbacks: {
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: ({ answer }) => {
          doneAnswer = answer
        },
        sendAiError: () => undefined,
        resolveOcrForVisionFallback: async () => '来自失败候选的敏感 OCR 原文',
      },
    })

    const capReqId = capturePipeline.runCaptureAction({
      captureSessionId: 'cap-1',
      context: {
        id: 'ctx-cap-1',
        selection: '',
        mode: 'selection',
        origin: 'capture',
        sourceApp: 'Preview',
        windowTitle: 'Doc',
        captureSessionId: 'cap-1',
        budgetTokens: 1200,
        layers: { l1: true, l2: false, l3: false, l4: false },
        capturedAt: new Date().toISOString(),
      },
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      originalImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      ocrText: null,
      includeImage: true,
    })
    capturePipeline.handleResultReady(capReqId)
    await waitFor(() => doneAnswer !== null)
    expect(seenModels).toEqual(['text-only', 'vision-pro'])
    expect(doneAnswer!.coreMeaning).toBe('来自视觉模型的直接解析结果')
    expect(doneAnswer!.ocrText).toBeUndefined()
    capturePipeline.disposeAll()

    // 2. 工作台续聊：保留历史文档、关闭自动留档仍持久化既有会话，且视觉转纯文本 failover 不携带截图
    archive.upsertTurn({
      conversationId: 'doc-conv-1',
      origin: 'page',
      selectionText: 'Doc Title',
      documentText: 'UNIQUE_DOCUMENT_BODY_SECRET_TOKEN_XYZ',
      turn: {
        requestId: 'r-init',
        requestKind: 'first',
        actionId: 'explain',
        promptText: 'Doc Title',
        answer: {
          title: 'Doc Title',
          kind: 'term',
          coreMeaning: '首轮总结',
          keyPoints: [],
          evidenceSpan: 'Doc Title',
          confidence: 'high',
          alternatives: [],
          domain: 'AI',
        },
        createdAt: '2026-12-06T00:00:00.000Z',
      },
    })
    archive.upsertTurn({
      conversationId: 'cap-conv-failover',
      origin: 'capture',
      selectionText: 'Architecture Diagram',
      captureImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      turn: {
        requestId: 'r-0',
        requestKind: 'first',
        actionId: 'explain',
        promptText: '解释截图',
        answer: {
          title: 'Diagram',
          kind: 'term',
          coreMeaning: '首轮视觉解读',
          keyPoints: [],
          evidenceSpan: 'Architecture Diagram',
          confidence: 'high',
          alternatives: [],
          domain: 'AI',
        },
        createdAt: '2026-12-06T00:00:00.000Z',
      },
    })

    settingsService.updateSettings({
      activeProfileId: 'p-vision',
      archive: { enabled: false },
    })

    const wsCalls: Array<{ profileId: string; hasImage: boolean; prompt: string }> = []
    let wsDoneCount = 0
    const wsProvider: ProviderPort = {
      async *stream(req) {
        wsCalls.push({
          profileId: req.profile.id,
          hasImage: Boolean(req.imageDataUrl),
          prompt: req.messages.map((m) => m.content).join('\n'),
        })
        if (req.imageDataUrl && req.profile.id === 'p-vision') {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', '主视觉模型超时', { retryable: true })
        }
        yield {
          type: 'text',
          text: JSON.stringify({
            title: 'Reply',
            kind: 'term',
            coreMeaning: '工作台回复成功',
            keyPoints: [],
            evidenceSpan: 'Reply',
            confidence: 'high',
            alternatives: [],
            domain: null,
          }),
        }
        yield { type: 'done' }
      },
      async listModels() {
        return []
      },
      async test() {
        return { ok: true, latencyMs: 1 }
      },
    }

    const wsPipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort: wsProvider,
      windowPort: new FakeWindowPort(),
      conversationArchive: archive,
      callbacks: {
        hideToolbar: () => undefined,
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: () => undefined,
        sendAiError: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
        sendWorkspaceAiDone: () => {
          wsDoneCount += 1
        },
      },
    })

    wsPipeline.runWorkspaceChatTurn({
      conversationId: 'doc-conv-1',
      instruction: '请结合原文回答',
    })
    await waitFor(() => wsDoneCount === 1)
    expect(wsCalls[0]!.prompt).toContain('UNIQUE_DOCUMENT_BODY_SECRET_TOKEN_XYZ')
    expect(archive.getById('doc-conv-1')?.turns).toHaveLength(2)

    wsPipeline.runWorkspaceChatTurn({
      conversationId: 'cap-conv-failover',
      instruction: '再详细讲一下',
    })
    await waitFor(() => wsDoneCount === 2)
    expect(wsCalls.slice(1).map(({ profileId, hasImage }) => ({ profileId, hasImage }))).toEqual([
      { profileId: 'p-vision', hasImage: true },
      { profileId: 'p-non-vision', hasImage: false },
    ])
    wsPipeline.disposeAll()

    // 验证主进程请求管线按 answerLanguage（显式指定与 auto 跟随系统语言）同步多语言系统提示词
    const capturedSystems: string[] = []
    let langDoneCount = 0
    const langProvider: ProviderPort = {
      async *stream(req) {
        capturedSystems.push(req.system)
        yield {
          type: 'text',
          text: JSON.stringify({
            title: 'Muse',
            kind: 'term',
            coreMeaning: 'Personal AI agent.',
            keyPoints: [],
            evidenceSpan: 'Muse',
            confidence: 'high',
            alternatives: [],
            domain: 'AI',
          }),
        }
        yield { type: 'done' }
      },
      async listModels() {
        return []
      },
      async test() {
        return { ok: true, latencyMs: 1 }
      },
    }

    const langPipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort: langProvider,
      windowPort: new FakeWindowPort(),
      conversationArchive: archive,
      getSystemLocale: () => 'fr-FR',
      callbacks: {
        hideToolbar: () => undefined,
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: () => undefined,
        sendAiError: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
        sendWorkspaceAiDone: () => {
          langDoneCount += 1
        },
      },
    })

    // 1. answerLanguage = 'auto' 且 language = 'system' -> 跟随 getSystemLocale() = 'fr-FR'
    settingsService.updateSettings({ language: 'system', answerLanguage: 'auto' })
    langPipeline.runWorkspaceChatTurn({
      conversationId: 'doc-conv-1',
      instruction: 'Explique Muse',
    })
    await waitFor(() => langDoneCount === 1)
    expect(capturedSystems[0]).toContain('Vous êtes Glossae')
    expect(capturedSystems[0]).toContain('Règles de réponse aux relances')

    // 2. 显式切换为 ja-JP -> 全量切换为日文追问约束提示词
    settingsService.updateSettings({ answerLanguage: 'ja-JP' })
    langPipeline.runWorkspaceChatTurn({
      conversationId: 'doc-conv-1',
      instruction: 'Muse を説明して',
    })
    await waitFor(() => langDoneCount === 2)
    expect(capturedSystems[1]).toContain('あなたは Glossae デスクトップ読書アシスタント')
    expect(capturedSystems[1]).toContain('追加質問への回答ルール')
    langPipeline.disposeAll()

    // 验证润色动作：不触发自动联网搜索、跳过慢速 L2 OCR 等待不报 contextTimeout、跳过证据匹配，且仅“解释”进入待审核知识库
    let webSearchCalledForPolish = 0
    const autoDraftActions: string[] = []
    let polishDoneAnswer: AiDonePayload['answer'] | null = null
    let polishRequestId = ''
    const polishProvider: ProviderPort = {
      async *stream() {
        yield {
          type: 'text',
          text: JSON.stringify({
            title: '润色',
            kind: 'passage',
            coreMeaning: '这套方案运行在 Windows 本机，整合了查询插件与群内工具，开箱即用。',
            keyPoints: ['不应展示的分点修改说明'],
            evidenceSpan: '不应展示的引用',
            confidence: 'high',
            alternatives: ['备选'],
            domain: '软件工具',
          }),
        }
        yield { type: 'done' }
      },
      async listModels() {
        return []
      },
      async test() {
        return { ok: true, latencyMs: 1 }
      },
    }

    settingsService.updateSettings({
      search: {
        engines: settingsService.getSettingsView().search.engines,
        activeEngineId: settingsService.getSettingsView().search.activeEngineId,
        webSearch: { mode: 'builtin', trigger: 'auto', provider: 'duckduckgo' },
      },
    })

    const slowL2SelectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onToolbarHide: () => undefined,
      onContextChanged: () => undefined,
      captureSurroundingL2: () =>
        new Promise((resolve) => setTimeout(() => resolve({ surrounding: '慢速上下文' }), 500)),
    })

    const fakeKnowledge = {
      createAutoDraft(input: { action: string }) {
        autoDraftActions.push(input.action)
        return {
          id: `draft-${autoDraftActions.length}`,
          status: 'draft' as const,
          action: input.action as 'explain',
        } as never
      },
      createOrUpdateRevisionDraft() {
        return { draftId: 'rev-1', draft: { id: 'rev-1', status: 'draft' as const } as never }
      },
      lookupFeedbackEntries() {
        return []
      },
    }

    const polishPipeline = new RequestPipelineService({
      settingsService,
      selectionService: slowL2SelectionService,
      providerPort: polishProvider,
      windowPort: new FakeWindowPort(),
      knowledgeService: fakeKnowledge,
      l2WaitTimeoutMs: 40,
      webSearchPort: {
        async search() {
          webSearchCalledForPolish += 1
          return []
        },
      },
      callbacks: {
        hideToolbar: () => undefined,
        openResultPanel: (payload) => {
          polishRequestId = payload.requestId
        },
        closeResultPanel: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: (payload) => {
          polishDoneAnswer = payload.answer
        },
        sendAiError: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
      },
    })

    slowL2SelectionService.handleSelectionDetected({
      id: 'sel-polish-1',
      text: '把几个插件合在一起跑在 Windows 本地，做群聊机器人。',
      sourceApp: 'Notes',
      surface: 'external',
      bounds: { x: 10, y: 10, width: 100, height: 20 },
      capturedAt: '2026-12-07T00:00:00Z',
    })
    polishPipeline.runToolbarAction({ actionId: 'polish', selectionId: 'sel-polish-1' })
    polishPipeline.handleResultReady(polishRequestId)
    await waitFor(() => polishDoneAnswer !== null)

    expect(webSearchCalledForPolish).toBe(0)
    expect(polishDoneAnswer!.coreMeaning).toContain('这套方案运行在 Windows 本机')
    expect(polishDoneAnswer!.keyPoints).toEqual([])
    expect(polishDoneAnswer!.evidenceSpan).toBe('')
    expect(polishDoneAnswer!.alternatives).toEqual([])
    expect(polishDoneAnswer!.evidenceUnverified).toBeUndefined()
    expect(polishDoneAnswer!.degradedReasons ?? []).not.toContain('contextTimeout')
    expect(autoDraftActions).toEqual([])
    expect(() => polishPipeline.createRevisionDraft(polishRequestId)).toThrow(/仅“解释”动作/)

    // 验证 summarize 与 translate（长句与单词）的能力收敛：
    // - 均不触发自动联网、跳过慢速 L2 等待（无 contextTimeout）、跳过证据强校验（无 evidenceUnverified）、不进入待审核知识库；
    // - translate 长句自动清空 keyPoints / evidenceSpan / alternatives / domain / site；单词保留极简 alternatives；
    // - translate 显式指定 enableWebSearch: true 时仍可按需手动联网；
    // - 仅 explain 触发自动联网、等待 L2 并进入待审核知识库。
    const runAction = async (
      actionId: 'summarize' | 'translate' | 'explain',
      text: string,
      opts?: { enableWebSearch?: boolean },
    ) => {
      polishDoneAnswer = null
      const selId = `sel-${actionId}-${Math.random().toString(36).slice(2, 7)}`
      slowL2SelectionService.handleSelectionDetected({
        id: selId,
        text,
        sourceApp: 'Notes',
        surface: 'external',
        bounds: { x: 10, y: 10, width: 100, height: 20 },
        capturedAt: '2026-12-07T00:00:00Z',
      })
      polishPipeline.runToolbarAction({
        actionId,
        selectionId: selId,
        ...(opts?.enableWebSearch !== undefined ? { enableWebSearch: opts.enableWebSearch } : {}),
      })
      polishPipeline.handleResultReady(polishRequestId)
      await waitFor(() => polishDoneAnswer !== null)
      return polishDoneAnswer!
    }

    // 1. summarize：不自动联网、不报 contextTimeout、不保留 evidenceSpan/alternatives/domain
    const summarizeAns = await runAction('summarize', '一段用于测试总结收敛的长文本内容。')
    expect(webSearchCalledForPolish).toBe(0)
    expect(summarizeAns.degradedReasons ?? []).not.toContain('contextTimeout')
    expect(summarizeAns.degradedReasons ?? []).not.toContain('webSearchFailed')
    expect(summarizeAns.evidenceSpan).toBe('')
    expect(summarizeAns.alternatives).toEqual([])
    expect(summarizeAns.domain).toBeNull()
    expect(summarizeAns.evidenceUnverified).toBeUndefined()

    // 2. translate（整句）：不自动联网、不报 contextTimeout、清空 keyPoints/evidenceSpan/alternatives/domain
    const translateSentenceAns = await runAction(
      'translate',
      'Local-first desktop reading assistant for macOS & Windows, with offline OCR.',
    )
    expect(webSearchCalledForPolish).toBe(0)
    expect(translateSentenceAns.degradedReasons ?? []).not.toContain('contextTimeout')
    expect(translateSentenceAns.degradedReasons ?? []).not.toContain('webSearchFailed')
    expect(translateSentenceAns.keyPoints).toEqual([])
    expect(translateSentenceAns.evidenceSpan).toBe('')
    expect(translateSentenceAns.alternatives).toEqual([])
    expect(translateSentenceAns.domain).toBeNull()
    expect(translateSentenceAns.evidenceUnverified).toBeUndefined()

    // 3. translate（单词）：保留极简 alternatives，仍清空 keyPoints/evidenceSpan/domain 且不自动联网
    const translateWordAns = await runAction('translate', 'glossary')
    expect(webSearchCalledForPolish).toBe(0)
    expect(translateWordAns.keyPoints).toEqual([])
    expect(translateWordAns.evidenceSpan).toBe('')
    expect(translateWordAns.alternatives).toEqual(['备选'])
    expect(translateWordAns.domain).toBeNull()

    // 4. translate 显式开启联网时允许按需联网
    await runAction('translate', 'glossary', { enableWebSearch: true })
    expect(webSearchCalledForPolish).toBe(1)

    // 5. explain：正常触发自动联网并进入待审核知识库
    await runAction('explain', '测试词条内容')
    expect(webSearchCalledForPolish).toBe(2)
    expect(autoDraftActions).toEqual(['explain'])
    polishPipeline.disposeAll()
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
