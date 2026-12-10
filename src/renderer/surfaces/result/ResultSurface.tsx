import { useCallback, useEffect, useRef, useState } from 'react'
import {
  extractStreamingAnswerPreview,
  formatReadableAnswerText,
  getActionCapabilities,
} from '@contracts/facade'
import type {
  AiStartedPayload,
  AnswerPayload,
  AppError,
  DraftEntryView,
  ModelActionId,
  ResultOpenPayload,
  SinkReport,
} from '@contracts/types'
import { AutoGrowTextarea } from '@renderer/components/AutoGrowTextarea'
import { DocumentAttachmentCard } from '@renderer/components/DocumentAttachmentCard'
import {
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  PauseIcon,
  PinIcon,
  SendArrowIcon,
  WebVerifyIcon,
} from '@renderer/components/Icons'
import { useRuntimeConfig } from '@renderer/hooks/useRuntimeConfig'
import { useToast } from '@renderer/hooks/useToast'
import { formatDurationMs, VERIFY_ON_WEB_PROMPT } from '@renderer/utils/formatters'
import { isImeComposing } from '@renderer/utils/keyboard'
import styles from './ResultSurface.module.css'

/**
 * 结果面板表面（M1a · 多轮对话会话形式）：
 * - 以聊天会话形式呈现：用户气泡展示“解释：voxi”或追问内容，助手气泡流式展示结构化回答与证据卡片
 * - 收到 result:open 发送 result:ready 握手；首轮重置会话，追问在同一会话内追加新轮次
 * - 支持取消（AC-12）、重试（AC-70）、追问（AC-11 / AC-58）、复制、定位原文（AC-39）与回到原文（AC-55）
 * - M4 知识库操作（更新术语/审核并保存/查术语库）在 M1a 阶段不展示
 */

interface ConversationTurnItem {
  requestId: string
  requestKind: 'first' | 'followUp'
  actionId: ModelActionId
  /** 首轮为选区预览文本，追问为用户输入的追问文本 */
  promptText: string
  startedMeta: AiStartedPayload | null
  rawTextBuffer: string
  reasoningBuffer: string
  progress: { completed: number; total: number } | null
  hadStreamDeltas: boolean
  revealedChars: number
  answer: AnswerPayload | null
  durationMs?: number
  reasoningDurationMs?: number
  error: AppError | null
  streaming: boolean
}

function sliceProgressiveAnswer(params: {
  coreMeaning: string
  keyPoints: readonly string[]
  evidenceSpan: string
  limit: number
}): {
  coreMeaning: string
  keyPoints: string[]
  evidenceSpan: string
  activeSection: 'core' | 'keyPoints' | 'evidence' | 'done'
} {
  let remaining = Math.max(0, params.limit)
  const coreLen = params.coreMeaning.length
  if (remaining < coreLen) {
    return {
      coreMeaning: params.coreMeaning.slice(0, remaining),
      keyPoints: [],
      evidenceSpan: '',
      activeSection: 'core',
    }
  }
  remaining -= coreLen

  const visiblePoints: string[] = []
  for (const point of params.keyPoints) {
    if (remaining <= 0) {
      return {
        coreMeaning: params.coreMeaning,
        keyPoints: visiblePoints,
        evidenceSpan: '',
        activeSection: visiblePoints.length > 0 ? 'keyPoints' : 'core',
      }
    }
    if (remaining < point.length) {
      visiblePoints.push(point.slice(0, remaining))
      return {
        coreMeaning: params.coreMeaning,
        keyPoints: visiblePoints,
        evidenceSpan: '',
        activeSection: 'keyPoints',
      }
    }
    visiblePoints.push(point)
    remaining -= point.length
  }

  const evidenceLen = params.evidenceSpan.length
  if (remaining < evidenceLen) {
    return {
      coreMeaning: params.coreMeaning,
      keyPoints: visiblePoints,
      evidenceSpan: params.evidenceSpan.slice(0, remaining),
      activeSection: 'evidence',
    }
  }

  return {
    coreMeaning: params.coreMeaning,
    keyPoints: visiblePoints,
    evidenceSpan: params.evidenceSpan,
    activeSection: 'done',
  }
}

function getActionLabels(
  actionId: ModelActionId,
  isZh: boolean,
): { action: string; primary: string; keyPoints: string } {
  switch (actionId) {
    case 'explain':
      return isZh
        ? { action: '解释', primary: '核心含义', keyPoints: '补充' }
        : { action: 'Explain', primary: 'Core Meaning', keyPoints: 'Notes' }
    case 'translate':
      return isZh
        ? { action: '翻译', primary: '译文', keyPoints: '说明' }
        : { action: 'Translate', primary: 'Translation', keyPoints: 'Notes' }
    case 'summarize':
      return isZh
        ? { action: '总结', primary: '摘要', keyPoints: '分节要点' }
        : { action: 'Summarize', primary: 'Summary', keyPoints: 'Key Points' }
    case 'polish':
      return isZh
        ? { action: '润色', primary: '润色结果', keyPoints: '修改说明' }
        : { action: 'Polish', primary: 'Polished Text', keyPoints: 'Changes' }
  }
}

function formatFirstUserMessage(
  actionId: ModelActionId,
  selectionPreview: string,
  isZh: boolean,
  isCapture: boolean,
  promptInstruction?: string,
): string {
  if (isCapture && promptInstruction?.trim()) {
    return isZh ? `问图片：${promptInstruction.trim()}` : `Ask Image: ${promptInstruction.trim()}`
  }
  const action = isCapture
    ? isZh
      ? '解释图片'
      : 'Explain Image'
    : getActionLabels(actionId, isZh).action
  const text = selectionPreview.trim()
  if (!text) return action
  return isZh ? `${action}：${text}` : `${action}: ${text}`
}

