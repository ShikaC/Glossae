import { randomUUID } from 'node:crypto'
import { createAppError, GlossaeError, type AppError } from '@contracts/errors'
import type {
  AiDeltaPayload,
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  AnswerPayload,
  ContextSnapshot,
  ConversationSession,
  ConversationTurn,
  DegradationReason,
  FollowUpInput,
  ModelActionId,
  Rect,
  RequestKind,
  ResultContextView,
  ResultOpenPayload,
} from '@contracts/types'
import { ACTION_REGISTRY } from '@core/actions/index'
import {
  buildActionPrompt,
  buildEvidenceRepairPrompt,
  buildSchemaRepairPrompt,
} from '@core/actions/prompts'
import { buildInterruptedAnswerPlaceholder, extractStreamingCoreMeaning } from '@core/answer/index'
import { collectEnabledEvidenceCorpus, verifyEvidenceAgainstContext } from '@core/answer/evidence'
import { buildSchemaFallbackAnswer, parseModelAnswerJson } from '@core/answer/parser'
import {
  estimateTokens,
  SELECTION_PREVIEW_MAX_LENGTH,
  sliceByCodePoints,
} from '@core/context/index'
import type { ProviderPort, WindowPort } from '@core/ports/index'
import { isAbortError } from '../providers/http'
import type { CaptureExplainLaunchPayload } from './capture'
import type { StructuredLogger } from './logger'
import type { SelectionContextService } from './selection'
import type { SettingsService } from './settings'
import type { ModelUsageService } from './usage'

/**
 * 主进程统一请求注册表与执行管线（单一权威）：
 * - 统一承载 toolbar:run、result:followUp、result:retry、ai:cancel、result:close、result:ready 与面板重载恢复
 * - 严格遵守结果面板握手（result:ready 前不发 ai:*，超时 2s 自动释放并关闭）
 * - 严格控制 schema 修复重试与证据修复重试合计最多 1 次
 * - 维护最近 20 轮对话历史与精确来源窗口句柄（句柄绝不进入 IPC 或持久化）
 * 遵循 PROJECT-SPEC.md 6.1.4、6.5、7.1、8.3、8.4、8.5、9.2 与 AC-01/11/12/29/39/40/47/55/58/59/70。
 */

const DEFAULT_READY_TIMEOUT_MS = 2000

type RequestStatus = 'binding' | 'requesting' | 'streaming' | 'done' | 'error' | 'closed'

interface ManagedRequestRecord {
  requestId: string
  baseRequestId: string
  requestKind: RequestKind
  actionId: ModelActionId
  selectionId: string | null
  instruction?: string
  includeDocumentText: boolean
  includeImage: boolean
  status: RequestStatus
  readyReceived: boolean
  pendingReloadReplay: boolean
  readyTimer: ReturnType<typeof setTimeout> | null
  abortController: AbortController | null
  rawStreamBuffer: string
  answer?: AnswerPayload
  error?: AppError
}

interface ActiveConversationState {
  session: ConversationSession
  sourceWindowHandle: unknown
  anchorBounds?: Rect
  /** M2 截图视觉上传与结果预览用内存引用（面板关闭时释放，不落盘） */
  captureImageDataUrl?: string
  /** M2 截图 100% 原始无损 PNG 内存引用（供结果面板复制与用户主动保存，面板关闭时释放） */
  captureOriginalPngDataUrl?: string
  /** M2 截图本地 OCR 展示与降级副本（绝不落盘，面板关闭时释放） */
  captureOcrText?: string | null
  /** M2 截图“基于图片提问”的首轮用户提问 */
  captureInstruction?: string
  currentRequestId: string
  requests: Map<string, ManagedRequestRecord>
  historyTurns: ConversationTurn[]
}

export interface RequestPipelineCallbacks {
  openResultPanel: (payload: ResultOpenPayload, anchorBounds?: Rect) => void
  closeResultPanel: () => void
  hideToolbar: (selectionId: string) => void
  sendAiStarted: (payload: AiStartedPayload) => void
  sendAiDelta: (payload: AiDeltaPayload) => void
  sendAiDone: (payload: AiDonePayload) => void
  sendAiError: (payload: AiErrorPayload) => void
  writeClipboardText: (text: string) => void
  openExternalUrl: (url: string) => Promise<void>
  /** M2：在结果面板中将高清原图写入系统剪贴板 */
  writeImageDataUrl?: (dataUrl: string) => void
  /** M2：在结果面板中弹出保存对话框将高清原图写入用户指定路径 */
  saveImageDataUrl?: (dataUrl: string) => Promise<{ saved: boolean; filePath?: string }>
  /** M2：在结果面板关闭或开启新首轮对话时释放对应 CaptureSession 内存副本（AC-62） */
  onReleaseCaptureSession?: (sessionId: string) => void
  /** M2：视觉请求遇 400/415 时按会话副本 -> 即时 OCR 顺序获取降级文本（AC-05） */
  resolveOcrForVisionFallback?: (sessionId: string) => Promise<string | null>
}

export interface RequestPipelineOptions {
  settingsService: Pick<SettingsService, 'getSettingsView' | 'getActiveProfile'>
  selectionService: SelectionContextService
  providerPort: ProviderPort
  windowPort: WindowPort
  callbacks: RequestPipelineCallbacks
  usageService?: ModelUsageService
  logger?: StructuredLogger
  readyTimeoutMs?: number
}

