import { useEffect, useRef, useState } from 'react'
import { extractStreamingAnswerPreview } from '@contracts/facade'
import type {
  AppError,
  ArchivedConversationOrigin,
  ArchivedConversationRecord,
} from '@contracts/types'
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
  hasActiveModel: boolean
  defaultWebSearchAuto: boolean
  streamingState: WorkspaceStreamingState | null
  isZh: boolean
  onSendMessage: (params: {
    conversationId?: string
    instruction: string
    enableWebSearch: boolean
  }) => Promise<void>
  onCancelStreaming: (requestId: string) => void
  onDeleteConversation: (conversationId: string) => void
  onOpenModelSettings: () => void
}

function formatOriginLabel(origin: ArchivedConversationOrigin, isZh: boolean): string {
  switch (origin) {
    case 'capture':
      return isZh ? '截图' : 'Capture'
    case 'link':
      return isZh ? '链接' : 'Link'
    case 'page':
      return isZh ? '页面' : 'Page'
    case 'chat':
      return isZh ? '对话' : 'Chat'
    case 'selection':
    default:
      return isZh ? '划词' : 'Selection'
  }
}

export function ConversationThreadPane({
  conversation,
  hasActiveModel,
  defaultWebSearchAuto,
  streamingState,
  isZh,
  onSendMessage,
  onCancelStreaming,
  onDeleteConversation,
  onOpenModelSettings,
}: ConversationThreadPaneProps) {
  const [draft, setDraft] = useState('')
  const [webSearchOverride, setWebSearchOverride] = useState<{
    convId: string | null
    value: boolean
  } | null>(null)
  const [expandedImageConvId, setExpandedImageConvId] = useState<string | null>(null)
  const endRef = useRef<HTMLDivElement | null>(null)

  const currentConvId = conversation?.id ?? null
  const webSearchOn =
    webSearchOverride?.convId === currentConvId ? webSearchOverride.value : defaultWebSearchAuto
  const expandedImage = currentConvId !== null && expandedImageConvId === currentConvId

  const activeStreaming =
    streamingState && conversation && streamingState.conversationId === conversation.id
      ? streamingState
      : null

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
  }, [conversation?.turns.length, activeStreaming?.rawTextBuffer, activeStreaming?.reasoningBuffer])

  async function handleSubmit(customInstruction?: string, forceWebSearch?: boolean): Promise<void> {
    const text = (customInstruction ?? draft).trim()
    if (!text) return
    if (!customInstruction) {
      setDraft('')
    }
    await onSendMessage({
      ...(conversation ? { conversationId: conversation.id } : {}),
      instruction: text,
      enableWebSearch: forceWebSearch ?? webSearchOn,
    })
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
  const canVerifyOnWeb = Boolean(
    conversation && conversation.turns.some((t) => Boolean(t.answer)) && !isBusy && hasActiveModel,
  )

  return (
    <div className={styles.chatShell}>
      <header className={styles.chatHeader}>
        <div className={styles.chatHeaderLeft}>
          <span className={styles.originBadge}>
            {formatOriginLabel(conversation?.origin ?? 'chat', isZh)}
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
            onClick={() => onDeleteConversation(conversation.id)}
          >
            {isZh ? '删除会话' : 'Delete'}
          </button>
        )}
      </header>

      <div className={styles.chatBody}>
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
              ) : (
                <div className={styles.suggestionRow}>
                  <button
                    type="button"
                    className={styles.suggestionBtn}
                    onClick={() =>
                      void handleSubmit(
                        isZh
                          ? '帮我梳理一下什么是分布式系统中的 Raft 共识算法？'
                          : 'Explain the Raft consensus algorithm clearly.',
                        false,
                      )
                    }
                  >
                    {isZh ? '解释 Raft 共识算法' : 'Explain Raft consensus'}
                  </button>
                  <button
                    type="button"
                    className={styles.suggestionBtn}
                    onClick={() =>
                      void handleSubmit(
                        isZh
                          ? '帮我联网查询 Electron 最新稳定版有哪些关键变化？'
                          : 'Search the web for the latest Electron release highlights.',
                        true,
                      )
                    }
                  >
                    {isZh ? '联网查询 Electron 最新动态' : 'Web search latest Electron updates'}
                  </button>
                </div>
              )}
            </div>
          )}

          {conversation?.turns.map((turn, idx) => (
            <div key={turn.requestId} className={styles.turnGroup}>
              <div className={styles.userRow}>
                <div className={styles.userCol}>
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
                  <div className={styles.userBubble}>{turn.promptText}</div>
                </div>
              </div>

              <div className={styles.assistantBubble}>
                {turn.error && (
                  <div className={styles.errorBox} role="alert">
                    <strong>{turn.error.code}</strong>: {turn.error.message}
                  </div>
                )}

                {turn.answer && (
                  <>
                    <div>
                      <div className={styles.sectionLabel}>
                        {turn.requestKind === 'followUp'
                          ? isZh
                            ? '回复'
                            : 'Answer'
                          : isZh
                            ? '核心含义'
                            : 'Core Meaning'}
                      </div>
                      <div className={styles.coreText}>{turn.answer.coreMeaning}</div>
                    </div>

                    {turn.answer.keyPoints.length > 0 && (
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

                    {turn.answer.evidenceSpan && (
                      <div className={styles.evidenceBox}>
                        <div className={styles.sectionLabel}>{isZh ? '证据片段' : 'Evidence'}</div>
                        <p className={styles.evidenceQuote}>{turn.answer.evidenceSpan}</p>
                      </div>
                    )}

                    {turn.answer.webSources && turn.answer.webSources.length > 0 && (
                      <div
                        className={styles.webSourcesBox}
                        aria-label={isZh ? '联网参考来源' : 'Web Reference Sources'}
                      >
                        <div className={styles.sectionLabel}>
                          {isZh ? '参考来源' : 'Reference Sources'}
                        </div>
                        <ul className={styles.webSourcesList}>
                          {turn.answer.webSources.map((src) => (
                            <li key={src.url}>
                              <button
                                type="button"
                                className={styles.webSourceLink}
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
                      </div>
                    )}

                    <div className={styles.metaRow}>
                      <span className={styles.badge}>
                        {isZh ? '置信度' : 'Confidence'}: {turn.answer.confidence}
                      </span>
                      {turn.answer.domain && (
                        <span className={styles.badge}>
                          {isZh ? '领域' : 'Domain'}: {turn.answer.domain}
                        </span>
                      )}
                      {turn.answer.webSources && turn.answer.webSources.length > 0 && (
                        <span className={styles.badge}>
                          {isZh
                            ? `已联网查证（${turn.answer.webSources.length} 条）`
                            : `Web Verified (${turn.answer.webSources.length})`}
                        </span>
                      )}
                      {turn.answer.degradedReasons?.includes('webSearchFailed') && (
                        <span className={`${styles.badge} ${styles.badgeWarn}`}>
                          {isZh ? '联网检索失败' : 'Web Search Failed'}
                        </span>
                      )}
                    </div>
                  </>
                )}

                {idx === 0 && conversation.ocrText && (
                  <details className={styles.ocrBox}>
                    <summary>{isZh ? '查看留档 OCR 文本' : 'View Archived OCR Text'}</summary>
                    <pre className={styles.ocrPre}>{conversation.ocrText}</pre>
                  </details>
                )}
              </div>
            </div>
          ))}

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
                      {streamPreview?.coreMeaning || (isZh ? '正在生成回答…' : 'Generating reply…')}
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
          <textarea
            className={styles.composerInput}
            aria-label={isZh ? '会话输入框' : 'Conversation input'}
            disabled={!hasActiveModel || isBusy}
            placeholder={
              !hasActiveModel
                ? isZh
                  ? '请先点击左侧底部“设置”配置模型档案…'
                  : 'Configure a model in Settings first…'
                : isZh
                  ? '输入任意问题或继续追问（Enter 发送，Shift+Enter 换行）'
                  : 'Ask anything or continue chatting (Enter to send, Shift+Enter for newline)'
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSubmit()
              }
            }}
          />
          <div className={styles.composerToolbar}>
            <div className={styles.composerToolsLeft}>
              <button
                type="button"
                className={`${styles.btn} ${webSearchOn ? styles.btnActive : ''}`}
                aria-pressed={webSearchOn}
                disabled={!hasActiveModel || isBusy}
                onClick={() => setWebSearchOverride({ convId: currentConvId, value: !webSearchOn })}
              >
                {isZh ? (webSearchOn ? '联网：开' : '联网') : webSearchOn ? 'Web: On' : 'Web'}
              </button>
              {canVerifyOnWeb && (
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() =>
                    void handleSubmit(
                      isZh
                        ? '请联网搜索并核验上述内容，补充准确背景与参考来源。'
                        : 'Please search the web to verify and expand on the above with reference sources.',
                      true,
                    )
                  }
                >
                  {isZh ? '联网查证' : 'Verify on Web'}
                </button>
              )}
            </div>
            <div className={styles.composerToolsRight}>
              {isBusy && activeStreaming ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  onClick={() => onCancelStreaming(activeStreaming.requestId)}
                >
                  {isZh ? '停止' : 'Stop'}
                </button>
              ) : (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={!hasActiveModel || !draft.trim()}
                  onClick={() => void handleSubmit()}
                >
                  {isZh ? '发送' : 'Send'}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
