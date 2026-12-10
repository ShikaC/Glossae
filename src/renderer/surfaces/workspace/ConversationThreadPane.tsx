import { useEffect, useMemo, useRef, useState } from 'react'
import {
  extractStreamingAnswerPreview,
  formatReadableAnswerText,
  getActionCapabilities,
  isModelActionId,
} from '@contracts/facade'
import type {
  AppError,
  ArchivedConversationRecord,
  ArchivedConversationSummary,
} from '@contracts/types'
import { AutoGrowTextarea } from '@renderer/components/AutoGrowTextarea'
import { DocumentAttachmentCard } from '@renderer/components/DocumentAttachmentCard'
import {
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  PauseIcon,
  SendArrowIcon,
  WebVerifyIcon,
} from '@renderer/components/Icons'
import {
  formatArchiveCategoryLabel,
  formatDurationMs,
  VERIFY_ON_WEB_PROMPT,
} from '@renderer/utils/formatters'
import styles from './WorkspaceSurface.module.css'

export interface WorkspaceStreamingState {
  conversationId: string
  requestId: string
  promptText: string
  rawTextBuffer: string
  reasoningBuffer: string
  error: AppError | null
}

interface ConversationThreadPaneProps {
  conversation: ArchivedConversationRecord | null
  recentConversations?: ArchivedConversationSummary[]
  hasActiveModel: boolean
  defaultWebSearchAuto: boolean
  streamingState: WorkspaceStreamingState | null
  isZh: boolean
  onSendMessage: (params: {
    conversationId?: string
    instruction: string
    enableWebSearch: boolean
  }) => Promise<boolean>
  onCancelStreaming: (requestId: string) => void
  onArchiveConversation: (conversationId: string) => void
  onOpenModelSettings: () => void
}

function clipSuggestionTopic(raw: string, maxChars = 18): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  const chars = Array.from(cleaned)
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : cleaned
}

/**
 * 基于用户近期真实会话历史派生个性化追问建议；无有效历史会话时返回空列表。
 */
function buildPersonalizedSuggestions(
  recentConversations: readonly ArchivedConversationSummary[],
  currentConvId: string | null,
  isZh: boolean,
): Array<{ label: string; prompt: string }> {
  const topics: string[] = []
  const seen = new Set<string>()
  for (const item of recentConversations) {
    if (item.id === currentConvId) continue
    if (item.turnCount <= 0) continue
    const title = item.title.replace(/\s+/g, ' ').trim()
    if (!title || title === '新会话' || title === 'New Conversation') continue
    const key = title.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    topics.push(title)
    if (topics.length >= 3) break
  }

  if (topics.length === 0) return []

  const suggestions: Array<{ label: string; prompt: string }> = []
  const first = topics[0]!
  suggestions.push({
    label: isZh
      ? `深入理解「${clipSuggestionTopic(first)}」`
      : `Deep dive: "${clipSuggestionTopic(first, 24)}"`,
    prompt: isZh
      ? `结合常见应用场景，帮我进一步深入梳理「${first}」的核心原理、关键细节与容易忽略的注意事项。`
      : `Give me a deeper dive into "${first}", covering core principles, practical nuances, and common pitfalls.`,
  })

  if (topics[1]) {
    const second = topics[1]
    suggestions.push({
      label: isZh
        ? `对比延伸「${clipSuggestionTopic(second)}」`
        : `Compare & extend: "${clipSuggestionTopic(second, 20)}"`,
      prompt: isZh
        ? `围绕「${second}」，对比它与相关主流概念或方案的差异，并给出进一步阅读或使用建议。`
        : `Compare "${second}" with closely related concepts or alternatives and suggest practical next steps.`,
    })
  }

  if (topics.length >= 2) {
    const summaryTopics = topics.slice(0, 3).map((item) => `「${item}」`)
    suggestions.push({
      label: isZh ? '串联回顾近期关注主题' : 'Connect my recent topics',
      prompt: isZh
        ? `请帮我串联回顾我最近关注过的主题（${summaryTopics.join('、')}），梳理它们之间的联系并提炼核心知识脉络。`
        : `Synthesize and connect the recent topics I explored (${topics.slice(0, 3).join(', ')}), highlighting key relationships and takeaways.`,
    })
  }

  return suggestions
}

