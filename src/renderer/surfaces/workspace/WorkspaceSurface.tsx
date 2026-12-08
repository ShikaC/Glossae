import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AppError,
  AppSettingsView,
  ArchivedConversationRecord,
  ArchivedConversationSummary,
  SettingsSection,
  WorkspaceView,
} from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import { applyDocumentTheme, useDocumentTheme } from '@renderer/theme'
import { KnowledgeBrowser } from '@renderer/surfaces/knowledge/KnowledgeBrowser'
import { SettingsSurface } from '@renderer/surfaces/settings/SettingsSurface'
import {
  CONVERSATION_CATEGORIES,
  formatArchiveCategoryLabel,
  formatConversationCategoryLabel,
  resolveConversationCategory,
  type ConversationCategory,
} from '@renderer/utils/formatters'
import { ConversationThreadPane, type WorkspaceStreamingState } from './ConversationThreadPane'
import styles from './WorkspaceSurface.module.css'

/**
 * Glossae 主应用窗口（LLM 会话工作台 + 知识库入口 + 统一设置）：
 * - 左侧固定导航栏：顶部“+ 新建会话 / 知识库 / 待审核词条”，中部为实时同步的历史会话留档列表，底部固定“设置”入口
 * - 右侧主区域：展示所选历史会话详情并支持继续追问/联网查证，或切换至知识库 / 完整设置面板
 * - 首次启动未完成引导或未配置模型时默认落到设置视图，确保新用户引导与自动化测试流畅衔接
 */

function formatRelativeTime(iso: string, isZh: boolean): string {
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 60_000) return isZh ? '刚刚' : 'now'
  const mins = Math.floor(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  return `${days}d`
}

function isSameLocalDay(iso: string): boolean {
  const date = new Date(iso)
  const now = new Date()
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  )
}