export function ResultSurface() {
  const { configRef, isZh } = useRuntimeConfig({ transparent: true })
  const [openPayload, setOpenPayload] = useState<ResultOpenPayload | null>(null)
  const [baseRequestId, setBaseRequestId] = useState<string | null>(null)
  const [turns, setTurns] = useState<ConversationTurnItem[]>([])
  const [pinned, setPinned] = useState(false)
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null)

  useEffect(() => {
    if (!copiedTurnId) return
    const timer = window.setTimeout(() => setCopiedTurnId(null), 1500)
    return () => window.clearTimeout(timer)
  }, [copiedTurnId])
  const [expandedCaptureImage, setExpandedCaptureImage] = useState(false)
  const [followUpText, setFollowUpText] = useState('')
  const [followUpWebSearch, setFollowUpWebSearch] = useState(false)
  const [submittingFollowUp, setSubmittingFollowUp] = useState(false)
  const [activeDraft, setActiveDraft] = useState<DraftEntryView | null>(null)
  const [draftError, setDraftError] = useState<AppError | null>(null)
  const [sinkReport, setSinkReport] = useState<SinkReport | null>(null)
  const [autoSavedInResult, setAutoSavedInResult] = useState(false)
  const { toast, showToast } = useToast(3000)

  const currentRequestIdRef = useRef<string | null>(null)
  const conversationRequestIdsRef = useRef<Set<string>>(new Set())
  const activeDraftIdRef = useRef<string | null>(null)
  const pendingFollowUpTextRef = useRef<string | null>(null)
  const submittingFollowUpRef = useRef(false)
  const threadEndRef = useRef<HTMLDivElement | null>(null)
  const pinnedRef = useRef(false)
  const userOpenedReviewRef = useRef(false)
  const creatingRevisionRef = useRef(false)
  const sinkActionBusyRef = useRef(false)
  const autoScrollRef = useRef(true)
  const savedAutoCloseTimerRef = useRef<number | null>(null)

  useEffect(() => {
    pinnedRef.current = pinned
  }, [pinned])

  const handleClosePanel = useCallback((requestId: string) => {
    // 面板关闭即刻清空渲染态中的截图 preview DataURL、轮次缓存与同步 ref，释放内存并阻断旧响应串扰
    if (savedAutoCloseTimerRef.current !== null) {
      window.clearTimeout(savedAutoCloseTimerRef.current)
      savedAutoCloseTimerRef.current = null
    }
    currentRequestIdRef.current = null
    conversationRequestIdsRef.current.clear()
    submittingFollowUpRef.current = false
    pendingFollowUpTextRef.current = null
    userOpenedReviewRef.current = false
    sinkActionBusyRef.current = false
    setSubmittingFollowUp(false)
    setOpenPayload(null)
    setBaseRequestId(null)
    setTurns([])
    setActiveDraft(null)
    activeDraftIdRef.current = null
    setSinkReport(null)
    setDraftError(null)
    setAutoSavedInResult(false)
    void window.glossae.invoke('result:close', { requestId }).catch(() => undefined)
  }, [])

  useEffect(() => {
    const unsubOpen = window.glossae.on('result:open', (payload) => {
      if (savedAutoCloseTimerRef.current !== null) {
        window.clearTimeout(savedAutoCloseTimerRef.current)
        savedAutoCloseTimerRef.current = null
      }
      currentRequestIdRef.current = payload.requestId
      submittingFollowUpRef.current = false
      setSubmittingFollowUp(false)
      setOpenPayload(payload)

      if (payload.requestKind === 'first') {
        conversationRequestIdsRef.current = new Set([payload.requestId])
        autoScrollRef.current = true
        setBaseRequestId(payload.requestId)
        setExpandedCaptureImage(false)
        setFollowUpText('')
        setActiveDraft(null)
        activeDraftIdRef.current = null
        userOpenedReviewRef.current = false
        setDraftError(null)
        setSinkReport(null)
        setAutoSavedInResult(false)
        const curCfg = configRef.current
        setFollowUpWebSearch(
          getActionCapabilities(payload.actionId).autoWebSearch &&
            Boolean(curCfg?.search.webSearch.enabled && curCfg.search.webSearch.trigger === 'auto'),
        )
        pendingFollowUpTextRef.current = null
        setTurns([
          {
            requestId: payload.requestId,
            requestKind: 'first',
            actionId: payload.actionId,
            promptText: payload.view.selectionPreview,
            startedMeta: null,
            rawTextBuffer: '',
            reasoningBuffer: '',
            progress: null,
            hadStreamDeltas: false,
            revealedChars: 0,
            answer: null,
            error: null,
            streaming: true,
          },
        ])
      } else {
        // 面板崩溃重载后若直接重放追问请求，需以主进程权威 payload.baseRequestId 同步根请求 ID
        if (payload.baseRequestId) {
          conversationRequestIdsRef.current.add(payload.baseRequestId)
          setBaseRequestId(payload.baseRequestId)
        }
        conversationRequestIdsRef.current.add(payload.requestId)
        const promptText = pendingFollowUpTextRef.current?.trim() || ''
        pendingFollowUpTextRef.current = null
        // 进入新一轮追问时清理上一轮的入库提示与自动关闭状态，防止上一轮徽章串到新回复
        if (savedAutoCloseTimerRef.current !== null) {
          window.clearTimeout(savedAutoCloseTimerRef.current)
          savedAutoCloseTimerRef.current = null
        }
        userOpenedReviewRef.current = false
        activeDraftIdRef.current = null
        autoScrollRef.current = true
        setActiveDraft(null)
        setSinkReport(null)
        setAutoSavedInResult(false)
        setDraftError(null)
        setTurns((prev) => {
          // 进入新一轮追问或重放前，将全部已完成前序轮次的逐字推进器立刻追平，防止前轮回答永久截断并残留闪烁光标
          const flushedPrev = prev.map((item) =>
            item.answer && item.requestId !== payload.requestId
              ? { ...item, revealedChars: Number.MAX_SAFE_INTEGER }
              : item,
          )
          const existingIndex = flushedPrev.findIndex(
            (item) => item.requestId === payload.requestId,
          )
          if (existingIndex >= 0) {
            return flushedPrev.map((item, idx) =>
              idx === existingIndex
                ? {
                    ...item,
                    startedMeta: null,
                    rawTextBuffer: '',
                    reasoningBuffer: '',
                    progress: null,
                    hadStreamDeltas: false,
                    revealedChars: 0,
                    durationMs: undefined,
                    reasoningDurationMs: undefined,
                    answer: null,
                    error: null,
                    streaming: true,
                  }
                : item,
            )
          }
          return [
            ...flushedPrev,
            {
              requestId: payload.requestId,
              requestKind: 'followUp',
              actionId: payload.actionId,
              promptText,
              startedMeta: null,
              rawTextBuffer: '',
              reasoningBuffer: '',
              progress: null,
              hadStreamDeltas: false,
              revealedChars: 0,
              answer: null,
              error: null,
              streaming: true,
            },
          ]
        })
      }

      void window.glossae.invoke('result:ready', { requestId: payload.requestId }).catch(() => {
        // 握手阶段若请求已切换则忽略旧事件
      })
    })

    const unsubStarted = window.glossae.on('ai:started', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      setTurns((prev) =>
        prev.map((item) =>
          item.requestId === payload.requestId
            ? {
                ...item,
                startedMeta: payload,
                streaming: true,
                error: null,
                answer: null,
                rawTextBuffer: '',
                reasoningBuffer: '',
                progress:
                  payload.segmentCount && payload.segmentCount > 1
                    ? { completed: 0, total: payload.segmentCount }
                    : null,
                hadStreamDeltas: false,
                revealedChars: 0,
                durationMs: undefined,
                reasoningDurationMs: undefined,
              }
            : item,
        ),
      )
    })

    const unsubDelta = window.glossae.on('ai:delta', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      setTurns((prev) =>
        prev.map((item) => {
          if (item.requestId !== payload.requestId) return item
          if (payload.type === 'text') {
            return {
              ...item,
              hadStreamDeltas: true,
              rawTextBuffer: item.rawTextBuffer + payload.text,
            }
          }
          if (payload.type === 'reasoning') {
            return {
              ...item,
              hadStreamDeltas: true,
              reasoningBuffer: item.reasoningBuffer + payload.text,
            }
          }
          if (payload.type === 'progress') {
            return {
              ...item,
              progress: { completed: payload.completed, total: payload.total },
            }
          }
          return item
        }),
      )
    })

    const unsubDone = window.glossae.on('ai:done', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      submittingFollowUpRef.current = false
      setSubmittingFollowUp(false)
      setTurns((prev) =>
        prev.map((item) =>
          item.requestId === payload.requestId
            ? {
                ...item,
                answer: payload.answer,
                ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
                ...(payload.reasoningDurationMs !== undefined
                  ? { reasoningDurationMs: payload.reasoningDurationMs }
                  : {}),
                streaming: false,
                error: null,
                // 若在首帧 rAF 前已极速完成（revealedChars === 0）或非流式/中断，直接完整展示，绝不卡在空态
                revealedChars:
                  !item.hadStreamDeltas || item.revealedChars === 0 || payload.answer.interrupted
                    ? Number.MAX_SAFE_INTEGER
                    : item.revealedChars,
              }
            : item,
        ),
      )
    })

    const unsubError = window.glossae.on('ai:error', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      submittingFollowUpRef.current = false
      setSubmittingFollowUp(false)
      setTurns((prev) =>
        prev.map((item) =>
          item.requestId === payload.requestId
            ? {
                ...item,
                error: payload.error,
                streaming: false,
              }
            : item,
        ),
      )
    })

    const pendingSinkReports = new Map<string, SinkReport>()

    const applySinkReportForCurrentDraft = (report: SinkReport) => {
      setSinkReport(report)
      const isAutoApproved = Boolean(report.autoApproved)
      setAutoSavedInResult(isAutoApproved)
      const allOk = report.results.length > 0 && report.results.every((r) => r.status === 'ok')
      setActiveDraft((prev) => {
        if (!prev || prev.id !== report.draftId) return prev
        const nextStatus = allOk ? 'written' : 'partial'
        return prev.status === nextStatus ? prev : { ...prev, status: nextStatus }
      })
      // 仅在用户主动打开审核窗确认写入且结果面板未置顶时自动收起；高置信度自动写入保持面板停留以便阅读
      if (
        allOk &&
        !isAutoApproved &&
        userOpenedReviewRef.current &&
        !pinnedRef.current &&
        currentRequestIdRef.current
      ) {
        const targetReqId = currentRequestIdRef.current
        if (savedAutoCloseTimerRef.current !== null) {
          window.clearTimeout(savedAutoCloseTimerRef.current)
        }
        savedAutoCloseTimerRef.current = window.setTimeout(() => {
          savedAutoCloseTimerRef.current = null
          if (!pinnedRef.current && currentRequestIdRef.current === targetReqId) {
            // 复用统一关闭清理逻辑，同步释放截图 preview DataURL、轮次缓存与同步 ref
            handleClosePanel(targetReqId)
          }
        }, 320)
      }
    }

    const unsubDraftCreated = window.glossae.on('draft:create', (payload) => {
      // 严格校验草稿归属当前会话与当前活动轮次，防止旧会话或首轮迟到事件串扰追问轮次的入库状态与按钮
      const allowedIds = conversationRequestIdsRef.current
      if (payload.requestId && !allowedIds.has(payload.requestId)) {
        return
      }
      if (
        payload.requestId &&
        currentRequestIdRef.current &&
        payload.requestId !== currentRequestIdRef.current
      ) {
        return
      }
      if ('draft' in payload) {
        if (payload.draft.sourceRequestId && !allowedIds.has(payload.draft.sourceRequestId)) {
          return
        }
        if (
          payload.draft.sourceRequestId &&
          currentRequestIdRef.current &&
          payload.draft.sourceRequestId !== currentRequestIdRef.current
        ) {
          return
        }
        setActiveDraft(payload.draft)
        activeDraftIdRef.current = payload.draft.id
        setDraftError(null)
        const bufferedReport = pendingSinkReports.get(payload.draft.id)
        if (bufferedReport) {
          pendingSinkReports.delete(payload.draft.id)
          applySinkReportForCurrentDraft(bufferedReport)
        }
      } else {
        setDraftError(payload.error)
      }
    })

    const unsubSinkStatus = window.glossae.on('knowledge:sinkStatus', (report) => {
      if (activeDraftIdRef.current && report.draftId === activeDraftIdRef.current) {
        applySinkReportForCurrentDraft(report)
      } else {
        pendingSinkReports.set(report.draftId, report)
        if (pendingSinkReports.size > 16) {
          const oldest = pendingSinkReports.keys().next().value
          if (oldest) pendingSinkReports.delete(oldest)
        }
      }
    })

    return () => {
      if (savedAutoCloseTimerRef.current !== null) {
        window.clearTimeout(savedAutoCloseTimerRef.current)
        savedAutoCloseTimerRef.current = null
      }
      unsubOpen()
      unsubStarted()
      unsubDelta()
      unsubDone()
      unsubError()
      unsubDraftCreated()
      unsubSinkStatus()
    }
  }, [configRef, handleClosePanel])

  const retryingRef = useRef(false)

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return
      if (e.key === 'Escape' && openPayload) {
        handleClosePanel(openPayload.requestId)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openPayload, handleClosePanel])

  useEffect(() => {
    if (autoScrollRef.current) {
      threadEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
    }
  }, [turns])

  // 平滑流式字符推进器：即使高速模型或代理按批次吐出 chunk，也以 60fps 连续逐字呈现，消除“停顿后整块弹出”的割裂感
  useEffect(() => {
    const latest = turns[turns.length - 1]
    if (!latest || latest.error || latest.answer?.interrupted) return
    if (latest.answer && !latest.hadStreamDeltas) return

    const preview = latest.answer ? null : extractStreamingAnswerPreview(latest.rawTextBuffer)
    const targetCore = latest.answer ? latest.answer.coreMeaning : (preview?.coreMeaning ?? '')
    const targetPoints = latest.answer ? latest.answer.keyPoints : (preview?.keyPoints ?? [])
    const targetEvidence = latest.answer
      ? latest.answer.evidenceSpan
      : (preview?.evidenceSpan ?? '')
    const totalTarget =
      targetCore.length +
      targetPoints.reduce((sum, item) => sum + item.length, 0) +
      targetEvidence.length

    if (latest.revealedChars >= totalTarget) return

    const rafId = window.requestAnimationFrame(() => {
      setTurns((prev) =>
        prev.map((item) => {
          if (item.requestId !== latest.requestId) return item
          const backlog = totalTarget - item.revealedChars
          if (backlog <= 0) return item
          // 动态追赶步长：少量字符柔和逐字，长文本自动提速确保 0.3–0.5s 内平滑收尾
          const step = Math.max(2, Math.ceil(backlog / 14))
          return {
            ...item,
            revealedChars: Math.min(totalTarget, item.revealedChars + step),
          }
        }),
      )
    })

    return () => window.cancelAnimationFrame(rafId)
  }, [turns])

  const activeTurn = turns[turns.length - 1]
  const firstTurn = turns[0]
  if (!openPayload || !activeTurn || !firstTurn) {
    return null
  }

  const isCaptureOrigin = openPayload.view.origin === 'capture'
  const isLinkOrigin = openPayload.view.origin === 'link'
  const isPageOrigin = openPayload.view.origin === 'page'
  const captureQuestion = openPayload.view.promptInstruction?.trim() || ''
  const headerLabels = getActionLabels(openPayload.actionId, isZh)
  const headerActionText = isCaptureOrigin
    ? captureQuestion
      ? isZh
        ? '图片提问'
        : 'Ask Image'
      : isZh
        ? '解释图片'
        : 'Explain Image'
    : isLinkOrigin
      ? isZh
        ? '总结链接'
        : 'Summarize Link'
      : isPageOrigin
        ? isZh
          ? '解释页面'
          : 'Explain Page'
        : headerLabels.action
  const displayTitle =
    firstTurn.answer?.title ||
    captureQuestion ||
    openPayload.view.selectionPreview ||
    (isCaptureOrigin ? (isZh ? '截图内容' : 'Captured Image') : 'Glossae')

  const streaming = activeTurn.streaming
  const activeAnswer = activeTurn.answer
  const activeError = activeTurn.error
  const canRetry =
    (!streaming && Boolean(activeError?.retryable)) ||
    (!streaming && Boolean(activeAnswer?.interrupted))
  const canFollowUp =
    !streaming &&
    Boolean(firstTurn?.answer) &&
    !firstTurn?.answer?.interrupted &&
    Boolean(baseRequestId)

  async function handleCancel(): Promise<void> {
    if (!openPayload) return
    const targetId = openPayload.requestId
    try {
      await window.glossae.invoke('ai:cancel', { requestId: targetId })
    } catch (err) {
      const appErr = err as AppError
      setTurns((prev) =>
        prev.map((item) => (item.requestId === targetId ? { ...item, streaming: false } : item)),
      )
      showToast(appErr.message || (isZh ? '取消生成失败' : 'Failed to cancel'))
    }
  }

  async function handleRetry(options?: { enableWebSearch?: boolean }): Promise<void> {
    if (!openPayload || retryingRef.current) return
    retryingRef.current = true
    const targetId = openPayload.requestId
    if (savedAutoCloseTimerRef.current !== null) {
      window.clearTimeout(savedAutoCloseTimerRef.current)
      savedAutoCloseTimerRef.current = null
    }
    userOpenedReviewRef.current = false
    setSinkReport(null)
    setAutoSavedInResult(false)
    setDraftError(null)
    setTurns((prev) =>
      prev.map((item) =>
        item.requestId === targetId
          ? {
              ...item,
              rawTextBuffer: '',
              reasoningBuffer: '',
              progress: null,
              hadStreamDeltas: false,
              revealedChars: 0,
              durationMs: undefined,
              reasoningDurationMs: undefined,
              answer: null,
              error: null,
              streaming: true,
            }
          : item,
      ),
    )
    try {
      await window.glossae.invoke('result:retry', {
        requestId: targetId,
        ...(options?.enableWebSearch !== undefined
          ? { enableWebSearch: options.enableWebSearch }
          : {}),
      })
    } catch (err) {
      if (currentRequestIdRef.current !== targetId) return
      const appErr = err as AppError
      setTurns((prev) =>
        prev.map((item) =>
          item.requestId === targetId ? { ...item, error: appErr, streaming: false } : item,
        ),
      )
    } finally {
      retryingRef.current = false
    }
  }

  async function handleOpenWebSource(url: string): Promise<void> {
    try {
      await window.glossae.invoke('shell:openExternal', { url })
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '打开外部链接失败' : 'Failed to open link'))
    }
  }

  async function handleVerifyOnWeb(): Promise<void> {
    if (!openPayload || submittingFollowUpRef.current) return
    // 首轮已有回答时以追加追问方式发起联网查证，完整保留此前会话记录
    if (canFollowUp && baseRequestId) {
      const displayLabel = isZh ? '联网查证' : 'Verify on Web'
      const instruction = isZh ? VERIFY_ON_WEB_PROMPT.zh : VERIFY_ON_WEB_PROMPT.en
      const targetReqId = openPayload.requestId
      submittingFollowUpRef.current = true
      setSubmittingFollowUp(true)
      pendingFollowUpTextRef.current = displayLabel
      try {
        await window.glossae.invoke('result:followUp', {
          baseRequestId,
          instruction,
          enableWebSearch: true,
        })
      } catch (err) {
        if (currentRequestIdRef.current !== targetReqId) return
        pendingFollowUpTextRef.current = null
        submittingFollowUpRef.current = false
        setSubmittingFollowUp(false)
        const appErr = err as AppError
        showToast(appErr.message || (isZh ? '联网查证失败' : 'Web verification failed'))
      }
      return
    }
    await handleRetry({ enableWebSearch: true })
  }

  async function handleSendFollowUp(): Promise<void> {
    if (!baseRequestId || !openPayload || submittingFollowUpRef.current) return
    const instruction = followUpText.trim()
    if (!instruction) return
    const targetReqId = openPayload.requestId
    submittingFollowUpRef.current = true
    setSubmittingFollowUp(true)
    pendingFollowUpTextRef.current = instruction
    try {
      await window.glossae.invoke('result:followUp', {
        baseRequestId,
        instruction,
        enableWebSearch: followUpWebSearch,
      })
      if (
        currentRequestIdRef.current === targetReqId ||
        conversationRequestIdsRef.current.has(targetReqId)
      ) {
        setFollowUpText('')
      }
    } catch (err) {
      if (currentRequestIdRef.current !== targetReqId) return
      pendingFollowUpTextRef.current = null
      submittingFollowUpRef.current = false
      setSubmittingFollowUp(false)
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '追问失败' : 'Follow-up failed'))
    }
  }

  async function handleTogglePin(): Promise<void> {
    try {
      const res = await window.glossae.invoke('result:setPinned', { pinned: !pinned })
      setPinned(res.pinned)
    } catch {
      showToast(isZh ? '切换置顶状态失败' : 'Failed to toggle pin')
    }
  }

  async function handleCopyTurnResult(turnId: string, rawText: string): Promise<void> {
    const text = rawText.trim()
    if (!text) return
    try {
      await window.glossae.invoke('clipboard:writeText', { text })
      setCopiedTurnId(turnId)
      showToast(isZh ? '已复制到剪贴板' : 'Copied to clipboard')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '复制失败' : 'Failed to copy'))
    }
  }

  async function handleCopyCaptureImage(): Promise<void> {
    if (!openPayload) return
    try {
      await window.glossae.invoke('result:copyImage', { requestId: openPayload.requestId })
      showToast(isZh ? '已复制原图到剪贴板' : 'Original image copied')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '复制原图失败' : 'Failed to copy image'))
    }
  }

  async function handleSaveCaptureImage(): Promise<void> {
    if (!openPayload) return
    try {
      const res = await window.glossae.invoke('result:saveImage', {
        requestId: openPayload.requestId,
      })
      if (res.saved) {
        showToast(isZh ? '原图已保存' : 'Original image saved')
      }
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '保存原图失败' : 'Failed to save image'))
    }
  }

  async function handleOpenReview(): Promise<void> {
    if (!activeDraft) return
    userOpenedReviewRef.current = true
    try {
      await window.glossae.invoke('draft:open', { draftId: activeDraft.id })
    } catch (err) {
      userOpenedReviewRef.current = false
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '打开审核窗口失败' : 'Failed to open review'))
    }
  }

  async function handleCreateRevisionAndReview(): Promise<void> {
    if (!openPayload || creatingRevisionRef.current) return
    creatingRevisionRef.current = true
    const targetReqId = openPayload.requestId
    const prevDraftId = activeDraftIdRef.current
    userOpenedReviewRef.current = true
    try {
      const { draftId } = await window.glossae.invoke('draft:createRevision', {
        requestId: targetReqId,
      })
      if (currentRequestIdRef.current !== targetReqId) return
      activeDraftIdRef.current = draftId
      await window.glossae.invoke('draft:open', { draftId })
    } catch (err) {
      if (currentRequestIdRef.current === targetReqId) {
        activeDraftIdRef.current = prevDraftId
        userOpenedReviewRef.current = false
      }
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '更新术语草稿失败' : 'Failed to update term draft'))
    } finally {
      creatingRevisionRef.current = false
    }
  }

  async function handleOpenKnowledge(): Promise<void> {
    const q = firstTurn?.answer?.title?.trim() || openPayload?.view.selectionPreview?.trim() || ''
    try {
      await window.glossae.invoke('knowledge:open', {
        view: 'entries',
        ...(q ? { query: q } : {}),
      })
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '打开术语库失败' : 'Failed to open knowledge base'))
    }
  }

  async function handleRetrySinkInResult(): Promise<void> {
    if (!sinkReport || sinkActionBusyRef.current) return
    sinkActionBusyRef.current = true
    const targetEntryId = sinkReport.entryId
    const targetReqId = currentRequestIdRef.current
    try {
      const next = await window.glossae.invoke('knowledge:retrySink', {
        entryId: targetEntryId,
      })
      if (currentRequestIdRef.current !== targetReqId) return
      setSinkReport(next)
      const okCount = next.results.filter((r) => r.status === 'ok').length
      const total = next.results.length
      const allOk = total > 0 && okCount === total
      showToast(
        allOk
          ? isZh
            ? '已全部重试写入成功'
            : 'All sinks synced'
          : isZh
            ? `仍有目标未完成（${okCount}/${total}）`
            : `Still partial (${okCount}/${total})`,
      )
    } catch (err) {
      if (currentRequestIdRef.current !== targetReqId) return
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '重试写入失败' : 'Retry failed'))
    } finally {
      sinkActionBusyRef.current = false
    }
  }

  async function handleStopRetryInResult(): Promise<void> {
    if (!sinkReport || sinkActionBusyRef.current) return
    sinkActionBusyRef.current = true
    const targetEntryId = sinkReport.entryId
    const targetReqId = currentRequestIdRef.current
    try {
      const next = await window.glossae.invoke('knowledge:stopRetry', {
        entryId: targetEntryId,
      })
      if (currentRequestIdRef.current !== targetReqId) return
      setSinkReport(next)
      showToast(isZh ? '已停止重试，JSONL 已保留' : 'Retry stopped')
    } catch (err) {
      if (currentRequestIdRef.current !== targetReqId) return
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '停止重试失败' : 'Stop retry failed'))
    } finally {
      sinkActionBusyRef.current = false
    }
  }

  async function handleLocateEvidence(requestId: string): Promise<void> {
    try {
      await window.glossae.invoke('result:revealSource', {
        requestId,
        mode: 'copyEvidence',
      })
      try {
        await window.glossae.invoke('result:revealSource', {
          requestId,
          mode: 'activate',
          locateInPage: true,
        })
        showToast(
          isZh ? '已切回来源窗口并触发页内查找' : 'Source activated & in-page find triggered',
        )
      } catch {
        showToast(isZh ? '证据已复制，来源窗口已关闭' : 'Evidence copied, source window closed')
      }
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message)
    }
  }

  return (
    <div className={styles.frame}>
      <div className={styles.panel} role="dialog" aria-label="Glossae Result">
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            <span className={styles.actionPill}>{headerActionText}</span>
            <span className={styles.title}>{displayTitle}</span>
            {openPayload.view.sourceApp && (
              <span className={styles.sourceBadge}>{openPayload.view.sourceApp}</span>
            )}
          </div>
          <div className={styles.headerRight}>
            <span className={styles.iconBtnWrap}>
              <button
                type="button"
                className={styles.headerIconBtn}
                aria-label={isZh ? '在主窗打开会话' : 'Open in Main Workspace'}
                aria-describedby="result-open-workspace-tip"
                onClick={() =>
                  void window.glossae.invoke('workspace:open', {
                    view: 'conversations',
                    ...(baseRequestId ? { conversationId: baseRequestId } : {}),
                  })
                }
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                  <path d="M15 3h6v6" />
                  <path d="M10 14 21 3" />
                </svg>
              </button>
              <span
                id="result-open-workspace-tip"
                role="tooltip"
                className={`${styles.iconTooltip} ${styles.iconTooltipBottom}`}
              >
                {isZh ? '在主窗中打开' : 'Open in Main Window'}
              </span>
            </span>
            <span className={styles.iconBtnWrap}>
              <button
                type="button"
                className={`${styles.headerIconBtn} ${pinned ? styles.headerIconBtnActive : ''}`}
                aria-pressed={pinned}
                aria-label={
                  pinned ? (isZh ? '取消置顶' : 'Unpin') : isZh ? '置顶窗口' : 'Pin window'
                }
                aria-describedby="result-pin-tip"
                onClick={() => void handleTogglePin()}
              >
                <PinIcon pinned={pinned} />
              </button>
              <span
                id="result-pin-tip"
                role="tooltip"
                className={`${styles.iconTooltip} ${styles.iconTooltipBottom}`}
              >
                {pinned ? (isZh ? '取消置顶' : 'Unpin') : isZh ? '置顶' : 'Pin'}
              </span>
            </span>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label={isZh ? '关闭面板' : 'Close panel'}
              onClick={() => handleClosePanel(openPayload.requestId)}
            >
              ×
            </button>
          </div>
        </header>

        <div
          className={styles.body}
          aria-live="polite"
          onScroll={(e) => {
            const el = e.currentTarget
            autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
          }}
        >
          {turns.map((turn) => {
            const labels = getActionLabels(turn.actionId, isZh)
            const turnCaps = getActionCapabilities(turn.actionId)
            const isFirstTurn = turn.requestKind !== 'followUp'
            const isPolishFirst = turn.actionId === 'polish' && isFirstTurn
            const isTranslateFirst = turn.actionId === 'translate' && isFirstTurn
            const showKeyPointsSection = !isPolishFirst && !isTranslateFirst
            const showTermMetaBadges = isFirstTurn && turnCaps.showTermMetaBadges
            const showAlternativesBadge = isFirstTurn && turnCaps.showAlternativesBadge
            const preview = turn.answer ? null : extractStreamingAnswerPreview(turn.rawTextBuffer)
            const targetCore = turn.answer ? turn.answer.coreMeaning : (preview?.coreMeaning ?? '')
            const targetPoints = turn.answer ? turn.answer.keyPoints : (preview?.keyPoints ?? [])
            const targetEvidence = turn.answer
              ? turn.answer.evidenceSpan
              : (preview?.evidenceSpan ?? '')
            const totalTargetChars =
              targetCore.length +
              targetPoints.reduce((sum, item) => sum + item.length, 0) +
              targetEvidence.length

            const isNonStreamInstant = Boolean(
              turn.answer && (!turn.hadStreamDeltas || turn.answer.interrupted),
            )
            const isRevealing = !isNonStreamInstant && turn.revealedChars < totalTargetChars
            const isVisuallyActive = turn.streaming || isRevealing
            const progressive = isNonStreamInstant
              ? {
                  coreMeaning: targetCore,
                  keyPoints: targetPoints,
                  evidenceSpan: targetEvidence,
                  activeSection: 'done' as const,
                }
              : sliceProgressiveAnswer({
                  coreMeaning: targetCore,
                  keyPoints: targetPoints,
                  evidenceSpan: targetEvidence,
                  limit: turn.revealedChars,
                })

            const hasStartedText =
              turn.answer !== null ||
              (preview !== null && preview.coreMeaning !== null) ||
              progressive.coreMeaning.length > 0
            const showCoreCursor =
              isVisuallyActive &&
              (progressive.activeSection === 'core' ||
                (turn.streaming && !turn.answer && (!preview || !preview.coreMeaningDone)))
            const showKeyPointCursor =
              isVisuallyActive &&
              progressive.keyPoints.length > 0 &&
              (progressive.activeSection === 'keyPoints' ||
                (turn.streaming && !turn.answer && !preview?.keyPointsDone))
            const showEvidenceCursor =
              isVisuallyActive &&
              progressive.evidenceSpan.length > 0 &&
              (progressive.activeSection === 'evidence' ||
                (turn.streaming && !turn.answer && !preview?.evidenceSpanDone))
            const showTailProgress =
              turn.streaming &&
              !turn.answer &&
              !isRevealing &&
              Boolean(preview?.coreMeaningDone) &&
              !showKeyPointCursor &&
              !showEvidenceCursor
            const showCompletedMeta = Boolean(turn.answer) && !isRevealing
            const resolvedOcrText =
              turn.answer?.ocrText ||
              (turn.requestKind === 'first' ? openPayload.view.ocrText : undefined) ||
              ''
            const mergedDegraded = Array.from(
              new Set([
                ...(turn.startedMeta?.degradedReasons ?? []),
                ...(turn.answer?.degradedReasons ?? []),
              ]),
            )
            const isVisionFallback = mergedDegraded.includes('visionFallback')
            const isContextTimeout = mergedDegraded.includes('contextTimeout')
            const isPageFetchFailed = mergedDegraded.includes('pageFetchFailed')
            const isWebSearchFailed = mergedDegraded.includes('webSearchFailed')
            const prepReason =
              turn.requestKind === 'first' && openPayload.view.preparation === 'fetching'
                ? openPayload.view.preparationReason
                : undefined
            const prepLabel =
              prepReason === 'linkFetch'
                ? isZh
                  ? '正在安全抓取目标链接正文…'
                  : 'Fetching target link content…'
                : prepReason === 'pageFetch'
                  ? isZh
                    ? '正在提取当前页面正文…'
                    : 'Extracting page content…'
                  : prepReason === 'contextL2'
                    ? isZh
                      ? '正在补充上下文语境…'
                      : 'Gathering surrounding context…'
                    : null
            const attachedDocText =
              turn.requestKind === 'first'
                ? turn.startedMeta?.documentText || openPayload.view.documentText || ''
                : turn.promptText.length > 260
                  ? turn.promptText
                  : ''
            const hasAttachedDoc = attachedDocText.length > 0 && !isCaptureOrigin
            const attachedDocTitle =
              turn.requestKind === 'first'
                ? turn.startedMeta?.documentTitle ||
                  openPayload.view.windowTitle ||
                  openPayload.view.selectionPreview
                : undefined
            const userBubbleText = hasAttachedDoc
              ? turn.requestKind === 'first'
                ? isLinkOrigin
                  ? isZh
                    ? '总结链接内容'
                    : 'Summarize Link'
                  : isPageOrigin
                    ? isZh
                      ? '解释当前页面'
                      : 'Explain Current Page'
                    : turn.actionId === 'summarize'
                      ? isZh
                        ? '总结全文'
                        : 'Summarize Full Text'
                      : headerLabels.action
                : isZh
                  ? '基于以上长文提问'
                  : 'Question about attached text'
              : turn.requestKind === 'first'
                ? formatFirstUserMessage(
                    turn.actionId,
                    turn.promptText,
                    isZh,
                    isCaptureOrigin,
                    openPayload.view.promptInstruction,
                  )
                : turn.promptText || (isZh ? '继续追问' : 'Follow-up')
            return (
              <div key={turn.requestId} className={styles.turnGroup}>
                <div className={styles.messageRowUser}>
                  <div className={styles.userColumn}>
                    {hasAttachedDoc && (
                      <DocumentAttachmentCard
                        title={attachedDocTitle}
                        text={attachedDocText}
                        isZh={isZh}
                        onCopied={() =>
                          showToast(isZh ? '已复制完整原文到剪贴板' : 'Full document copied')
                        }
                      />
                    )}
                    {turn.requestKind === 'first' &&
                      isCaptureOrigin &&
                      openPayload.view.capturePreviewDataUrl && (
                        <div
                          className={styles.capturePreviewCard}
                          aria-label={isZh ? '截图原图预览' : 'Captured image preview'}
                        >
                          <img
                            src={openPayload.view.capturePreviewDataUrl}
                            alt={isZh ? '截图原图' : 'Captured image'}
                            className={
                              expandedCaptureImage
                                ? styles.capturePreviewImgExpanded
                                : styles.capturePreviewImg
                            }
                            title={
                              expandedCaptureImage
                                ? isZh
                                  ? '点击收起原图'
                                  : 'Click to collapse'
                                : isZh
                                  ? '点击放大查看原图'
                                  : 'Click to expand'
                            }
                            onClick={() => setExpandedCaptureImage((prev) => !prev)}
                          />
                          <div className={styles.capturePreviewActions}>
                            <span className={styles.capturePreviewHint}>
                              {expandedCaptureImage
                                ? isZh
                                  ? '点击图片收起'
                                  : 'Click image to collapse'
                                : isZh
                                  ? '点击图片放大'
                                  : 'Click image to expand'}
                            </span>
                            <div className={styles.capturePreviewBtns}>
                              <button
                                type="button"
                                className={styles.btn}
                                onClick={() => void handleCopyCaptureImage()}
                              >
                                {isZh ? '复制图片' : 'Copy Image'}
                              </button>
                              <button
                                type="button"
                                className={styles.btn}
                                onClick={() => void handleSaveCaptureImage()}
                              >
                                {isZh ? '保存图片' : 'Save Image'}
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    <div
                      className={styles.userBubble}
                      aria-label={isZh ? '用户消息' : 'User message'}
                    >
                      {userBubbleText}
                    </div>
                  </div>
                </div>

                <div className={styles.messageRowAssistant}>
                  <div
                    className={styles.assistantBubble}
                    aria-label={isZh ? '助手回答' : 'Assistant reply'}
                  >
                    {turn.streaming && turn.progress && turn.progress.total > 1 && (
                      <div
                        className={styles.progressBox}
                        role="progressbar"
                        aria-valuenow={turn.progress.completed}
                        aria-valuemax={turn.progress.total}
                      >
                        <div className={styles.progressText}>
                          {turn.progress.completed < turn.progress.total
                            ? isZh
                              ? `长文分段总结中：已完成 ${turn.progress.completed} / ${turn.progress.total} 节`
                              : `Summarizing segments: ${turn.progress.completed} / ${turn.progress.total}`
                            : isZh
                              ? `全部分段已完成（${turn.progress.total} / ${turn.progress.total} 节），正在合并最终结论…`
                              : `All ${turn.progress.total} segments completed, synthesizing final summary…`}
                        </div>
                        <div className={styles.progressTrack}>
                          <div
                            className={styles.progressFill}
                            style={{
                              width: `${Math.min(100, Math.round((turn.progress.completed / turn.progress.total) * 100))}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {turn.reasoningBuffer && (
                      <details className={styles.reasoningBox}>
                        <summary>
                          {turn.streaming && !hasStartedText
                            ? isZh
                              ? `模型思考中…（已输出 ${turn.reasoningBuffer.length} 字）`
                              : `Thinking… (${turn.reasoningBuffer.length} chars)`
                            : turn.reasoningDurationMs !== undefined
                              ? isZh
                                ? `模型推理过程（思考 ${formatDurationMs(turn.reasoningDurationMs)}）`
                                : `Model Reasoning (${formatDurationMs(turn.reasoningDurationMs)})`
                              : isZh
                                ? '模型推理过程'
                                : 'Model Reasoning'}
                        </summary>
                        <div className={styles.reasoningContent}>{turn.reasoningBuffer}</div>
                      </details>
                    )}

                    {turn.error && (
                      <div className={styles.errorBox} role="alert">
                        <strong>{turn.error.code}</strong>: {turn.error.message}
                      </div>
                    )}

                    {!turn.error && (
                      <div>
                        <div className={styles.sectionLabelRow}>
                          <div className={styles.sectionLabel}>
                            {turn.requestKind === 'followUp'
                              ? isZh
                                ? '回复'
                                : 'Answer'
                              : labels.primary}
                          </div>
                          {!turn.streaming && turn.durationMs !== undefined && (
                            <span
                              className={styles.durationTag}
                              title={isZh ? '本次模型推理耗时' : 'Model inference duration'}
                            >
                              {turn.reasoningDurationMs !== undefined
                                ? isZh
                                  ? `思考 ${formatDurationMs(turn.reasoningDurationMs)} · 耗时 ${formatDurationMs(turn.durationMs)}`
                                  : `Think ${formatDurationMs(turn.reasoningDurationMs)} · ${formatDurationMs(turn.durationMs)}`
                                : isZh
                                  ? `耗时 ${formatDurationMs(turn.durationMs)}`
                                  : formatDurationMs(turn.durationMs)}
                            </span>
                          )}
                        </div>
                        <div className={styles.coreText}>
                          {hasStartedText ? (
                            <>
                              {(turn.actionId === 'polish' && turn.requestKind !== 'followUp'
                                ? progressive.coreMeaning || turn.answer?.coreMeaning || ''
                                : formatReadableAnswerText(
                                    progressive.coreMeaning || turn.answer?.coreMeaning || '',
                                  )) ||
                                (turn.answer
                                  ? isZh
                                    ? '（已中断，暂无内容）'
                                    : '(Interrupted, empty)'
                                  : '')}
                              {showCoreCursor && (
                                <span className={styles.streamingCursor} aria-hidden="true" />
                              )}
                            </>
                          ) : turn.reasoningBuffer ? (
                            <>
                              {isZh
                                ? `思考中（${turn.reasoningBuffer.length} 字）…`
                                : `Thinking (${turn.reasoningBuffer.length} chars)…`}
                              {turn.streaming && (
                                <span className={styles.streamingCursor} aria-hidden="true" />
                              )}
                            </>
                          ) : (
                            <>
                              {!turn.startedMeta && prepLabel
                                ? prepLabel
                                : isZh
                                  ? '生成中…'
                                  : 'Generating…'}
                              {turn.streaming && (
                                <span className={styles.streamingCursor} aria-hidden="true" />
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )}

                    {!turn.error && showKeyPointsSection && progressive.keyPoints.length > 0 && (
                      <div>
                        <div className={styles.sectionLabel}>{labels.keyPoints}</div>
                        <ul className={styles.keyPoints}>
                          {progressive.keyPoints.map((point, index, list) => (
                            <li key={`kp-${index}`}>
                              {point}
                              {showKeyPointCursor && index === list.length - 1 && (
                                <span className={styles.streamingCursor} aria-hidden="true" />
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {!turn.error &&
                      (isFirstTurn ? turnCaps.showEvidenceCard : true) &&
                      progressive.evidenceSpan && (
                        <div className={styles.evidenceBox}>
                          <div className={styles.evidenceHeader}>
                            <span className={styles.sectionLabel}>
                              {isZh ? '证据片段' : 'Evidence'}
                            </span>
                            {showCompletedMeta && (
                              <button
                                type="button"
                                className={styles.btn}
                                onClick={() => void handleLocateEvidence(turn.requestId)}
                              >
                                {isZh ? '定位原文' : 'Locate Source'}
                              </button>
                            )}
                          </div>
                          <p className={styles.evidenceQuote}>
                            {progressive.evidenceSpan}
                            {showEvidenceCursor && (
                              <span className={styles.streamingCursor} aria-hidden="true" />
                            )}
                          </p>
                        </div>
                      )}

                    {showTailProgress && (
                      <div className={styles.metaRow}>
                        <span className={styles.badge}>
                          {isZh ? '正在整理补充信息…' : 'Finalizing details…'}
                        </span>
                      </div>
                    )}

                    {showCompletedMeta && turn.answer && (
                      <div className={styles.metaRow}>
                        {turn.requestId === activeTurn.requestId &&
                          sinkReport &&
                          sinkReport.results.length > 0 &&
                          sinkReport.results.every((r) => r.status === 'ok') && (
                            <span
                              className={`${styles.badge} ${styles.badgeSaved}`}
                              title={
                                isZh
                                  ? '已同步写入本地术语库与检索索引'
                                  : 'Synced to local glossary and search index'
                              }
                            >
                              {autoSavedInResult
                                ? isZh
                                  ? '已自动收录至知识库'
                                  : 'Auto-saved to Glossary'
                                : isZh
                                  ? '已写入知识库'
                                  : 'Saved to Glossary'}
                            </span>
                          )}
                        {showTermMetaBadges && (
                          <span className={styles.badge}>
                            {isZh ? '置信度' : 'Confidence'}: {turn.answer.confidence}
                          </span>
                        )}
                        {showTermMetaBadges && turn.answer.domain && (
                          <span className={styles.badge}>
                            {isZh ? '领域' : 'Domain'}: {turn.answer.domain}
                          </span>
                        )}
                        {showTermMetaBadges && turn.answer.site && (
                          <span className={styles.badge}>
                            {isZh ? '站点' : 'Site'}: {turn.answer.site}
                          </span>
                        )}
                        {isVisionFallback && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '已降级（OCR 文字通道）' : 'Degraded (OCR Text)'}
                          </span>
                        )}
                        {isContextTimeout && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '上下文超时已降级' : 'Context Timed Out'}
                          </span>
                        )}
                        {isPageFetchFailed && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '正文抓取失败（已基于元信息解释）' : 'Page Fetch Failed'}
                          </span>
                        )}
                        {isWebSearchFailed && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '联网检索失败（已直接回答）' : 'Web Search Failed'}
                          </span>
                        )}
                        {turn.answer.webSources && turn.answer.webSources.length > 0 && (
                          <span className={styles.badge}>
                            {isZh
                              ? `已联网查证（${turn.answer.webSources.length} 条来源）`
                              : `Web Verified (${turn.answer.webSources.length})`}
                          </span>
                        )}
                        {turn.answer.interrupted && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '已中断' : 'Interrupted'}
                          </span>
                        )}
                        {showTermMetaBadges && turn.answer.evidenceUnverified && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isCaptureOrigin && !resolvedOcrText
                              ? isZh
                                ? '图像证据未校验'
                                : 'Image Evidence Unverified'
                              : isZh
                                ? '证据未匹配'
                                : 'Evidence Unverified'}
                          </span>
                        )}
                        {showAlternativesBadge && turn.answer.alternatives.length > 0 && (
                          <span className={`${styles.badge} ${styles.badgeWrap}`}>
                            {isZh ? '备选' : 'Alt'}: {turn.answer.alternatives.join(' / ')}
                          </span>
                        )}
                        {turn.startedMeta && (
                          <span className={styles.badge}>
                            ~{turn.startedMeta.estimatedInputTokens} tok
                          </span>
                        )}
                      </div>
                    )}

                    {showCompletedMeta &&
                      turn.answer?.webSources &&
                      turn.answer.webSources.length > 0 && (
                        <details
                          className={styles.webSourcesBox}
                          aria-label={isZh ? '联网参考来源' : 'Web Reference Sources'}
                        >
                          <summary className={styles.webSourcesSummary}>
                            <span className={styles.webSourcesChevron} aria-hidden="true" />
                            <span>
                              {isZh
                                ? `参考来源（${turn.answer.webSources.length} 条）`
                                : `Reference Sources (${turn.answer.webSources.length})`}
                            </span>
                          </summary>
                          <ul className={styles.webSourcesList}>
                            {turn.answer.webSources.map((source, sourceIdx) => (
                              <li
                                key={`${source.url}-${sourceIdx}`}
                                className={styles.webSourceItem}
                              >
                                <button
                                  type="button"
                                  className={styles.webSourceLink}
                                  title={source.url}
                                  onClick={() => void handleOpenWebSource(source.url)}
                                >
                                  <span className={styles.webSourceTitle}>{source.title}</span>
                                  {source.siteName && (
                                    <span className={styles.webSourceSite}>{source.siteName}</span>
                                  )}
                                </button>
                                {source.snippet && (
                                  <div className={styles.webSourceSnippet}>{source.snippet}</div>
                                )}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}

                    {resolvedOcrText && (
                      <details className={styles.ocrBox}>
                        <summary className={styles.ocrSummary}>
                          {isZh ? '查看 OCR 文本' : 'View OCR Text'}
                        </summary>
                        <div className={styles.ocrBody}>
                          <pre className={styles.ocrPre}>{resolvedOcrText}</pre>
                          <div className={styles.ocrFooter}>
                            <button
                              type="button"
                              className={styles.btn}
                              onClick={() => {
                                void window.glossae
                                  .invoke('clipboard:writeText', { text: resolvedOcrText })
                                  .then(() =>
                                    showToast(isZh ? '已复制 OCR 文本' : 'OCR text copied'),
                                  )
                              }}
                            >
                              {isZh ? '复制 OCR 文本' : 'Copy OCR Text'}
                            </button>
                          </div>
                        </div>
                      </details>
                    )}
                  </div>
                  {!turn.streaming && !turn.error && Boolean(turn.answer?.coreMeaning.trim()) && (
                    <div className={styles.assistantActions}>
                      <span className={styles.iconBtnWrap}>
                        <button
                          type="button"
                          className={`${styles.iconBtn} ${styles.assistantActionBtn}`}
                          aria-label={isZh ? '复制结果' : 'Copy Result'}
                          aria-describedby={`result-copy-tip-${turn.requestId}`}
                          onClick={() =>
                            void handleCopyTurnResult(turn.requestId, turn.answer!.coreMeaning)
                          }
                        >
                          {copiedTurnId === turn.requestId ? (
                            <CheckIcon size={15} />
                          ) : (
                            <CopyIcon size={15} />
                          )}
                        </button>
                        <span
                          id={`result-copy-tip-${turn.requestId}`}
                          role="tooltip"
                          className={styles.iconTooltip}
                        >
                          {copiedTurnId === turn.requestId
                            ? isZh
                              ? '已复制'
                              : 'Copied'
                            : isZh
                              ? '复制结果'
                              : 'Copy Result'}
                        </span>
                      </span>
                    </div>
                  )}
                </div>
              </div>
            )
          })}
          <div ref={threadEndRef} />
        </div>

        <div className={styles.followUpBar}>
          <div className={styles.composerBox}>
            <AutoGrowTextarea
              className={styles.followUpInput}
              aria-label={isZh ? '追问输入框' : 'Follow-up input'}
              maxHeight={140}
              disabled={!canFollowUp || submittingFollowUp}
              placeholder={
                canFollowUp
                  ? isZh
                    ? '输入消息继续对话（Enter 发送，Shift+Enter 换行）'
                    : 'Ask a follow-up (Enter to send, Shift+Enter for newline)'
                  : isZh
                    ? '回答生成完成后可继续对话…'
                    : 'Wait for reply to continue chatting…'
              }
              value={followUpText}
              onChange={(e) => setFollowUpText(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.nativeEvent.keyCode !== 229
                ) {
                  e.preventDefault()
                  void handleSendFollowUp()
                }
              }}
            />
            <div className={styles.composerToolbar}>
              <div className={styles.composerToolsLeft}>
                <span className={styles.iconBtnWrap}>
                  <button
                    type="button"
                    className={`${styles.iconBtn} ${followUpWebSearch ? styles.iconBtnWebActive : ''}`}
                    aria-label={isZh ? '联网' : 'Web'}
                    aria-pressed={followUpWebSearch}
                    aria-describedby="result-web-toggle-tip"
                    disabled={!canFollowUp}
                    onClick={() => setFollowUpWebSearch((prev) => !prev)}
                  >
                    <GlobeIcon size={17} />
                  </button>
                  <span id="result-web-toggle-tip" role="tooltip" className={styles.iconTooltip}>
                    {followUpWebSearch
                      ? isZh
                        ? '关闭联网'
                        : 'Disable Web'
                      : isZh
                        ? '联网搜索'
                        : 'Web Search'}
                  </span>
                </span>
                {getActionCapabilities(openPayload.actionId).showExplainQuickTools &&
                  !streaming &&
                  (canRetry || Boolean(activeAnswer)) && (
                    <span className={styles.iconBtnWrap}>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        aria-label={isZh ? '联网查证' : 'Verify on Web'}
                        aria-describedby="result-web-verify-tip"
                        onClick={() => void handleVerifyOnWeb()}
                      >
                        <WebVerifyIcon />
                      </button>
                      <span
                        id="result-web-verify-tip"
                        role="tooltip"
                        className={styles.iconTooltip}
                      >
                        {isZh ? '联网查证' : 'Verify on Web'}
                      </span>
                    </span>
                  )}
                {getActionCapabilities(openPayload.actionId).showExplainQuickTools &&
                  !streaming &&
                  activeAnswer && (
                    <span className={styles.iconBtnWrap}>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        aria-label={isZh ? '查术语库' : 'Glossary'}
                        aria-describedby="result-glossary-tip"
                        onClick={() => void handleOpenKnowledge()}
                      >
                        <svg
                          width="17"
                          height="17"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11v17H4.5A2.5 2.5 0 0 0 2 22.5V5.5Z" />
                          <path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H13v17h6.5a2.5 2.5 0 0 1 2.5 2.5V5.5Z" />
                        </svg>
                      </button>
                      <span id="result-glossary-tip" role="tooltip" className={styles.iconTooltip}>
                        {isZh ? '查术语库' : 'Glossary'}
                      </span>
                    </span>
                  )}
              </div>
              <div className={styles.composerToolsRight}>
                {streaming ? (
                  <span className={styles.iconBtnWrap}>
                    <button
                      type="button"
                      className={`${styles.iconBtn} ${styles.iconBtnPause}`}
                      aria-label={isZh ? '暂停' : 'Pause'}
                      aria-describedby="result-pause-tip"
                      onClick={() => void handleCancel()}
                    >
                      <PauseIcon />
                    </button>
                    <span
                      id="result-pause-tip"
                      role="tooltip"
                      className={`${styles.iconTooltip} ${styles.iconTooltipRight}`}
                    >
                      {isZh ? '暂停' : 'Pause'}
                    </span>
                  </span>
                ) : (
                  <span className={styles.iconBtnWrap}>
                    <button
                      type="button"
                      className={`${styles.iconBtn} ${styles.iconBtnSend}`}
                      aria-label={isZh ? '发送' : 'Send'}
                      aria-describedby="result-send-tip"
                      disabled={!canFollowUp || submittingFollowUp || !followUpText.trim()}
                      onClick={() => void handleSendFollowUp()}
                    >
                      <SendArrowIcon />
                    </button>
                    <span
                      id="result-send-tip"
                      role="tooltip"
                      className={`${styles.iconTooltip} ${styles.iconTooltipRight}`}
                    >
                      {isZh ? '发送' : 'Send'}
                    </span>
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {(() => {
          const allSinksOk = Boolean(
            sinkReport &&
            sinkReport.results.length > 0 &&
            sinkReport.results.every((r) => r.status === 'ok'),
          )
          const showIncompleteSinkBanner = Boolean(sinkReport && !allSinksOk)
          const showReviewAndSave = Boolean(
            openPayload.actionId === 'explain' &&
            !streaming &&
            activeAnswer &&
            !activeAnswer.interrupted &&
            activeDraft &&
            activeTurn.requestKind === 'first' &&
            !(sinkReport && sinkReport.draftId === activeDraft.id && allSinksOk),
          )
          const showUpdateTerm = Boolean(
            openPayload.actionId === 'explain' &&
            !streaming &&
            activeAnswer &&
            !activeAnswer.interrupted &&
            activeTurn.requestKind === 'followUp' &&
            !allSinksOk,
          )
          const showRetryAction = Boolean(!streaming && canRetry)
          if (
            !showIncompleteSinkBanner &&
            !draftError &&
            !showRetryAction &&
            !showReviewAndSave &&
            !showUpdateTerm
          ) {
            return null
          }
          return (
            <footer className={styles.footer}>
              {showIncompleteSinkBanner && sinkReport && (
                <div className={styles.metaRow} style={{ marginBottom: 6 }}>
                  {(() => {
                    const okCount = sinkReport.results.filter((r) => r.status === 'ok').length
                    const total = sinkReport.results.length
                    const failedNames = sinkReport.results
                      .filter((r) => r.status === 'failed' || r.status === 'blocked')
                      .map((r) => r.sink)
                    const summaryText = isZh
                      ? `已写入 ${okCount}/${total}，${failedNames.join('/')} 待处理`
                      : `Saved ${okCount}/${total}, ${failedNames.join('/')} pending`
                    const hasRetryable = sinkReport.results.some(
                      (r) => r.status === 'failed' || r.status === 'blocked',
                    )
                    const hasPendingOrFailed = sinkReport.results.some(
                      (r) => r.status === 'pending' || r.status === 'failed',
                    )
                    return (
                      <>
                        <span className={`${styles.badge} ${styles.badgeWarn}`}>{summaryText}</span>
                        {hasRetryable && (
                          <button
                            type="button"
                            className={styles.btn}
                            onClick={() => void handleRetrySinkInResult()}
                          >
                            {isZh ? '重试写入' : 'Retry Write'}
                          </button>
                        )}
                        {okCount > 0 && hasPendingOrFailed && (
                          <button
                            type="button"
                            className={styles.btn}
                            onClick={() => void handleStopRetryInResult()}
                          >
                            {isZh ? '停止重试' : 'Stop Retry'}
                          </button>
                        )}
                      </>
                    )
                  })()}
                </div>
              )}
              {draftError && (
                <div className={styles.metaRow} style={{ marginBottom: 6 }}>
                  <span className={`${styles.badge} ${styles.badgeWarn}`}>
                    {draftError.code}: {draftError.message}
                  </span>
                </div>
              )}
              {(showRetryAction || showReviewAndSave || showUpdateTerm) && (
                <div className={styles.actions}>
                  {showRetryAction && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      onClick={() => void handleRetry()}
                    >
                      {isZh ? '重试' : 'Retry'}
                    </button>
                  )}
                  {showReviewAndSave && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      onClick={() => void handleOpenReview()}
                    >
                      {isZh ? '审核并保存' : 'Review & Save'}
                    </button>
                  )}
                  {showUpdateTerm && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      onClick={() => void handleCreateRevisionAndReview()}
                    >
                      {isZh ? '更新术语' : 'Update Term'}
                    </button>
                  )}
                </div>
              )}
            </footer>
          )
        })()}
      </div>

      {toast && (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