export function ConversationThreadPane({
  conversation,
  recentConversations = [],
  hasActiveModel,
  defaultWebSearchAuto,
  streamingState,
  isZh,
  onSendMessage,
  onCancelStreaming,
  onArchiveConversation,
  onOpenModelSettings,
}: ConversationThreadPaneProps) {
  const [draft, setDraft] = useState('')
  const [attachedLongText, setAttachedLongText] = useState<string | null>(null)
  const [webSearchOverride, setWebSearchOverride] = useState<{
    convId: string | null
    value: boolean
  } | null>(null)
  const [expandedImageConvId, setExpandedImageConvId] = useState<string | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)
  const submittingRef = useRef(false)
  const prevConvIdRef = useRef<string | null>(conversation?.id ?? null)
  const currentConvIdRef = useRef<string | null>(conversation?.id ?? null)
  const draftRef = useRef(draft)
  const attachedLongTextRef = useRef<string | null>(attachedLongText)

  const currentConvId = conversation?.id ?? null
  useEffect(() => {
    currentConvIdRef.current = currentConvId
  }, [currentConvId])
  useEffect(() => {
    draftRef.current = draft
  }, [draft])
  useEffect(() => {
    attachedLongTextRef.current = attachedLongText
  }, [attachedLongText])
  useEffect(() => {
    const prevId = prevConvIdRef.current
    prevConvIdRef.current = currentConvId
    // 在已有会话之间切换时清空输入框与长文卡片草稿，避免跨会话误发（首次空白会话创建不清空）
    if (prevId !== null && prevId !== currentConvId) {
      setDraft('')
      setAttachedLongText(null)
    }
  }, [currentConvId])
  const personalizedSuggestions = useMemo(
    () => buildPersonalizedSuggestions(recentConversations, currentConvId, isZh),
    [recentConversations, currentConvId, isZh],
  )
  const conversationActionCaps =
    conversation?.primaryAction && isModelActionId(conversation.primaryAction)
      ? getActionCapabilities(conversation.primaryAction)
      : null
  const webSearchOn =
    webSearchOverride?.convId === currentConvId
      ? webSearchOverride.value
      : conversationActionCaps && !conversationActionCaps.autoWebSearch
        ? false
        : defaultWebSearchAuto
  const expandedImage = currentConvId !== null && expandedImageConvId === currentConvId

  const activeStreaming = streamingState
    ? conversation
      ? streamingState.conversationId === conversation.id
        ? streamingState
        : null
      : streamingState.conversationId === 'error'
        ? streamingState
        : null
    : null

  const [submitting, setSubmitting] = useState(false)
  const autoScrollRef = useRef(true)

  useEffect(() => {
    autoScrollRef.current = true
  }, [conversation?.id])

  useEffect(() => {
    if (autoScrollRef.current) {
      endRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
    }
  }, [conversation?.turns.length, activeStreaming?.rawTextBuffer, activeStreaming?.reasoningBuffer])

  async function handleSubmit(customInstruction?: string, forceWebSearch?: boolean): Promise<void> {
    if (submittingRef.current) return
    const baseText = (customInstruction ?? draft).trim()
    const combined =
      !customInstruction && attachedLongText
        ? baseText
          ? `${baseText}\n\n${attachedLongText}`
          : attachedLongText
        : baseText
    if (!combined) return
    submittingRef.current = true
    setSubmitting(true)
    autoScrollRef.current = true
    const submittedConvId = currentConvIdRef.current
    const submittedDraft = draftRef.current
    const submittedAttachment = attachedLongTextRef.current
    try {
      const ok = await onSendMessage({
        ...(conversation ? { conversationId: conversation.id } : {}),
        instruction: combined,
        enableWebSearch: forceWebSearch ?? webSearchOn,
      })
      // 仅当草稿与附件均未被用户改写且位于对应会话时清空输入框，防止异步返回误删用户新键入内容
      if (
        ok &&
        !customInstruction &&
        draftRef.current === submittedDraft &&
        attachedLongTextRef.current === submittedAttachment &&
        (currentConvIdRef.current === submittedConvId || submittedConvId === null)
      ) {
        setDraft('')
        setAttachedLongText(null)
      }
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null)

  useEffect(() => {
    if (!copiedTurnId) return
    const timer = window.setTimeout(() => setCopiedTurnId(null), 1500)
    return () => window.clearTimeout(timer)
  }, [copiedTurnId])

  async function handleCopyTurnText(turnId: string, text: string): Promise<void> {
    const normalized = text.trim()
    if (!normalized) return
    try {
      await window.glossae.invoke('clipboard:writeText', { text: normalized })
      setCopiedTurnId(turnId)
    } catch {
      // 忽略剪贴板写入瞬时异常
    }
  }

  async function handleOpenSource(url: string): Promise<void> {
    try {
      await window.glossae.invoke('shell:openExternal', { url })
    } catch {
      // 忽略外部浏览器拉起异常
    }
  }

  const streamPreview = activeStreaming
    ? extractStreamingAnswerPreview(activeStreaming.rawTextBuffer)
    : null
  const isBusy = Boolean(activeStreaming && !activeStreaming.error)
  const otherConversationBusy = Boolean(
    streamingState &&
    !streamingState.error &&
    streamingState.conversationId !== (conversation?.id ?? null),
  )
  const composerDisabled = !hasActiveModel || isBusy || otherConversationBusy || submitting
  const canVerifyOnWeb = Boolean(
    conversation &&
    (!conversationActionCaps || conversationActionCaps.showExplainQuickTools) &&
    conversation.turns.some((t) => Boolean(t.answer)) &&
    !isBusy &&
    !otherConversationBusy &&
    hasActiveModel,
  )

  return (
    <div className={styles.chatShell}>
      <header className={styles.chatHeader}>
        <div className={styles.chatHeaderLeft}>
          <span className={styles.originBadge}>
            {formatArchiveCategoryLabel(
              {
                origin: conversation?.origin ?? 'chat',
                primaryAction: conversation?.primaryAction ?? conversation?.turns[0]?.actionId,
              },
              isZh,
            )}
          </span>
          <h1 className={styles.chatTitle}>
            {conversation?.title || (isZh ? '新会话' : 'New Conversation')}
          </h1>
          {conversation?.sourceApp && (
            <span className={styles.sourceBadge}>{conversation.sourceApp}</span>
          )}
        </div>
        {conversation && (
          <button
            type="button"
            className={styles.btn}
            onClick={() => onArchiveConversation(conversation.id)}
          >
            {isZh ? '归档会话' : 'Archive'}
          </button>
        )}
      </header>

      <div
        className={styles.chatBody}
        onScroll={(e) => {
          const el = e.currentTarget
          autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
        }}
      >
        <div className={styles.chatInner}>
          {(!conversation || conversation.turns.length === 0) && !activeStreaming && (
            <div className={styles.welcomeBox}>
              <h2 className={styles.welcomeTitle}>
                {isZh ? 'Glossae 阅读与知识工作台' : 'Glossae Reading Workspace'}
              </h2>
              <p className={styles.welcomeSub}>
                {isZh
                  ? '每一次划词解释、截图提问、网页抓取或长文总结都会自动留档在左侧会话列表；你也可以直接在这里发起自由提问，或打开历史记录继续深入追问。'
                  : 'Every selection, screenshot, page explanation, and summary is archived in the sidebar. Start a fresh chat here or continue any past session.'}
              </p>
              {!hasActiveModel ? (
                <div>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={onOpenModelSettings}
                  >
                    {isZh ? '前往设置配置模型' : 'Configure Model in Settings'}
                  </button>
                </div>
              ) : personalizedSuggestions.length > 0 ? (
                <div className={styles.suggestionRow}>
                  {personalizedSuggestions.map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      className={styles.suggestionBtn}
                      disabled={composerDisabled}
                      onClick={() => void handleSubmit(item.prompt, false)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          )}

          {conversation?.turns.map((turn, idx) => {
            const turnDocText =
              idx === 0 && conversation.documentText
                ? conversation.documentText
                : turn.promptText.length > 260
                  ? turn.promptText
                  : ''
            const showDocCard = turnDocText.length > 0 && conversation.origin !== 'capture'
            const concisePrompt = showDocCard
              ? idx === 0
                ? conversation.origin === 'link'
                  ? isZh
                    ? '总结链接内容'
                    : 'Summarize Link'
                  : conversation.origin === 'page'
                    ? isZh
                      ? '解释当前页面'
                      : 'Explain Current Page'
                    : turn.actionId === 'summarize'
                      ? isZh
                        ? '总结全文'
                        : 'Summarize Full Text'
                      : isZh
                        ? '处理长文文档'
                        : 'Process Document'
                : isZh
                  ? '发送了长文本内容'
                  : 'Sent long text document'
              : turn.promptText
            return (
              <div key={turn.requestId} className={styles.turnGroup}>
                <div className={styles.userRow}>
                  <div className={styles.userCol}>
                    {showDocCard && (
                      <DocumentAttachmentCard
                        title={idx === 0 ? conversation.title : undefined}
                        text={turnDocText}
                        isZh={isZh}
                      />
                    )}
                    {idx === 0 && conversation.captureImageDataUrl && (
                      <div className={styles.captureCard}>
                        <img
                          src={conversation.captureImageDataUrl}
                          alt={isZh ? '会话留档截图' : 'Archived screenshot'}
                          className={expandedImage ? styles.captureImgExpanded : styles.captureImg}
                          onClick={() =>
                            setExpandedImageConvId((prev) =>
                              prev === currentConvId ? null : currentConvId,
                            )
                          }
                        />
                      </div>
                    )}
                    <div className={styles.userBubble}>{concisePrompt}</div>
                  </div>
                </div>

                <div className={styles.assistantBubble}>
                  {turn.error && (
                    <div className={styles.errorBox} role="alert">
                      <strong>{turn.error.code}</strong>: {turn.error.message}
                    </div>
                  )}

                  {turn.answer &&
                    (() => {
                      const isFirstTurn = turn.requestKind !== 'followUp'
                      const isChatOrigin = conversation.origin === 'chat'
                      const turnCaps = getActionCapabilities(turn.actionId)
                      const isPolishPureText = turn.actionId === 'polish' && isFirstTurn
                      const isTranslateFirst = turn.actionId === 'translate' && isFirstTurn
                      const showKeyPointsSection = !isPolishPureText && !isTranslateFirst
                      const showEvidenceSection =
                        !isChatOrigin &&
                        (isFirstTurn
                          ? turnCaps.showEvidenceCard
                          : Boolean(turn.answer.evidenceSpan))
                      const showTermMetaBadges =
                        !isChatOrigin && isFirstTurn && turnCaps.showTermMetaBadges
                      const showAlternativesBadge =
                        !isChatOrigin &&
                        isFirstTurn &&
                        turnCaps.showAlternativesBadge &&
                        turn.answer.alternatives.length > 0
                      const hasWebSources = Boolean(
                        turn.answer.webSources && turn.answer.webSources.length > 0,
                      )
                      const hasWebSearchFailed = Boolean(
                        turn.answer.degradedReasons?.includes('webSearchFailed'),
                      )
                      const hasAnyMetaBadge =
                        showTermMetaBadges ||
                        showAlternativesBadge ||
                        hasWebSources ||
                        hasWebSearchFailed
                      const primaryLabel =
                        turn.requestKind === 'followUp' || isChatOrigin
                          ? isZh
                            ? '回复'
                            : 'Answer'
                          : turn.actionId === 'polish'
                            ? isZh
                              ? '润色结果'
                              : 'Polished Text'
                            : turn.actionId === 'translate'
                              ? isZh
                                ? '译文'
                                : 'Translation'
                              : turn.actionId === 'summarize'
                                ? isZh
                                  ? '摘要'
                                  : 'Summary'
                                : isZh
                                  ? '核心含义'
                                  : 'Core Meaning'
                      return (
                        <>
                          <div>
                            <div className={styles.sectionLabelRow}>
                              <div className={styles.sectionLabel}>{primaryLabel}</div>
                              {turn.durationMs !== undefined && (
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
                              {isPolishPureText
                                ? turn.answer.coreMeaning
                                : formatReadableAnswerText(turn.answer.coreMeaning)}
                            </div>
                          </div>

                          {showKeyPointsSection && turn.answer.keyPoints.length > 0 && (
                            <div>
                              <div className={styles.sectionLabel}>
                                {isZh ? '要点补充' : 'Key Points'}
                              </div>
                              <ul className={styles.keyPoints}>
                                {turn.answer.keyPoints.map((pt, i) => (
                                  <li key={`${i}-${pt.slice(0, 12)}`}>{pt}</li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {showEvidenceSection && turn.answer.evidenceSpan && (
                            <div className={styles.evidenceBox}>
                              <div className={styles.sectionLabel}>
                                {isZh ? '证据片段' : 'Evidence'}
                              </div>
                              <p className={styles.evidenceQuote}>{turn.answer.evidenceSpan}</p>
                            </div>
                          )}

                          {turn.answer.webSources && turn.answer.webSources.length > 0 && (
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
                                {turn.answer.webSources.map((src, srcIdx) => (
                                  <li key={`${src.url}-${srcIdx}`}>
                                    <button
                                      type="button"
                                      className={styles.webSourceLink}
                                      title={src.url}
                                      onClick={() => void handleOpenSource(src.url)}
                                    >
                                      <span>{src.title}</span>
                                      {src.siteName && (
                                        <span className={styles.webSourceSite}>{src.siteName}</span>
                                      )}
                                    </button>
                                    {src.snippet && (
                                      <div className={styles.webSourceSnippet}>{src.snippet}</div>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}

                          {hasAnyMetaBadge && (
                            <div className={styles.metaRow}>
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
                              {showAlternativesBadge && (
                                <span className={`${styles.badge} ${styles.badgeWrap}`}>
                                  {isZh ? '备选' : 'Alt'}: {turn.answer.alternatives.join(' / ')}
                                </span>
                              )}
                              {hasWebSources && turn.answer.webSources && (
                                <span className={styles.badge}>
                                  {isZh
                                    ? `已联网查证（${turn.answer.webSources.length} 条）`
                                    : `Web Verified (${turn.answer.webSources.length})`}
                                </span>
                              )}
                              {hasWebSearchFailed && (
                                <span className={`${styles.badge} ${styles.badgeWarn}`}>
                                  {isZh ? '联网检索失败' : 'Web Search Failed'}
                                </span>
                              )}
                            </div>
                          )}
                        </>
                      )
                    })()}

                  {idx === 0 && conversation.ocrText && (
                    <details className={styles.ocrBox}>
                      <summary>{isZh ? '查看留档 OCR 文本' : 'View Archived OCR Text'}</summary>
                      <pre className={styles.ocrPre}>{conversation.ocrText}</pre>
                    </details>
                  )}
                </div>
                {turn.answer && turn.answer.coreMeaning.trim() && (
                  <div className={styles.assistantActions}>
                    <span className={styles.iconBtnWrap}>
                      <button
                        type="button"
                        className={`${styles.iconBtn} ${styles.assistantActionBtn}`}
                        aria-label={isZh ? '复制结果' : 'Copy Result'}
                        aria-describedby={`workspace-copy-tip-${turn.requestId}`}
                        onClick={() =>
                          void handleCopyTurnText(turn.requestId, turn.answer!.coreMeaning)
                        }
                      >
                        {copiedTurnId === turn.requestId ? (
                          <CheckIcon size={15} />
                        ) : (
                          <CopyIcon size={15} />
                        )}
                      </button>
                      <span
                        id={`workspace-copy-tip-${turn.requestId}`}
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
            )
          })}

          {activeStreaming && (
            <div className={styles.turnGroup}>
              <div className={styles.userRow}>
                <div className={styles.userCol}>
                  <div className={styles.userBubble}>{activeStreaming.promptText}</div>
                </div>
              </div>
              <div className={styles.assistantBubble}>
                {activeStreaming.error ? (
                  <div className={styles.errorBox} role="alert">
                    <strong>{activeStreaming.error.code}</strong>: {activeStreaming.error.message}
                  </div>
                ) : (
                  <>
                    {activeStreaming.reasoningBuffer && (
                      <details className={styles.ocrBox}>
                        <summary>
                          {isZh
                            ? `模型思考中（${activeStreaming.reasoningBuffer.length} 字）`
                            : `Thinking (${activeStreaming.reasoningBuffer.length} chars)`}
                        </summary>
                        <pre className={styles.ocrPre}>{activeStreaming.reasoningBuffer}</pre>
                      </details>
                    )}
                    <div className={styles.sectionLabel}>{isZh ? '回复' : 'Answer'}</div>
                    <div className={styles.coreText}>
                      {formatReadableAnswerText(streamPreview?.coreMeaning ?? '') ||
                        (isZh ? '正在生成回答…' : 'Generating reply…')}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          <div ref={endRef} />
        </div>
      </div>

      <div className={styles.composerWrap}>
        <div className={styles.composerBox}>
          {attachedLongText && (
            <DocumentAttachmentCard
              text={attachedLongText}
              isZh={isZh}
              onPasteIntoInput={() => {
                setDraft((prev) => (prev ? `${prev}\n${attachedLongText}` : attachedLongText))
                setAttachedLongText(null)
              }}
              onRemove={() => setAttachedLongText(null)}
            />
          )}
          <AutoGrowTextarea
            className={styles.composerInput}
            aria-label={isZh ? '会话输入框' : 'Conversation input'}
            maxHeight={180}
            disabled={composerDisabled}
            placeholder={
              !hasActiveModel
                ? isZh
                  ? '请先点击左侧底部“设置”配置模型档案…'
                  : 'Configure a model in Settings first…'
                : otherConversationBusy
                  ? isZh
                    ? '另一条会话正在生成中，请稍候或先停止生成…'
                    : 'Another conversation is generating, please wait or pause it…'
                  : isZh
                    ? '输入任意问题或继续追问（Enter 发送，Shift+Enter 换行，长文自动转为文档卡片）'
                    : 'Ask anything or paste long text (Enter to send, Shift+Enter for newline)'
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData('text/plain')
              if (pasted && Array.from(pasted).length >= 600 && !attachedLongText) {
                e.preventDefault()
                setAttachedLongText(pasted)
              }
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault()
                void handleSubmit()
              }
            }}
          />
          <div className={styles.composerToolbar}>
            <div className={styles.composerToolsLeft}>
              <span className={styles.iconBtnWrap}>
                <button
                  type="button"
                  className={`${styles.iconBtn} ${webSearchOn ? styles.iconBtnWebActive : ''}`}
                  aria-label={isZh ? '联网' : 'Web'}
                  aria-pressed={webSearchOn}
                  aria-describedby="workspace-web-toggle-tip"
                  disabled={composerDisabled}
                  onClick={() =>
                    setWebSearchOverride({ convId: currentConvId, value: !webSearchOn })
                  }
                >
                  <GlobeIcon size={17} />
                </button>
                <span id="workspace-web-toggle-tip" role="tooltip" className={styles.iconTooltip}>
                  {webSearchOn
                    ? isZh
                      ? '关闭联网'
                      : 'Disable Web'
                    : isZh
                      ? '联网搜索'
                      : 'Web Search'}
                </span>
              </span>
              {canVerifyOnWeb && (
                <span className={styles.iconBtnWrap}>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label={isZh ? '联网查证' : 'Verify on Web'}
                    aria-describedby="workspace-web-verify-tip"
                    onClick={() =>
                      void handleSubmit(
                        isZh ? VERIFY_ON_WEB_PROMPT.zh : VERIFY_ON_WEB_PROMPT.en,
                        true,
                      )
                    }
                  >
                    <WebVerifyIcon />
                  </button>
                  <span id="workspace-web-verify-tip" role="tooltip" className={styles.iconTooltip}>
                    {isZh ? '联网查证' : 'Verify on Web'}
                  </span>
                </span>
              )}
            </div>
            <div className={styles.composerToolsRight}>
              {isBusy && activeStreaming ? (
                <span className={styles.iconBtnWrap}>
                  <button
                    type="button"
                    className={`${styles.iconBtn} ${styles.iconBtnPause}`}
                    aria-label={isZh ? '暂停' : 'Pause'}
                    aria-describedby="workspace-pause-tip"
                    onClick={() => onCancelStreaming(activeStreaming.requestId)}
                  >
                    <PauseIcon />
                  </button>
                  <span
                    id="workspace-pause-tip"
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
                    aria-describedby="workspace-send-tip"
                    disabled={composerDisabled || (!draft.trim() && !attachedLongText)}
                    onClick={() => void handleSubmit()}
                  >
                    <SendArrowIcon />
                  </button>
                  <span
                    id="workspace-send-tip"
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
    </div>
  )
}