export function WorkspaceSurface() {
  const [settings, setSettings] = useState<AppSettingsView | null>(null)
  const [view, setView] = useState<WorkspaceView>('settings')
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('general')
  const [summaries, setSummariesRaw] = useState<ArchivedConversationSummary[]>([])
  const summariesRef = useRef<ArchivedConversationSummary[]>([])
  const setSummaries = useCallback((next: ArchivedConversationSummary[]) => {
    summariesRef.current = next
    setSummariesRaw(next)
  }, [])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [activeConversation, setActiveConversation] = useState<ArchivedConversationRecord | null>(
    null,
  )
  const [filterText, setFilterText] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<'all' | ConversationCategory>('all')
  const [streamingState, setStreamingStateRaw] = useState<WorkspaceStreamingState | null>(null)
  // 同步追踪活跃流式状态：在 updater 外基于 ref 同步计算 next 后再写入 state，避免在 React 19 state updater 内产生副作用
  const streamingStateRef = useRef<WorkspaceStreamingState | null>(null)
  const setStreamingState = useCallback(
    (
      updater:
        | WorkspaceStreamingState
        | null
        | ((prev: WorkspaceStreamingState | null) => WorkspaceStreamingState | null),
    ) => {
      const next = typeof updater === 'function' ? updater(streamingStateRef.current) : updater
      streamingStateRef.current = next
      setStreamingStateRaw(next)
    },
    [],
  )
  const selectedIdRef = useRef<string | null>(null)
  const detailLoadSeqRef = useRef(0)
  const sendingMessageRef = useRef(false)
  const creatingConversationRef = useRef(false)
  const archivingIdsRef = useRef(new Set<string>())
  const recentlyArchivedIdsRef = useRef(new Set<string>())
  const cancelledRequestIdsRef = useRef(new Set<string>())
  const errorSeqRef = useRef(0)
  const hasExplicitNavigationRef = useRef(false)
  const earlyStreamBufferRef = useRef(new Map<string, { text: string; reasoning: string }>())
  const settledStreamRef = useRef(
    new Map<
      string,
      | { kind: 'done'; conversation: ArchivedConversationRecord }
      | { kind: 'error'; error: AppError }
    >(),
  )

  const selectConversationId = useCallback((nextId: string | null) => {
    // 同步更新 ref，避免同一事件循环内立即触发的 loadConversationDetail 读到旧 selectedId 而误丢弃详情
    selectedIdRef.current = nextId
    setSelectedId(nextId)
  }, [])

  const { locale } = useMemo(
    () => getMessages(settings?.language ?? 'system'),
    [settings?.language],
  )
  const isZh = locale === 'zh-CN'

  const loadConversationDetail = useCallback(async (conversationId: string) => {
    const seq = ++detailLoadSeqRef.current
    try {
      const res = await window.glossae.invoke('conversations:get', { conversationId })
      if (seq !== detailLoadSeqRef.current || selectedIdRef.current !== conversationId) return
      setActiveConversation(res.conversation)
    } catch {
      if (seq !== detailLoadSeqRef.current || selectedIdRef.current !== conversationId) return
      setActiveConversation(null)
    }
  }, [])

  useEffect(() => {
    let alive = true

    async function init() {
      try {
        const [viewData, convList] = await Promise.all([
          window.glossae.invoke('settings:get'),
          window.glossae.invoke('conversations:list'),
        ])
        if (!alive) return
        setSettings(viewData)
        applyDocumentTheme(viewData.theme)
        setSummaries(convList)

        if (!hasExplicitNavigationRef.current) {
          const needsSetup = !viewData.onboardingCompleted || !viewData.activeProfileId
          setView(needsSetup ? 'settings' : 'conversations')
          if (!needsSetup && convList.length > 0 && convList[0]) {
            selectConversationId(convList[0].id)
            void loadConversationDetail(convList[0].id)
          }
        }
      } catch {
        // 初始化失败时保持设置页可见以展示错误提示
      }
    }
    void init()

    const unsubNavSettings = window.glossae.on('settings:navigate', ({ section }) => {
      hasExplicitNavigationRef.current = true
      setSettingsSection(section)
      setView('settings')
    })

    const unsubNavWorkspace = window.glossae.on('workspace:navigate', (payload) => {
      hasExplicitNavigationRef.current = true
      setView(payload.view)
      if (payload.section) {
        setSettingsSection(payload.section)
      }
      if (payload.conversationId) {
        selectConversationId(payload.conversationId)
        void loadConversationDetail(payload.conversationId)
      }
    })

    const unsubConversations = window.glossae.on('conversations:changed', (nextSummaries) => {
      setSummaries(nextSummaries)
      // 若任意正在流式的会话已被归档或删除（不再出现在活跃列表），同步清理其流式状态与缓存，杜绝恢复后 isBusy 永久死锁；
      // 豁免未创建会话即报错的占位错误态（conversationId === 'error' 或已有 error），避免被后台列表广播误清
      const activeIds = new Set(nextSummaries.map((item) => item.id))
      // 若曾被归档的会话经“恢复归档”重新回到活跃列表，从最近归档集合中移除
      for (const id of Array.from(recentlyArchivedIdsRef.current)) {
        if (activeIds.has(id)) {
          recentlyArchivedIdsRef.current.delete(id)
        }
      }
      const curStream = streamingStateRef.current
      if (
        curStream &&
        !curStream.error &&
        curStream.conversationId !== 'error' &&
        !activeIds.has(curStream.conversationId)
      ) {
        earlyStreamBufferRef.current.delete(curStream.requestId)
        setStreamingState(null)
      }
      const currentId = selectedIdRef.current
      if (!currentId) return
      if (activeIds.has(currentId)) {
        void loadConversationDetail(currentId)
      } else {
        selectConversationId(null)
        setActiveConversation(null)
      }
    })

    const unsubRuntimeConfig = window.glossae.on('app:runtimeConfigChanged', (cfg) => {
      applyDocumentTheme(cfg.theme)
      setSettings((prev) =>
        prev
          ? {
              ...prev,
              language: cfg.language,
              theme: cfg.theme,
            }
          : prev,
      )
    })

    const unsubWsDelta = window.glossae.on('workspace:aiDelta', (payload) => {
      if (cancelledRequestIdsRef.current.has(payload.requestId)) {
        return
      }
      // 直接基于同步 ref 判断请求是否已绑定，彻底消除 React 19 批处理下重复写入 earlyStreamBufferRef 导致的内存泄漏
      if (streamingStateRef.current?.requestId === payload.requestId) {
        setStreamingState((prev) => {
          if (!prev || prev.requestId !== payload.requestId) return prev
          if (payload.type === 'text') {
            return { ...prev, rawTextBuffer: prev.rawTextBuffer + payload.text }
          }
          return { ...prev, reasoningBuffer: prev.reasoningBuffer + payload.text }
        })
        return
      }
      if (earlyStreamBufferRef.current.size > 16) {
        const oldestKey = earlyStreamBufferRef.current.keys().next().value
        if (oldestKey) earlyStreamBufferRef.current.delete(oldestKey)
      }
      const buf = earlyStreamBufferRef.current.get(payload.requestId) ?? {
        text: '',
        reasoning: '',
      }
      if (payload.type === 'text') buf.text += payload.text
      else buf.reasoning += payload.text
      earlyStreamBufferRef.current.set(payload.requestId, buf)
    })

    const unsubWsDone = window.glossae.on('workspace:aiDone', (payload) => {
      earlyStreamBufferRef.current.delete(payload.requestId)
      if (cancelledRequestIdsRef.current.has(payload.requestId)) {
        cancelledRequestIdsRef.current.delete(payload.requestId)
        return
      }
      settledStreamRef.current.set(payload.requestId, {
        kind: 'done',
        conversation: payload.conversation,
      })
      if (settledStreamRef.current.size > 32) {
        const oldestKey = settledStreamRef.current.keys().next().value
        if (oldestKey) settledStreamRef.current.delete(oldestKey)
      }
      if (streamingStateRef.current?.requestId === payload.requestId) {
        streamingStateRef.current = null
      }
      setStreamingState((prev) => (prev?.requestId === payload.requestId ? null : prev))
      if (selectedIdRef.current === payload.conversationId) {
        // 递增详情加载序号，阻断先发后至的 conversations:get 覆盖刚完成的最新会话快照
        detailLoadSeqRef.current += 1
        setActiveConversation(payload.conversation)
      }
    })

    const unsubWsError = window.glossae.on('workspace:aiError', (payload) => {
      earlyStreamBufferRef.current.delete(payload.requestId)
      if (cancelledRequestIdsRef.current.has(payload.requestId)) {
        cancelledRequestIdsRef.current.delete(payload.requestId)
        return
      }
      settledStreamRef.current.set(payload.requestId, {
        kind: 'error',
        error: payload.error,
      })
      if (settledStreamRef.current.size > 32) {
        const oldestKey = settledStreamRef.current.keys().next().value
        if (oldestKey) settledStreamRef.current.delete(oldestKey)
      }
      setStreamingState((prev) =>
        prev && prev.requestId === payload.requestId ? { ...prev, error: payload.error } : prev,
      )
    })

    const unsubIndexStatus = window.glossae.on('knowledge:indexStatus', (status) => {
      setSettings((prev) => (prev ? { ...prev, knowledgeStatus: status } : prev))
    })

    return () => {
      alive = false
      unsubNavSettings()
      unsubNavWorkspace()
      unsubConversations()
      unsubRuntimeConfig()
      unsubWsDelta()
      unsubWsError()
      unsubWsDone()
      unsubIndexStatus()
    }
  }, [loadConversationDetail, selectConversationId, setStreamingState, setSummaries])

  const effectiveTheme = useDocumentTheme(settings?.theme)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  async function handleToggleTheme(): Promise<void> {
    const nextTheme: AppSettingsView['theme'] = effectiveTheme === 'dark' ? 'light' : 'dark'
    applyDocumentTheme(nextTheme)
    setSettings((prev) => (prev ? { ...prev, theme: nextTheme } : prev))
    try {
      const updated = await window.glossae.invoke('settings:update', { theme: nextTheme })
      setSettings(updated)
    } catch {
      // 保存异常时保留本地状态，下一次同步兜底
    }
  }

  const availableCategories = useMemo(() => {
    const present = new Set<ConversationCategory>()
    for (const item of summaries) {
      present.add(resolveConversationCategory(item))
    }
    return CONVERSATION_CATEGORIES.filter((cat) => present.has(cat))
  }, [summaries])

  const filteredSummaries = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    return summaries.filter((item) => {
      const category = resolveConversationCategory(item)
      if (categoryFilter !== 'all' && category !== categoryFilter) {
        return false
      }
      if (!q) return true
      const catZh = formatConversationCategoryLabel(category, true).toLowerCase()
      const catEn = formatConversationCategoryLabel(category, false).toLowerCase()
      return (
        item.title.toLowerCase().includes(q) ||
        (item.sourceApp?.toLowerCase().includes(q) ?? false) ||
        catZh.includes(q) ||
        catEn.includes(q)
      )
    })
  }, [summaries, filterText, categoryFilter])

  const groupedSummaries = useMemo(() => {
    const today: ArchivedConversationSummary[] = []
    const earlier: ArchivedConversationSummary[] = []
    for (const item of filteredSummaries) {
      if (isSameLocalDay(item.updatedAt)) today.push(item)
      else earlier.push(item)
    }
    return { today, earlier }
  }, [filteredSummaries])

  async function handleNewConversation(): Promise<void> {
    if (creatingConversationRef.current) return
    creatingConversationRef.current = true
    hasExplicitNavigationRef.current = true
    try {
      const { conversation } = await window.glossae.invoke('conversations:create', {
        title: isZh ? '新会话' : 'New Conversation',
      })
      detailLoadSeqRef.current += 1
      selectConversationId(conversation.id)
      setActiveConversation(conversation)
      // 仅清理非流式错误占位，保留正在后台流式生成的其他会话单槽锁
      if (streamingStateRef.current?.error) {
        streamingStateRef.current = null
        setStreamingState(null)
      }
      setView('conversations')
    } catch {
      setView('conversations')
    } finally {
      creatingConversationRef.current = false
    }
  }

  function handleSelectConversation(conversationId: string): void {
    hasExplicitNavigationRef.current = true
    // 切换至具体会话时清理空白态错误占位，防止归档回到空白态时旧错误幽灵重现
    if (streamingStateRef.current?.error) {
      streamingStateRef.current = null
      setStreamingState(null)
    }
    selectConversationId(conversationId)
    setView('conversations')
    void loadConversationDetail(conversationId)
  }

  async function handleArchiveConversation(conversationId: string): Promise<void> {
    // 提前捕获当前选中态；同步记录正在归档与最近已归档 ID，彻底阻断空白态首条创建+归档竞态下 sendMessage 返回后写入幽灵流锁死工作台
    const wasSelected = selectedIdRef.current === conversationId
    archivingIdsRef.current.add(conversationId)
    recentlyArchivedIdsRef.current.add(conversationId)
    if (recentlyArchivedIdsRef.current.size > 64) {
      const oldest = recentlyArchivedIdsRef.current.values().next().value
      if (oldest !== undefined) recentlyArchivedIdsRef.current.delete(oldest)
    }
    try {
      await window.glossae.invoke('conversations:archive', { conversationId })
      if (streamingStateRef.current?.conversationId === conversationId) {
        earlyStreamBufferRef.current.delete(streamingStateRef.current.requestId)
        setStreamingState(null)
      }
      if (
        wasSelected &&
        (selectedIdRef.current === conversationId || selectedIdRef.current === null)
      ) {
        const nextCandidate = summariesRef.current.find((s) => s.id !== conversationId) ?? null
        selectConversationId(nextCandidate?.id ?? null)
        if (nextCandidate) {
          void loadConversationDetail(nextCandidate.id)
        } else {
          setActiveConversation(null)
        }
      }
    } catch {
      // 归档失败时撤销最近归档标记，保持当前列表一致
      recentlyArchivedIdsRef.current.delete(conversationId)
    } finally {
      archivingIdsRef.current.delete(conversationId)
    }
  }

  async function handleSendMessage(params: {
    conversationId?: string
    instruction: string
    enableWebSearch: boolean
  }): Promise<boolean> {
    // 主进程工作台流式通道为单槽执行，已有其他会话正在创建或流式输出时阻止并发抢占
    const activeStream = streamingStateRef.current
    if (sendingMessageRef.current || (activeStream && !activeStream.error)) {
      return false
    }
    sendingMessageRef.current = true
    hasExplicitNavigationRef.current = true
    const initialSelectedId = selectedIdRef.current
    let targetId = params.conversationId
    let createdInThisCall = false
    try {
      if (!targetId) {
        const { conversation } = await window.glossae.invoke('conversations:create', {
          title: params.instruction.slice(0, 40),
        })
        targetId = conversation.id
        createdInThisCall = true
        // 仅当用户在创建等待期间未主动切往其他会话时绑定焦点，避免异步抢占当前视角
        if (selectedIdRef.current === initialSelectedId) {
          detailLoadSeqRef.current += 1
          selectConversationId(conversation.id)
          setActiveConversation(conversation)
        }
      }

      const res = await window.glossae.invoke('conversations:sendMessage', {
        conversationId: targetId,
        instruction: params.instruction,
        enableWebSearch: params.enableWebSearch,
      })
      const earlySettled = settledStreamRef.current.get(res.requestId)
      if (earlySettled) {
        settledStreamRef.current.delete(res.requestId)
        earlyStreamBufferRef.current.delete(res.requestId)
        if (earlySettled.kind === 'done') {
          streamingStateRef.current = null
          setStreamingState(null)
          if (selectedIdRef.current === res.conversationId) {
            detailLoadSeqRef.current += 1
            setActiveConversation(earlySettled.conversation)
          }
          return true
        }
        const errState: WorkspaceStreamingState = {
          conversationId: res.conversationId,
          requestId: res.requestId,
          promptText: params.instruction,
          rawTextBuffer: '',
          reasoningBuffer: '',
          error: earlySettled.error,
        }
        streamingStateRef.current = errState
        setStreamingState(errState)
        return true
      }
      // 校验目标会话在 sendMessage 往返期间是否已被归档/移出活跃列表（含本轮新建后立刻归档场景），杜绝写入无终态的幽灵流导致全工作台永久锁死
      const isStillActive =
        !archivingIdsRef.current.has(res.conversationId) &&
        !recentlyArchivedIdsRef.current.has(res.conversationId) &&
        (createdInThisCall || summariesRef.current.some((s) => s.id === res.conversationId))
      if (!isStillActive) {
        earlyStreamBufferRef.current.delete(res.requestId)
        cancelledRequestIdsRef.current.add(res.requestId)
        if (cancelledRequestIdsRef.current.size > 32) {
          const oldest = cancelledRequestIdsRef.current.values().next().value
          if (oldest !== undefined) cancelledRequestIdsRef.current.delete(oldest)
        }
        void window.glossae
          .invoke('conversations:cancelMessage', { requestId: res.requestId })
          .catch(() => undefined)
        return false
      }
      const earlyDelta = earlyStreamBufferRef.current.get(res.requestId)
      earlyStreamBufferRef.current.delete(res.requestId)
      const nextState: WorkspaceStreamingState = {
        conversationId: res.conversationId,
        requestId: res.requestId,
        promptText: params.instruction,
        rawTextBuffer: earlyDelta?.text ?? '',
        reasoningBuffer: earlyDelta?.reasoning ?? '',
        error: null,
      }
      streamingStateRef.current = nextState
      setStreamingState(nextState)
      return true
    } catch (err) {
      const appErr = err as AppError
      const errState: WorkspaceStreamingState = {
        conversationId: targetId ?? 'error',
        requestId: `err-${++errorSeqRef.current}`,
        promptText: params.instruction,
        rawTextBuffer: '',
        reasoningBuffer: '',
        error: appErr,
      }
      streamingStateRef.current = errState
      setStreamingState(errState)
      return false
    } finally {
      sendingMessageRef.current = false
    }
  }

  function handleCancelStreaming(requestId: string): void {
    earlyStreamBufferRef.current.delete(requestId)
    cancelledRequestIdsRef.current.add(requestId)
    if (cancelledRequestIdsRef.current.size > 32) {
      const oldest = cancelledRequestIdsRef.current.values().next().value
      if (oldest) cancelledRequestIdsRef.current.delete(oldest)
    }
    streamingStateRef.current = null
    setStreamingState(null)
    void window.glossae.invoke('conversations:cancelMessage', { requestId }).catch(() => undefined)
  }

  const renderConversationRow = (item: ArchivedConversationSummary) => {
    const isActive = view === 'conversations' && selectedId === item.id
    return (
      <div
        key={item.id}
        role="button"
        tabIndex={0}
        className={`${styles.convRow} ${isActive ? styles.convRowActive : ''}`}
        onClick={() => handleSelectConversation(item.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleSelectConversation(item.id)
          }
        }}
      >
        <div className={styles.convMain}>
          <span className={styles.convTitle}>{item.title}</span>
          <span className={styles.convMeta}>
            <span className={styles.convOriginTag}>{formatArchiveCategoryLabel(item, isZh)}</span>
            {item.sourceApp && <span>{item.sourceApp}</span>}
          </span>
        </div>
        <div className={styles.convTrail}>
          <span className={styles.convTime}>{formatRelativeTime(item.updatedAt, isZh)}</span>
          <button
            type="button"
            className={styles.convArchiveBtn}
            title={isZh ? '归档会话' : 'Archive conversation'}
            aria-label={isZh ? `归档会话 ${item.title}` : `Archive ${item.title}`}
            onClick={(e) => {
              e.stopPropagation()
              void handleArchiveConversation(item.id)
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="2" y="2.5" width="12" height="3" rx="0.8" />
              <path d="M3.2 5.5v7.2a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.5" />
              <path d="M6.5 8.8h3" />
            </svg>
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.workspace}>
      <aside className={styles.sidebar} aria-label={isZh ? '主工作台侧边栏' : 'Workspace Sidebar'}>
        <div className={styles.topActions}>
          <a
            href="#knowledge"
            className={`${styles.primaryNavBtn} ${view === 'knowledge' ? styles.primaryNavBtnActive : ''}`}
            onClick={(e) => {
              e.preventDefault()
              setView('knowledge')
            }}
          >
            <span className={styles.navBtnLeft}>
              <span className={styles.navIcon} aria-hidden="true">
                📚
              </span>
              <span>{isZh ? '知识库' : 'Knowledge Base'}</span>
            </span>
            <span className={styles.countPill}>{settings?.knowledgeStatus.entryCount ?? 0}</span>
          </a>

          <a
            href="#review"
            className={`${styles.primaryNavBtn} ${view === 'review' ? styles.primaryNavBtnActive : ''}`}
            onClick={(e) => {
              e.preventDefault()
              setView('review')
            }}
          >
            <span className={styles.navBtnLeft}>
              <span className={styles.navIcon} aria-hidden="true">
                ✓
              </span>
              <span>{isZh ? '待审核词条' : 'Review Queue'}</span>
            </span>
            <span className={styles.countPill}>{settings?.knowledgeStatus.draftCount ?? 0}</span>
          </a>
        </div>

        <div className={styles.sidebarDivider} />

        <button
          type="button"
          className={`${styles.primaryNavBtn} ${styles.newChatBtn}`}
          onClick={() => void handleNewConversation()}
        >
          <span className={styles.navBtnLeft}>
            <span className={styles.navIcon} aria-hidden="true">
              +
            </span>
            <span>{isZh ? '新建会话' : 'New Conversation'}</span>
          </span>
        </button>

        <div className={styles.listHeader}>
          <span>{isZh ? '历史会话' : 'Conversations'}</span>
          <span>
            {categoryFilter === 'all' && !filterText.trim()
              ? summaries.length
              : `${filteredSummaries.length}/${summaries.length}`}
          </span>
        </div>

        {(availableCategories.length > 1 || categoryFilter !== 'all') && (
          <div
            className={styles.categoryFilterBar}
            role="group"
            aria-label={isZh ? '按类型筛选会话' : 'Filter conversations by category'}
          >
            <button
              type="button"
              aria-pressed={categoryFilter === 'all'}
              className={`${styles.categoryPill} ${categoryFilter === 'all' ? styles.categoryPillActive : ''}`}
              onClick={() => setCategoryFilter('all')}
            >
              {isZh ? '全部' : 'All'}
            </button>
            {availableCategories.map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={categoryFilter === cat}
                className={`${styles.categoryPill} ${categoryFilter === cat ? styles.categoryPillActive : ''}`}
                onClick={() => setCategoryFilter(cat)}
              >
                {formatConversationCategoryLabel(cat, isZh)}
              </button>
            ))}
          </div>
        )}

        {summaries.length > 4 && (
          <input
            type="search"
            className={styles.searchInput}
            aria-label={isZh ? '筛选历史会话' : 'Filter conversations'}
            placeholder={isZh ? '搜索会话标题或来源…' : 'Search conversations…'}
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        )}

        <div
          className={styles.conversationList}
          aria-label={isZh ? '历史会话列表' : 'Conversation History'}
        >
          {filteredSummaries.length === 0 ? (
            <div className={styles.emptyListHint}>
              {isZh
                ? '暂无留档会话。划词、截图提问或点击上方“新建会话”后会自动保存在此。'
                : 'No archived conversations yet. Inquiries and chats will appear here.'}
            </div>
          ) : (
            <>
              {groupedSummaries.today.length > 0 && (
                <>
                  <div className={styles.groupLabel}>{isZh ? '今天' : 'Today'}</div>
                  {groupedSummaries.today.map(renderConversationRow)}
                </>
              )}
              {groupedSummaries.earlier.length > 0 && (
                <>
                  <div className={styles.groupLabel}>{isZh ? '更早' : 'Earlier'}</div>
                  {groupedSummaries.earlier.map(renderConversationRow)}
                </>
              )}
            </>
          )}
        </div>

        <div className={styles.sidebarFooter}>
          <a
            href="#settings"
            className={`${styles.primaryNavBtn} ${view === 'settings' ? styles.primaryNavBtnActive : ''}`}
            onClick={(e) => {
              e.preventDefault()
              setView('settings')
            }}
          >
            <span className={styles.navBtnLeft}>
              <span className={styles.navIcon} aria-hidden="true">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
                </svg>
              </span>
              <span>{isZh ? '设置' : 'Settings'}</span>
            </span>
          </a>
          <span className={styles.iconBtnWrap}>
            <button
              type="button"
              className={styles.themeToggleBtn}
              aria-label={
                effectiveTheme === 'dark'
                  ? isZh
                    ? '切换为浅色模式'
                    : 'Switch to Light Mode'
                  : isZh
                    ? '切换为深色模式'
                    : 'Switch to Dark Mode'
              }
              aria-describedby="workspace-theme-toggle-tip"
              onClick={() => void handleToggleTheme()}
            >
              {effectiveTheme === 'dark' ? (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2" />
                  <path d="M12 20v2" />
                  <path d="m4.93 4.93 1.41 1.41" />
                  <path d="m17.66 17.66 1.41 1.41" />
                  <path d="M2 12h2" />
                  <path d="M20 12h2" />
                  <path d="m6.34 17.66-1.41 1.41" />
                  <path d="m19.07 4.93-1.41 1.41" />
                </svg>
              ) : (
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
                </svg>
              )}
            </button>
            <span
              id="workspace-theme-toggle-tip"
              role="tooltip"
              className={`${styles.iconTooltip} ${styles.iconTooltipRight}`}
            >
              {effectiveTheme === 'dark'
                ? isZh
                  ? '切换浅色'
                  : 'Light Mode'
                : isZh
                  ? '切换深色'
                  : 'Dark Mode'}
            </span>
          </span>
        </div>
      </aside>

      <main className={styles.mainPane}>
        {view === 'conversations' && (
          <ConversationThreadPane
            conversation={activeConversation}
            recentConversations={summaries}
            hasActiveModel={Boolean(settings?.activeProfileId)}
            defaultWebSearchAuto={Boolean(
              settings &&
              settings.search.webSearch.mode !== 'off' &&
              settings.search.webSearch.trigger === 'auto',
            )}
            streamingState={streamingState}
            isZh={isZh}
            onSendMessage={handleSendMessage}
            onCancelStreaming={handleCancelStreaming}
            onArchiveConversation={(id) => void handleArchiveConversation(id)}
            onOpenModelSettings={() => {
              setSettingsSection('model')
              setView('settings')
            }}
          />
        )}

        {(view === 'knowledge' || view === 'review') && (
          <KnowledgeBrowser
            key={view}
            initialTab={view === 'review' ? 'drafts' : 'entries'}
            isZh={isZh}
            onOpenKnowledgeSettings={() => {
              setSettingsSection('knowledge')
              setView('settings')
            }}
          />
        )}

        {view === 'settings' && (
          <SettingsSurface
            requestedSection={settingsSection}
            externalTheme={settings?.theme}
            onSectionChange={setSettingsSection}
            onSettingsChanged={setSettings}
          />
        )}
      </main>
    </div>
  )
}
