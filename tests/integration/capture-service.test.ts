import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GlossaeError } from '@contracts/errors'
import type {
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  CaptureCompletion,
  DisplayGeometry,
  ResultOpenPayload,
  SettingsSection,
} from '@contracts/types'
import type {
  CapturePort,
  OcrPort,
  PermissionPort,
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  SecretPort,
  WindowPort,
} from '@core/ports/index'
import { createAppIpcRouter } from '@main/ipc/handlers'
import { CaptureService, type CaptureWindowBridge } from '@main/services/capture'
import { RequestPipelineService } from '@main/services/requests'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'

class FakeSecretPort implements SecretPort {
  isAvailable = () => true
  encrypt = (p: string) => `enc:${p}`
  decrypt = (c: string) => c.slice(4)
}

class FakeWindowPort implements WindowPort {
  async getActiveWindow() {
    return {
      appName: 'Preview',
      appId: 'com.apple.Preview',
      windowTitle: 'Paper.pdf',
      handle: { kind: 'macos-pid', pid: 4242 },
    }
  }

  async activateWindow() {
    return true
  }
}

class FakePermissionPort implements PermissionPort {
  screenState: 'granted' | 'denied' = 'granted'
  getStatus() {
    return { accessibility: 'granted' as const, screen: this.screenState }
  }
  async request() {
    return this.getStatus()
  }
}

class FakeCapturePort implements CapturePort {
  displays: DisplayGeometry[] = [
    {
      displayId: 1,
      bounds: { x: 0, y: 0, width: 2880, height: 1800 },
      workArea: { x: 0, y: 40, width: 2880, height: 1760 },
      scaleFactor: 2,
      isPrimary: true,
    },
    {
      displayId: 2,
      bounds: { x: 2880, y: 0, width: 1920, height: 1080 },
      workArea: { x: 2880, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
      isPrimary: false,
    },
  ]
  captureCount = 0

  getDisplays(): DisplayGeometry[] {
    return this.displays
  }

  async captureAndCompose(): Promise<string> {
    this.captureCount += 1
    return `data:image/png;base64,FAKEPNG_${this.captureCount}`
  }
}

class ScriptedOcrPort implements OcrPort {
  handler: (imageDataUrl: string, languages: string[]) => Promise<string>
  callCount = 0

  constructor(handler: (imageDataUrl: string, languages: string[]) => Promise<string>) {
    this.handler = handler
  }

  async recognize(imageDataUrl: string, languages: string[]): Promise<string> {
    this.callCount += 1
    return this.handler(imageDataUrl, languages)
  }
}

class ScriptedProvider implements ProviderPort {
  scripts: Array<(req: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderDelta>>
  requests: ProviderRequest[] = []
  callCount = 0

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
    return ['mock-model']
  }

