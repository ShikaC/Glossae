import { randomUUID } from 'node:crypto'
import { createAppError, GlossaeError, type AppError, type ErrorCode } from '@contracts/errors'
import type {
  AiDeltaPayload,
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  AnswerPayload,
  ArchivedConversationRecord,
  ArchivedConversationTurn,
  ContextSnapshot,
  ConversationSession,
  ConversationTurn,
  DegradationReason,
  DraftEntryView,
  FollowUpInput,
  GlossaryEntry,
  ModelActionId,
  Rect,
  RequestKind,
  ResultContextView,
  ResultOpenPayload,
  ResultPreparationReason,
  ResultPreparationState,
  WebSourceRef,
} from '@contracts/types'
import { ACTION_REGISTRY, getActionCapabilities, isShortTranslationTerm } from '@core/actions/index'
import { stripOcrTextFromAnswer } from '@core/review/transitions'
import {
  buildActionPrompt,
  buildEvidenceRepairPrompt,
  buildSchemaRepairPrompt,
  buildSegmentMapPrompt,
  buildSegmentReducePrompt,
} from '@core/actions/prompts'
import { buildInterruptedAnswerPlaceholder, extractStreamingCoreMeaning } from '@core/answer/index'
import { collectEnabledEvidenceCorpus, verifyEvidenceAgainstContext } from '@core/answer/evidence'
import { buildSchemaFallbackAnswer, parseModelAnswerJson } from '@core/answer/parser'
import {
  codePointLength,
  estimateTokens,
  SELECTION_PREVIEW_MAX_LENGTH,
  sliceByCodePoints,
  truncateTextHeadTail,
} from '@core/context/index'
import type { PageFetchPort, ProviderPort, WebSearchPort, WindowPort } from '@core/ports/index'
import {
  decideTextRoute,
  extractSearchQueryFromContext,
  extractUrlFromSelection,
  isHttpOrHttpsUrl,
  splitDocumentIntoSegments,
  type DocumentSegment,
  type ModelProfile,
} from '@core/routing/index'
import { resolveAnswerLanguage } from '@core/settings/index'
import { isAbortError } from '../providers/http'
import type { CaptureExplainLaunchPayload } from './capture'
import type { ConversationArchiveService } from './conversations'
import type { CreateDraftInput, KnowledgeService } from './knowledge'
import type { StructuredLogger } from './logger'
import type { SelectionContextService } from './selection'
import type { SettingsService } from './settings'
import type { ModelUsageService } from './usage'

/**
 * 主进程统一请求注册表与执行管线（单一权威）：
 * - 统一承载 toolbar:run、capture:explain、search:explainPage、result:followUp、result:retry、ai:cancel、result:close、result:ready 与面板重载恢复
 * - 严格遵守结果面板握手（result:ready 前不发 ai:*，超时 2s 自动释放并关闭）
 * - M3 支持 L2 1.5s 超时等待、链接/页面正文抓取、长文 3 路并发 map-reduce 分片与混合联网搜索增强
 * - 严格控制 schema 修复重试与证据修复重试合计最多 1 次
 * - 维护最近 20 轮对话历史与精确来源窗口句柄（句柄绝不进入 IPC 或持久化）
 */

const DEFAULT_READY_TIMEOUT_MS = 2000
const DEFAULT_L2_WAIT_TIMEOUT_MS = 1500
const MAX_MAP_CONCURRENCY = 3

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
  enableWebSearch?: boolean
  preparation: ResultPreparationState
  preparationReason?: ResultPreparationReason
  pendingLinkUrl?: string
  pendingPageExtract?: () => Promise<{ title: string; url: string; text: string }>
  pendingL2SelectionId?: string
  /** 直接持有冻结选区时的在途 L2 任务引用，防止 result:ready 前工具栏隐藏清空 selectionService.current 导致 L2 丢失 */
  pendingL2Task?: {
    settled: boolean
    result: string | null
    promise: Promise<string | null>
  }
  status: RequestStatus
  readyReceived: boolean
  pendingReloadReplay: boolean
  readyTimer: ReturnType<typeof setTimeout> | null
  abortController: AbortController | null
  rawStreamBuffer: string
  modelName?: string
  autoDraft?: DraftEntryView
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
  historyTurns: Array<ConversationTurn & { requestId?: string }>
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
  /** M4：首轮完成自动生成草稿或草稿写入失败时通知结果面板（AC-13 / AC-70） */
  sendDraftCreated?: (
    payload: { requestId: string; draft: DraftEntryView } | { requestId: string; error: AppError },
  ) => void
  /** 主窗口工作台自由聊天与历史会话追问流式事件 */
  sendWorkspaceAiStarted?: (payload: { conversationId: string; requestId: string }) => void
  sendWorkspaceAiDelta?: (payload: {
    conversationId: string
    requestId: string
    type: 'text' | 'reasoning'
    text: string
  }) => void
  sendWorkspaceAiDone?: (payload: {
    conversationId: string
    requestId: string
    turn: ArchivedConversationTurn
    conversation: ArchivedConversationRecord
  }) => void
  sendWorkspaceAiError?: (payload: {
    conversationId: string
    requestId: string
    error: AppError
  }) => void
}

export interface RequestPipelineOptions {
  settingsService: Pick<SettingsService, 'getSettingsView' | 'getActiveProfile'> &
    Partial<Pick<SettingsService, 'getFailoverProfiles'>>
  selectionService: SelectionContextService
  providerPort: ProviderPort
  windowPort: WindowPort
  callbacks: RequestPipelineCallbacks
  conversationArchive?: ConversationArchiveService
  knowledgeService?: Pick<
    KnowledgeService,
    'createAutoDraft' | 'createOrUpdateRevisionDraft' | 'lookupFeedbackEntries'
  > &
    Partial<Pick<KnowledgeService, 'approveDrafts' | 'getDraft'>>
  pageFetchPort?: PageFetchPort
  webSearchPort?: WebSearchPort
  getWebSearchApiKey?: () => string | null
  getSystemLocale?: () => string
  usageService?: ModelUsageService
  logger?: StructuredLogger
  readyTimeoutMs?: number
  l2WaitTimeoutMs?: number
}

function buildResultContextView(
  snapshot: ContextSnapshot,
  preparation: ResultContextView['preparation'] = 'ready',
  ocrText?: string | null,
  promptInstruction?: string,
  capturePreviewDataUrl?: string,
  preparationReason?: ResultPreparationReason,
): ResultContextView {
  const normalizedOcr = ocrText?.trim() || ''
  const normalizedInstruction = promptInstruction?.trim() || ''
  const normalizedPreview =
    snapshot.origin === 'capture' && capturePreviewDataUrl?.startsWith('data:image/')
      ? capturePreviewDataUrl
      : ''
  const fullDocText =
    snapshot.documentText?.trim() ||
    (codePointLength(snapshot.selection) > SELECTION_PREVIEW_MAX_LENGTH
      ? snapshot.selection.trim()
      : '')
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
    ...(fullDocText.length > 0 ? { documentText: fullDocText } : {}),
    selectionPreview: sliceByCodePoints(snapshot.selection, SELECTION_PREVIEW_MAX_LENGTH),
    preparation,
    ...(preparationReason ? { preparationReason } : {}),
  }
}

export class RequestPipelineService {
  private readonly settingsService: RequestPipelineOptions['settingsService']
  private readonly selectionService: SelectionContextService
  private readonly providerPort: ProviderPort
  private readonly windowPort: WindowPort
  private readonly callbacks: RequestPipelineCallbacks
  private readonly conversationArchive?: ConversationArchiveService
  private readonly knowledgeService?: RequestPipelineOptions['knowledgeService']
  private readonly pageFetchPort?: PageFetchPort
  private readonly webSearchPort?: WebSearchPort
  private readonly getWebSearchApiKey?: () => string | null
  private readonly getSystemLocale?: () => string
  private readonly usageService?: ModelUsageService
  private readonly logger?: StructuredLogger
  private readonly readyTimeoutMs: number
  private readonly l2WaitTimeoutMs: number
  private conversation: ActiveConversationState | null = null
  private activeWorkspaceChat: {
    requestId: string
    conversationId: string
    abortController: AbortController
  } | null = null

  constructor(options: RequestPipelineOptions) {
    this.settingsService = options.settingsService
    this.selectionService = options.selectionService
    this.providerPort = options.providerPort
    this.windowPort = options.windowPort
    this.callbacks = options.callbacks
    this.conversationArchive = options.conversationArchive
    this.knowledgeService = options.knowledgeService
    this.pageFetchPort = options.pageFetchPort
    this.webSearchPort = options.webSearchPort
    this.getWebSearchApiKey = options.getWebSearchApiKey
    this.getSystemLocale = options.getSystemLocale
    this.usageService = options.usageService
    this.logger = options.logger
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.l2WaitTimeoutMs = options.l2WaitTimeoutMs ?? DEFAULT_L2_WAIT_TIMEOUT_MS
  }

  private resolveEffectiveAnswerLanguage(settings: {
    answerLanguage?: string
    language: 'system' | 'zh-CN' | 'en-US'
  }): string {
    return resolveAnswerLanguage(
      settings.answerLanguage,
      settings.language,
      this.getSystemLocale?.(),
    )
  }

  getActiveRequestId(): string | null {
    return this.conversation?.currentRequestId ?? null
  }

  getConversationSnapshot(): ConversationSession | null {
    return this.conversation?.session ?? null
  }

  /**
   * 工具栏模型动作入口：冻结语境、识别链接总结与在途 L2 等待、创建首轮请求并立即打开结果面板。
   */
  runToolbarAction(params: {
    actionId: ModelActionId
    selectionId: string
    enableWebSearch?: boolean
  }): string {
    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }

    const hadPendingL2 = this.selectionService.hasPendingL2(params.selectionId)
    const frozenRecord = this.selectionService.freezeForRun(params.selectionId)
    // 按动作能力策略决定是否等待慢速 L2 周边屏幕 OCR（仅 explain 需要周边语境消歧；translate / summarize / polish 直接跳过，避免 1.5s 无效阻塞与上下文超时降级）
    const shouldAwaitPendingL2 =
      getActionCapabilities(params.actionId).awaitPendingL2 &&
      hadPendingL2 &&
      !frozenRecord.userEditedL2

    // 新的首轮请求先中止并释放旧对话
    this.disposeActiveConversation()

    const requestId = randomUUID()
    const now = new Date().toISOString()

    // M3 6.1.3：选区为 http/https 链接且动作是“总结”时，转入链接抓取文档模式
    const linkUrl =
      params.actionId === 'summarize'
        ? extractUrlFromSelection(frozenRecord.context.selection)
        : null
    let initialContext: ContextSnapshot = frozenRecord.context
    let preparation: ResultPreparationState = 'ready'
    let preparationReason: ResultPreparationReason | undefined

    if (linkUrl) {
      initialContext = {
        ...frozenRecord.context,
        id: randomUUID(),
        mode: 'document',
        origin: 'link',
        pageUrl: linkUrl,
        layers: {
          ...frozenRecord.context.layers,
          l2: false,
          l3: true,
          l4: true,
        },
      }
      preparation = 'fetching'
      preparationReason = 'linkFetch'
    } else if (shouldAwaitPendingL2 && frozenRecord.context.mode === 'selection') {
      preparation = 'fetching'
      preparationReason = 'contextL2'
    }