function buildResultContextView(
  snapshot: ContextSnapshot,
  preparation: ResultContextView['preparation'] = 'ready',
  ocrText?: string | null,
  promptInstruction?: string,
  capturePreviewDataUrl?: string,
): ResultContextView {
  const normalizedOcr = ocrText?.trim() || ''
  const normalizedInstruction = promptInstruction?.trim() || ''
  const normalizedPreview =
    snapshot.origin === 'capture' && capturePreviewDataUrl?.startsWith('data:image/')
      ? capturePreviewDataUrl
      : ''
  return {
    mode: snapshot.mode,
    origin: snapshot.origin,
    ...(snapshot.sourceApp ? { sourceApp: snapshot.sourceApp } : {}),
    ...(snapshot.windowTitle ? { windowTitle: snapshot.windowTitle } : {}),
    ...(snapshot.pageUrl ? { pageUrl: snapshot.pageUrl } : {}),
    ...(snapshot.captureSessionId ? { captureSessionId: snapshot.captureSessionId } : {}),
    hasDocumentText: Boolean(snapshot.documentText),
    hasOcrText: normalizedOcr.length > 0,
    ...(normalizedOcr.length > 0 ? { ocrText: normalizedOcr } : {}),
    ...(normalizedInstruction.length > 0 ? { promptInstruction: normalizedInstruction } : {}),
    ...(normalizedPreview.length > 0 ? { capturePreviewDataUrl: normalizedPreview } : {}),
    selectionPreview: sliceByCodePoints(snapshot.selection, SELECTION_PREVIEW_MAX_LENGTH),
    preparation,
  }
}

export class RequestPipelineService {
  private readonly settingsService: Pick<SettingsService, 'getSettingsView' | 'getActiveProfile'>
  private readonly selectionService: SelectionContextService
  private readonly providerPort: ProviderPort
  private readonly windowPort: WindowPort
  private readonly callbacks: RequestPipelineCallbacks
  private readonly usageService?: ModelUsageService
  private readonly logger?: StructuredLogger
  private readonly readyTimeoutMs: number
  private conversation: ActiveConversationState | null = null

  constructor(options: RequestPipelineOptions) {
    this.settingsService = options.settingsService
    this.selectionService = options.selectionService
    this.providerPort = options.providerPort
    this.windowPort = options.windowPort
    this.callbacks = options.callbacks
    this.usageService = options.usageService
    this.logger = options.logger
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
  }

  getActiveRequestId(): string | null {
    return this.conversation?.currentRequestId ?? null
  }

  getConversationSnapshot(): ConversationSession | null {
    return this.conversation?.session ?? null
  }

  /**
   * 工具栏模型动作入口：冻结语境、创建首轮请求、立即打开结果面板并等待 result:ready。
   */
  runToolbarAction(params: { actionId: ModelActionId; selectionId: string }): string {
    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }

    const frozenRecord = this.selectionService.freezeForRun(params.selectionId)

    // 新的首轮请求先中止并释放旧对话
    this.disposeActiveConversation()

    const requestId = randomUUID()
    const now = new Date().toISOString()

    const requestRecord: ManagedRequestRecord = {
      requestId,
      baseRequestId: requestId,
      requestKind: 'first',
      actionId: params.actionId,
      selectionId: params.selectionId,
      includeDocumentText: frozenRecord.context.mode === 'document',
      includeImage: false,
      status: 'binding',
      readyReceived: false,
      pendingReloadReplay: false,
      readyTimer: null,
      abortController: null,
      rawStreamBuffer: '',
    }

    this.conversation = {
      session: {
        baseRequestId: requestId,
        requestIds: [requestId],
        contextSnapshot: frozenRecord.context,
        answers: {},
        captureSessionId: frozenRecord.context.captureSessionId ?? null,
        createdAt: now,
        updatedAt: now,
      },
      sourceWindowHandle: frozenRecord.sourceWindowHandle,
      anchorBounds: frozenRecord.selection.bounds,
      currentRequestId: requestId,
      requests: new Map([[requestId, requestRecord]]),
      historyTurns: [],
    }

