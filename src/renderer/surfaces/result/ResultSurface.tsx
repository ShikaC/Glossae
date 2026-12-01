import { useEffect, useMemo, useRef, useState } from 'react'
import { extractStreamingCoreMeaning } from '@contracts/facade'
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
 * 结果面板表面（M1a）：
 * - 收到 result:open 清空旧内容并发送 result:ready 握手
 * - 流式阶段用 extractStreamingCoreMeaning 增量展示主结论，推理片段折叠显示（AC-29）
 * - 支持取消（AC-12）、重试（AC-70）、追问（AC-11 / AC-58）、复制、定位原文（AC-39）与回到原文（AC-55）
 * - M4 知识库操作（更新术语/审核并保存/查术语库）在 M1a 阶段不展示
 */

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

export function ResultSurface() {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [openPayload, setOpenPayload] = useState<ResultOpenPayload | null>(null)
  const [baseRequestId, setBaseRequestId] = useState<string | null>(null)
  const [startedMeta, setStartedMeta] = useState<AiStartedPayload | null>(null)
  const [rawTextBuffer, setRawTextBuffer] = useState('')
  const [reasoningBuffer, setReasoningBuffer] = useState('')
  const [answer, setAnswer] = useState<AnswerPayload | null>(null)
  const [error, setError] = useState<AppError | null>(null)
  const [streaming, setStreaming] = useState(false)
  const [followUpOpen, setFollowUpOpen] = useState(false)
  const [followUpText, setFollowUpText] = useState('')
  const [toast, setToast] = useState<string | null>(null)

  const currentRequestIdRef = useRef<string | null>(null)
  const followUpInputRef = useRef<HTMLInputElement | null>(null)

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
        setFollowUpOpen(false)
        setFollowUpText('')
      }
      setStartedMeta(null)
      setRawTextBuffer('')
      setReasoningBuffer('')
      setAnswer(null)
      setError(null)
      setStreaming(true)

      void window.glossae.invoke('result:ready', { requestId: payload.requestId }).catch(() => {
        // 握手阶段若请求已切换则忽略旧事件
      })
    })

    const unsubStarted = window.glossae.on('ai:started', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      setStartedMeta(payload)
      setStreaming(true)
      setError(null)
      setAnswer(null)
      setRawTextBuffer('')
      setReasoningBuffer('')
    })

    const unsubDelta = window.glossae.on('ai:delta', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      if (payload.type === 'text') {
        setRawTextBuffer((prev) => prev + payload.text)
      } else if (payload.type === 'reasoning') {
        setReasoningBuffer((prev) => prev + payload.text)
      }
    })

    const unsubDone = window.glossae.on('ai:done', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      setAnswer(payload.answer)
      setStreaming(false)
      setError(null)
    })

    const unsubError = window.glossae.on('ai:error', (payload) => {
      if (payload.requestId !== currentRequestIdRef.current) return
      setError(payload.error)
      setStreaming(false)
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

  const { locale } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])
  const isZh = locale === 'zh-CN'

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
    if (followUpOpen) {
      followUpInputRef.current?.focus()
    }
  }, [followUpOpen])

  const streamingCoreMeaning = useMemo(
    () => extractStreamingCoreMeaning(rawTextBuffer),
    [rawTextBuffer],
  )

  if (!openPayload) {
    return null
  }

  const labels = getActionLabels(openPayload.actionId, isZh)
  const displayTitle = answer?.title || openPayload.view.selectionPreview || 'Glossae'
  const canRetry =
    (!streaming && Boolean(error?.retryable)) || (!streaming && Boolean(answer?.interrupted))
  const canFollowUp = !streaming && Boolean(answer) && Boolean(baseRequestId)

  async function handleCancel(): Promise<void> {
    if (!openPayload) return
    await window.glossae.invoke('ai:cancel', { requestId: openPayload.requestId })
  }

  async function handleRetry(): Promise<void> {
    if (!openPayload) return
    setRawTextBuffer('')
    setReasoningBuffer('')
    setAnswer(null)
    setError(null)
    setStreaming(true)
    try {
      await window.glossae.invoke('result:retry', { requestId: openPayload.requestId })
    } catch (err) {
      const appErr = err as AppError
      setError(appErr)
      setStreaming(false)
    }
  }

  async function handleSendFollowUp(): Promise<void> {
    if (!baseRequestId) return
    const instruction = followUpText.trim()
    if (!instruction) return
    try {
      await window.glossae.invoke('result:followUp', {
        baseRequestId,
        instruction,
      })
      setFollowUpText('')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '追问失败' : 'Follow-up failed'))
    }
  }

  async function handleCopy(): Promise<void> {
    if (!openPayload) return
    try {
      await window.glossae.invoke('result:copy', { requestId: openPayload.requestId })
      showToast(isZh ? '已复制结果' : 'Copied')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message)
    }
  }

  async function handleLocateEvidence(): Promise<void> {
    if (!openPayload) return
    try {
      await window.glossae.invoke('result:revealSource', {
        requestId: openPayload.requestId,
        mode: 'copyEvidence',
      })
      try {
        await window.glossae.invoke('result:revealSource', {
          requestId: openPayload.requestId,
          mode: 'activate',
        })
        showToast(isZh ? '证据已复制并激活来源窗口' : 'Evidence copied & source activated')
      } catch {
        showToast(isZh ? '证据已复制，来源窗口已关闭' : 'Evidence copied, source window closed')
      }
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message)
    }
  }

  async function handleBackToOriginal(): Promise<void> {
    if (!openPayload) return
    try {
      await window.glossae.invoke('result:revealSource', {
        requestId: openPayload.requestId,
        mode: 'openOriginal',
      })
    } catch {
      showToast(isZh ? '来源窗口已关闭或不可用' : 'Source window unavailable')
    }
  }

  return (
    <div className={styles.frame}>
      <div className={styles.panel} role="dialog" aria-label="Glossae Result">
        <header className={styles.header}>
          <div className={styles.headerLeft}>
            <span className={styles.actionPill}>{labels.action}</span>
            <span className={styles.title}>{displayTitle}</span>
          </div>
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
        </header>

        <div className={styles.body} aria-live="polite">
          {reasoningBuffer && (
            <details className={styles.reasoningBox}>
              <summary>{isZh ? '模型推理过程' : 'Model Reasoning'}</summary>
              <div className={styles.reasoningContent}>{reasoningBuffer}</div>
            </details>
          )}

          {error && (
            <div className={styles.errorBox} role="alert">
              <strong>{error.code}</strong>: {error.message}
            </div>
          )}

          {!error && (
            <div>
              <div className={styles.sectionLabel}>{labels.primary}</div>
              <div className={styles.coreText}>
                {answer
                  ? answer.coreMeaning || (isZh ? '（已中断，暂无内容）' : '(Interrupted, empty)')
                  : streamingCoreMeaning !== null
                    ? streamingCoreMeaning
                    : isZh
                      ? '生成中…'
                      : 'Generating…'}
              </div>
            </div>
          )}

          {answer && answer.keyPoints.length > 0 && (
            <div>
              <div className={styles.sectionLabel}>{labels.keyPoints}</div>
              <ul className={styles.keyPoints}>
                {answer.keyPoints.map((point, index) => (
                  <li key={`${index}-${point.slice(0, 12)}`}>{point}</li>
                ))}
              </ul>
            </div>
          )}

          {answer && answer.evidenceSpan && (
            <div className={styles.evidenceBox}>
              <div className={styles.evidenceHeader}>
                <span className={styles.sectionLabel}>{isZh ? '证据片段' : 'Evidence'}</span>
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => void handleLocateEvidence()}
                >
                  {isZh ? '定位原文' : 'Locate Source'}
                </button>
              </div>
              <p className={styles.evidenceQuote}>{answer.evidenceSpan}</p>
            </div>
          )}

          {answer && (
            <div className={styles.metaRow}>
              <span className={styles.badge}>
                {isZh ? '置信度' : 'Confidence'}: {answer.confidence}
              </span>
              {answer.domain && (
                <span className={styles.badge}>
                  {isZh ? '领域' : 'Domain'}: {answer.domain}
                </span>
              )}
              {openPayload.view.sourceApp && (
                <span className={styles.badge}>{openPayload.view.sourceApp}</span>
              )}
              {answer.interrupted && (
                <span className={`${styles.badge} ${styles.badgeWarn}`}>
                  {isZh ? '已中断' : 'Interrupted'}
                </span>
              )}
              {answer.evidenceUnverified && (
                <span className={`${styles.badge} ${styles.badgeWarn}`}>
                  {isZh ? '证据未匹配' : 'Evidence Unverified'}
                </span>
              )}
              {answer.alternatives.length > 0 && (
                <span className={styles.badge}>
                  {isZh ? '备选' : 'Alt'}: {answer.alternatives.join(' / ')}
                </span>
              )}
              {startedMeta && (
                <span className={styles.badge}>~{startedMeta.estimatedInputTokens} tok</span>
              )}
            </div>
          )}
        </div>

        {followUpOpen && (
          <div className={styles.followUpBar}>
            <input
              ref={followUpInputRef}
              className={styles.followUpInput}
              aria-label={isZh ? '追问输入框' : 'Follow-up input'}
              placeholder={
                isZh ? '输入追问内容（⌘/Ctrl + Enter 发送）' : 'Ask a follow-up (Cmd/Ctrl + Enter)'
              }
              value={followUpText}
              onChange={(e) => setFollowUpText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault()
                  void handleSendFollowUp()
                }
              }}
            />
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={!followUpText.trim() || streaming}
              onClick={() => void handleSendFollowUp()}
            >
              {isZh ? '发送' : 'Send'}
            </button>
          </div>
        )}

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
              <>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={!canFollowUp}
                  onClick={() => setFollowUpOpen(true)}
                >
                  {isZh ? '追问' : 'Follow Up'}
                </button>
                {canRetry && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={() => void handleRetry()}
                  >
                    {isZh ? '重试' : 'Retry'}
                  </button>
                )}
              </>
            )}
          </div>

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.btn}
              disabled={!answer || streaming}
              onClick={() => void handleCopy()}
            >
              {isZh ? '复制' : 'Copy'}
            </button>
            <button
              type="button"
              className={styles.btn}
              disabled={!answer || streaming}
              onClick={() => void handleBackToOriginal()}
            >
              {isZh ? '回到原文' : 'Source'}
            </button>
          </div>
        </footer>
      </div>

      {toast && (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