    const requestRecord: ManagedRequestRecord = {
      requestId,
      baseRequestId: requestId,
      requestKind: 'first',
      actionId: params.actionId,
      selectionId: params.selectionId,
      includeDocumentText: initialContext.mode === 'document',
      includeImage: false,
      ...(params.enableWebSearch !== undefined ? { enableWebSearch: params.enableWebSearch } : {}),
      preparation,
      ...(preparationReason ? { preparationReason } : {}),
      ...(linkUrl ? { pendingLinkUrl: linkUrl } : {}),
      ...(!linkUrl && shouldAwaitPendingL2 && frozenRecord.context.mode === 'selection'
        ? {
            pendingL2SelectionId: params.selectionId,
            ...(frozenRecord.l2Task ? { pendingL2Task: frozenRecord.l2Task } : {}),
          }
        : {}),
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
        contextSnapshot: initialContext,
        answers: {},
        captureSessionId: initialContext.captureSessionId ?? null,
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
      ...(payload.enableWebSearch !== undefined
        ? { enableWebSearch: payload.enableWebSearch }
        : {}),
      preparation: 'ready',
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
   * M3 搜索窗口“解释当前页面”入口（6.6 / AC-36）：
   * 立即打开结果面板（preparation = 'fetching'），握手后并行抓取页面正文并进入文档路由。
   */
  runPageExplain(params: {
    url: string
    title: string
    extractText: () => Promise<{ title: string; url: string; text: string }>
    enableWebSearch?: boolean
  }): string {
    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }

    this.disposeActiveConversation()

    const settings = this.settingsService.getSettingsView()
    const requestId = randomUUID()
    const now = new Date().toISOString()
    const initialContext: ContextSnapshot = {
      id: randomUUID(),
      selection: params.title.trim() || params.url,
      mode: 'document',
      origin: 'page',
      sourceApp: 'Glossae Search',
      windowTitle: params.title.trim() || params.url,
      pageUrl: params.url,
      budgetTokens: settings.context.budgetTokens,
      layers: {
        l1: settings.context.enableWindowTitle,
        l2: false,
        l3: true,
        l4: true,
      },
      capturedAt: now,
    }

    const requestRecord: ManagedRequestRecord = {
      requestId,
      baseRequestId: requestId,
      requestKind: 'first',
      actionId: 'explain',
      selectionId: null,
      includeDocumentText: true,
      includeImage: false,
      ...(params.enableWebSearch !== undefined ? { enableWebSearch: params.enableWebSearch } : {}),
      preparation: 'fetching',
      preparationReason: 'pageFetch',
      pendingPageExtract: params.extractText,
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
        contextSnapshot: initialContext,
        answers: {},
        captureSessionId: null,
        createdAt: now,
        updatedAt: now,
      },
      sourceWindowHandle: null,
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

    const firstRecord = this.conversation.requests.get(input.baseRequestId)
    if (!firstRecord) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '首轮请求记录不存在')
    }

    const firstAnswer = this.conversation.session.answers[input.baseRequestId]
    if (!firstAnswer || firstRecord.status !== 'done') {
      throw new GlossaeError('E_REQUEST_STATE', '首轮回答尚未完成，暂无法发起追问')
    }

    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }

    // 追问只中止当前展示请求，保留首轮快照与历史回答；若前一条仍在生成则同步下发 interrupted 完成态，杜绝僵尸气泡
    const prevCurrent = this.conversation.requests.get(this.conversation.currentRequestId)
    if (prevCurrent) {
      this.clearReadyTimer(prevCurrent)
      const prevRunning =
        prevCurrent.status === 'binding' ||
        prevCurrent.status === 'requesting' ||
        prevCurrent.status === 'streaming'
      prevCurrent.abortController?.abort()
      prevCurrent.abortController = null
      if (prevRunning) {
        const interrupted = this.buildInterruptedAnswer(
          prevCurrent,
          this.conversation.session.contextSnapshot,
        )
        prevCurrent.answer = interrupted
        prevCurrent.status = 'done'
        if (prevCurrent.readyReceived) {
          this.callbacks.sendAiDone({ requestId: prevCurrent.requestId, answer: interrupted })
        }
      }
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
      ...(input.enableWebSearch !== undefined ? { enableWebSearch: input.enableWebSearch } : {}),
      preparation: 'ready',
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

    // 无论来自重载回放，还是在 binding 阶段即已取消/终结，result:ready 抵达后均补发终态，防止界面卡在“生成中…”
    if (record.pendingReloadReplay || record.status === 'done' || record.status === 'error') {
      record.pendingReloadReplay = false
      if (record.status === 'done' && record.answer) {
        this.callbacks.sendAiDone({ requestId, answer: record.answer })
        if (record.autoDraft) {
          this.callbacks.sendDraftCreated?.({ requestId, draft: record.autoDraft })
        }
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
      record.answer = this.buildInterruptedAnswer(record, this.conversation.session.contextSnapshot)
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

    const interruptedAnswer = this.buildInterruptedAnswer(
      record,
      this.conversation.session.contextSnapshot,
    )

    record.answer = interruptedAnswer
    record.status = 'done'

    if (wasReady && this.conversation.currentRequestId === requestId) {
      this.callbacks.sendAiDone({ requestId, answer: interruptedAnswer })
    }
  }

  /**
   * 重试请求（AC-70）及一键“联网查证”重生成：
   * - 普通重试仅对 retryable = true 错误或 interrupted = true 回答开放
   * - 显式指定 enableWebSearch = true 时，亦允许对已完成回答发起联网查证重跑（沿用同一 requestId 与语境快照）
   */
  retryRequest(input: string | { requestId: string; enableWebSearch?: boolean }): void {
    const requestId = typeof input === 'string' ? input : input.requestId
    const enableWebSearch = typeof input === 'string' ? undefined : input.enableWebSearch

    if (!this.conversation) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '当前对话快照不存在或已释放')
    }
    const record = this.conversation.requests.get(requestId)
    if (!record || this.conversation.currentRequestId !== requestId) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '指定请求的快照不存在或已释放')
    }

    const canRetryError = record.status === 'error' && Boolean(record.error?.retryable)
    const canRetryInterrupted = record.status === 'done' && Boolean(record.answer?.interrupted)
    const canWebVerifyDone = record.status === 'done' && enableWebSearch === true
    if (!canRetryError && !canRetryInterrupted && !canWebVerifyDone) {
      throw new GlossaeError('E_REQUEST_STATE', '当前请求状态不允许重试')
    }
    if (!record.readyReceived) {
      throw new GlossaeError('E_REQUEST_STATE', '结果面板尚未完成就绪握手，请稍后重试')
    }
    this.clearReadyTimer(record)
    record.pendingReloadReplay = false

    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '当前没有可用的模型档案，请先在设置中选择')
    }

    if (enableWebSearch !== undefined) {
      record.enableWebSearch = enableWebSearch
    }

    // 若为截图会话重试且当前切换为了视觉模型，优先允许重新走视觉通道
    if (this.conversation.session.contextSnapshot.origin === 'capture' && activeProfile.vision) {
      record.includeImage = true
    }

    record.rawStreamBuffer = ''
    record.error = undefined
    record.answer = undefined
    // 清理 session.answers 与 historyTurns 中该轮旧回答，阻止首轮联网重跑失败/取消后残留脏历史
    delete this.conversation.session.answers[requestId]
    this.conversation.historyTurns = this.conversation.historyTurns.filter(
      (item) => item.requestId !== requestId,
    )
    record.status = 'requesting'
    void this.executeModelRequest(record)
  }

  /**
   * 关闭结果面板并释放整个对话与语境快照（幂等）。
   * 未传入 requestId（如系统窗口关闭按钮 / Cmd+W）时无条件释放活跃会话并隐藏面板。
   */
  closeResult(requestId?: string): void {
    if (requestId !== undefined) {
      if (!this.conversation) return
      if (!this.conversation.requests.has(requestId)) return
    }
    if (this.conversation) {
      this.disposeActiveConversation()
    }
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
   * M4 修订草稿入口（draft:createRevision，AC-54 / AC-63）：
   * 基于结果面板中指定已完成轮次的回答创建或复用修订草稿。
   */
  createRevisionDraft(requestId: string): { draftId: string; draft: DraftEntryView } {
    if (!this.knowledgeService) {
      throw new GlossaeError('E_DRAFT_STATE', '知识库服务尚未初始化')
    }
    const record = this.requireCompletedRequest(requestId)
    if (!getActionCapabilities(record.actionId).glossaryReview) {
      throw new GlossaeError('E_REQUEST_STATE', '仅“解释”动作的结果可收录至术语知识库')
    }
    if (record.answer.interrupted) {
      throw new GlossaeError(
        'E_REQUEST_STATE',
        '已中断的回答不可用于更新术语，请先重试生成完整结果',
      )
    }
    const conv = this.conversation
    if (!conv) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '当前对话快照不存在或已释放')
    }

    const input = this.buildDraftInputFromRequest(
      record,
      conv.session.contextSnapshot,
      record.answer,
    )
    const created = this.knowledgeService.createOrUpdateRevisionDraft(input)
    record.autoDraft = created.draft
    return created
  }

  private buildDraftInputFromRequest(
    record: ManagedRequestRecord & { answer: AnswerPayload },
    snapshot: ContextSnapshot,
    answer: AnswerPayload,
  ): CreateDraftInput {
    const activeProfile = this.settingsService.getActiveProfile()
    const saveCaptureImages = this.settingsService.getSettingsView().archive.saveCaptureImages
    const allowCaptureSelection = snapshot.origin !== 'capture' || saveCaptureImages
    return {
      action: record.actionId,
      answer,
      selectionFallbackTerm: this.getFallbackTitle(snapshot, allowCaptureSelection),
      baseRequestId: record.baseRequestId,
      sourceRequestId: record.requestId,
      sourceApp: snapshot.sourceApp ?? null,
      sourceTitle: snapshot.windowTitle ?? null,
      sourceUrl: snapshot.pageUrl ?? null,
      capturedAt: snapshot.capturedAt,
      model: record.modelName ?? activeProfile?.model ?? 'unknown',
    }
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
      if (snap.layers.l3 && snap.pageUrl && isHttpOrHttpsUrl(snap.pageUrl)) {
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
      baseRequestId: record.baseRequestId,
      requestKind: record.requestKind,
      actionId: record.actionId,
      selectionId: record.selectionId,
      view: buildResultContextView(
        this.conversation.session.contextSnapshot,
        record.preparation,
        this.conversation.captureOcrText,
        this.conversation.captureInstruction,
        this.conversation.captureImageDataUrl,
        record.preparationReason,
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

    const failoverChain = this.getFailoverChain()
    if (failoverChain.length === 0) {
      const err = createAppError('E_MODEL_PROFILE_INVALID', '当前没有可用的模型档案')
      record.error = err
      record.status = 'error'
      this.callbacks.sendAiError({ requestId: record.requestId, error: err })
      return
    }
    let profile = failoverChain[0]!

    const settings = this.settingsService.getSettingsView()
    const abortController = new AbortController()
    record.abortController = abortController
    record.status = 'requesting'
    record.rawStreamBuffer = ''

    const startedAt = Date.now()
    const actionDef = ACTION_REGISTRY[record.actionId]
    const streamEnabled = settings.streamOutput
    const deepThinkingEnabled = settings.deepThinking

    let snapshot = conv.session.contextSnapshot
    let shouldAttachImage = Boolean(
      record.includeImage && profile.vision && Boolean(conv.captureImageDataUrl),
    )
    let degradedReasons: DegradationReason[] = []
    let skipEvidenceModelRetry = false
    let webSources: WebSourceRef[] = []
    let enteredModelPhase = false

    const addDegradedReason = (reason: DegradationReason) => {
      if (!degradedReasons.includes(reason)) {
        degradedReasons = [...degradedReasons, reason]
      }
    }

    try {
      // === 阶段 1：M3 语境准备（L2 1.5s 等待 / 链接抓取 / 页面正文抓取） ===
      if (record.pendingL2SelectionId || record.pendingL2Task) {
        const l2SelectionId = record.pendingL2SelectionId
        const l2Task = record.pendingL2Task
        let l2Result: { surrounding: string | null; timedOut: boolean }
        if (l2Task) {
          if (l2Task.settled) {
            l2Result = {
              surrounding: snapshot.surrounding ?? l2Task.result ?? null,
              timedOut: false,
            }
          } else {
            let l2Timer: ReturnType<typeof setTimeout> | null = null
            let onL2Abort: (() => void) | null = null
            try {
              l2Result = await Promise.race([
                l2Task.promise.then((surrounding) => ({ surrounding, timedOut: false })),
                new Promise<{ surrounding: null; timedOut: true }>((resolve) => {
                  l2Timer = setTimeout(
                    () => resolve({ surrounding: null, timedOut: true }),
                    this.l2WaitTimeoutMs,
                  )
                }),
                new Promise<{ surrounding: null; timedOut: false }>((resolve) => {
                  if (abortController.signal.aborted) {
                    resolve({ surrounding: null, timedOut: false })
                    return
                  }
                  onL2Abort = () => resolve({ surrounding: null, timedOut: false })
                  abortController.signal.addEventListener('abort', onL2Abort, { once: true })
                }),
              ])
            } finally {
              if (l2Timer) clearTimeout(l2Timer)
              if (onL2Abort) abortController.signal.removeEventListener('abort', onL2Abort)
            }
          }
        } else if (l2SelectionId) {
          l2Result = await this.selectionService.waitForPendingL2(
            l2SelectionId,
            this.l2WaitTimeoutMs,
            abortController.signal,
          )
        } else {
          l2Result = { surrounding: null, timedOut: false }
        }
        if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) return
        record.pendingL2SelectionId = undefined
        record.pendingL2Task = undefined
        if (l2Result.timedOut) {
          snapshot = {
            ...snapshot,
            layers: { ...snapshot.layers, l2: false },
          }
          conv.session.contextSnapshot = snapshot
          addDegradedReason('contextTimeout')
          record.preparation = 'degraded'
        } else if (l2Result.surrounding) {
          snapshot = {
            ...snapshot,
            surrounding: l2Result.surrounding,
            layers: { ...snapshot.layers, l2: true },
          }
          conv.session.contextSnapshot = snapshot
          record.preparation = 'ready'
        } else {
          record.preparation = 'ready'
        }
      }

      if (record.pendingLinkUrl) {
        const linkUrl = record.pendingLinkUrl
        if (!this.pageFetchPort) {
          throw new GlossaeError(
            'E_SEARCH_EXTRACT_FAILED',
            '网页抓取器尚未初始化，请使用 Cmd/Ctrl+A 与 Cmd/Ctrl+C 复制全文后点击“总结全文”',
            { retryable: true },
          )
        }
        try {
          const extracted = await this.pageFetchPort.fetchUrl(linkUrl, abortController.signal)
          if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) return
          record.pendingLinkUrl = undefined
          snapshot = {
            ...snapshot,
            id: randomUUID(),
            selection: extracted.title || linkUrl,
            pageUrl: extracted.url || linkUrl,
            documentText: extracted.text,
            layers: { ...snapshot.layers, l3: true, l4: true },
          }
          conv.session.contextSnapshot = snapshot
          record.preparation = 'ready'
        } catch (fetchErr) {
          if (abortController.signal.aborted || isAbortError(fetchErr)) return
          throw new GlossaeError(
            'E_SEARCH_EXTRACT_FAILED',
            '链接正文抓取失败，请使用 Command/Ctrl+A 与 Command/Ctrl+C 复制全文后重新触发“总结全文”',
            { retryable: true },
          )
        }
      }

      if (record.pendingPageExtract) {
        const extractFn = record.pendingPageExtract
        try {
          const extracted = await extractFn()
          if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) return
          record.pendingPageExtract = undefined
          snapshot = {
            ...snapshot,
            id: randomUUID(),
            selection: extracted.title || snapshot.pageUrl || snapshot.selection,
            pageUrl: extracted.url || snapshot.pageUrl,
            documentText: extracted.text,
            layers: { ...snapshot.layers, l3: true, l4: true },
          }
          conv.session.contextSnapshot = snapshot
          record.preparation = 'ready'
        } catch (pageErr) {
          if (abortController.signal.aborted || isAbortError(pageErr)) return
          // 6.6 规则：解释当前页面抓取失败时清空 pendingPageExtract 避免重试误抓其他页面，保留标题与 URL 并降级
          record.pendingPageExtract = undefined
          addDegradedReason('pageFetchFailed')
          skipEvidenceModelRetry = true
          record.preparation = 'degraded'
        }
      }

      if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) return

      // === 阶段 2：M3 混合联网搜索增强（builtin 四源 + 官网直抓 / native 原生透传） ===
      // 仅 explain（且非已抓取正文的“解释当前页面”首轮）默认响应自动联网；
      // translate / summarize / polish 仅在用户显式启用联网（enableWebSearch === true）时执行
      const actionCaps = getActionCapabilities(record.actionId)
      const webSearchCfg = settings.search.webSearch
      const allowAutoWebSearch =
        actionCaps.autoWebSearch && !(record.requestKind === 'first' && snapshot.origin === 'page')
      const wantsWebSearch =
        record.enableWebSearch === true ||
        (record.enableWebSearch !== false &&
          allowAutoWebSearch &&
          webSearchCfg.mode !== 'off' &&
          webSearchCfg.trigger === 'auto')

      let useNativeWebSearch = wantsWebSearch && webSearchCfg.mode === 'native'
      const runBuiltinWebSearch = () =>
        this.executeBuiltinWebSearch({
          selection: snapshot.selection,
          instruction: record.instruction,
          windowTitle: snapshot.windowTitle,
          webSearchCfg,
          signal: abortController.signal,
        })

      if (wantsWebSearch && !useNativeWebSearch) {
        const fetchedSources = await runBuiltinWebSearch()
        if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) return
        if (fetchedSources.length > 0) {
          webSources = fetchedSources
        } else {
          addDegradedReason('webSearchFailed')
        }
      }

      // === 阶段 3：M3 长文分段路由基础度量（具体分段策略在故障转移循环内按每个候选模型的 contextWindow 计算） ===
      const docText = snapshot.documentText?.trim() || ''
      const routeTokens =
        snapshot.mode === 'document' && docText
          ? estimateTokens(docText)
          : estimateTokens(snapshot.selection)

      const glossaryEntries: GlossaryEntry[] =
        actionCaps.glossaryFeedback && this.knowledgeService && snapshot.selection.trim()
          ? this.knowledgeService.lookupFeedbackEntries(snapshot.selection)
          : []

      let emittedStreamDelta = false
      let emittedProgressDelta = false

      const effectiveAnswerLanguage = this.resolveEffectiveAnswerLanguage(settings)

      const runSingleProviderPass = async (passParams: {
        passSnapshot: ContextSnapshot
        attachImage: boolean
        passDegradedReasons: DegradationReason[]
        nativeWebSearch: boolean
        passWebSources: WebSourceRef[]
        overridePrompt?: {
          system: string
          messages: Array<{ role: 'user' | 'assistant'; content: string }>
          estimatedInputTokens: number
        }
        segmentCount?: number
      }) => {
        const prompt =
          passParams.overridePrompt ??
          buildActionPrompt({
            actionId: record.actionId,
            context: passParams.passSnapshot,
            translationTargetLanguage: settings.translationTargetLanguage,
            answerLanguage: effectiveAnswerLanguage,
            instruction: record.instruction,
            history:
              record.requestKind === 'followUp'
                ? conv.historyTurns
                    .filter((item) => item.requestId !== record.requestId)
                    .map(({ role, content }) => ({ role, content }))
                : undefined,
            includeDocumentText: record.includeDocumentText,
            hasAttachedImage: passParams.attachImage,
            maxInputTokens: Math.max(1024, profile.contextWindow - profile.maxOutputTokens),
            ...(passParams.passWebSources.length > 0
              ? { webSources: passParams.passWebSources }
              : {}),
            ...(glossaryEntries.length > 0 ? { glossaryEntries } : {}),
          })

        record.rawStreamBuffer = ''
        if (!passParams.overridePrompt) {
          const startedDocText = passParams.passSnapshot.documentText?.trim()
          this.callbacks.sendAiStarted({
            requestId: record.requestId,
            actionId: record.actionId,
            estimatedInputTokens: prompt.estimatedInputTokens,
            ...(passParams.segmentCount ? { segmentCount: passParams.segmentCount } : {}),
            degradedReasons: passParams.passDegradedReasons,
            ...(startedDocText
              ? {
                  documentText: startedDocText,
                  documentTitle:
                    passParams.passSnapshot.windowTitle?.trim() ||
                    sliceByCodePoints(passParams.passSnapshot.selection, 60),
                }
              : {}),
          })
        }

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
        let reasoningStartedAt: number | null = null
        let reasoningEndedAt: number | null = null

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
            deepThinking: deepThinkingEnabled,
            ...(passParams.nativeWebSearch ? { enableNativeWebSearch: true } : {}),
            sessionId: conv.session.baseRequestId,
          },
          abortController.signal,
        )) {
          if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
            return null
          }
          if (delta.type === 'text') {
            textChunkCount += 1
            if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt
            if (reasoningStartedAt !== null && reasoningEndedAt === null) {
              reasoningEndedAt = Date.now()
            }
            if (record.rawStreamBuffer.length < 512 * 1024) {
              record.rawStreamBuffer += delta.text.slice(
                0,
                512 * 1024 - record.rawStreamBuffer.length,
              )
            }
            if (firstJsonKey === null && record.rawStreamBuffer.length <= 2048) {
              const keyMatch = /"([a-zA-Z0-9_]+)"\s*:/.exec(record.rawStreamBuffer)
              if (keyMatch?.[1]) firstJsonKey = keyMatch[1]
            }
            if (
              firstCoreMeaningMs === null &&
              record.rawStreamBuffer.length <= 4096 &&
              /"coreMeaning"\s*:\s*"/.test(record.rawStreamBuffer)
            ) {
              firstCoreMeaningMs = Date.now() - startedAt
            }
            if (streamEnabled) {
              emittedStreamDelta = true
              this.callbacks.sendAiDelta({
                requestId: record.requestId,
                type: 'text',
                text: delta.text,
              })
            }
          } else if (delta.type === 'reasoning') {
            reasoningChunkCount += 1
            const nowTs = Date.now()
            if (firstChunkMs === null) firstChunkMs = nowTs - startedAt
            if (reasoningStartedAt === null) reasoningStartedAt = nowTs
            reasoningEndedAt = nowTs
            if (reasoningChars.length < 512 * 1024) {
              reasoningChars += delta.text.slice(0, 512 * 1024 - reasoningChars.length)
            }
            if (streamEnabled) {
              emittedStreamDelta = true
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

        const reasoningDurationMs =
          reasoningStartedAt !== null && reasoningEndedAt !== null
            ? Math.max(1, reasoningEndedAt - reasoningStartedAt)
            : undefined

        return {
          prompt,
          usageAccumulator,
          reasoningChars,
          textChunkCount,
          reasoningChunkCount,
          firstChunkMs,
          firstCoreMeaningMs,
          firstJsonKey,
          reasoningDurationMs,
        }
      }

      let mapUsage = {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
      }
      let passResult: Awaited<ReturnType<typeof runSingleProviderPass>> = null
      const failedAttempts: Array<{
        name: string
        model: string
        message: string
        retryable: boolean
      }> = []
      enteredModelPhase = true

      // 保存进入候选循环前的干净基线，避免某个失败候选原地污染后续候选的降级状态与来源
      const baseUseNativeWebSearch = useNativeWebSearch
      const baseDegradedReasons = [...degradedReasons]
      const baseWebSources = [...webSources]
      const baseCaptureOcrText = conv.captureOcrText

      // 按模型优先级顺序依次尝试：当前模型尚未向界面输出正文或思考过程前失败（非用户取消）自动故障转移至下一备选模型
      for (let candidateIndex = 0; candidateIndex < failoverChain.length; candidateIndex += 1) {
        profile = failoverChain[candidateIndex]!
        let candidateNativeWebSearch = baseUseNativeWebSearch
        const candidateDegradedReasons = [...baseDegradedReasons]
        let candidateWebSources = [...baseWebSources]
        let candidateCaptureOcrText = baseCaptureOcrText
        const addCandidateDegraded = (reason: DegradationReason) => {
          if (!candidateDegradedReasons.includes(reason)) {
            candidateDegradedReasons.push(reason)
          }
        }
        let candidateSnapshot = snapshot

        shouldAttachImage = Boolean(
          record.includeImage && profile.vision && Boolean(conv.captureImageDataUrl),
        )

        // 若截图视觉请求 Failover 到非视觉候选模型且尚无 OCR 文本，先执行本地 OCR 补齐语境，杜绝发送空 [选区 L0]
        if (
          record.includeImage &&
          !shouldAttachImage &&
          candidateSnapshot.origin === 'capture' &&
          !candidateSnapshot.selection.trim()
        ) {
          let fallbackOcr: string | null = candidateCaptureOcrText?.trim() || null
          if (!fallbackOcr && conv.session.captureSessionId) {
            fallbackOcr =
              (await this.callbacks.resolveOcrForVisionFallback?.(conv.session.captureSessionId)) ??
              null
          }
          if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
            return
          }
          if (!fallbackOcr?.trim()) {
            const noOcrErr = new GlossaeError(
              'E_PROVIDER_BAD_REQUEST',
              `备选模型 ${profile.name} 不支持视觉且本地 OCR 未提取到有效文本`,
              { retryable: true },
            )
            failedAttempts.push({
              name: profile.name,
              model: profile.model,
              message: noOcrErr.appError.message,
              retryable: true,
            })
            if (candidateIndex + 1 < failoverChain.length) {
              continue
            }
            // 本地非视觉 OCR 前置校验未实际调用远端 API，不计入该档案的网络调用失败次数
            enteredModelPhase = false
            throw buildAllModelsFailedError('E_PROVIDER_BAD_REQUEST', failedAttempts)
          }
          const normalizedFallback = fallbackOcr.trim()
          candidateCaptureOcrText = normalizedFallback
          candidateSnapshot = {
            ...candidateSnapshot,
            selection: normalizedFallback,
          }
          addCandidateDegraded('visionFallback')
        }

        const candidateMapUsage = {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimated: false,
        }
        const textRoute = decideTextRoute(
          routeTokens,
          profile.contextWindow,
          profile.maxOutputTokens,
        )
        const shouldUseSegmented =
          record.requestKind === 'first' &&
          !shouldAttachImage &&
          docText.length > 0 &&
          (textRoute.strategy === 'segmented' || textRoute.strategy === 'forcedSegmented')
        const mapHardLimit = Math.max(512, textRoute.availableWindow - 320)
        const segments = shouldUseSegmented
          ? splitDocumentIntoSegments(
              docText,
              Math.min(textRoute.segmentTargetTokens, mapHardLimit),
              mapHardLimit,
            )
          : []
        const hasNextCandidate = candidateIndex + 1 < failoverChain.length

        try {
          if (segments.length > 1) {
            this.callbacks.sendAiStarted({
              requestId: record.requestId,
              actionId: record.actionId,
              estimatedInputTokens: routeTokens,
              segmentCount: segments.length,
              degradedReasons: candidateDegradedReasons,
              ...(docText
                ? {
                    documentText: docText,
                    documentTitle:
                      candidateSnapshot.windowTitle?.trim() ||
                      sliceByCodePoints(candidateSnapshot.selection, 60),
                  }
                : {}),
            })
            const segmentSummaries = await this.runSegmentedMapPhase({
              record,
              segments,
              documentTitle: candidateSnapshot.selection,
              profile,
              translationTargetLanguage: settings.translationTargetLanguage,
              answerLanguage: effectiveAnswerLanguage,
              signal: abortController.signal,
              mapUsage: candidateMapUsage,
              onProgressEmitted: () => {
                emittedProgressDelta = true
              },
            })
            if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
              return
            }
            const reducePrompt = buildSegmentReducePrompt({
              segmentSummaries,
              context: candidateSnapshot,
              actionId: record.actionId,
              translationTargetLanguage: settings.translationTargetLanguage,
              answerLanguage: effectiveAnswerLanguage,
              instruction: record.instruction,
              maxInputTokens: Math.max(1024, profile.contextWindow - profile.maxOutputTokens),
              ...(candidateWebSources.length > 0 ? { webSources: candidateWebSources } : {}),
            })
            passResult = await runSingleProviderPass({
              passSnapshot: candidateSnapshot,
              attachImage: false,
              passDegradedReasons: candidateDegradedReasons,
              nativeWebSearch: false,
              passWebSources: candidateWebSources,
              overridePrompt: reducePrompt,
              segmentCount: segments.length,
            })
          } else {
            // 独立状态机循环：允许同一候选先后经历“原生联网降级 -> 视觉 OCR 降级”，互不遮蔽
            let attemptedNativeDowngrade = false
            let attemptedVisionDowngrade = false
            while (true) {
              try {
                passResult = await runSingleProviderPass({
                  passSnapshot: candidateSnapshot,
                  attachImage: shouldAttachImage,
                  passDegradedReasons: candidateDegradedReasons,
                  nativeWebSearch: candidateNativeWebSearch,
                  passWebSources: candidateWebSources,
                })
                break
              } catch (primaryErr) {
                if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
                  return
                }
                const status =
                  primaryErr instanceof GlossaeError
                    ? Number(primaryErr.appError.details?.status)
                    : 0
                const isNativeWebSearchReject =
                  candidateNativeWebSearch &&
                  !attemptedNativeDowngrade &&
                  primaryErr instanceof GlossaeError &&
                  primaryErr.appError.code === 'E_PROVIDER_BAD_REQUEST' &&
                  (status === 400 || status === 404 || status === 422)

                if (isNativeWebSearchReject) {
                  attemptedNativeDowngrade = true
                  candidateNativeWebSearch = false
                  if (webSearchCfg.fallbackToBuiltin) {
                    const fallbackSources = await runBuiltinWebSearch()
                    if (
                      abortController.signal.aborted ||
                      !this.isCurrentRequest(record.requestId)
                    ) {
                      return
                    }
                    if (fallbackSources.length > 0) {
                      candidateWebSources = fallbackSources
                    } else {
                      addCandidateDegraded('webSearchFailed')
                    }
                  } else {
                    addCandidateDegraded('webSearchFailed')
                  }
                  continue
                }

                // AC-05：视觉请求遇到 400/415 时，按“会话 OCR 副本 -> 即时 OCR”自动降级文字通道一次
                const isVisionReject =
                  shouldAttachImage &&
                  !attemptedVisionDowngrade &&
                  primaryErr instanceof GlossaeError &&
                  primaryErr.appError.code === 'E_PROVIDER_BAD_REQUEST' &&
                  (status === 400 || status === 415)

                if (!isVisionReject) {
                  throw primaryErr
                }

                attemptedVisionDowngrade = true
                const existingOcr = candidateCaptureOcrText?.trim() || ''
                let fallbackOcr: string | null = existingOcr || null
                if (!fallbackOcr && conv.session.captureSessionId) {
                  fallbackOcr =
                    (await this.callbacks.resolveOcrForVisionFallback?.(
                      conv.session.captureSessionId,
                    )) ?? null
                }

                if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
                  return
                }

                if (!fallbackOcr || !fallbackOcr.trim()) {
                  throw new GlossaeError(
                    'E_PROVIDER_BAD_REQUEST',
                    '当前模型拒绝图片输入且本地 OCR 未提取到有效文本，请切换支持视觉的模型后重试',
                    {
                      retryable: true,
                      details: {
                        status: primaryErr.appError.details?.status,
                        visionFallbackOcrEmpty: true,
                      },
                    },
                  )
                }

                const normalizedFallback = fallbackOcr.trim()
                candidateCaptureOcrText = normalizedFallback
                if (!candidateSnapshot.selection.trim()) {
                  candidateSnapshot = {
                    ...candidateSnapshot,
                    selection: normalizedFallback,
                  }
                }
                shouldAttachImage = false
                addCandidateDegraded('visionFallback')
                this.logger?.warn('requests', {
                  requestId: record.requestId,
                  baseRequestId: record.baseRequestId,
                  code: 'E_PROVIDER_BAD_REQUEST',
                  message: '视觉请求返回 400/415，已自动降级为 OCR 文字通道重试',
                })
                continue
              }
            }
          }

          // 当前候选成功后才提交其降级状态、语境快照与 OCR 回退文本，防止失败候选污染后续视觉候选
          snapshot = candidateSnapshot
          conv.session.contextSnapshot = candidateSnapshot
          if (candidateCaptureOcrText !== undefined) {
            conv.captureOcrText = candidateCaptureOcrText
          }
          useNativeWebSearch = candidateNativeWebSearch
          webSources = candidateWebSources
          degradedReasons.length = 0
          degradedReasons.push(...candidateDegradedReasons)
          mapUsage = candidateMapUsage
          break
        } catch (candidateErr) {
          const errMessage =
            candidateErr instanceof GlossaeError
              ? candidateErr.appError.message
              : candidateErr instanceof Error
                ? candidateErr.message
                : '模型请求失败'
          const errRetryable =
            candidateErr instanceof GlossaeError ? candidateErr.appError.retryable : true
          // 将当前候选分段 Map 已消耗的 Token 附着在失败记录中，避免重复计数或虚增 successRequests
          const partialUsage =
            candidateMapUsage.totalTokens > 0
              ? {
                  promptTokens: candidateMapUsage.promptTokens,
                  completionTokens: candidateMapUsage.completionTokens,
                  totalTokens: candidateMapUsage.totalTokens,
                  estimated: candidateMapUsage.estimated,
                }
              : undefined
          if (
            abortController.signal.aborted ||
            !this.isCurrentRequest(record.requestId) ||
            record.rawStreamBuffer.length > 0 ||
            emittedStreamDelta ||
            emittedProgressDelta ||
            !hasNextCandidate
          ) {
            if (partialUsage && !abortController.signal.aborted) {
              ;(
                candidateErr as Error & {
                  __partialUsage?: typeof partialUsage
                }
              ).__partialUsage = partialUsage
            }
            if (!hasNextCandidate && failedAttempts.length > 0 && !abortController.signal.aborted) {
              failedAttempts.push({
                name: profile.name,
                model: profile.model,
                message: errMessage,
                retryable: errRetryable,
              })
              const finalCode =
                candidateErr instanceof GlossaeError
                  ? candidateErr.appError.code
                  : 'E_PROVIDER_TIMEOUT'
              const summaryErr = buildAllModelsFailedError(finalCode, failedAttempts)
              if (partialUsage) {
                ;(summaryErr as Error & { __partialUsage?: typeof partialUsage }).__partialUsage =
                  partialUsage
              }
              throw summaryErr
            }
            throw candidateErr
          }
          failedAttempts.push({
            name: profile.name,
            model: profile.model,
            message: errMessage,
            retryable: errRetryable,
          })
          const nextCandidate = failoverChain[candidateIndex + 1]!
          this.usageService?.recordFailure({
            profileId: profile.id,
            ...(partialUsage ?? {}),
          })
          this.logger?.warn('requests', {
            requestId: record.requestId,
            baseRequestId: record.baseRequestId,
            provider: profile.protocol,
            model: profile.model,
            code:
              candidateErr instanceof GlossaeError
                ? candidateErr.appError.code
                : 'E_PROVIDER_NETWORK',
            message: `模型 ${profile.name} (${profile.model}) 调用失败，自动切换至备选模型 ${nextCandidate.name} (${nextCandidate.model})`,
          })
        }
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
        reasoningDurationMs,
      } = passResult

      // 若上游未上报 usage，使用本地字符估算兜底主请求的输入输出 Token
      let estimatedUsage = !usageAccumulator.sawProviderUsage || mapUsage.estimated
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
        skipEvidenceModelRetry,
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

      if (webSources.length > 0) {
        finalAnswer = {
          ...finalAnswer,
          webSources,
        }
      }

      const finalPromptTokens =
        usageAccumulator.promptTokens + mapUsage.promptTokens + repairUsage.promptTokens
      const finalCompletionTokens =
        usageAccumulator.completionTokens + mapUsage.completionTokens + repairUsage.completionTokens
      const finalTotalTokens = Math.max(
        finalPromptTokens + finalCompletionTokens,
        usageAccumulator.totalTokens + mapUsage.totalTokens + repairUsage.totalTokens,
      )
      estimatedUsage = estimatedUsage || repairUsage.estimated

      record.modelName = profile.model
      record.answer = finalAnswer
      record.status = 'done'
      record.abortController = null
      conv.session.answers[record.requestId] = finalAnswer
      conv.session.updatedAt = new Date().toISOString()

      // 更新对话历史供后续追问使用（同一 requestId 重跑/联网查证时原地替换，避免重复叠加历史）
      conv.historyTurns = conv.historyTurns.filter((item) => item.requestId !== record.requestId)
      if (record.requestKind === 'followUp' && record.instruction?.trim()) {
        conv.historyTurns.push({
          requestId: record.requestId,
          role: 'user',
          content: record.instruction.trim(),
        })
      }
      const assistantSummary = finalAnswer.evidenceSpan
        ? `${finalAnswer.coreMeaning}\n证据：${finalAnswer.evidenceSpan}`
        : finalAnswer.coreMeaning
      conv.historyTurns.push({
        requestId: record.requestId,
        role: 'assistant',
        content: assistantSummary,
      })
      // 有界裁剪内存对话历史（保留最近 20 轮，并确保结果面板历史首位始终为 assistant 维持角色交替不变量）
      if (conv.historyTurns.length > 40) {
        conv.historyTurns = conv.historyTurns.slice(-40)
        while (conv.historyTurns.length > 0 && conv.historyTurns[0]!.role !== 'assistant') {
          conv.historyTurns.shift()
        }
      }

      this.usageService?.recordSuccess({
        profileId: profile.id,
        promptTokens: finalPromptTokens,
        completionTokens: finalCompletionTokens,
        totalTokens: finalTotalTokens,
        estimated: estimatedUsage,
      })

      const durationMs = Math.max(1, Date.now() - startedAt)

      this.logger?.info('requests', {
        requestId: record.requestId,
        baseRequestId: record.baseRequestId,
        provider: profile.protocol,
        model: profile.model,
        promptVersion: actionDef.promptVersion ?? undefined,
        durationMs,
        usage: { inputTokens: finalPromptTokens, outputTokens: finalCompletionTokens },
        message: `stream=${String(streamEnabled)} chunks=${textChunkCount} reasoning=${reasoningChunkCount} firstMs=${String(firstChunkMs)} coreMs=${String(firstCoreMeaningMs)} firstKey=${String(firstJsonKey)}`,
      })

      const allowCaptureMediaArchive =
        this.settingsService.getSettingsView().archive.saveCaptureImages
      const isCaptureZeroDisk = snapshot.origin === 'capture' && !allowCaptureMediaArchive
      const archivedPromptText =
        record.requestKind === 'followUp'
          ? record.instruction?.trim() || '继续追问'
          : isCaptureZeroDisk
            ? record.instruction?.trim() ||
              finalAnswer.title ||
              snapshot.windowTitle?.trim() ||
              '截图内容'
            : record.instruction?.trim() ||
              snapshot.selection.trim() ||
              snapshot.windowTitle?.trim() ||
              '截图内容'

      const archivedDocText = isCaptureZeroDisk
        ? undefined
        : snapshot.documentText?.trim() ||
          (codePointLength(snapshot.selection) > SELECTION_PREVIEW_MAX_LENGTH
            ? snapshot.selection.trim()
            : undefined)

      const archivedAnswer = allowCaptureMediaArchive
        ? finalAnswer
        : stripOcrTextFromAnswer(finalAnswer)

      try {
        this.conversationArchive?.upsertTurn({
          conversationId: conv.session.baseRequestId,
          origin: snapshot.origin === 'clipboard' ? 'selection' : snapshot.origin,
          titleHint: finalAnswer.title || snapshot.windowTitle,
          sourceApp: snapshot.sourceApp,
          windowTitle: snapshot.windowTitle,
          pageUrl: snapshot.pageUrl,
          ...(!isCaptureZeroDisk ? { selectionText: snapshot.selection } : {}),
          ...(archivedDocText ? { documentText: archivedDocText } : {}),
          ...(allowCaptureMediaArchive ? { ocrText: conv.captureOcrText } : {}),
          ...(allowCaptureMediaArchive ? { captureImageDataUrl: conv.captureImageDataUrl } : {}),
          turn: {
            requestId: record.requestId,
            requestKind: record.requestKind,
            actionId: record.actionId,
            promptText: archivedPromptText,
            answer: archivedAnswer,
            ...(wantsWebSearch ? { enableWebSearch: true } : {}),
            durationMs,
            ...(reasoningDurationMs !== undefined ? { reasoningDurationMs } : {}),
            createdAt: new Date().toISOString(),
          },
        })
      } catch (archiveErr) {
        this.logger?.warn('requests', {
          requestId: record.requestId,
          code: 'E_STORE_CORRUPT',
          message: `会话留档写入失败，已跳过留档并继续返回本次回答: ${
            archiveErr instanceof Error ? archiveErr.message : String(archiveErr)
          }`,
        })
      }

      this.callbacks.sendAiDone({
        requestId: record.requestId,
        answer: finalAnswer,
        durationMs,
        ...(reasoningDurationMs !== undefined ? { reasoningDurationMs } : {}),
      })

      // 仅首轮未中断且启用术语审核能力的动作（explain）自动创建/刷新待审核草稿
      if (
        this.knowledgeService &&
        actionCaps.glossaryReview &&
        record.requestKind === 'first' &&
        !finalAnswer.interrupted &&
        (!record.autoDraft || record.autoDraft.status === 'draft')
      ) {
        try {
          const draftInput = this.buildDraftInputFromRequest(
            record as ManagedRequestRecord & { answer: AnswerPayload },
            snapshot,
            finalAnswer,
          )
          const autoDraft = this.knowledgeService.createAutoDraft(draftInput)
          record.autoDraft = autoDraft

          // 若用户开启“高置信度自动写入术语库”，仅针对普通选区中的全新术语/短语 explain 词条
          // （非文档模式、非降级、通过原文校验、未命中已有人工词条）自动入库
          const autoApproveEnabled =
            this.settingsService.getSettingsView().knowledge.autoApproveHighConfidence
          const isAutoApprovableKind =
            autoDraft.answer.kind === 'term' || autoDraft.answer.kind === 'phrase'
          if (
            autoApproveEnabled &&
            record.actionId === 'explain' &&
            snapshot.mode === 'selection' &&
            isAutoApprovableKind &&
            !finalAnswer.degraded &&
            finalAnswer.confidence === 'high' &&
            !finalAnswer.evidenceUnverified &&
            autoDraft.duplicateOf === null &&
            this.knowledgeService.approveDrafts
          ) {
            try {
              const outcome = this.knowledgeService.approveDrafts([autoDraft.id], {
                autoApproved: true,
              })
              if (outcome.invalid.length > 0) {
                this.logger?.warn('knowledge', {
                  requestId: record.requestId,
                  code: 'E_REVIEW_INVALID',
                  message: `高置信度词条未通过字段校验，已保留在待审核队列: ${outcome.invalid[0]?.message ?? ''}`,
                })
              } else if (outcome.reports.length > 0) {
                const failedSinks = outcome.reports[0]!.results.filter(
                  (item) => item.status !== 'ok',
                )
                if (failedSinks.length > 0) {
                  this.logger?.warn('knowledge', {
                    requestId: record.requestId,
                    code: 'E_SINK_WRITE_FAILED',
                    message: `高置信度词条部分存储目标待重试: ${failedSinks.map((s) => s.sink).join(',')}`,
                  })
                }
                try {
                  if (this.knowledgeService.getDraft) {
                    record.autoDraft = this.knowledgeService.getDraft(autoDraft.id)
                  }
                } catch {
                  // 忽略状态回读瞬时异常
                }
              }
            } catch (approveErr) {
              this.logger?.warn('knowledge', {
                requestId: record.requestId,
                code: 'E_SINK_WRITE_FAILED',
                message: `高置信度词条自动写入失败，已保留在待审核队列: ${
                  approveErr instanceof Error ? approveErr.message : String(approveErr)
                }`,
              })
            }
          }

          // 统一在自动入库状态收敛后下发一次 draft:create，确保结果面板直接获得最终草稿状态
          this.callbacks.sendDraftCreated?.({
            requestId: record.requestId,
            draft: record.autoDraft,
          })
        } catch (draftErr) {
          const appErr =
            draftErr instanceof GlossaeError
              ? draftErr.appError
              : createAppError(
                  'E_DRAFT_STORE_FAILED',
                  draftErr instanceof Error ? draftErr.message : '自动创建待审核词条失败',
                )
          this.logger?.warn('knowledge', {
            requestId: record.requestId,
            code: appErr.code,
            message: appErr.message,
          })
          this.callbacks.sendDraftCreated?.({
            requestId: record.requestId,
            error: appErr,
          })
        }
      }
    } catch (err) {
      // 仅当本次请求控制器确已主动中止或已切换为其他请求时静默退出；总超时等异常须下发 ai:error
      if (abortController.signal.aborted || !this.isCurrentRequest(record.requestId)) {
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
      // 终态报错时显式中止本次控制器，确保无任何后台异步子任务继续运行
      abortController.abort()
      record.abortController = null

      if (enteredModelPhase) {
        const partialUsage = (
          err as Error & {
            __partialUsage?: {
              promptTokens: number
              completionTokens: number
              totalTokens: number
              estimated: boolean
            }
          }
        ).__partialUsage
        this.usageService?.recordFailure({
          profileId: profile.id,
          ...(partialUsage ?? {}),
        })
      }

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

  /**
   * M3 长文分段 map 阶段：最多 3 路并发提炼各分片摘要，每完成一节发送 progress 进度并支持随时取消。
   * 使用独立子 AbortController：任一 Worker 失败即刻中止其余兄弟 Worker 并等待全部收敛，
   * 杜绝残留 Worker 继续扣费、推送跨模型幽灵进度或产生未捕获 Promise 拒绝。
   */
  private async runSegmentedMapPhase(params: {
    record: ManagedRequestRecord
    segments: readonly DocumentSegment[]
    documentTitle: string
    profile: NonNullable<ReturnType<SettingsService['getActiveProfile']>>
    translationTargetLanguage: string
    answerLanguage: string
    signal: AbortSignal
    mapUsage: {
      promptTokens: number
      completionTokens: number
      totalTokens: number
      estimated: boolean
    }
    onProgressEmitted?: () => void
  }): Promise<Array<{ index: number; heading?: string; summary: string }>> {
    const total = params.segments.length
    const results: Array<{ index: number; heading?: string; summary: string }> = new Array(total)
    let nextCursor = 0
    let completed = 0
    const concurrency = Math.min(MAX_MAP_CONCURRENCY, total)

    const phaseController = new AbortController()
    const onParentAbort = () => phaseController.abort()
    if (params.signal.aborted) {
      phaseController.abort()
    } else {
      params.signal.addEventListener('abort', onParentAbort, { once: true })
    }

    let firstError: unknown = null

    const worker = async (): Promise<void> => {
      while (
        !phaseController.signal.aborted &&
        !params.signal.aborted &&
        this.isCurrentRequest(params.record.requestId)
      ) {
        const idx = nextCursor
        if (idx >= total) break
        nextCursor += 1
        const segment = params.segments[idx]!
        const mapPrompt = buildSegmentMapPrompt({
          segment,
          actionId: params.record.actionId,
          documentTitle: params.documentTitle,
          translationTargetLanguage: params.translationTargetLanguage,
          answerLanguage: params.answerLanguage,
        })

        let summary: string
        try {
          const mapMaxOutput =
            params.record.actionId === 'translate' || params.record.actionId === 'polish'
              ? Math.min(params.profile.maxOutputTokens, 2048)
              : Math.min(params.profile.maxOutputTokens, 768)
          summary = await this.collectStreamText(
            {
              profile: params.profile,
              system: mapPrompt.system,
              messages: mapPrompt.messages,
              maxOutputTokens: mapMaxOutput,
              temperature: Math.min(params.profile.temperature, 0.5),
              jsonMode: false,
              stream: false,
              // 分片 Map 阶段显式关闭深度思考，防止思考链耗尽输出预算导致正文退化为原文前 240 字
              deepThinking: false,
              sessionId: params.record.baseRequestId,
            },
            phaseController.signal,
            params.mapUsage,
            false,
          )
        } catch (err) {
          if (params.signal.aborted || phaseController.signal.aborted) return
          if (firstError === null) {
            firstError = err
          }
          phaseController.abort()
          return
        }

        if (
          phaseController.signal.aborted ||
          params.signal.aborted ||
          !this.isCurrentRequest(params.record.requestId)
        ) {
          return
        }
        results[idx] = {
          index: segment.index,
          ...(segment.heading ? { heading: segment.heading } : {}),
          summary: summary.trim() || sliceByCodePoints(segment.text, 240),
        }
        completed += 1
        params.onProgressEmitted?.()
        this.callbacks.sendAiDelta({
          requestId: params.record.requestId,
          type: 'progress',
          completed,
          total,
        })
      }
    }

    try {
      await Promise.allSettled(Array.from({ length: concurrency }, () => worker()))
    } finally {
      params.signal.removeEventListener('abort', onParentAbort)
    }

    if (firstError !== null) {
      throw firstError
    }
    return results.filter(Boolean)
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
    skipEvidenceModelRetry = false,
  ): Promise<AnswerPayload> {
    // 严格遵守截图零落盘边界：未开启 saveCaptureImages 时禁止将截图 OCR 原文前 40 字回退为可持久化标题
    const currentSettings = this.settingsService.getSettingsView()
    const effectiveAnswerLanguage = this.resolveEffectiveAnswerLanguage(currentSettings)
    const saveCaptureImages = currentSettings.archive.saveCaptureImages
    const allowCaptureSelection = snapshot.origin !== 'capture' || saveCaptureImages
    const fallbackTitle = this.getFallbackTitle(snapshot, allowCaptureSelection)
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
      // 按模型可用上下文窗口以 token 预算精确头尾截断原始流缓冲，并显式关闭深度思考，防止中文超长输出击穿小窗口或长时间假死
      const maxSchemaRepairTokens = Math.max(
        600,
        Math.floor((profile.contextWindow - profile.maxOutputTokens) * 0.55),
      )
      const boundedRawForRepair =
        estimateTokens(record.rawStreamBuffer) > maxSchemaRepairTokens
          ? truncateTextHeadTail(record.rawStreamBuffer, maxSchemaRepairTokens)
          : record.rawStreamBuffer
      const repairPrompt = buildSchemaRepairPrompt(
        boundedRawForRepair,
        effectiveAnswerLanguage,
        record.actionId,
      )
      const repairedRaw = await this.collectStreamText(
        {
          profile,
          system: repairPrompt.system,
          messages: repairPrompt.messages,
          maxOutputTokens: profile.maxOutputTokens,
          temperature: 0,
          jsonMode: profile.jsonMode,
          deepThinking: false,
          sessionId: record.baseRequestId,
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
    const actionCaps = getActionCapabilities(record.actionId)

    // 非证据核验动作（polish / translate / summarize）首轮按各自契约收口多余字段，并跳过原文证据匹配与额外修复重试
    if (record.requestKind !== 'followUp' && !actionCaps.verifyEvidence) {
      if (record.actionId === 'polish') {
        return {
          ...answer,
          keyPoints: [],
          evidenceSpan: '',
          alternatives: [],
          domain: null,
          site: null,
        }
      }
      if (record.actionId === 'translate') {
        return {
          ...answer,
          keyPoints: [],
          evidenceSpan: '',
          alternatives: isShortTranslationTerm(snapshot.selection) ? answer.alternatives : [],
          domain: null,
          site: null,
        }
      }
      // summarize：保留核心摘要与分节要点，收口词条级元信息与重复证据
      return {
        ...answer,
        evidenceSpan: '',
        alternatives: [],
        domain: null,
        site: null,
      }
    }

    // 多轮追问面向用户提问或修订指令，未提供 evidenceSpan 时直接返回，不产生「证据未匹配」误报
    if (record.requestKind === 'followUp' && !answer.evidenceSpan.trim()) {
      return answer
    }

    // AC-41：视觉通道无 OCR 文本或页面抓取失败降级时，跳过文本证据匹配与证据模型重试，直接标 low + evidenceUnverified
    if (
      skipEvidenceModelRetry ||
      (usedVisionImage && snapshot.origin === 'capture' && !snapshot.selection.trim())
    ) {
      return {
        ...answer,
        confidence: 'low',
        evidenceUnverified: true,
      }
    }

    const verification = verifyEvidenceAgainstContext(answer.evidenceSpan, snapshot, {
      includeDocumentText: record.includeDocumentText,
    })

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
      const rawCorpus = collectEnabledEvidenceCorpus(snapshot, {
        includeDocumentText: record.includeDocumentText,
      })
      const maxRepairCorpusTokens = Math.max(
        1000,
        Math.floor((profile.contextWindow - profile.maxOutputTokens) * 0.45),
      )
      const corpus: string[] = []
      let usedRepairTokens = 0
      for (const source of rawCorpus) {
        const remainingTokens = maxRepairCorpusTokens - usedRepairTokens
        if (remainingTokens <= 64) break
        const sourceTokens = estimateTokens(source)
        if (sourceTokens <= remainingTokens) {
          corpus.push(source)
          usedRepairTokens += sourceTokens
        } else {
          // 按 token 预算精确头尾截断超长正文（兼容中文高 token 密度），避免证据修复请求击穿模型上下文窗口
          corpus.push(truncateTextHeadTail(source, remainingTokens))
          break
        }
      }
      const repairPrompt = buildEvidenceRepairPrompt({
        previousJson: JSON.stringify(answer),
        evidenceSources: corpus,
        answerLanguage: effectiveAnswerLanguage,
      })
      const repairedRaw = await this.collectStreamText(
        {
          profile,
          system: repairPrompt.system,
          messages: repairPrompt.messages,
          maxOutputTokens: profile.maxOutputTokens,
          temperature: 0,
          jsonMode: profile.jsonMode,
          deepThinking: false,
          sessionId: record.baseRequestId,
        },
        signal,
        repairUsage,
      )
      const repairedParsed = parseModelAnswerJson(repairedRaw, record.actionId, fallbackTitle)
      if (repairedParsed.ok) {
        const recheck = verifyEvidenceAgainstContext(repairedParsed.answer.evidenceSpan, snapshot, {
          includeDocumentText: record.includeDocumentText,
        })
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
    swallowErrors = true,
  ): Promise<string> {
    let out = ''
    let sawUsage = false
    let promptTok = 0
    let completionTok = 0
    let totalTok = 0
    try {
      const effectiveReq =
        req.deepThinking === undefined
          ? {
              ...req,
              deepThinking: this.settingsService.getSettingsView().deepThinking,
            }
          : req
      for await (const delta of this.providerPort.stream(effectiveReq, signal)) {
        if (signal.aborted) break
        if (delta.type === 'text') {
          if (out.length < 512 * 1024) {
            out += delta.text.slice(0, 512 * 1024 - out.length)
          }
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
    } catch (err) {
      if (!swallowErrors) {
        throw err
      }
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

  /**
   * 主窗口工作台会话续聊 / 自由对话入口：
   * 支持对任意历史留档会话继续追问或在“新建会话”中自由提问，复用统一模型协议、混合联网搜索与用量统计。
   */
  runWorkspaceChatTurn(params: {
    conversationId: string
    instruction: string
    enableWebSearch?: boolean
  }): { conversationId: string; requestId: string } {
    if (!this.conversationArchive) {
      throw new GlossaeError('E_REQUEST_STATE', '会话留档服务尚未初始化')
    }
    const activeProfile = this.settingsService.getActiveProfile()
    if (!activeProfile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '请先在设置中配置并选择当前模型档案')
    }
    const record = this.conversationArchive.getById(params.conversationId)
    if (!record) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '指定的历史会话不存在或已被删除')
    }
    const trimmed = params.instruction.trim()
    if (!trimmed) {
      throw new GlossaeError('E_CONTRACT_INVALID', '请输入提问内容')
    }

    // 中止上一次未完成的主窗聊天请求
    this.cancelWorkspaceChat()

    const requestId = randomUUID()
    const abortController = new AbortController()
    this.activeWorkspaceChat = { requestId, conversationId: record.id, abortController }

    void this.executeWorkspaceChatTurn({
      conversationId: record.id,
      requestId,
      record,
      instruction: trimmed,
      enableWebSearch: params.enableWebSearch,
      abortController,
    })

    return { conversationId: record.id, requestId }
  }

  cancelWorkspaceChatTurn(requestId: string): void {
    if (this.activeWorkspaceChat?.requestId === requestId) {
      this.activeWorkspaceChat.abortController.abort()
      this.activeWorkspaceChat = null
    }
  }

  /**
   * 取消指定会话（或全部）的在途主工作台聊天请求，避免删除/清空会话或应用退出后继续写库或推送脏流。
   */
  cancelWorkspaceChat(conversationId?: string): void {
    if (!this.activeWorkspaceChat) return
    if (conversationId && this.activeWorkspaceChat.conversationId !== conversationId) return
    this.activeWorkspaceChat.abortController.abort()
    this.activeWorkspaceChat = null
  }

  /**
   * 应用退出前统一中止结果面板会话与主工作台在途请求并清理计时器，防止关闭 SQLite 后出现异步写库竞态。
   */
  disposeAll(): void {
    this.disposeActiveConversation()
    this.cancelWorkspaceChat()
  }

  private async executeWorkspaceChatTurn(params: {
    conversationId: string
    requestId: string
    record: ArchivedConversationRecord
    instruction: string
    enableWebSearch?: boolean
    abortController: AbortController
  }): Promise<void> {
    const { abortController, conversationId, requestId, instruction } = params
    const failoverChain = this.getFailoverChain()
    if (failoverChain.length === 0 || !this.conversationArchive) {
      if (this.activeWorkspaceChat?.requestId === requestId) {
        this.activeWorkspaceChat = null
      }
      const err = createAppError(
        'E_MODEL_PROFILE_INVALID',
        failoverChain.length === 0 ? '请先在设置中配置并启用可用模型档案' : '会话存储服务尚未就绪',
        { retryable: false },
      )
      this.callbacks.sendWorkspaceAiError?.({ conversationId, requestId, error: err })
      return
    }
    let profile = failoverChain[0]!

    const settings = this.settingsService.getSettingsView()
    const streamEnabled = settings.streamOutput
    const deepThinkingEnabled = settings.deepThinking
    const startedAt = Date.now()
    let enteredModelPhase = false
    let recordedSuccess = false

    this.callbacks.sendWorkspaceAiStarted?.({ conversationId, requestId })

    let degradedReasons: DegradationReason[] = []
    let webSources: WebSourceRef[] = []
    const addDegraded = (reason: DegradationReason) => {
      if (!degradedReasons.includes(reason)) {
        degradedReasons = [...degradedReasons, reason]
      }
    }

    try {
      const historyTurns = this.conversationArchive.getHistoryTurnsForModel(conversationId)
      const isFirstTurn = params.record.turns.length === 0
      const persistedDocText = params.record.documentText?.trim() ?? ''
      const hasPersistedDoc = persistedDocText.length > 0
      const persistedImageDataUrl = params.record.captureImageDataUrl?.trim() || null
      // 自由会话不将当前轮 instruction 回填到 L0 selection，避免 buildActionPrompt 重复发送 2 倍用户输入或破坏多轮对话时序
      const baseSelection =
        params.record.selectionText?.trim() || params.record.ocrText?.trim() || ''
      const snapshot: ContextSnapshot = {
        id: randomUUID(),
        selection: baseSelection,
        mode: hasPersistedDoc ? 'document' : 'selection',
        origin: params.record.origin === 'chat' ? 'selection' : params.record.origin,
        ...(params.record.sourceApp ? { sourceApp: params.record.sourceApp } : {}),
        ...(params.record.windowTitle ? { windowTitle: params.record.windowTitle } : {}),
        ...(params.record.pageUrl ? { pageUrl: params.record.pageUrl } : {}),
        ...(hasPersistedDoc ? { documentText: persistedDocText } : {}),
        budgetTokens: settings.context.budgetTokens,
        layers: {
          l1: Boolean(params.record.windowTitle),
          l2: false,
          l3: Boolean(params.record.pageUrl),
          l4: hasPersistedDoc,
        },
        capturedAt: new Date().toISOString(),
      }

      const effectiveWorkspaceActionId: ModelActionId =
        params.record.turns[0]?.actionId ??
        (params.record.primaryAction === 'polish' ||
        params.record.primaryAction === 'summarize' ||
        params.record.primaryAction === 'translate'
          ? params.record.primaryAction
          : 'explain')

      const webSearchCfg = settings.search.webSearch
      const wantsWebSearch =
        params.enableWebSearch === true ||
        (params.enableWebSearch !== false &&
          getActionCapabilities(effectiveWorkspaceActionId).autoWebSearch &&
          webSearchCfg.mode !== 'off' &&
          webSearchCfg.trigger === 'auto')
      let useNativeWebSearch = wantsWebSearch && webSearchCfg.mode === 'native'

      const runBuiltinSearch = () =>
        this.executeBuiltinWebSearch({
          selection: params.record.selectionText || params.record.ocrText || '',
          instruction,
          windowTitle: params.record.windowTitle,
          webSearchCfg,
          signal: abortController.signal,
        })

      if (wantsWebSearch && !useNativeWebSearch) {
        const fetched = await runBuiltinSearch()
        if (abortController.signal.aborted) return
        if (fetched.length > 0) webSources = fetched
        else addDegraded('webSearchFailed')
      }

      let streamedAnyText = false
      const effectiveAnswerLanguage = this.resolveEffectiveAnswerLanguage(settings)
      const runPass = async (nativeFlag: boolean, sources: WebSourceRef[]) => {
        // 按当前候选模型能力动态决定是否附带留档截图，避免视觉主模型故障转移至纯文本备选模型时传图触发 400
        const attachWorkspaceImage = Boolean(persistedImageDataUrl && profile.vision)
        const prompt = buildActionPrompt({
          actionId: effectiveWorkspaceActionId,
          context: snapshot,
          translationTargetLanguage: settings.translationTargetLanguage,
          answerLanguage: effectiveAnswerLanguage,
          instruction,
          history: historyTurns.length > 0 ? historyTurns : undefined,
          includeDocumentText: hasPersistedDoc,
          hasAttachedImage: attachWorkspaceImage,
          maxInputTokens: Math.max(1024, profile.contextWindow - profile.maxOutputTokens),
          ...(sources.length > 0 ? { webSources: sources } : {}),
        })

        let rawBuffer = ''
        let reasoningBuffer = ''
        let reasoningStartedAt: number | null = null
        let reasoningEndedAt: number | null = null
        const usage = {
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          sawProviderUsage: false,
        }

        for await (const delta of this.providerPort.stream(
          {
            profile,
            system: prompt.system,
            messages: prompt.messages,
            maxOutputTokens: profile.maxOutputTokens,
            temperature: profile.temperature,
            jsonMode: profile.jsonMode,
            stream: streamEnabled,
            deepThinking: deepThinkingEnabled,
            ...(attachWorkspaceImage && persistedImageDataUrl
              ? { imageDataUrl: persistedImageDataUrl }
              : {}),
            ...(nativeFlag ? { enableNativeWebSearch: true } : {}),
            sessionId: conversationId,
          },
          abortController.signal,
        )) {
          if (abortController.signal.aborted) return null
          if (delta.type === 'text') {
            streamedAnyText = true
            if (reasoningStartedAt !== null && reasoningEndedAt === null) {
              reasoningEndedAt = Date.now()
            }
            if (rawBuffer.length < 512 * 1024) {
              rawBuffer += delta.text.slice(0, 512 * 1024 - rawBuffer.length)
            }
            if (streamEnabled) {
              this.callbacks.sendWorkspaceAiDelta?.({
                conversationId,
                requestId,
                type: 'text',
                text: delta.text,
              })
            }
          } else if (delta.type === 'reasoning') {
            const nowTs = Date.now()
            if (reasoningStartedAt === null) reasoningStartedAt = nowTs
            reasoningEndedAt = nowTs
            if (reasoningBuffer.length < 512 * 1024) {
              reasoningBuffer += delta.text.slice(0, 512 * 1024 - reasoningBuffer.length)
            }
            if (streamEnabled) {
              streamedAnyText = true
              this.callbacks.sendWorkspaceAiDelta?.({
                conversationId,
                requestId,
                type: 'reasoning',
                text: delta.text,
              })
            }
          } else if (delta.type === 'usage') {
            usage.sawProviderUsage = true
            usage.promptTokens = Math.max(usage.promptTokens, delta.promptTokens)
            usage.completionTokens = Math.max(usage.completionTokens, delta.completionTokens)
            usage.totalTokens = Math.max(
              usage.totalTokens,
              delta.totalTokens ?? delta.promptTokens + delta.completionTokens,
            )
          }
        }
        const reasoningDurationMs =
          reasoningStartedAt !== null && reasoningEndedAt !== null
            ? Math.max(1, reasoningEndedAt - reasoningStartedAt)
            : undefined
        return { rawBuffer, reasoningBuffer, prompt, usage, reasoningDurationMs }
      }

      let passResult: Awaited<ReturnType<typeof runPass>> = null
      const workspaceFailedAttempts: Array<{
        name: string
        model: string
        message: string
        retryable: boolean
      }> = []
      const baseWsNative = useNativeWebSearch
      const baseWsDegraded = [...degradedReasons]
      const baseWsSources = [...webSources]
      enteredModelPhase = true

      for (let candidateIndex = 0; candidateIndex < failoverChain.length; candidateIndex += 1) {
        profile = failoverChain[candidateIndex]!
        const hasNextCandidate = candidateIndex + 1 < failoverChain.length
        let candidateWsNative = baseWsNative
        const candidateWsDegraded = [...baseWsDegraded]
        let candidateWsSources = [...baseWsSources]
        const addCandidateWsDegraded = (r: DegradationReason) => {
          if (!candidateWsDegraded.includes(r)) candidateWsDegraded.push(r)
        }
        try {
          try {
            passResult = await runPass(candidateWsNative, candidateWsSources)
          } catch (err) {
            const status = err instanceof GlossaeError ? Number(err.appError.details?.status) : 0
            const isNativeReject =
              candidateWsNative &&
              err instanceof GlossaeError &&
              err.appError.code === 'E_PROVIDER_BAD_REQUEST' &&
              (status === 400 || status === 404 || status === 422)
            if (!isNativeReject || abortController.signal.aborted) throw err
            candidateWsNative = false
            if (webSearchCfg.fallbackToBuiltin) {
              const fallbackSources = await runBuiltinSearch()
              if (abortController.signal.aborted) return
              if (fallbackSources.length > 0) candidateWsSources = fallbackSources
              else addCandidateWsDegraded('webSearchFailed')
            } else {
              addCandidateWsDegraded('webSearchFailed')
            }
            passResult = await runPass(false, candidateWsSources)
          }
          useNativeWebSearch = candidateWsNative
          webSources = candidateWsSources
          degradedReasons.length = 0
          degradedReasons.push(...candidateWsDegraded)
          break
        } catch (candidateErr) {
          const errMessage =
            candidateErr instanceof GlossaeError
              ? candidateErr.appError.message
              : candidateErr instanceof Error
                ? candidateErr.message
                : '模型请求失败'
          const errRetryable =
            candidateErr instanceof GlossaeError ? candidateErr.appError.retryable : true
          if (abortController.signal.aborted || streamedAnyText || !hasNextCandidate) {
            if (
              !hasNextCandidate &&
              workspaceFailedAttempts.length > 0 &&
              !abortController.signal.aborted
            ) {
              workspaceFailedAttempts.push({
                name: profile.name,
                model: profile.model,
                message: errMessage,
                retryable: errRetryable,
              })
              const finalCode =
                candidateErr instanceof GlossaeError
                  ? candidateErr.appError.code
                  : 'E_PROVIDER_TIMEOUT'
              throw buildAllModelsFailedError(finalCode, workspaceFailedAttempts)
            }
            throw candidateErr
          }
          workspaceFailedAttempts.push({
            name: profile.name,
            model: profile.model,
            message: errMessage,
            retryable: errRetryable,
          })
          const nextCandidate = failoverChain[candidateIndex + 1]!
          this.usageService?.recordFailure({ profileId: profile.id })
          this.logger?.warn('requests', {
            requestId,
            provider: profile.protocol,
            model: profile.model,
            code:
              candidateErr instanceof GlossaeError
                ? candidateErr.appError.code
                : 'E_PROVIDER_NETWORK',
            message: `工作台模型 ${profile.name} (${profile.model}) 调用失败，自动切换至备选模型 ${nextCandidate.name} (${nextCandidate.model})`,
          })
        }
      }

      if (!passResult || abortController.signal.aborted) return

      const fallbackTitle = sliceByCodePoints(instruction, 40)
      const parsed = parseModelAnswerJson(
        passResult.rawBuffer,
        effectiveWorkspaceActionId,
        fallbackTitle,
      )
      let answer: AnswerPayload = parsed.ok
        ? parsed.answer
        : buildSchemaFallbackAnswer(passResult.rawBuffer, effectiveWorkspaceActionId, fallbackTitle)

      if (degradedReasons.length > 0) {
        answer = {
          ...answer,
          degraded: true,
          degradedReasons: Array.from(
            new Set([...(answer.degradedReasons ?? []), ...degradedReasons]),
          ),
        }
      }
      if (webSources.length > 0) {
        answer = { ...answer, webSources }
      }

      const estimatedUsage = !passResult.usage.sawProviderUsage
      const promptTokens = estimatedUsage
        ? passResult.prompt.estimatedInputTokens
        : passResult.usage.promptTokens
      const completionTokens = estimatedUsage
        ? estimateTokens(passResult.rawBuffer + passResult.reasoningBuffer)
        : passResult.usage.completionTokens
      this.usageService?.recordSuccess({
        profileId: profile.id,
        promptTokens,
        completionTokens,
        totalTokens: Math.max(promptTokens + completionTokens, passResult.usage.totalTokens),
        estimated: estimatedUsage,
      })
      recordedSuccess = true

      const durationMs = Math.max(1, Date.now() - startedAt)
      const turn: ArchivedConversationTurn = {
        requestId,
        requestKind: isFirstTurn ? 'first' : 'followUp',
        actionId: effectiveWorkspaceActionId,
        promptText: instruction,
        answer,
        ...(wantsWebSearch ? { enableWebSearch: true } : {}),
        durationMs,
        ...(passResult.reasoningDurationMs !== undefined
          ? { reasoningDurationMs: passResult.reasoningDurationMs }
          : {}),
        createdAt: new Date().toISOString(),
      }
      let stillExists = false
      let updated: ArchivedConversationRecord | null = null
      try {
        stillExists = Boolean(this.conversationArchive.getById(conversationId))
        if (stillExists) {
          updated = this.conversationArchive.upsertTurn({
            conversationId,
            origin: params.record.origin,
            titleHint: answer.title || instruction,
            sourceApp: params.record.sourceApp,
            windowTitle: params.record.windowTitle,
            pageUrl: params.record.pageUrl,
            selectionText: params.record.selectionText,
            ocrText: params.record.ocrText,
            turn,
          })
        }
      } catch (archiveErr) {
        stillExists = true
        this.logger?.warn('requests', {
          requestId,
          code: 'E_STORE_CORRUPT',
          message: `工作台会话留档写入失败，已降级返回内存回执: ${
            archiveErr instanceof Error ? archiveErr.message : String(archiveErr)
          }`,
        })
      }

      if (this.activeWorkspaceChat?.requestId === requestId) {
        this.activeWorkspaceChat = null
      }
      // 会话已被用户删除时不再推送或复活；关闭自动留档时仍构造内存回执结束流式状态
      if (updated) {
        this.callbacks.sendWorkspaceAiDone?.({
          conversationId,
          requestId,
          turn,
          conversation: updated,
        })
      } else if (stillExists) {
        const fallbackConv: ArchivedConversationRecord = {
          ...params.record,
          updatedAt: turn.createdAt,
          turnCount: params.record.turns.length + 1,
          turns: [...params.record.turns, turn],
        }
        this.callbacks.sendWorkspaceAiDone?.({
          conversationId,
          requestId,
          turn,
          conversation: fallbackConv,
        })
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        if (this.activeWorkspaceChat?.requestId === requestId) {
          this.activeWorkspaceChat = null
        }
        return
      }
      if (this.activeWorkspaceChat?.requestId === requestId) {
        this.activeWorkspaceChat = null
      }
      abortController.abort()
      const appError =
        err instanceof GlossaeError
          ? err.appError
          : createAppError(
              'E_PROVIDER_TIMEOUT',
              err instanceof Error ? err.message : '模型请求失败',
            )
      if (enteredModelPhase && !recordedSuccess) {
        this.usageService?.recordFailure({ profileId: profile.id })
      }
      this.logger?.error('requests', {
        requestId,
        code: appError.code,
        durationMs: Date.now() - startedAt,
        message: `workspaceChat failed: ${appError.message}`,
      })
      this.callbacks.sendWorkspaceAiError?.({ conversationId, requestId, error: appError })
    }
  }

  private getFailoverChain(): ModelProfile[] {
    if (this.settingsService.getFailoverProfiles) {
      return this.settingsService.getFailoverProfiles()
    }
    const active = this.settingsService.getActiveProfile()
    return active ? [active] : []
  }

  private buildInterruptedAnswer(
    record: ManagedRequestRecord,
    snapshot: ContextSnapshot,
  ): AnswerPayload {
    const partial = extractStreamingCoreMeaning(record.rawStreamBuffer) ?? ''
    const allowCaptureSelection =
      snapshot.origin !== 'capture' ||
      this.settingsService.getSettingsView().archive.saveCaptureImages
    return buildInterruptedAnswerPlaceholder({
      actionId: record.actionId,
      title: this.getFallbackTitle(snapshot, allowCaptureSelection),
      partialCoreMeaning: partial,
    })
  }

  private async executeBuiltinWebSearch(params: {
    selection: string
    instruction?: string
    windowTitle?: string
    webSearchCfg: {
      provider: 'duckduckgo' | 'searxng' | 'tavily' | 'brave'
      maxResults: number
      searxngBaseUrl: string
    }
    signal: AbortSignal
  }): Promise<WebSourceRef[]> {
    if (!this.webSearchPort) return []
    const { query, directUrls } = extractSearchQueryFromContext({
      selection: params.selection,
      instruction: params.instruction,
      windowTitle: params.windowTitle,
    })
    if (!query && directUrls.length === 0) return []

    const collected: WebSourceRef[] = []
    if (query) {
      try {
        const searched = await this.webSearchPort.search(query, {
          provider: params.webSearchCfg.provider,
          maxResults: params.webSearchCfg.maxResults,
          searxngBaseUrl: params.webSearchCfg.searxngBaseUrl,
          apiKey: this.getWebSearchApiKey?.() ?? null,
          signal: params.signal,
        })
        collected.push(...searched)
      } catch {
        if (params.signal.aborted) return []
        // 尝试下方官网直抓兜底
      }
    }

    if (params.signal.aborted) return []

    if (directUrls.length > 0 && this.pageFetchPort) {
      const primaryDirectUrl = directUrls[0]!
      const normalizeHost = (raw: string): string => {
        try {
          return new URL(raw).hostname.replace(/^www\./i, '').toLowerCase()
        } catch {
          return raw.toLowerCase()
        }
      }
      const targetHost = normalizeHost(primaryDirectUrl)
      if (!collected.some((item) => normalizeHost(item.url) === targetHost)) {
        try {
          const page = await this.pageFetchPort.fetchUrl(primaryDirectUrl, params.signal)
          collected.unshift({
            title: page.title || primaryDirectUrl,
            url: page.url || primaryDirectUrl,
            snippet: sliceByCodePoints(page.text.replace(/\s+/g, ' '), 300),
            ...(page.siteName ? { siteName: page.siteName } : {}),
          })
        } catch {
          // 官网直抓失败不阻塞主流程
        }
      }
    }

    return collected.slice(0, params.webSearchCfg.maxResults)
  }

  private getFallbackTitle(snapshot: ContextSnapshot, allowCaptureSelection = true): string {
    if (snapshot.origin === 'capture' && !allowCaptureSelection) {
      return sliceByCodePoints(snapshot.windowTitle || '截图解释', 40)
    }
    return sliceByCodePoints(snapshot.selection.trim() || snapshot.windowTitle || 'Glossae', 40)
  }
}

function buildAllModelsFailedError(
  code: ErrorCode,
  attempts: ReadonlyArray<{ name: string; model: string; message: string; retryable: boolean }>,
): GlossaeError {
  const summaryLines = attempts.map(
    (item, idx) => `${idx + 1}) ${item.name} (${item.model})：${item.message}`,
  )
  return new GlossaeError(code, `所有已配置模型均调用失败：\n${summaryLines.join('\n')}`, {
    retryable: attempts.some((item) => item.retryable),
  })
}
