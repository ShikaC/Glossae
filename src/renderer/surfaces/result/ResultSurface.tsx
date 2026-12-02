import { useEffect, useMemo, useRef, useState } from 'react'
import { extractStreamingAnswerPreview } from '@contracts/facade'
import type {
  AiStartedPayload,
  AnswerPayload,
  AppError,
  ModelActionId,
  ResultOpenPayload,
  RuntimeConfigView,
} from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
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
  answer: AnswerPayload | null
  error: AppError | null
  streaming: boolean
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
        ? { action: '润色', primary: '改写结果', keyPoints: '修改说明' }
        : { action: 'Polish', primary: 'Rewritten', keyPoints: 'Changes' }
  }
}

function formatFirstUserMessage(
  actionId: ModelActionId,
  selectionPreview: string,
  isZh: boolean,
): string {
  const { action } = getActionLabels(actionId, isZh)
  const text = selectionPreview.trim()
  if (!text) return action
  return isZh ? `${action}：${text}` : `${action}: ${text}`
}

export function ResultSurface() {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [openPayload, setOpenPayload] = useState<ResultOpenPayload | null>(null)
  const [baseRequestId, setBaseRequestId] = useState<string | null>(null)
  const [turns, setTurns] = useState<ConversationTurnItem[]>([])
  const [pinned, setPinned] = useState(false)
  const [followUpText, setFollowUpText] = useState('')
  const [toast, setToast] = useState<string | null>(null)

  const currentRequestIdRef = useRef<string | null>(null)
  const pendingFollowUpTextRef = useRef<string | null>(null)
  const threadEndRef = useRef<HTMLDivElement | null>(null)

  const { locale } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])
  const isZh = locale === 'zh-CN'

  function showToast(text: string): void {
    setToast(text)
    window.setTimeout(() => {
      setToast((prev) => (prev === text ? null : prev))
    }, 3000)
  }

  useEffect(() => {
    document.documentElement.dataset.transparent = 'true'
    let active = true

    void window.glossae
      .invoke('app:getRuntimeConfig')
      .then((view) => {
        if (active) setConfig(view)
      })
      .catch(() => undefined)

    const unsubConfig = window.glossae.on('app:runtimeConfigChanged', (next) => {
      setConfig(next)
    })

    const unsubOpen = window.glossae.on('result:open', (payload) => {
      currentRequestIdRef.current = payload.requestId
      setOpenPayload(payload)

      if (payload.requestKind === 'first') {
        setBaseRequestId(payload.requestId)
        setFollowUpText('')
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
            answer: null,
            error: null,
            streaming: true,
          },
        ])
      } else {
        const promptText = pendingFollowUpTextRef.current?.trim() || ''
        pendingFollowUpTextRef.current = null
        setTurns((prev) => {
          const existingIndex = prev.findIndex((item) => item.requestId === payload.requestId)
          if (existingIndex >= 0) {
            return prev.map((item, idx) =>
              idx === existingIndex
                ? {
                    ...item,
                    startedMeta: null,
                    rawTextBuffer: '',
                    reasoningBuffer: '',
                    answer: null,
                    error: null,
                    streaming: true,
                  }
                : item,
            )
          }
          return [
            ...prev,
            {
              requestId: payload.requestId,
              requestKind: 'followUp',
              actionId: payload.actionId,
              promptText,
              startedMeta: null,
              rawTextBuffer: '',
              reasoningBuffer: '',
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
            return { ...item, rawTextBuffer: item.rawTextBuffer + payload.text }
          }
          if (payload.type === 'reasoning') {
            return { ...item, reasoningBuffer: item.reasoningBuffer + payload.text }
          }
          return item
        }),
      )
    })

    const unsubDone = window.glossae.on('ai:done', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      setTurns((prev) =>
        prev.map((item) =>
          item.requestId === payload.requestId
            ? {
                ...item,
                answer: payload.answer,
                streaming: false,
                error: null,
              }
            : item,
        ),
      )
    })

    const unsubError = window.glossae.on('ai:error', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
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

    return () => {
      active = false
      delete document.documentElement.dataset.transparent
      unsubConfig()
      unsubOpen()
      unsubStarted()
      unsubDelta()
      unsubDone()
      unsubError()
    }
  }, [])

  useEffect(() => {
    document.documentElement.lang = locale
    if (config) {
      const prefersDark =
        typeof window !== 'undefined' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.dataset.theme =
        config.theme === 'system' ? (prefersDark ? 'dark' : 'light') : config.theme
    }
  }, [locale, config])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openPayload) {
        void window.glossae.invoke('result:close', { requestId: openPayload.requestId })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openPayload])

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
  }, [turns])

  const activeTurn = turns[turns.length - 1]
  const firstTurn = turns[0]
  if (!openPayload || !activeTurn || !firstTurn) {
    return null
  }

  const headerLabels = getActionLabels(openPayload.actionId, isZh)
  const displayTitle = firstTurn.answer?.title || openPayload.view.selectionPreview || 'Glossae'

  const streaming = activeTurn.streaming
  const activeAnswer = activeTurn.answer
  const activeError = activeTurn.error
  const canRetry =
    (!streaming && Boolean(activeError?.retryable)) ||
    (!streaming && Boolean(activeAnswer?.interrupted))
  const canFollowUp = !streaming && Boolean(firstTurn?.answer) && Boolean(baseRequestId)

  async function handleCancel(): Promise<void> {
    if (!openPayload) return
    await window.glossae.invoke('ai:cancel', { requestId: openPayload.requestId })
  }

  async function handleRetry(): Promise<void> {
    if (!openPayload) return
    const targetId = openPayload.requestId
    setTurns((prev) =>
      prev.map((item) =>
        item.requestId === targetId
          ? {
              ...item,
              rawTextBuffer: '',
              reasoningBuffer: '',
              answer: null,
              error: null,
              streaming: true,
            }
          : item,
      ),
    )
    try {
      await window.glossae.invoke('result:retry', { requestId: targetId })
    } catch (err) {
      const appErr = err as AppError
      setTurns((prev) =>
        prev.map((item) =>
          item.requestId === targetId ? { ...item, error: appErr, streaming: false } : item,
        ),
      )
    }
  }

  async function handleSendFollowUp(): Promise<void> {
    if (!baseRequestId) return
    const instruction = followUpText.trim()
    if (!instruction) return
    pendingFollowUpTextRef.current = instruction
    try {
      await window.glossae.invoke('result:followUp', {
        baseRequestId,
        instruction,
      })
      setFollowUpText('')
    } catch (err) {
      pendingFollowUpTextRef.current = null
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
            <span className={styles.actionPill}>{headerLabels.action}</span>
            <span className={styles.title}>{displayTitle}</span>
            {openPayload.view.sourceApp && (
              <span className={styles.sourceBadge}>{openPayload.view.sourceApp}</span>
            )}
          </div>
          <div className={styles.headerRight}>
            <button
              type="button"
              className={`${styles.pinBtn} ${pinned ? styles.pinBtnActive : ''}`}
              aria-pressed={pinned}
              aria-label={pinned ? (isZh ? '取消置顶' : 'Unpin') : isZh ? '置顶窗口' : 'Pin window'}
              onClick={() => void handleTogglePin()}
            >
              {pinned ? (isZh ? '已置顶' : 'Pinned') : isZh ? '置顶' : 'Pin'}
            </button>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label={isZh ? '关闭面板' : 'Close panel'}
              onClick={() =>
                void window.glossae.invoke('result:close', { requestId: openPayload.requestId })
              }
            >
              ×
            </button>
          </div>
        </header>

        <div className={styles.body} aria-live="polite">
          {turns.map((turn) => {
            const labels = getActionLabels(turn.actionId, isZh)
            const preview = turn.answer ? null : extractStreamingAnswerPreview(turn.rawTextBuffer)
            const streamingKeyPoints = preview?.keyPoints ?? []
            const streamingEvidence = preview?.evidenceSpan ?? null
            const userBubbleText =
              turn.requestKind === 'first'
                ? formatFirstUserMessage(turn.actionId, turn.promptText, isZh)
                : turn.promptText || (isZh ? '继续追问' : 'Follow-up')
            const showCoreCursor =
              turn.streaming && !turn.answer && (!preview || !preview.coreMeaningDone)
            const showKeyPointCursor =
              turn.streaming &&
              !turn.answer &&
              Boolean(preview?.coreMeaningDone) &&
              streamingKeyPoints.length > 0 &&
              !preview?.keyPointsDone
            const showEvidenceCursor =
              turn.streaming &&
              !turn.answer &&
              streamingEvidence !== null &&
              !preview?.evidenceSpanDone
            const showTailProgress =
              turn.streaming &&
              !turn.answer &&
              Boolean(preview?.coreMeaningDone) &&
              !showKeyPointCursor &&
              !showEvidenceCursor
            return (
              <div key={turn.requestId} className={styles.turnGroup}>
                <div className={styles.messageRowUser}>
                  <div
                    className={styles.userBubble}
                    aria-label={isZh ? '用户消息' : 'User message'}
                  >
                    {userBubbleText}
                  </div>
                </div>

                <div className={styles.messageRowAssistant}>
                  <div
                    className={styles.assistantBubble}
                    aria-label={isZh ? '助手回答' : 'Assistant reply'}
                  >
                    {turn.reasoningBuffer && (
                      <details className={styles.reasoningBox}>
                        <summary>{isZh ? '模型推理过程' : 'Model Reasoning'}</summary>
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
                        <div className={styles.sectionLabel}>
                          {turn.requestKind === 'followUp'
                            ? isZh
                              ? '回复'
                              : 'Answer'
                            : labels.primary}
                        </div>
                        <div className={styles.coreText}>
                          {turn.answer ? (
                            turn.answer.coreMeaning ||
                            (isZh ? '（已中断，暂无内容）' : '(Interrupted, empty)')
                          ) : preview && preview.coreMeaning !== null ? (
                            <>
                              {preview.coreMeaning}
                              {showCoreCursor && (
                                <span className={styles.streamingCursor} aria-hidden="true" />
                              )}
                            </>
                          ) : (
                            <>
                              {isZh ? '生成中…' : 'Generating…'}
                              {turn.streaming && (
                                <span className={styles.streamingCursor} aria-hidden="true" />
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )}

                    {!turn.error &&
                      ((turn.answer && turn.answer.keyPoints.length > 0) ||
                        (!turn.answer && streamingKeyPoints.length > 0)) && (
                        <div>
                          <div className={styles.sectionLabel}>{labels.keyPoints}</div>
                          <ul className={styles.keyPoints}>
                            {(turn.answer ? turn.answer.keyPoints : streamingKeyPoints).map(
                              (point, index, list) => (
                                <li key={`${index}-${point.slice(0, 12)}`}>
                                  {point}
                                  {showKeyPointCursor && index === list.length - 1 && (
                                    <span className={styles.streamingCursor} aria-hidden="true" />
                                  )}
                                </li>
                              ),
                            )}
                          </ul>
                        </div>
                      )}

                    {!turn.error &&
                      ((turn.answer && turn.answer.evidenceSpan) ||
                        (!turn.answer && streamingEvidence)) && (
                        <div className={styles.evidenceBox}>
                          <div className={styles.evidenceHeader}>
                            <span className={styles.sectionLabel}>
                              {isZh ? '证据片段' : 'Evidence'}
                            </span>
                            {turn.answer && (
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
                            {turn.answer ? turn.answer.evidenceSpan : streamingEvidence}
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

                    {turn.answer && (
                      <div className={styles.metaRow}>
                        <span className={styles.badge}>
                          {isZh ? '置信度' : 'Confidence'}: {turn.answer.confidence}
                        </span>
                        {turn.answer.domain && (
                          <span className={styles.badge}>
                            {isZh ? '领域' : 'Domain'}: {turn.answer.domain}
                          </span>
                        )}
                        {turn.answer.interrupted && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '已中断' : 'Interrupted'}
                          </span>
                        )}
                        {turn.answer.evidenceUnverified && (
                          <span className={`${styles.badge} ${styles.badgeWarn}`}>
                            {isZh ? '证据未匹配' : 'Evidence Unverified'}
                          </span>
                        )}
                        {turn.answer.alternatives.length > 0 && (
                          <span className={styles.badge}>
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
                  </div>
                </div>
              </div>
            )
          })}
          <div ref={threadEndRef} />
        </div>

        <div className={styles.followUpBar}>
          <input
            className={styles.followUpInput}
            aria-label={isZh ? '追问输入框' : 'Follow-up input'}
            disabled={!canFollowUp}
            placeholder={
              canFollowUp
                ? isZh
                  ? '输入消息继续对话（Enter 发送）'
                  : 'Ask a follow-up (Enter to send)'
                : isZh
                  ? '回答生成完成后可继续对话…'
                  : 'Wait for reply to continue chatting…'
            }
            value={followUpText}
            onChange={(e) => setFollowUpText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSendFollowUp()
              }
            }}
          />
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={!canFollowUp || !followUpText.trim()}
            onClick={() => void handleSendFollowUp()}
          >
            {isZh ? '发送' : 'Send'}
          </button>
        </div>

        {(streaming || canRetry) && (
          <footer className={styles.footer}>
            <div className={styles.actions}>
              {streaming ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  onClick={() => void handleCancel()}
                >
                  {isZh ? '取消' : 'Cancel'}
                </button>
              ) : (
                canRetry && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={() => void handleRetry()}
                  >
                    {isZh ? '重试' : 'Retry'}
                  </button>
                )
              )}
            </div>
          </footer>
        )}
      </div>

      {toast && (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