    this.callbacks.hideToolbar(params.selectionId)
    this.bindRequestToPanel(requestRecord)
    return requestId
  }

  /**
   * M2 截图解释动作入口（AC-04 / AC-05 / AC-41 / AC-59 / AC-62 / AC-67）：
   * 复用统一请求注册表与结果面板握手，原图与 OCR 仅留在主进程内存。
   */
  runCaptureAction(payload: CaptureExplainLaunchPayload): string {
    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }

    // 新的首轮截图解释先释放旧对话与旧截图会话
    this.disposeActiveConversation()

    const requestId = randomUUID()
    const now = new Date().toISOString()

    const normalizedInstruction = payload.instruction?.trim() || undefined
    const requestRecord: ManagedRequestRecord = {
      requestId,
      baseRequestId: requestId,
      requestKind: 'first',
      actionId: 'explain',
      selectionId: null,
      ...(normalizedInstruction ? { instruction: normalizedInstruction } : {}),
      includeDocumentText: false,
      includeImage: payload.includeImage,
      status: 'binding',
      readyReceived: false,
      pendingReloadReplay: false,
      readyTimer: null,
      abortController: null,
      rawStreamBuffer: '',
    }

    this.conversation = {
      session: {
        baseRequestId: requestId,
        requestIds: [requestId],
        contextSnapshot: payload.context,
        answers: {},
        captureSessionId: payload.captureSessionId,
        createdAt: now,
        updatedAt: now,
      },
      sourceWindowHandle: payload.sourceWindowHandle ?? null,
      anchorBounds: payload.anchorBounds,
      captureImageDataUrl: payload.imageDataUrl,
      captureOriginalPngDataUrl: payload.originalImageDataUrl || payload.imageDataUrl,
      captureOcrText: payload.ocrText,
      captureInstruction: normalizedInstruction,
      currentRequestId: requestId,
      requests: new Map([[requestId, requestRecord]]),
      historyTurns: [],
    }

    this.bindRequestToPanel(requestRecord)
    return requestId
  }

  /**
   * 追问入口（AC-58）：校验首轮快照、中止旧追问、复用语境与历史并打开新追问绑定。
   */
  followUp(input: FollowUpInput): string {
    if (!this.conversation || this.conversation.session.baseRequestId !== input.baseRequestId) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '原对话语境快照已释放，请重新发起解释')
    }

    const firstAnswer = this.conversation.session.answers[input.baseRequestId]
    if (!firstAnswer) {
      throw new GlossaeError('E_REQUEST_STATE', '首轮回答尚未完成，暂无法发起追问')
    }

    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }

    const firstRecord = this.conversation.requests.get(input.baseRequestId)
    if (!firstRecord) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '首轮请求记录不存在')
    }

    // 追问只中止当前展示请求，保留首轮快照与历史回答
    const prevCurrent = this.conversation.requests.get(this.conversation.currentRequestId)
    if (prevCurrent) {
      this.clearReadyTimer(prevCurrent)
      prevCurrent.abortController?.abort()
      prevCurrent.abortController = null
    }

    const requestId = randomUUID()
    const isCapture = this.conversation.session.contextSnapshot.origin === 'capture'
    const record: ManagedRequestRecord = {
      requestId,
      baseRequestId: input.baseRequestId,
      requestKind: 'followUp',
      actionId: firstRecord.actionId,
      selectionId: firstRecord.selectionId,
      ...(input.instruction ? { instruction: input.instruction } : {}),
      includeDocumentText: input.includeDocumentText ?? false,
      includeImage: input.includeImage ?? isCapture,
      status: 'binding',
      readyReceived: false,
      pendingReloadReplay: false,
      readyTimer: null,
      abortController: null,
      rawStreamBuffer: '',
    }

    this.conversation.currentRequestId = requestId
    this.conversation.session.requestIds.push(requestId)
    this.conversation.session.updatedAt = new Date().toISOString()
    this.conversation.requests.set(requestId, record)

    this.bindRequestToPanel(record)
    return requestId
  }

  /**
   * 结果面板事件订阅就绪握手（AC-59 / AC-70）。
   */
  handleResultReady(requestId: string): void {
    const record = this.getCurrentManagedRequest(requestId)
    if (!record) {
      throw new GlossaeError('E_REQUEST_STATE', '请求标识与当前结果面板绑定不一致或已释放')
    }

    this.clearReadyTimer(record)
    record.readyReceived = true

    if (record.pendingReloadReplay) {
      record.pendingReloadReplay = false
      if (record.status === 'done' && record.answer) {
        this.callbacks.sendAiDone({ requestId, answer: record.answer })
      } else if (record.status === 'error' && record.error) {
        this.callbacks.sendAiError({ requestId, error: record.error })
      }
      return
    }

    if (record.status === 'binding') {
      void this.executeModelRequest(record)
    }
  }

  /**
   * 结果面板意外重载后的状态同步（AC-70）：
   * - 重发 result:open 并重新等待 result:ready
   * - 正在流式时中止 provider 流、构造 interrupted = true 的回答，握手后重发 ai:done
   * - 绝不由主进程自动调用 result:retry
   */
  handleResultPanelReloaded(): void {
    if (!this.conversation) return
    const record = this.conversation.requests.get(this.conversation.currentRequestId)
    if (!record || record.status === 'closed') return

    this.clearReadyTimer(record)

    if (record.status === 'requesting' || record.status === 'streaming') {
      record.abortController?.abort()
      record.abortController = null
      const partial = extractStreamingCoreMeaning(record.rawStreamBuffer) ?? ''
      const fallbackTitle = this.getFallbackTitle(this.conversation.session.contextSnapshot)
      record.answer = buildInterruptedAnswerPlaceholder({
        actionId: record.actionId,
        title: fallbackTitle,
        partialCoreMeaning: partial,
      })
      record.status = 'done'
    }

    if (record.status === 'done' || record.status === 'error') {
      record.pendingReloadReplay = true
    }

    record.readyReceived = false
    this.bindRequestToPanel(record)
  }

  /**
   * 取消生成（AC-12）：在 binding/requesting/streaming 阶段中止请求，保留已生成内容，
   * 设置 interrupted = true 并通过 ai:done 下发；对已释放或已完成请求幂等返回 null。
   */
  cancelRequest(requestId: string): void {
    if (!this.conversation) return
    const record = this.conversation.requests.get(requestId)
    if (!record) return
    if (record.status === 'done' || record.status === 'error' || record.status === 'closed') {
      return
    }

    const wasReady = record.readyReceived
    this.clearReadyTimer(record)
    record.abortController?.abort()
    record.abortController = null

    const partial = extractStreamingCoreMeaning(record.rawStreamBuffer) ?? ''
    const fallbackTitle = this.getFallbackTitle(this.conversation.session.contextSnapshot)
    const interruptedAnswer = buildInterruptedAnswerPlaceholder({
      actionId: record.actionId,
      title: fallbackTitle,
      partialCoreMeaning: partial,
    })

    record.answer = interruptedAnswer
    record.status = 'done'

    if (wasReady && this.conversation.currentRequestId === requestId) {
      this.callbacks.sendAiDone({ requestId, answer: interruptedAnswer })
    }
  }

  /**
   * 重试请求（AC-70）：仅对 retryable = true 错误或 interrupted = true 回答开放；
   * 沿用同一 requestId、复用主进程快照、使用当前 activeProfileId 并清除 interrupted。
   */
  retryRequest(requestId: string): void {
    if (!this.conversation) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '当前对话快照不存在或已释放')
    }
    const record = this.conversation.requests.get(requestId)
    if (!record || this.conversation.currentRequestId !== requestId) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '指定请求的快照不存在或已释放')
    }

    const canRetryError = record.status === 'error' && Boolean(record.error?.retryable)
    const canRetryInterrupted = record.status === 'done' && Boolean(record.answer?.interrupted)
    if (!canRetryError && !canRetryInterrupted) {
      throw new GlossaeError('E_REQUEST_STATE', '当前请求状态不允许重试')
    }

    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '当前没有可用的模型档案，请先在设置中选择')
    }

    // 若为截图会话重试且当前切换为了视觉模型，优先允许重新走视觉通道
    if (this.conversation.session.contextSnapshot.origin === 'capture' && activeProfile.vision) {
      record.includeImage = true
    }

    record.rawStreamBuffer = ''
    record.error = undefined
    record.answer = undefined
    record.status = 'requesting'
    void this.executeModelRequest(record)
  }

  /**
   * 关闭结果面板并释放整个对话与语境快照（幂等）。
   */
  closeResult(requestId: string): void {
    if (!this.conversation) return
    if (!this.conversation.requests.has(requestId)) return
    this.disposeActiveConversation()
    this.callbacks.closeResultPanel()
  }

  /**
   * 复制当前已完成回答的核心结果到剪贴板。
   */
  copyResult(requestId: string): void {
    const record = this.requireCompletedRequest(requestId)
    this.callbacks.writeClipboardText(record.answer.coreMeaning)
  }

  /**
   * M2：在结果面板中将当前截图会话的高清原图复制到剪贴板。
   */
  copyCaptureImage(requestId: string): void {
    const imageUrl = this.requireCaptureImageForRequest(requestId)
    if (!this.callbacks.writeImageDataUrl) {
      throw new GlossaeError('E_CAPTURE_FAILED', '当前环境不支持复制图片到剪贴板')
    }
    this.callbacks.writeImageDataUrl(imageUrl)
  }

  /**
   * M2：在结果面板中由用户显式通过保存对话框将当前截图高清原图保存为本地 PNG。
   */
  async saveCaptureImage(requestId: string): Promise<{ saved: boolean; filePath?: string }> {
    const imageUrl = this.requireCaptureImageForRequest(requestId)
    if (!this.callbacks.saveImageDataUrl) {
      throw new GlossaeError('E_CAPTURE_FAILED', '当前环境不支持保存图片')
    }
    return this.callbacks.saveImageDataUrl(imageUrl)
  }

  private requireCaptureImageForRequest(requestId: string): string {
    if (!this.conversation || !this.conversation.requests.has(requestId)) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '当前对话快照不存在或已释放')
    }
    const imageUrl =
      this.conversation.captureOriginalPngDataUrl || this.conversation.captureImageDataUrl
    if (!imageUrl) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '当前对话没有关联的截图原图')
    }
    return imageUrl
  }

  /**
   * 定位原文 / 回到原文（AC-39 / AC-55）。
   */
  async revealSource(params: {
    requestId: string
    mode: 'activate' | 'copyEvidence' | 'openOriginal'
    locateInPage?: boolean
  }): Promise<{ target: 'window' | 'clipboard' | 'browser' }> {
    const record = this.requireCompletedRequest(params.requestId)
    const conv = this.conversation
    if (!conv) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '对话快照已释放')
    }

    if (params.mode === 'copyEvidence') {
      this.callbacks.writeClipboardText(record.answer.evidenceSpan)
      return { target: 'clipboard' }
    }

    if (conv.sourceWindowHandle) {
      const activated = await this.windowPort
        .activateWindow(conv.sourceWindowHandle)
        .catch(() => false)
      if (activated) {
        if (
          params.mode === 'activate' &&
          params.locateInPage &&
          record.answer.evidenceSpan.trim()
        ) {
          await this.windowPort
            .locateInActiveWindow?.(record.answer.evidenceSpan)
            .catch(() => false)
        }
        return { target: 'window' }
      }
    }

    if (params.mode === 'openOriginal') {
      const snap = conv.session.contextSnapshot
      if (snap.layers.l3 && snap.pageUrl && isSafeHttpUrl(snap.pageUrl)) {
        await this.callbacks.openExternalUrl(snap.pageUrl)
        return { target: 'browser' }
      }
    }

    throw new GlossaeError('E_SOURCE_WINDOW_UNAVAILABLE', '来源窗口已关闭或不可激活')
  }

  private bindRequestToPanel(record: ManagedRequestRecord): void {
    if (!this.conversation) return
    const payload: ResultOpenPayload = {
      requestId: record.requestId,
      requestKind: record.requestKind,
      actionId: record.actionId,
      selectionId: record.selectionId,
      view: buildResultContextView(
        this.conversation.session.contextSnapshot,
        'ready',
        this.conversation.captureOcrText,
        this.conversation.captureInstruction,
        this.conversation.captureImageDataUrl,
      ),
    }

    this.callbacks.openResultPanel(payload, this.conversation.anchorBounds)

    record.readyTimer = setTimeout(() => {
      if (!this.conversation || this.conversation.currentRequestId !== record.requestId) return
      if (record.readyReceived) return
      this.logger?.warn('requests', {
        requestId: record.requestId,
        baseRequestId: record.baseRequestId,
        code: 'E_RENDERER_TIMEOUT',
        message: '结果面板未在 2 秒握手期限内发送 result:ready，已中止对话并释放快照',
      })
      this.disposeActiveConversation()
      this.callbacks.closeResultPanel()
    }, this.readyTimeoutMs)
  }

  private async executeModelRequest(record: ManagedRequestRecord): Promise<void> {
    const conv = this.conversation
    if (!conv || conv.currentRequestId !== record.requestId) return

    const profile = this.settingsService.getActiveProfile()
    if (!profile) {
      const err = createAppError('E_MODEL_PROFILE_INVALID', '当前没有可用的模型档案')
      record.error = err
      record.status = 'error'
      this.callbacks.sendAiError({ requestId: record.requestId, error: err })
      return
    }

    const settings = this.settingsService.getSettingsView()
    const abortController = new AbortController()
    record.abortController = abortController
    record.status = 'requesting'
    record.rawStreamBuffer = ''

    const startedAt = Date.now()
    const actionDef = ACTION_REGISTRY[record.actionId]
    const streamEnabled = settings.streamOutput ?? true

    let snapshot = conv.session.contextSnapshot
    let shouldAttachImage = Boolean(
      record.includeImage && profile.vision && Boolean(conv.captureImageDataUrl),
    )
    let degradedReasons: DegradationReason[] = []

    const runSingleProviderPass = async (passParams: {
      passSnapshot: ContextSnapshot
      attachImage: boolean
      passDegradedReasons: DegradationReason[]
    }) => {
      const prompt = buildActionPrompt({
        actionId: record.actionId,
        context: passParams.passSnapshot,
        translationTargetLanguage: settings.translationTargetLanguage,
        instruction: record.instruction,
        history: record.requestKind === 'followUp' ? conv.historyTurns : undefined,
        includeDocumentText: record.includeDocumentText,
        hasAttachedImage: passParams.attachImage,
      })

      record.rawStreamBuffer = ''
      this.callbacks.sendAiStarted({
        requestId: record.requestId,
        actionId: record.actionId,
        estimatedInputTokens: prompt.estimatedInputTokens,
        degradedReasons: passParams.passDegradedReasons,
      })

      const usageAccumulator = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        sawProviderUsage: false,
      }
      let reasoningChars = ''
      let textChunkCount = 0
      let reasoningChunkCount = 0
      let firstChunkMs: number | null = null
      let firstCoreMeaningMs: number | null = null
      let firstJsonKey: string | null = null

      record.status = 'streaming'
      for await (const delta of this.providerPort.stream(
        {
          profile,
          system: prompt.system,
          messages: prompt.messages,
          ...(passParams.attachImage && conv.captureImageDataUrl
            ? { imageDataUrl: conv.captureImageDataUrl }
            : {}),
          maxOutputTokens: profile.maxOutputTokens,
          temperature: profile.temperature,
          jsonMode: profile.jsonMode,
          stream: streamEnabled,
        },
        abortController.signal,
      )) {
        if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
          return null
        }
        if (delta.type === 'text') {
          textChunkCount += 1
          if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt
          record.rawStreamBuffer += delta.text
          if (firstJsonKey === null) {
            const keyMatch = /"([a-zA-Z0-9_]+)"\s*:/.exec(record.rawStreamBuffer)
            if (keyMatch?.[1]) firstJsonKey = keyMatch[1]
          }
          if (firstCoreMeaningMs === null && /"coreMeaning"\s*:\s*"/.test(record.rawStreamBuffer)) {
            firstCoreMeaningMs = Date.now() - startedAt
          }
          if (streamEnabled) {
            this.callbacks.sendAiDelta({
              requestId: record.requestId,
              type: 'text',
              text: delta.text,
            })
          }
        } else if (delta.type === 'reasoning') {
          reasoningChunkCount += 1
          if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt
          reasoningChars += delta.text
          if (streamEnabled) {
            this.callbacks.sendAiDelta({
              requestId: record.requestId,
              type: 'reasoning',
              text: delta.text,
            })
          }
        } else if (delta.type === 'usage') {
          usageAccumulator.sawProviderUsage = true
          usageAccumulator.promptTokens = Math.max(
            usageAccumulator.promptTokens,
            delta.promptTokens,
          )
          usageAccumulator.completionTokens = Math.max(
            usageAccumulator.completionTokens,
            delta.completionTokens,
          )
          usageAccumulator.totalTokens = Math.max(
            usageAccumulator.totalTokens,
            delta.totalTokens ?? delta.promptTokens + delta.completionTokens,
          )
        }
      }

      if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
        return null
      }

      return {
        prompt,
        usageAccumulator,
        reasoningChars,
        textChunkCount,
        reasoningChunkCount,
        firstChunkMs,
        firstCoreMeaningMs,
        firstJsonKey,
      }
    }

    try {
      let passResult: Awaited<ReturnType<typeof runSingleProviderPass>>
      try {
        passResult = await runSingleProviderPass({
          passSnapshot: snapshot,
          attachImage: shouldAttachImage,
          passDegradedReasons: degradedReasons,
        })
      } catch (visionErr) {
        // AC-05：视觉请求遇到 400/415 时，按“会话 OCR 副本 -> 即时 OCR”自动降级文字通道一次
        const isVisionReject =
          shouldAttachImage &&
          visionErr instanceof GlossaeError &&
          visionErr.appError.code === 'E_PROVIDER_BAD_REQUEST' &&
          (visionErr.appError.details?.status === 400 || visionErr.appError.details?.status === 415)

        if (!isVisionReject || abortController.signal.aborted) {
          throw visionErr
        }

        const existingOcr = conv.captureOcrText?.trim() || ''
        let fallbackOcr: string | null = existingOcr || null
        if (!fallbackOcr && conv.session.captureSessionId) {
          fallbackOcr =
            (await this.callbacks.resolveOcrForVisionFallback?.(conv.session.captureSessionId)) ??
            null
        }

        if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
          return
        }

        if (!fallbackOcr || !fallbackOcr.trim()) {
          // AC-05：OCR 不可用或空文本时返回 E_PROVIDER_BAD_REQUEST，同时保留原图与会话供换模型重试
          throw new GlossaeError(
            'E_PROVIDER_BAD_REQUEST',
            '当前模型拒绝图片输入且本地 OCR 未提取到有效文本，请切换支持视觉的模型后重试',
            {
              retryable: true,
              details: {
                status: visionErr.appError.details?.status,
                visionFallbackOcrEmpty: true,
              },
            },
          )
        }

        const normalizedFallback = fallbackOcr.trim()
        conv.captureOcrText = normalizedFallback
        if (!snapshot.selection.trim()) {
          snapshot = {
            ...snapshot,
            selection: normalizedFallback,
          }
          conv.session.contextSnapshot = snapshot
        }
        shouldAttachImage = false
        degradedReasons = ['visionFallback']
        this.logger?.warn('requests', {
          requestId: record.requestId,
          baseRequestId: record.baseRequestId,
          code: 'E_PROVIDER_BAD_REQUEST',
          message: '视觉请求返回 400/415，已自动降级为 OCR 文字通道重试',
        })

        passResult = await runSingleProviderPass({
          passSnapshot: snapshot,
          attachImage: false,
          passDegradedReasons: degradedReasons,
        })
      }

      if (!passResult) {
        return
      }

      const {
        prompt,
        usageAccumulator,
        reasoningChars,
        textChunkCount,
        reasoningChunkCount,
        firstChunkMs,
        firstCoreMeaningMs,
        firstJsonKey,
      } = passResult

      // 若上游未上报 usage，使用本地字符估算兜底主请求的输入输出 Token
      let estimatedUsage = !usageAccumulator.sawProviderUsage
      if (!usageAccumulator.sawProviderUsage) {
        const estimatedPrompt =
          estimateTokens(prompt.system) +
          prompt.messages.reduce((sum, msg) => sum + estimateTokens(msg.content), 0)
        const estimatedCompletion = estimateTokens(record.rawStreamBuffer + reasoningChars)
        usageAccumulator.promptTokens = estimatedPrompt
        usageAccumulator.completionTokens = estimatedCompletion
        usageAccumulator.totalTokens = estimatedPrompt + estimatedCompletion
      }

      // 解析 JSON + 证据校验（schema 修复与证据修复的模型重试合计最多 1 次）
      const repairUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
      }
      let finalAnswer = await this.finalizeAndVerifyAnswer(
        record,
        snapshot,
        profile,
        abortController.signal,
        repairUsage,
        shouldAttachImage,
      )
      if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
        return
      }

      if (degradedReasons.length > 0) {
        const mergedReasons = Array.from(
          new Set([...(finalAnswer.degradedReasons ?? []), ...degradedReasons]),
        )
        finalAnswer = {
          ...finalAnswer,
          degraded: true,
          degradedReasons: mergedReasons,
        }
      }

      if (conv.captureOcrText && conv.captureOcrText.trim().length > 0) {
        finalAnswer = {
          ...finalAnswer,
          ocrText: conv.captureOcrText.trim(),
        }
      }

      const finalPromptTokens = usageAccumulator.promptTokens + repairUsage.promptTokens
      const finalCompletionTokens = usageAccumulator.completionTokens + repairUsage.completionTokens
      const finalTotalTokens = Math.max(
        finalPromptTokens + finalCompletionTokens,
        usageAccumulator.totalTokens + repairUsage.totalTokens,
      )
      estimatedUsage = estimatedUsage || repairUsage.estimated

      record.answer = finalAnswer
      record.status = 'done'
      record.abortController = null
      conv.session.answers[record.requestId] = finalAnswer
      conv.session.updatedAt = new Date().toISOString()

      // 追加对话历史供后续追问使用（首轮记录助手摘要，追问记录用户指令 + 助手摘要）
      if (record.requestKind === 'followUp' && record.instruction?.trim()) {
        conv.historyTurns.push({ role: 'user', content: record.instruction.trim() })
      }
      const assistantSummary = finalAnswer.evidenceSpan
        ? `${finalAnswer.coreMeaning}\n证据：${finalAnswer.evidenceSpan}`
        : finalAnswer.coreMeaning
      conv.historyTurns.push({ role: 'assistant', content: assistantSummary })

      this.usageService?.recordSuccess({
        profileId: profile.id,
        promptTokens: finalPromptTokens,
        completionTokens: finalCompletionTokens,
        totalTokens: finalTotalTokens,
        estimated: estimatedUsage,
      })

      this.logger?.info('requests', {
        requestId: record.requestId,
        baseRequestId: record.baseRequestId,
        provider: profile.protocol,
        model: profile.model,
        promptVersion: actionDef.promptVersion ?? undefined,
        durationMs: Date.now() - startedAt,
        usage: { inputTokens: finalPromptTokens, outputTokens: finalCompletionTokens },
        message: `stream=${String(streamEnabled)} chunks=${textChunkCount} reasoning=${reasoningChunkCount} firstMs=${String(firstChunkMs)} coreMs=${String(firstCoreMeaningMs)} firstKey=${String(firstJsonKey)}`,
      })

      this.callbacks.sendAiDone({ requestId: record.requestId, answer: finalAnswer })
    } catch (err) {
      if (
        abortController.signal.aborted ||
        isAbortError(err) ||
        !this.isCurrentRequest(record.requestId)
      ) {
        return
      }
      const appError =
        err instanceof GlossaeError
          ? err.appError
          : createAppError(
              'E_PROVIDER_TIMEOUT',
              err instanceof Error ? err.message : '模型请求失败',
            )
      record.error = appError
      record.status = 'error'
      record.abortController = null

      this.usageService?.recordFailure({
        profileId: profile.id,
      })

      const imgKB =
        shouldAttachImage && conv.captureImageDataUrl
          ? Math.round(conv.captureImageDataUrl.length / 1024)
          : 0
      this.logger?.error('requests', {
        requestId: record.requestId,
        baseRequestId: record.baseRequestId,
        provider: profile.protocol,
        model: profile.model,
        code: appError.code,
        durationMs: Date.now() - startedAt,
        message: `${appError.message} imgKB=${imgKB} details=${JSON.stringify(appError.details ?? {})}`,
      })

      this.callbacks.sendAiError({ requestId: record.requestId, error: appError })
    }
  }

  private async finalizeAndVerifyAnswer(
    record: ManagedRequestRecord,
    snapshot: ContextSnapshot,
    profile: NonNullable<ReturnType<SettingsService['getActiveProfile']>>,
    signal: AbortSignal,
    repairUsage: {
      promptTokens: number
      completionTokens: number
      totalTokens: number
      estimated: boolean
    },
    usedVisionImage = false,
  ): Promise<AnswerPayload> {
    const fallbackTitle = this.getFallbackTitle(snapshot)
    let modelRetryUsed = false

    let parsed = parseModelAnswerJson(record.rawStreamBuffer, record.actionId, fallbackTitle)
    if (parsed.ok && parsed.repairedLocally) {
      this.logger?.info('requests', {
        requestId: record.requestId,
        code: 'E_SCHEMA_INVALID',
        retryKind: 'local',
        message: '本地 JSON 修复成功',
      })
    }

    // Schema 模型修复重试（最多 1 次，且与证据修复共享配额）
    if (!parsed.ok) {
      modelRetryUsed = true
      this.logger?.warn('requests', {
        requestId: record.requestId,
        code: 'E_SCHEMA_INVALID',
        retryKind: 'model',
        message: '发起一次模型 JSON 修复重试',
      })
      const repairPrompt = buildSchemaRepairPrompt(record.rawStreamBuffer)
      const repairedRaw = await this.collectStreamText(
        {
          profile,
          system: repairPrompt.system,
          messages: repairPrompt.messages,
          maxOutputTokens: profile.maxOutputTokens,
          temperature: 0,
          jsonMode: profile.jsonMode,
        },
        signal,
        repairUsage,
      )
      parsed = parseModelAnswerJson(repairedRaw, record.actionId, fallbackTitle)
      if (!parsed.ok) {
        return buildSchemaFallbackAnswer(record.rawStreamBuffer, record.actionId, fallbackTitle)
      }
    }

    let answer = parsed.answer

    // AC-41：视觉通道无 OCR 文本时跳过文本证据匹配，直接标 evidenceUnverified = true 且置信度降至 low
    if (usedVisionImage && snapshot.origin === 'capture' && !snapshot.selection.trim()) {
      return {
        ...answer,
        confidence: 'low',
        evidenceUnverified: true,
      }
    }

    const verification = verifyEvidenceAgainstContext(answer.evidenceSpan, snapshot)

    if (verification.status === 'matched') {
      if (verification.matchMode === 'punctuationLocal') {
        this.logger?.info('requests', {
          requestId: record.requestId,
          code: 'E_EVIDENCE_MISMATCH',
          retryKind: 'local',
          message: '标点空白归一化本地重匹配成功',
        })
      }
      return answer
    }

    if (verification.status === 'empty') {
      return {
        ...answer,
        evidenceUnverified: true,
      }
    }

    // 证据未匹配：若尚未消耗模型修复配额，发起一次证据模型重试
    if (!modelRetryUsed) {
      this.logger?.warn('requests', {
        requestId: record.requestId,
        code: 'E_EVIDENCE_MISMATCH',
        retryKind: 'model',
        message: '发起一次证据模型修复重试',
      })
      const corpus = collectEnabledEvidenceCorpus(snapshot)
      const repairPrompt = buildEvidenceRepairPrompt({
        previousJson: JSON.stringify(answer),
        evidenceSources: corpus,
      })
      const repairedRaw = await this.collectStreamText(
        {
          profile,
          system: repairPrompt.system,
          messages: repairPrompt.messages,
          maxOutputTokens: profile.maxOutputTokens,
          temperature: 0,
          jsonMode: profile.jsonMode,
        },
        signal,
        repairUsage,
      )
      const repairedParsed = parseModelAnswerJson(repairedRaw, record.actionId, fallbackTitle)
      if (repairedParsed.ok) {
        const recheck = verifyEvidenceAgainstContext(repairedParsed.answer.evidenceSpan, snapshot)
        if (recheck.status === 'matched') {
          return repairedParsed.answer
        }
        answer = repairedParsed.answer
      }
    }

    // 重试后仍未匹配：置信度降为 low 并标记 evidenceUnverified
    return {
      ...answer,
      confidence: 'low',
      evidenceUnverified: true,
    }
  }

  private async collectStreamText(
    req: Parameters<ProviderPort['stream']>[0],
    signal: AbortSignal,
    usageTarget?: {
      promptTokens: number
      completionTokens: number
      totalTokens: number
      estimated: boolean
    },
  ): Promise<string> {
    let out = ''
    let sawUsage = false
    let promptTok = 0
    let completionTok = 0
    let totalTok = 0
    try {
      for await (const delta of this.providerPort.stream(req, signal)) {
        if (signal.aborted) break
        if (delta.type === 'text') {
          out += delta.text
        } else if (delta.type === 'usage') {
          sawUsage = true
          promptTok = Math.max(promptTok, delta.promptTokens)
          completionTok = Math.max(completionTok, delta.completionTokens)
          totalTok = Math.max(
            totalTok,
            delta.totalTokens ?? delta.promptTokens + delta.completionTokens,
          )
        }
      }
    } catch {
      // 模型修复重试异常时退回上一次降级处理，不覆盖主流程错误
    }
    if (usageTarget) {
      if (sawUsage) {
        usageTarget.promptTokens += promptTok
        usageTarget.completionTokens += completionTok
        usageTarget.totalTokens += totalTok
      } else if (out.length > 0) {
        const estPrompt =
          estimateTokens(req.system) +
          req.messages.reduce((sum, msg) => sum + estimateTokens(msg.content), 0)
        const estCompletion = estimateTokens(out)
        usageTarget.promptTokens += estPrompt
        usageTarget.completionTokens += estCompletion
        usageTarget.totalTokens += estPrompt + estCompletion
        usageTarget.estimated = true
      }
    }
    return out
  }

  private disposeActiveConversation(): void {
    if (!this.conversation) return
    const captureSessionId = this.conversation.session.captureSessionId
    for (const req of this.conversation.requests.values()) {
      this.clearReadyTimer(req)
      req.abortController?.abort()
      req.abortController = null
      req.status = 'closed'
    }
    this.conversation.requests.clear()
    this.conversation = null
    if (captureSessionId) {
      this.callbacks.onReleaseCaptureSession?.(captureSessionId)
    }
  }

  private clearReadyTimer(record: ManagedRequestRecord): void {
    if (record.readyTimer) {
      clearTimeout(record.readyTimer)
      record.readyTimer = null
    }
  }

  private isCurrentRequest(requestId: string): boolean {
    return this.conversation?.currentRequestId === requestId
  }

  private getCurrentManagedRequest(requestId: string): ManagedRequestRecord | null {
    if (!this.conversation || this.conversation.currentRequestId !== requestId) {
      return null
    }
    return this.conversation.requests.get(requestId) ?? null
  }

  private requireCompletedRequest(
    requestId: string,
  ): ManagedRequestRecord & { answer: AnswerPayload } {
    if (!this.conversation) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '当前对话快照不存在或已释放')
    }
    const record = this.conversation.requests.get(requestId)
    if (!record) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '指定请求不存在或已释放')
    }
    if (record.status !== 'done' || !record.answer) {
      throw new GlossaeError('E_REQUEST_STATE', '当前回答尚未完成')
    }
    return record as ManagedRequestRecord & { answer: AnswerPayload }
  }

  private getFallbackTitle(snapshot: ContextSnapshot): string {
    return sliceByCodePoints(snapshot.selection.trim() || snapshot.windowTitle || 'Glossae', 40)
  }
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}