  async test() {
    return { ok: true, latencyMs: 5 }
  }
}

const tempDirs: string[] = []

function createM2Harness(options: {
  vision: boolean
  ocrHandler: (imageDataUrl: string, languages: string[]) => Promise<string>
  providerScripts: Array<
    (req: ProviderRequest, signal: AbortSignal) => AsyncIterable<ProviderDelta>
  >
}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-m2-'))
  tempDirs.push(userDataDir)

  const settingsService = new SettingsService({
    userDataDir,
    secretPort: new FakeSecretPort(),
  })
  settingsService.updateSettings({
    profiles: [
      {
        id: 'p1',
        name: options.vision ? 'Vision Model' : 'Text Model',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: options.vision ? 'gpt-4o' : 'deepseek-chat',
        contextWindow: 16384,
        maxOutputTokens: 2048,
        vision: options.vision,
        temperature: 0.7,
        jsonMode: true,
      },
    ],
    activeProfileId: 'p1',
    apiKeyWrites: [{ profileId: 'p1', apiKey: 'sk-test-1234' }],
  })

  const permissionPort = new FakePermissionPort()
  const windowPort = new FakeWindowPort()
  const capturePort = new FakeCapturePort()
  const ocrPort = new ScriptedOcrPort(options.ocrHandler)
  const providerPort = new ScriptedProvider(options.providerScripts)

  const openedSettings: SettingsSection[] = []
  const copiedImages: string[] = []
  const savedImages: string[] = []
  const copiedTexts: string[] = []
  const overlayEvents: {
    activeDisplayId: number | null
    ownerSenderId: number | null
    overlaysOpen: boolean
    completed: Array<{ ownerSenderId: number; payload: CaptureCompletion }>
    ocrResults: Array<{
      ownerSenderId: number
      payload: {
        sessionId: string
        imageRevision: number
        ocrRevision: number
        text?: string
        error?: { code: string; message: string }
      }
    }>
  } = {
    activeDisplayId: null,
    ownerSenderId: null,
    overlaysOpen: false,
    completed: [],
    ocrResults: [],
  }

  const displayToSender = new Map<number, number>([
    [1, 101],
    [2, 102],
  ])

  const windowBridge: CaptureWindowBridge = {
    openOverlays: (_session, activeDisplayId) => {
      overlayEvents.overlaysOpen = true
      overlayEvents.activeDisplayId = activeDisplayId
      overlayEvents.ownerSenderId = displayToSender.get(activeDisplayId) ?? 101
      return overlayEvents.ownerSenderId
    },
    activateDisplay: (_sessionId, displayId) => {
      overlayEvents.activeDisplayId = displayId
      overlayEvents.ownerSenderId = displayToSender.get(displayId) ?? null
      return overlayEvents.ownerSenderId
    },
    setOverlaysVisible: async () => undefined,
    sendCompletedToOwner: (ownerSenderId, payload) => {
      overlayEvents.completed.push({ ownerSenderId, payload })
    },
    sendOcrResultToOwner: (ownerSenderId, payload) => {
      overlayEvents.ocrResults.push({ ownerSenderId, payload })
    },
    closeOverlays: () => {
      overlayEvents.overlaysOpen = false
      overlayEvents.ownerSenderId = null
    },
    getCursorDisplayId: () => 1,
  }

  const pipelineEvents: {
    opens: ResultOpenPayload[]
    starts: AiStartedPayload[]
    dones: AiDonePayload[]
    errors: AiErrorPayload[]
    closedCount: number
  } = {
    opens: [],
    starts: [],
    dones: [],
    errors: [],
    closedCount: 0,
  }

  const selectionService = new SelectionContextService({
    settingsService,
    onSelectionShow: () => undefined,
    onContextChanged: () => undefined,
    onToolbarHide: () => undefined,
  })

  let captureServiceRef: CaptureService | null = null
  const requestPipeline = new RequestPipelineService({
    settingsService,
    selectionService,
    providerPort,
    windowPort,
    callbacks: {
      openResultPanel: (payload) => pipelineEvents.opens.push(payload),
      closeResultPanel: () => {
        pipelineEvents.closedCount += 1
      },
      hideToolbar: () => undefined,
      sendAiStarted: (payload) => pipelineEvents.starts.push(payload),
      sendAiDelta: () => undefined,
      sendAiDone: (payload) => pipelineEvents.dones.push(payload),
      sendAiError: (payload) => pipelineEvents.errors.push(payload),
      writeClipboardText: (text) => copiedTexts.push(text),
      openExternalUrl: async () => undefined,
      writeImageDataUrl: (url) => copiedImages.push(url),
      saveImageDataUrl: async (url) => {
        savedImages.push(url)
        return { saved: true, filePath: '/tmp/glossae-capture-test.png' }
      },
      onReleaseCaptureSession: (sessionId) => captureServiceRef?.releaseSession(sessionId),
      resolveOcrForVisionFallback: async (sessionId) =>
        (await captureServiceRef?.resolveOcrForVisionFallback(sessionId)) ?? null,
    },
  })

  const captureService = new CaptureService({
    settingsService,
    permissionPort,
    windowPort,
    capturePort,
    ocrPort,
    windowBridge,
    captureSettleMs: 0,
    openSettingsWindow: (section) => openedSettings.push(section),
    writeImageDataUrl: (url) => copiedImages.push(url),
    writeClipboardText: (text) => copiedTexts.push(text),
    onExplainLaunch: (payload) => {
      requestPipeline.runCaptureAction(payload)
    },
  })
  captureServiceRef = captureService

  const router = createAppIpcRouter({
    userDataDir,
    settingsService,
    permissionPort,
    providerPort,
    selectionService,
    requestPipeline,
    captureService,
    openSettingsWindow: (section) => openedSettings.push(section),
    openPath: async () => '',
    openExternal: async () => undefined,
    writeClipboardText: (text) => copiedTexts.push(text),
    pickDirectory: async () => null,
  })

  return {
    userDataDir,
    settingsService,
    permissionPort,
    capturePort,
    ocrPort,
    providerPort,
    captureService,
    requestPipeline,
    router,
    openedSettings,
    copiedImages,
    savedImages,
    copiedTexts,
    overlayEvents,
    pipelineEvents,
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

describe('M2 截图与 OCR 全链路集成测试（AC-04/05/31/32/41/49/62/67/71）', () => {
  it('屏幕权限被拒绝时拒绝进入截图并打开设置引导', async () => {
    const h = createM2Harness({
      vision: false,
      ocrHandler: async () => 'hello',
      providerScripts: [],
    })
    h.permissionPort.screenState = 'denied'
    await expect(h.captureService.startCapture()).rejects.toMatchObject({
      appError: { code: 'E_PERMISSION_SCREEN' },
    })
    expect(h.openedSettings).toEqual(['general'])
  })

  it('AC-71：多显示器 owner 切换、拖拽锁定、非 owner IPC 拦截与 owner 销毁释放', async () => {
    const h = createM2Harness({
      vision: false,
      ocrHandler: async () => 'OCR Text',
      providerScripts: [],
    })

    const session = await h.captureService.startCapture()
    expect(h.overlayEvents.activeDisplayId).toBe(1)
    expect(h.overlayEvents.ownerSenderId).toBe(101)

    // 未进入拖拽前随光标切换承载显示器
    h.captureService.handleCursorDisplayChanged(2)
    expect(h.overlayEvents.activeDisplayId).toBe(2)
    expect(h.overlayEvents.ownerSenderId).toBe(102)

    // 非 owner（sender 101）通过 IpcRouter 发起工具栏命令时被拒绝
    const rejected = await h.router.dispatch(
      'capture:ocr',
      { sessionId: session.sessionId },
      { senderId: 101, surface: 'capture', isActiveCaptureOwner: false },
    )
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('E_CONTRACT_INVALID')
    }

    // owner（sender 102）提交框选后锁定，光标再切回 1 也不切换 owner
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 2, scaleFactor: 1, rect: { x: 10, y: 10, width: 200, height: 100 } },
        ],
      },
      102,
    )
    h.captureService.handleCursorDisplayChanged(1)
    expect(h.overlayEvents.ownerSenderId).toBe(102)

    // owner 覆盖层意外销毁时取消抓取并释放会话
    h.captureService.handleOverlayDestroyed(102)
    expect(h.captureService.hasActiveSession(session.sessionId)).toBe(false)
    expect(h.overlayEvents.overlaysOpen).toBe(false)
  })

  it('AC-04 / AC-32 / AC-62 / AC-67：非视觉模型需经 OCR 编辑确认后走文字通道，且结果面板关闭释放内存并不落盘', async () => {
    const h = createM2Harness({
      vision: false,
      ocrHandler: async () => 'Transformer Self-Attenton',
      providerScripts: [
        async function* () {
          yield {
            type: 'text',
            text: JSON.stringify({
              title: 'Self-Attention',
              kind: 'term',
              coreMeaning: '自注意力机制用于动态分配序列内各位置的权重。',
              keyPoints: ['核心来源于 Transformer 架构'],
              evidenceSpan: 'Transformer Self-Attention',
              confidence: 'high',
              alternatives: [],
              domain: 'AI',
            }),
          }
        },
      ],
    })

    const session = await h.captureService.startCapture()
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 400, height: 200 } },
        ],
      },
      101,
    )

    // 首次点击“解释图片”（未携带 ocrText）：先跑 OCR 并留在覆盖层等待用户确认
    await h.captureService.explainCapture({ sessionId: session.sessionId }, 101)
    expect(h.overlayEvents.overlaysOpen).toBe(true)
    expect(h.pipelineEvents.opens).toHaveLength(0)
    expect(h.overlayEvents.ocrResults).toHaveLength(1)
    expect(h.overlayEvents.ocrResults[0]?.payload.text).toBe('Transformer Self-Attenton')

    // 用户修正拼写错误后确认发送（AC-32）
    await h.captureService.explainCapture(
      { sessionId: session.sessionId, ocrText: 'Transformer Self-Attention' },
      101,
    )
    expect(h.overlayEvents.overlaysOpen).toBe(false)
    expect(h.pipelineEvents.opens).toHaveLength(1)
    expect(h.pipelineEvents.opens[0]?.view.origin).toBe('capture')
    expect(h.pipelineEvents.opens[0]?.view.hasOcrText).toBe(true)
    expect(h.pipelineEvents.opens[0]?.view.ocrText).toBe('Transformer Self-Attention')

    // 模拟结果面板发送 result:ready 完成模型请求
    const reqId = h.pipelineEvents.opens[0]!.requestId
    h.requestPipeline.handleResultReady(reqId)
    await viWaitFor(() => h.pipelineEvents.dones.length === 1)

    // 校验文字通道未携带 imageDataUrl，且最终回答保留展示用 ocrText
    expect(h.providerPort.requests[0]?.imageDataUrl).toBeUndefined()
    expect(h.pipelineEvents.dones[0]?.answer.ocrText).toBe('Transformer Self-Attention')
    expect(h.pipelineEvents.dones[0]?.answer.evidenceUnverified).toBeUndefined()

    // 关闭结果面板后立即释放 CaptureSession，且磁盘无图片/OCR 落盘（AC-62 / AC-67）
    h.requestPipeline.closeResult(reqId)
    expect(h.captureService.hasActiveSession(session.sessionId)).toBe(false)
    const files = fs.readdirSync(h.userDataDir)
    expect(files.every((f) => !f.endsWith('.png') && !f.includes('ocr'))).toBe(true)
  })

  it('AC-49 / AC-62：重框选递增 revision 后自动丢弃迟到的旧 OCR 结果，且失败时上报 E_OCR_FAILED', async () => {
    let resolveFirstOcr!: (value: string) => void
    let call = 0
    const h = createM2Harness({
      vision: false,
      ocrHandler: async () => {
        call += 1
        if (call === 1) {
          return new Promise<string>((resolve) => {
            resolveFirstOcr = resolve
          })
        }
        return ''
      },
      providerScripts: [],
    })

    const session = await h.captureService.startCapture()
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 200, height: 100 } },
        ],
      },
      101,
    )

    // 发起第一次 OCR（挂起未返回）
    const pendingFirstOcr = h.captureService.runOcr(session.sessionId, 101)

    // 期间用户重新框选，imageRevision / ocrRevision 递增
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 50, y: 50, width: 300, height: 150 } },
        ],
      },
      101,
    )
    expect(h.overlayEvents.completed[1]?.payload.imageRevision).toBe(2)

    // 第一次迟到的 OCR 终于返回，应被静默丢弃（不推送给覆盖层）
    resolveFirstOcr('STALE_OCR_TEXT')
    await pendingFirstOcr
    expect(h.overlayEvents.ocrResults).toHaveLength(0)

    // 对新截图执行 OCR 返回空文本时，向 owner 上报 E_OCR_FAILED（AC-49）
    await h.captureService.runOcr(session.sessionId, 101)
    expect(h.overlayEvents.ocrResults).toHaveLength(1)
    expect(h.overlayEvents.ocrResults[0]?.payload.error?.code).toBe('E_OCR_FAILED')
  })

  it('AC-41：视觉通道在无 OCR 文本时仍可正常解释图片，但结果标 evidenceUnverified 且置信度为 low', async () => {
    const h = createM2Harness({
      vision: true,
      ocrHandler: async () => {
        throw new Error('OCR unavailable')
      },
      providerScripts: [
        async function* () {
          yield {
            type: 'text',
            text: JSON.stringify({
              title: '系统架构图',
              kind: 'passage',
              coreMeaning: '图中展示了客户端与服务端之间的双向消息总线架构。',
              keyPoints: ['无文字标注，仅通过图形连接表示'],
              evidenceSpan: '',
              confidence: 'high',
              alternatives: [],
              domain: '软件架构',
            }),
          }
        },
      ],
    })

    const session = await h.captureService.startCapture()
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'fullscreen',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 2880, height: 1800 } },
        ],
      },
      101,
    )

    await h.captureService.explainCapture({ sessionId: session.sessionId }, 101)
    const reqId = h.pipelineEvents.opens[0]!.requestId
    h.requestPipeline.handleResultReady(reqId)
    await viWaitFor(() => h.pipelineEvents.dones.length === 1)

    expect(h.providerPort.requests[0]?.imageDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(h.pipelineEvents.dones[0]?.answer.evidenceUnverified).toBe(true)
    expect(h.pipelineEvents.dones[0]?.answer.confidence).toBe('low')
  })

  it('AC-05：视觉请求遇 415 时自动降级 OCR 文字通道一次并标记 visionFallback', async () => {
    const h = createM2Harness({
      vision: true,
      ocrHandler: async () => 'Zero-Copy IPC Architecture',
      providerScripts: [
        () => ({
          async *[Symbol.asyncIterator]() {
            if (Date.now() < 0) yield { type: 'text' as const, text: '' }
            throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'Unsupported media type', {
              retryable: false,
              details: { status: 415 },
            })
          },
        }),
        async function* () {
          yield {
            type: 'text',
            text: JSON.stringify({
              title: 'Zero-Copy IPC',
              kind: 'term',
              coreMeaning: '零拷贝跨进程通信减少内存复制开销。',
              keyPoints: ['通过共享内存页传递大块数据'],
              evidenceSpan: 'Zero-Copy IPC Architecture',
              confidence: 'high',
              alternatives: [],
              domain: '系统编程',
            }),
          }
        },
      ],
    })

    const session = await h.captureService.startCapture()
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 500, height: 240 } },
        ],
      },
      101,
    )

    await h.captureService.explainCapture({ sessionId: session.sessionId }, 101)
    const reqId = h.pipelineEvents.opens[0]!.requestId
    h.requestPipeline.handleResultReady(reqId)
    await viWaitFor(() => h.pipelineEvents.dones.length === 1)

    expect(h.providerPort.requests).toHaveLength(2)
    expect(h.providerPort.requests[0]?.imageDataUrl).toBeDefined()
    expect(h.providerPort.requests[1]?.imageDataUrl).toBeUndefined()
    expect(h.pipelineEvents.dones[0]?.answer.degraded).toBe(true)
    expect(h.pipelineEvents.dones[0]?.answer.degradedReasons).toContain('visionFallback')
    expect(h.pipelineEvents.dones[0]?.answer.ocrText).toBe('Zero-Copy IPC Architecture')
  })

  it('AC-05 失败路径：视觉遇 400 且 OCR 为空时返回 E_PROVIDER_BAD_REQUEST，并保留原图供切换视觉模型后重试', async () => {
    const h = createM2Harness({
      vision: true,
      ocrHandler: async () => '',
      providerScripts: [
        () => ({
          async *[Symbol.asyncIterator]() {
            if (Date.now() < 0) yield { type: 'text' as const, text: '' }
            throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'Image not supported', {
              retryable: false,
              details: { status: 400 },
            })
          },
        }),
        async function* () {
          yield {
            type: 'text',
            text: JSON.stringify({
              title: '重试成功',
              kind: 'passage',
              coreMeaning: '切换至支持视觉的模型后，已成功解读原图。',
              keyPoints: [],
              evidenceSpan: '',
              confidence: 'medium',
              alternatives: [],
              domain: null,
            }),
          }
        },
      ],
    })

    const session = await h.captureService.startCapture()
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 300, height: 180 } },
        ],
      },
      101,
    )

    await h.captureService.explainCapture({ sessionId: session.sessionId }, 101)
    const reqId = h.pipelineEvents.opens[0]!.requestId
    h.requestPipeline.handleResultReady(reqId)
    await viWaitFor(() => h.pipelineEvents.errors.length === 1)

    expect(h.pipelineEvents.errors[0]?.error.code).toBe('E_PROVIDER_BAD_REQUEST')
    expect(h.pipelineEvents.errors[0]?.error.retryable).toBe(true)
    // 会话与原图仍然保留，点击重试可携带原图成功
    expect(h.captureService.hasActiveSession(session.sessionId)).toBe(true)

    h.requestPipeline.retryRequest(reqId)
    await viWaitFor(() => h.pipelineEvents.dones.length === 1)
    expect(h.providerPort.requests[1]?.imageDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(h.pipelineEvents.dones[0]?.answer.title).toBe('重试成功')
  })

  it('基于图片提问：capture:explain 携带 instruction 时透传至首轮提示词并在结果视图展示 promptInstruction', async () => {
    const h = createM2Harness({
      vision: true,
      ocrHandler: async () => 'Error: ECONNREFUSED 127.0.0.1:5432',
      providerScripts: [
        async function* () {
          yield {
            type: 'text',
            text: JSON.stringify({
              title: '连接被拒绝',
              kind: 'sentence',
              coreMeaning: '本地 PostgreSQL 服务未启动或未监听 5432 端口。',
              keyPoints: ['检查数据库进程状态'],
              evidenceSpan: 'Error: ECONNREFUSED 127.0.0.1:5432',
              confidence: 'high',
              alternatives: [],
              domain: 'Backend',
            }),
          }
        },
      ],
    })

    const session = await h.captureService.startCapture()
    await h.captureService.completeCapture(
      {
        sessionId: session.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 400, height: 180 } },
        ],
      },
      101,
    )

    await h.captureService.explainCapture(
      { sessionId: session.sessionId, instruction: '这个报错怎么修？' },
      101,
    )

    expect(h.pipelineEvents.opens).toHaveLength(1)
    expect(h.pipelineEvents.opens[0]?.view.promptInstruction).toBe('这个报错怎么修？')
    expect(h.pipelineEvents.opens[0]?.view.capturePreviewDataUrl).toMatch(
      /^data:image\/png;base64,/,
    )

    const reqId = h.pipelineEvents.opens[0]!.requestId

    // 结果面板支持复制原图与显式保存原图
    const copyRes = await h.router.dispatch(
      'result:copyImage',
      { requestId: reqId },
      { senderId: 201, surface: 'result' },
    )
    expect(copyRes.ok).toBe(true)
    expect(h.copiedImages).toHaveLength(1)

    const saveRes = await h.router.dispatch(
      'result:saveImage',
      { requestId: reqId },
      { senderId: 201, surface: 'result' },
    )
    expect(saveRes.ok).toBe(true)
    if (saveRes.ok) {
      expect(saveRes.data.saved).toBe(true)
    }
    expect(h.savedImages).toHaveLength(1)

    h.requestPipeline.handleResultReady(reqId)
    await viWaitFor(() => h.pipelineEvents.dones.length === 1)

    const userMsg = h.providerPort.requests[0]?.messages[0]?.content ?? ''
    expect(userMsg).toContain('[用户提问]')
    expect(userMsg).toContain('这个报错怎么修？')
  })

  it('取消待发射解释会话可阻断延迟复活，且旧会话迟到 cancelCapture 不误关新会话覆盖层', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-cap-race-'))
    tempDirs.push(dir)
    const settingsService = new SettingsService({
      userDataDir: dir,
      secretPort: new FakeSecretPort(),
    })
    settingsService.updateSettings({
      profiles: [
        {
          id: 'vis-1',
          name: 'Vision',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'gpt-4o',
          vision: true,
          jsonMode: true,
          contextWindow: 16000,
          maxOutputTokens: 1024,
          temperature: 0.2,
        },
      ],
      activeProfileId: 'vis-1',
      apiKeyWrites: [{ profileId: 'vis-1', apiKey: 'sk-v' }],
    })

    let closeOverlaysCount = 0
    let explainLaunches = 0
    const captureSvc = new CaptureService({
      settingsService,
      permissionPort: {
        getStatus: () => ({ accessibility: 'granted', screen: 'granted' }),
        request: async () => ({ accessibility: 'granted', screen: 'granted' }),
      },
      windowPort: { getActiveWindow: async () => null, activateWindow: async () => true },
      capturePort: {
        getDisplays: () => [
          {
            displayId: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            workArea: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
            isPrimary: true,
          },
        ],
        captureAndCompose: async () => 'data:image/png;base64,iVBORw0KGgo=',
      },
      ocrPort: {
        recognize: async () => {
          await new Promise((r) => setTimeout(r, 80))
          return 'late ocr text'
        },
      },
      captureSettleMs: 0,
      windowBridge: {
        openOverlays: () => 10,
        activateDisplay: () => 10,
        setOverlaysVisible: async () => undefined,
        sendCompletedToOwner: () => undefined,
        sendOcrResultToOwner: () => undefined,
        closeOverlays: () => {
          closeOverlaysCount += 1
        },
        getCursorDisplayId: () => 1,
      },
      openSettingsWindow: () => undefined,
      writeImageDataUrl: () => undefined,
      writeClipboardText: () => undefined,
      onExplainLaunch: () => {
        explainLaunches += 1
      },
    })

    const s1 = await captureSvc.startCapture()
    await captureSvc.completeCapture(
      {
        sessionId: s1.sessionId,
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 1, rect: { x: 10, y: 10, width: 100, height: 100 } },
        ],
      },
      10,
    )
    const explainPromise = captureSvc.explainCapture({ sessionId: s1.sessionId }, 10)
    captureSvc.cancelPendingExplainLaunch()
    await explainPromise
    expect(explainLaunches).toBe(0)

    const s2 = await captureSvc.startCapture()
    const beforeCancel = closeOverlaysCount
    captureSvc.cancelCapture(s1.sessionId)
    expect(closeOverlaysCount).toBe(beforeCancel)
    expect(s2.sessionId).not.toBe(s1.sessionId)
  })
})

async function viWaitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for async condition')
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}
