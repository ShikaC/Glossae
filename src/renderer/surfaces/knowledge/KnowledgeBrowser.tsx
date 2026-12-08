import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  formatReadableAnswerText,
  normalizeDomain,
  normalizeSite,
  parseSiteTags,
  validateDraftReview,
} from '@contracts/facade'
import type {
  AppError,
  DraftEntryView,
  GlossaryEntry,
  KnowledgeStatus,
  ReviewFieldError,
  SinkReport,
} from '@contracts/types'
import { AutoGrowTextarea } from '@renderer/components/AutoGrowTextarea'
import { ConfirmDialog } from '@renderer/components/ConfirmDialog'
import { DomainTagInput, parseDomainTags } from '@renderer/components/DomainTagInput'
import { DropdownSelect } from '@renderer/components/DropdownSelect'
import { useToast } from '@renderer/hooks/useToast'
import { formatDraftStatusLabel } from '@renderer/utils/formatters'
import styles from './KnowledgeBrowser.module.css'

/**
 * 可复用知识库与待审核队列浏览器（M4 · 同时承载独立术语库窗口与主工作台内嵌视图）：
 * - 已收录视图：FTS5/JSONL 全文检索、领域筛选、词条详情（证据/出现记录/修订历史）、“编辑后重新审核”与索引重建
 * - 待审核视图：按 draft / approved / partial / failed 加载活跃草稿、多选批量确认/批量丢弃、单条审核编辑与失败重试/停止重试
 * - 历史视图：展示 written / rejected 终态草稿并支持 draft:purge 批量清理
 */

export type KnowledgeBrowserTab = 'entries' | 'drafts' | 'history'

type EntrySortMode = 'updated_desc' | 'occurrences_desc' | 'term_asc'

export interface KnowledgeBrowserProps {
  initVersion?: number
  initialTab?: KnowledgeBrowserTab
  initialQuery?: string
  initialDomain?: string
  isZh: boolean
  onOpenKnowledgeSettings?: () => void
}

function buildHighlightRegex(rawQuery: string): RegExp | null {
  const trimmed = rawQuery.trim()
  if (!trimmed) return null
  const tokens = trimmed
    .split(/\s+/)
    .map((token) => token.replace(/^[#@]+/, '').trim())
    .filter(Boolean)
  const unique = Array.from(new Set(tokens)).sort((a, b) => b.length - a.length)
  if (unique.length === 0) return null
  const escaped = unique.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`(${escaped.join('|')})`, 'gi')
}

/**
 * 将文本中命中当前检索词的片段包裹为 <mark> 高亮节点，保留原始大小写且避免 HTML 拼接。
 */
function renderHighlightedText(text: string, regex: RegExp | null): ReactNode {
  if (!regex || !text) return text
  const parts = text.split(regex)
  if (parts.length <= 1) return text
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className={styles.searchHighlight}>
        {part}
      </mark>
    ) : (
      part
    ),
  )
}

const statusBadgeText = formatDraftStatusLabel

export function KnowledgeBrowser({
  initVersion = 0,
  initialTab = 'entries',
  initialQuery = '',
  initialDomain = '',
  isZh,
  onOpenKnowledgeSettings,
}: KnowledgeBrowserProps) {
  const [tab, setTab] = useState<KnowledgeBrowserTab>(initialTab)
  const [query, setQuery] = useState(initialQuery)
  const [domainFilter, setDomainFilter] = useState(initialDomain)
  const [sortBy, setSortBy] = useState<EntrySortMode>('updated_desc')
  const [entries, setEntries] = useState<GlossaryEntry[]>([])
  const [entriesError, setEntriesError] = useState<string | null>(null)
  const queryRef = useRef(query)
  const domainFilterRef = useRef(domainFilter)
  useEffect(() => {
    queryRef.current = query
  }, [query])
  useEffect(() => {
    domainFilterRef.current = domainFilter
  }, [domainFilter])
  const [allKnownDomains, setAllKnownDomains] = useState<string[]>([])
  const [allKnownSites, setAllKnownSites] = useState<string[]>([])
  const [tagUsageCounts, setTagUsageCounts] = useState<Record<string, number>>({})
  const [moreTagsOpen, setMoreTagsOpen] = useState(false)
  const [moreTagsQuery, setMoreTagsQuery] = useState('')
  const [morePopoverAlign, setMorePopoverAlign] = useState<'left' | 'right'>('right')
  const [visibleTagTokens, setVisibleTagTokens] = useState<string[] | null>(null)
  const tagBarRef = useRef<HTMLDivElement | null>(null)
  const moreTagsRef = useRef<HTMLDivElement | null>(null)
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  const [activeDrafts, setActiveDrafts] = useState<DraftEntryView[]>([])
  const [historyDrafts, setHistoryDrafts] = useState<DraftEntryView[]>([])
  const [sinkReportsByDraftId, setSinkReportsByDraftId] = useState<Record<string, SinkReport>>({})
  const [selectedDraftIds, setSelectedDraftIds] = useState<string[]>([])
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<string[]>([])
  const selectedDraftIdsRef = useRef<string[]>([])
  const selectedHistoryIdsRef = useRef<string[]>([])
  useEffect(() => {
    selectedDraftIdsRef.current = selectedDraftIds
  }, [selectedDraftIds])
  useEffect(() => {
    selectedHistoryIdsRef.current = selectedHistoryIds
  }, [selectedHistoryIds])
  const [indexStatus, setIndexStatus] = useState<KnowledgeStatus | null>(null)
  const [batchMessage, setBatchMessage] = useState<string | null>(null)
  const [batchInvalids, setBatchInvalids] = useState<ReviewFieldError[]>([])
  const [busy, setBusy] = useState(false)
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string
    description: string
    confirmLabel: string
    onConfirm: () => Promise<void>
  } | null>(null)
  const { toast, showToast } = useToast(3200)
  const [manualModalOpen, setManualModalOpen] = useState(false)
  const [manualTerm, setManualTerm] = useState('')
  const [manualDomain, setManualDomain] = useState('')
  const [manualSite, setManualSite] = useState('')
  const [manualMeaning, setManualMeaning] = useState('')
  const [manualKeyPoints, setManualKeyPoints] = useState('')
  const [manualEvidence, setManualEvidence] = useState('')
  const [manualError, setManualError] = useState<string | null>(null)
  const manualDraftIdRef = useRef<string | null>(null)
  const entriesSeqRef = useRef(0)
  const draftsSeqRef = useRef(0)

  const syncTagPools = useCallback((list: readonly GlossaryEntry[]) => {
    const domainTags = new Set<string>()
    const siteTags = new Set<string>()
    const counts: Record<string, number> = {}
    for (const item of list) {
      for (const tag of parseDomainTags(item.domain)) {
        domainTags.add(tag)
        const token = `domain:${tag}`
        counts[token] = (counts[token] ?? 0) + 1
      }
      for (const tag of parseSiteTags(item.site)) {
        siteTags.add(tag)
        const token = `site:${tag}`
        counts[token] = (counts[token] ?? 0) + 1
      }
    }
    setAllKnownDomains(Array.from(domainTags).sort())
    setAllKnownSites(Array.from(siteTags).sort())
    setTagUsageCounts(counts)
  }, [])

  const tagPoolsSeqRef = useRef(0)
  const actionBusyRef = useRef(false)

  // 响应外部 knowledge:init 而不强制卸载重建组件，保留弹窗草稿与并发互斥锁；同步清理独立窗口二次打开的瞬态浮层、旧勾选与旧报错
  const prevInitVersionRef = useRef(initVersion)
  useEffect(() => {
    if (initVersion === prevInitVersionRef.current) return
    prevInitVersionRef.current = initVersion
    setTab(initialTab)
    setQuery(initialQuery)
    setDomainFilter(initialDomain)
    setMoreTagsOpen(false)
    setMoreTagsQuery('')
    setBatchMessage(null)
    setBatchInvalids([])
    setSelectedDraftIds([])
    setSelectedHistoryIds([])
    setEntriesError(null)
    if (!actionBusyRef.current) {
      setPendingConfirm(null)
    }
  }, [initVersion, initialDomain, initialQuery, initialTab])

  const loadTagPools = useCallback(async () => {
    const seq = ++tagPoolsSeqRef.current
    try {
      const all = await window.glossae.invoke('knowledge:list', { limit: 200, offset: 0 })
      if (tagPoolsSeqRef.current !== seq) return
      syncTagPools(all)
    } catch {
      // ignore tag pool refresh errors
    }
  }, [syncTagPools])

  const loadEntries = useCallback(
    async (q: string, dom: string) => {
      const seq = ++entriesSeqRef.current
      try {
        const list = await window.glossae.invoke('knowledge:list', {
          ...(q.trim() ? { query: q.trim() } : {}),
          ...(dom.trim() ? { domain: dom.trim() } : {}),
          limit: 200,
          offset: 0,
        })
        if (entriesSeqRef.current !== seq) return
        setEntriesError(null)
        setEntries(list)
        if (!q.trim() && !dom.trim()) {
          tagPoolsSeqRef.current += 1
          syncTagPools(list)
        }
        setSelectedEntryId((prev) =>
          prev && list.some((e) => e.id === prev) ? prev : (list[0]?.id ?? null),
        )
      } catch (err) {
        if (entriesSeqRef.current === seq) {
          const appErr = err as AppError
          setEntriesError(
            appErr?.message || (isZh ? '加载词条列表失败，请重试' : 'Failed to load glossary'),
          )
        }
      }
    },
    [isZh, syncTagPools],
  )

  const loadDrafts = useCallback(async () => {
    const seq = ++draftsSeqRef.current
    try {
      const [drafts, approved, partial, failed, written, rejected] = await Promise.all([
        window.glossae.invoke('draft:list', { status: 'draft' }),
        window.glossae.invoke('draft:list', { status: 'approved' }),
        window.glossae.invoke('draft:list', { status: 'partial' }),
        window.glossae.invoke('draft:list', { status: 'failed' }),
        window.glossae.invoke('draft:list', { status: 'written' }),
        window.glossae.invoke('draft:list', { status: 'rejected' }),
      ])
      if (draftsSeqRef.current !== seq) return
      const active = [...partial, ...failed, ...approved, ...drafts].sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      )
      const hist = [...written, ...rejected].sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      )
      setActiveDrafts(active)
      setHistoryDrafts(hist)
      setSelectedDraftIds((prev) => prev.filter((id) => active.some((d) => d.id === id)))
      setSelectedHistoryIds((prev) => prev.filter((id) => hist.some((d) => d.id === id)))

      // 针对未完成目标拉取最新 SinkReport 供内联重试/停止重试使用
      const needSink = [...partial, ...failed, ...approved]
      if (needSink.length > 0) {
        const fetched = await Promise.all(
          needSink.map(async (d) => {
            const r = await window.glossae
              .invoke('knowledge:getSinkStatus', { draftId: d.id })
              .catch(() => null)
            return r ? ([d.id, r] as const) : null
          }),
        )
        if (draftsSeqRef.current !== seq) return
        const nextMap: Record<string, SinkReport> = {}
        for (const pair of fetched) {
          if (pair) nextMap[pair[0]] = pair[1]
        }
        setSinkReportsByDraftId(nextMap)
      } else {
        setSinkReportsByDraftId({})
      }
    } catch {
      // ignore load error
    }
  }, [])

  const refreshAll = useCallback(async () => {
    const q = queryRef.current
    const dom = domainFilterRef.current
    await Promise.all([
      loadEntries(q, dom),
      loadDrafts(),
      q.trim() || dom.trim() ? loadTagPools() : Promise.resolve(),
    ])
  }, [loadDrafts, loadEntries, loadTagPools])

  useEffect(() => {
    const delay = query.trim() ? 150 : 0
    const timer = window.setTimeout(() => {
      void loadEntries(query, domainFilter)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [domainFilter, initVersion, loadEntries, query])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadDrafts()
      if (initialQuery.trim() || initialDomain.trim()) {
        void loadTagPools()
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [initVersion, initialDomain, initialQuery, loadDrafts, loadTagPools])

  function cleanupOrphanManualDraft(): void {
    const orphanId = manualDraftIdRef.current
    manualDraftIdRef.current = null
    if (!orphanId) return
    void window.glossae
      .invoke('knowledge:reject', { draftIds: [orphanId] })
      .then((res) => {
        if (res.rejected > 0) {
          return window.glossae.invoke('draft:purge', { draftIds: [orphanId] })
        }
        return undefined
      })
      .catch(() => undefined)
  }

  useEffect(() => {
    if (!manualModalOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        cleanupOrphanManualDraft()
        setManualModalOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, manualModalOpen])

  useEffect(() => {
    const unsubSink = window.glossae.on('knowledge:sinkStatus', (report) => {
      setSinkReportsByDraftId((prev) => ({ ...prev, [report.draftId]: report }))
      void refreshAll()
    })
    const unsubIndex = window.glossae.on('knowledge:indexStatus', (status) => {
      setIndexStatus(status)
      void refreshAll()
    })
    const unsubDraft = window.glossae.on('draft:create', () => {
      void loadDrafts()
    })
    return () => {
      unsubSink()
      unsubIndex()
      unsubDraft()
    }
  }, [loadDrafts, refreshAll])

  const availableDomains = useMemo(() => {
    const set = new Set<string>(allKnownDomains)
    for (const item of entries) {
      for (const tag of parseDomainTags(item.domain)) {
        set.add(tag)
      }
    }
    return Array.from(set).sort()
  }, [allKnownDomains, entries])

  const availableSites = useMemo(() => {
    const set = new Set<string>(allKnownSites)
    for (const item of entries) {
      for (const tag of parseSiteTags(item.site)) {
        set.add(tag)
      }
    }
    return Array.from(set).sort()
  }, [allKnownSites, entries])

  useEffect(() => {
    if (!moreTagsOpen) return
    const handleMouseDown = (e: MouseEvent) => {
      if (moreTagsRef.current && !moreTagsRef.current.contains(e.target as Node)) {
        setMoreTagsOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMoreTagsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [moreTagsOpen])

  const rankedTags = useMemo(() => {
    const list: Array<{ token: string; label: string; count: number }> = []
    for (const tag of availableDomains) {
      const token = `domain:${tag}`
      list.push({ token, label: `#${tag}`, count: tagUsageCounts[token] ?? 0 })
    }
    for (const tag of availableSites) {
      const token = `site:${tag}`
      list.push({ token, label: `@${tag}`, count: tagUsageCounts[token] ?? 0 })
    }
    list.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, isZh ? 'zh-CN' : 'en'))
    return list
  }, [availableDomains, availableSites, isZh, tagUsageCounts])

  const recomputeSingleRowTags = useCallback(() => {
    const bar = tagBarRef.current
    if (!bar || rankedTags.length === 0) return

    const barStyle = window.getComputedStyle(bar)
    const padLeft = parseFloat(barStyle.paddingLeft) || 0
    const padRight = parseFloat(barStyle.paddingRight) || 0
    const gap = parseFloat(barStyle.columnGap || barStyle.gap) || 6
    const availableWidth = Math.floor(bar.clientWidth - padLeft - padRight)
    if (availableWidth <= 0) return

    // 使用瞬时离屏探针在同一渲染帧内精确测量实际像素宽度并立即销毁，避免在 DOM 留下重复隐藏文本节点
    const probe = document.createElement('div')
    probe.className = styles.tagMeasureGhost!
    probe.setAttribute('aria-hidden', 'true')

    const makeChip = (label: string, count?: number, active?: boolean): HTMLSpanElement => {
      const chip = document.createElement('span')
      chip.className = `${styles.tagChip!} ${active ? styles.tagChipActive! : ''}`.trim()
      const textSpan = document.createElement('span')
      textSpan.textContent = label
      chip.appendChild(textSpan)
      if (count && count > 0) {
        const countSpan = document.createElement('span')
        countSpan.className = styles.tagChipCount!
        countSpan.textContent = String(count)
        chip.appendChild(countSpan)
      }
      return chip
    }

    const allChip = makeChip(isZh ? '全部' : 'All', undefined, domainFilter === '')
    probe.appendChild(allChip)
    const tagChips = rankedTags.map((tag) => {
      const chip = makeChip(tag.label, tag.count, domainFilter === tag.token)
      probe.appendChild(chip)
      return chip
    })
    const moreChip = makeChip(
      isZh ? `+ 更多 (${rankedTags.length})` : `+ More (${rankedTags.length})`,
    )
    probe.appendChild(moreChip)

    bar.appendChild(probe)
    let allW: number
    let moreW: number
    let widths: number[]
    try {
      allW = Math.ceil(allChip.getBoundingClientRect().width)
      // 预留 2px 容差防止亚像素舍入导致“+ 更多”被挤出单行
      moreW = Math.ceil(moreChip.getBoundingClientRect().width) + 2
      widths = tagChips.map((el) => Math.ceil(el.getBoundingClientRect().width))
    } finally {
      probe.remove()
    }

    // 优先判断整行是否能直接放下全部标签（无需显示“+ 更多”）
    let totalAll = allW
    for (const w of widths) {
      totalAll += gap + w
    }
    let nextTokens: string[]
    if (totalAll <= availableWidth) {
      nextTokens = rankedTags.map((tag) => tag.token)
      setMoreTagsOpen(false)
    } else {
      // 存在溢出时为行尾的“+ 更多 (N)”按钮预留固定位置，逐个填充可完整展示的标签
      let used = allW + gap + moreW
      const chosenIndices: number[] = []
      for (let i = 0; i < widths.length; i++) {
        const w = widths[i] ?? 0
        if (used + gap + w <= availableWidth) {
          used += gap + w
          chosenIndices.push(i)
        } else {
          break
        }
      }
      // 若当前选中的标签位于折叠池中，则在严格不超单行宽度的前提下置换到行内显示
      if (domainFilter) {
        const activeIdx = rankedTags.findIndex((tag) => tag.token === domainFilter)
        if (activeIdx >= 0 && !chosenIndices.includes(activeIdx)) {
          const activeW = widths[activeIdx] ?? 0
          while (chosenIndices.length > 0 && used + gap + activeW > availableWidth) {
            const removed = chosenIndices.pop()!
            used -= gap + (widths[removed] ?? 0)
          }
          if (used + gap + activeW <= availableWidth) {
            chosenIndices.push(activeIdx)
          }
        }
      }
      nextTokens = chosenIndices.map((idx) => rankedTags[idx]!.token)
    }

    setVisibleTagTokens((prev) => {
      if (
        prev &&
        prev.length === nextTokens.length &&
        prev.every((token, index) => token === nextTokens[index])
      ) {
        return prev
      }
      return nextTokens
    })
  }, [domainFilter, isZh, rankedTags])

  useEffect(() => {
    if (tab !== 'entries' || rankedTags.length === 0) return
    const bar = tagBarRef.current
    if (!bar) return

    let rafId = window.requestAnimationFrame(() => {
      recomputeSingleRowTags()
    })

    const schedule = () => {
      window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(() => {
        recomputeSingleRowTags()
      })
    }

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    observer?.observe(bar)
    window.addEventListener('resize', schedule)

    return () => {
      window.cancelAnimationFrame(rafId)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [tab, rankedTags, recomputeSingleRowTags])

  const { inlineTags, overflowTags } = useMemo(() => {
    if (rankedTags.length === 0) {
      return { inlineTags: [] as typeof rankedTags, overflowTags: [] as typeof rankedTags }
    }
    if (!visibleTagTokens) {
      return { inlineTags: rankedTags, overflowTags: [] as typeof rankedTags }
    }
    const visibleSet = new Set(visibleTagTokens)
    const byToken = new Map(rankedTags.map((tag) => [tag.token, tag]))
    const visible: typeof rankedTags = []
    for (const token of visibleTagTokens) {
      const tag = byToken.get(token)
      if (tag) visible.push(tag)
    }
    const rest = rankedTags.filter((tag) => !visibleSet.has(tag.token))
    return { inlineTags: visible, overflowTags: rest }
  }, [rankedTags, visibleTagTokens])

  const filteredOverflowTags = useMemo(() => {
    const q = moreTagsQuery.trim().toLowerCase()
    if (!q) return overflowTags
    return overflowTags.filter((item) => item.label.toLowerCase().includes(q))
  }, [moreTagsQuery, overflowTags])

  const hasActiveOverflowTag = useMemo(
    () => Boolean(domainFilter && overflowTags.some((tag) => tag.token === domainFilter)),
    [domainFilter, overflowTags],
  )

  const displayedEntries = useMemo(() => {
    const copy = [...entries]
    copy.sort((a, b) => {
      if (sortBy === 'occurrences_desc') {
        return (
          b.occurrences.length - a.occurrences.length ||
          Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
        )
      }
      if (sortBy === 'term_asc') {
        return a.term.localeCompare(b.term, isZh ? 'zh-CN' : 'en')
      }
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    })
    return copy
  }, [entries, isZh, sortBy])

  const selectedEntry = useMemo(
    () => displayedEntries.find((item) => item.id === selectedEntryId) ?? null,
    [displayedEntries, selectedEntryId],
  )

  const highlightRegex = useMemo(() => buildHighlightRegex(query), [query])

  function openManualModal(): void {
    manualDraftIdRef.current = null
    setManualTerm('')
    if (domainFilter.startsWith('domain:')) {
      setManualDomain(domainFilter.slice('domain:'.length))
      setManualSite('')
    } else if (domainFilter.startsWith('site:')) {
      setManualDomain('')
      setManualSite(domainFilter.slice('site:'.length))
    } else {
      setManualDomain(availableDomains.includes(domainFilter) ? domainFilter : '')
      setManualSite(availableSites.includes(domainFilter) ? domainFilter : '')
    }
    setManualMeaning('')
    setManualKeyPoints('')
    setManualEvidence('')
    setManualError(null)
    setManualModalOpen(true)
  }

  function closeManualModal(): void {
    if (busy) return
    cleanupOrphanManualDraft()
    setManualModalOpen(false)
  }

  async function handleOpenDraftReview(draftId: string): Promise<void> {
    try {
      await window.glossae.invoke('draft:open', { draftId })
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr?.message || (isZh ? '打开审核窗口失败' : 'Failed to open review window'))
      void loadDrafts()
    }
  }

  async function handleSubmitManualEntry(approveImmediately: boolean): Promise<void> {
    if (actionBusyRef.current) return
    const trimmedTerm = manualTerm.trim()
    const trimmedMeaning = manualMeaning.trim()
    const keyPoints = manualKeyPoints
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const normalizedDomain = normalizeDomain(manualDomain)
    const normalizedSite = normalizeSite(manualSite)
    const trimmedEvidence = manualEvidence.trim()

    // 复用 ADR 0002 单一校验表，在发往主进程前完整校验字段长度与要点数量上限（绝不静默截断 >12 条要点）
    const localValidationErr = validateDraftReview({
      draftId: '__manual__',
      review: {
        term: trimmedTerm,
        domain: normalizedDomain,
        ...(normalizedSite ? { site: normalizedSite } : {}),
        coreMeaning: trimmedMeaning,
        keyPoints,
        evidenceQuote: trimmedEvidence,
      },
      mergeMode: 'create',
      duplicateOf: null,
      duplicateEntryDomain: null,
    })
    if (localValidationErr) {
      setManualError(localValidationErr.message)
      return
    }

    actionBusyRef.current = true
    setBusy(true)
    setManualError(null)
    try {
      const prevDraftId = manualDraftIdRef.current
      if (prevDraftId) {
        const rejectRes = await window.glossae.invoke('knowledge:reject', {
          draftIds: [prevDraftId],
        })
        if (rejectRes.rejected > 0) {
          await window.glossae
            .invoke('draft:purge', { draftIds: [prevDraftId] })
            .catch(() => undefined)
        }
        manualDraftIdRef.current = null
      }
      const created = await window.glossae.invoke('draft:createManual', {
        term: trimmedTerm,
        domain: normalizedDomain,
        site: normalizedSite,
        coreMeaning: trimmedMeaning,
        keyPoints,
        evidenceQuote: trimmedEvidence,
      })
      const draftId = created.draftId
      const isMergingExisting = Boolean(created.draft.duplicateOf)
      manualDraftIdRef.current = draftId

      if (approveImmediately) {
        const res = await window.glossae.invoke('knowledge:approve', { draftIds: [draftId] })
        if (res.invalid.length > 0) {
          setManualError(res.invalid[0]!.message)
          await refreshAll()
          return
        }
        const report = res.reports[0]
        if (report) {
          setSinkReportsByDraftId((prev) => ({ ...prev, [report.draftId]: report }))
        }
        const jsonlResult = report?.results.find((r) => r.sink === 'jsonl')
        const allOk = Boolean(
          report && report.results.length > 0 && report.results.every((r) => r.status === 'ok'),
        )

        manualDraftIdRef.current = null
        setManualModalOpen(false)

        if (!report || (jsonlResult && jsonlResult.status !== 'ok')) {
          setTab('drafts')
          await refreshAll()
          setSelectedDraftIds([draftId])
          showToast(
            isZh
              ? `词条「${trimmedTerm}」写入知识库失败，已保留在待审核队列供重试`
              : `Failed to save "${trimmedTerm}"; kept in Drafts for retry`,
          )
          return
        }

        if (!allOk) {
          const okCount = report.results.filter((r) => r.status === 'ok').length
          setTab('drafts')
          await refreshAll()
          setSelectedDraftIds([draftId])
          showToast(
            isZh
              ? `词条「${trimmedTerm}」已写入主库，但部分目标同步失败（${okCount}/${report.results.length}），可在待审核队列重试`
              : `Saved "${trimmedTerm}" locally, but ${report.results.length - okCount} sink(s) failed; retry in Drafts`,
          )
          return
        }

        setTab('entries')
        // 若当前存在检索/领域筛选，重置筛选确保新收录词条可见并可被选中
        if (queryRef.current.trim() || domainFilterRef.current.trim()) {
          queryRef.current = ''
          domainFilterRef.current = ''
          setQuery('')
          setDomainFilter('')
        }
        await refreshAll()
        if (report.entryId) {
          setSelectedEntryId(report.entryId)
        }
        showToast(
          isMergingExisting
            ? isZh
              ? `已将释义合并更新至已有词条「${trimmedTerm}」`
              : `Merged into existing entry "${trimmedTerm}"`
            : isZh
              ? `已手动收录词条「${trimmedTerm}」`
              : `Added "${trimmedTerm}" to glossary`,
        )
      } else {
        manualDraftIdRef.current = null
        setManualModalOpen(false)
        setTab('drafts')
        await refreshAll()
        showToast(isZh ? `已加入待审核队列：「${trimmedTerm}」` : `Saved "${trimmedTerm}" as draft`)
      }
    } catch (err) {
      const appErr = err as AppError
      setManualError(appErr.message || (isZh ? '添加词条失败' : 'Failed to add entry'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleRebuildIndex(): Promise<void> {
    if (actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    try {
      const next = await window.glossae.invoke('knowledge:rebuild')
      setIndexStatus(next)
      await loadEntries(query, domainFilter)
      showToast(
        isZh
          ? `检索索引已重建（共 ${next.entryCount} 条词条）`
          : `Index rebuilt (${next.entryCount} entries)`,
      )
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '重建索引失败' : 'Rebuild failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleEditEntryAsDraft(entryId: string): Promise<void> {
    if (actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    try {
      const { draftId } = await window.glossae.invoke('draft:createFromEntry', { entryId })
      await window.glossae.invoke('draft:open', { draftId })
      await loadDrafts()
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '创建修订草稿失败' : 'Failed to create revision draft'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleBatchApprove(): Promise<void> {
    const targetIds = selectedDraftIdsRef.current
    if (targetIds.length === 0 || actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    setBatchMessage(null)
    setBatchInvalids([])
    try {
      const res = await window.glossae.invoke('knowledge:approve', {
        draftIds: targetIds,
      })
      const writtenCount = res.reports.filter((r) =>
        r.results.every((item) => item.status === 'ok'),
      ).length
      const partialOrFailed = res.reports.length - writtenCount
      const summary = isZh
        ? `批量确认完成：完全写入 ${writtenCount} 条，部分/失败 ${partialOrFailed} 条，跳过 ${res.skipped} 条，字段校验失败 ${res.invalid.length} 条。`
        : `Batch approve: ${writtenCount} written, ${partialOrFailed} partial/failed, ${res.skipped} skipped, ${res.invalid.length} invalid.`
      setBatchMessage(summary)
      setBatchInvalids(res.invalid)
      setSelectedDraftIds([])
      await refreshAll()
      showToast(summary)
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '批量确认失败' : 'Batch approve failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleBatchReject(): Promise<void> {
    const targetIds = selectedDraftIdsRef.current
    if (targetIds.length === 0 || actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    setBatchMessage(null)
    setBatchInvalids([])
    try {
      const res = await window.glossae.invoke('knowledge:reject', {
        draftIds: targetIds,
      })
      const summary = isZh
        ? `已放弃 ${res.rejected} 条，跳过受保护/不可放弃 ${res.skipped} 条。`
        : `Rejected ${res.rejected}, skipped ${res.skipped}.`
      setBatchMessage(summary)
      setSelectedDraftIds([])
      await refreshAll()
      showToast(summary)
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '批量放弃失败' : 'Batch reject failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handlePurgeHistory(): Promise<void> {
    const targetIds = selectedHistoryIdsRef.current
    if (targetIds.length === 0 || actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    try {
      const res = await window.glossae.invoke('draft:purge', {
        draftIds: targetIds,
      })
      setSelectedHistoryIds([])
      await loadDrafts()
      showToast(
        isZh
          ? `已清理 ${res.purged} 条终态草稿（跳过 ${res.skipped} 条）`
          : `Purged ${res.purged} drafts (${res.skipped} skipped)`,
      )
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '清理历史草稿失败' : 'Purge failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleRetrySink(entryId: string): Promise<void> {
    if (actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    try {
      const report = await window.glossae.invoke('knowledge:retrySink', { entryId })
      setSinkReportsByDraftId((prev) => ({ ...prev, [report.draftId]: report }))
      await refreshAll()
      showToast(isZh ? '已重试写入目标' : 'Sink retried')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '重试写入失败' : 'Retry failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleStopRetry(entryId: string): Promise<void> {
    if (actionBusyRef.current) return
    actionBusyRef.current = true
    setBusy(true)
    try {
      const report = await window.glossae.invoke('knowledge:stopRetry', { entryId })
      setSinkReportsByDraftId((prev) => ({ ...prev, [report.draftId]: report }))
      await refreshAll()
      showToast(isZh ? '已停止重试，JSONL 已保留' : 'Retry stopped')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '停止重试失败' : 'Stop retry failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  function toggleDraftSelection(draftId: string): void {
    setSelectedDraftIds((prev) =>
      prev.includes(draftId) ? prev.filter((id) => id !== draftId) : [...prev, draftId],
    )
  }

  function toggleHistorySelection(draftId: string): void {
    setSelectedHistoryIds((prev) =>
      prev.includes(draftId) ? prev.filter((id) => id !== draftId) : [...prev, draftId],
    )
  }

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <h1 className={styles.title}>{isZh ? '术语知识库' : 'Knowledge Base'}</h1>
          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'entries'}
              className={`${styles.tabBtn} ${tab === 'entries' ? styles.tabBtnActive : ''}`}
              onClick={() => setTab('entries')}
            >
              {isZh ? `已收录 (${entries.length})` : `Approved (${entries.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'drafts'}
              className={`${styles.tabBtn} ${tab === 'drafts' ? styles.tabBtnActive : ''}`}
              onClick={() => setTab('drafts')}
            >
              {isZh ? `待审核 (${activeDrafts.length})` : `Pending (${activeDrafts.length})`}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              className={`${styles.tabBtn} ${tab === 'history' ? styles.tabBtnActive : ''}`}
              onClick={() => setTab('history')}
            >
              {isZh ? `历史 (${historyDrafts.length})` : `History (${historyDrafts.length})`}
            </button>
          </div>
        </div>

        <div className={styles.headerActions}>
          {indexStatus && !indexStatus.jsonlOk && (
            <span className={`${styles.badge} ${styles.badgeWarn}`}>
              {isZh ? 'JSONL 存在跳过损坏行' : 'JSONL had corrupt lines'}
            </span>
          )}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy}
            onClick={openManualModal}
          >
            {isZh ? '+ 添加词条' : '+ Add Entry'}
          </button>
          <button
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={() => void handleRebuildIndex()}
          >
            {isZh ? '重建索引' : 'Rebuild Index'}
          </button>
          {onOpenKnowledgeSettings && (
            <button type="button" className={styles.btn} onClick={onOpenKnowledgeSettings}>
              {isZh ? '设置' : 'Settings'}
            </button>
          )}
        </div>
      </header>

      {tab === 'entries' && (
        <>
          <div className={styles.toolbar}>
            <div className={styles.toolbarGroup}>
              <input
                className={styles.searchInput}
                aria-label={isZh ? '检索术语库' : 'Search glossary'}
                placeholder={
                  isZh ? '按术语、核心含义或领域检索…' : 'Search term, meaning, or domain…'
                }
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <DropdownSelect
                compact
                ariaLabel={isZh ? '排序方式' : 'Sort entries'}
                value={sortBy}
                options={[
                  { value: 'updated_desc', label: isZh ? '最近更新' : 'Recently updated' },
                  { value: 'occurrences_desc', label: isZh ? '出现次数最多' : 'Most frequent' },
                  { value: 'term_asc', label: isZh ? '按术语名称 (A–Z)' : 'Term name (A–Z)' },
                ]}
                onChange={(val) => setSortBy(val as EntrySortMode)}
              />
            </div>
            <div className={styles.toolbarGroup}>
              <span className={styles.badge}>
                {isZh
                  ? `共 ${displayedEntries.length} 条结果`
                  : `${displayedEntries.length} results`}
              </span>
            </div>
          </div>

          {rankedTags.length > 0 && (
            <div
              ref={tagBarRef}
              className={styles.tagFilterBar}
              aria-label={isZh ? '领域与站点标签筛选' : 'Domain and site tag filters'}
            >
              <button
                type="button"
                className={`${styles.tagChip} ${domainFilter === '' ? styles.tagChipActive : ''}`}
                onClick={() => setDomainFilter('')}
              >
                {isZh ? '全部' : 'All'}
              </button>
              {inlineTags.map((tag) => (
                <button
                  key={tag.token}
                  type="button"
                  className={`${styles.tagChip} ${domainFilter === tag.token ? styles.tagChipActive : ''}`}
                  onClick={() => setDomainFilter((prev) => (prev === tag.token ? '' : tag.token))}
                >
                  <span>{tag.label}</span>
                  {tag.count > 0 && <span className={styles.tagChipCount}>{tag.count}</span>}
                </button>
              ))}
              {overflowTags.length > 0 && (
                <div className={styles.moreTagsWrap} ref={moreTagsRef}>
                  <button
                    type="button"
                    className={`${styles.tagChip} ${moreTagsOpen || hasActiveOverflowTag ? styles.tagChipActive : ''}`}
                    aria-expanded={moreTagsOpen}
                    onClick={() => {
                      if (!moreTagsOpen && moreTagsRef.current) {
                        const rect = moreTagsRef.current.getBoundingClientRect()
                        setMorePopoverAlign(rect.right >= 276 ? 'right' : 'left')
                      }
                      setMoreTagsOpen((prev) => !prev)
                      setMoreTagsQuery('')
                    }}
                  >
                    {isZh ? `+ 更多 (${overflowTags.length})` : `+ More (${overflowTags.length})`}
                  </button>
                  {moreTagsOpen && (
                    <div
                      className={`${styles.moreTagsPopover} ${morePopoverAlign === 'right' ? styles.moreTagsPopoverRight : ''}`}
                      role="dialog"
                      aria-label={isZh ? '更多标签' : 'More tags'}
                    >
                      <input
                        type="search"
                        className={styles.moreTagsSearch}
                        placeholder={isZh ? '筛选标签…' : 'Filter tags…'}
                        value={moreTagsQuery}
                        onChange={(e) => setMoreTagsQuery(e.target.value)}
                      />
                      <div className={styles.moreTagsList}>
                        {filteredOverflowTags.length === 0 ? (
                          <span className={styles.moreTagsEmpty}>
                            {isZh ? '无匹配标签' : 'No matching tags'}
                          </span>
                        ) : (
                          filteredOverflowTags.map((tag) => (
                            <button
                              key={tag.token}
                              type="button"
                              className={`${styles.tagChip} ${domainFilter === tag.token ? styles.tagChipActive : ''}`}
                              onClick={() => {
                                setDomainFilter((prev) => (prev === tag.token ? '' : tag.token))
                                setMoreTagsOpen(false)
                              }}
                            >
                              <span>{tag.label}</span>
                              {tag.count > 0 && (
                                <span className={styles.tagChipCount}>{tag.count}</span>
                              )}
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {entriesError ? (
            <div className={styles.emptyState} role="alert">
              <div>{entriesError}</div>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                style={{ marginTop: 10 }}
                onClick={() => void loadEntries(query, domainFilter)}
              >
                {isZh ? '重新加载' : 'Retry'}
              </button>
            </div>
          ) : displayedEntries.length === 0 ? (
            <div className={styles.emptyState}>
              <div>
                {query || domainFilter
                  ? isZh
                    ? '未检索到匹配的已收录词条。'
                    : 'No matching glossary entries found.'
                  : isZh
                    ? '尚未收录词条。划词或截图解释后，可在“待审核”队列或结果面板确认入库。'
                    : 'No approved entries yet. Review and approve drafts to build your glossary.'}
              </div>
            </div>
          ) : (
            <div className={styles.splitBody}>
              <div
                className={styles.listPane}
                aria-label={isZh ? '已收录术语列表' : 'Entries list'}
              >
                {displayedEntries.map((entry) => {
                  const domainTags = parseDomainTags(entry.domain)
                  const siteTags = parseSiteTags(entry.site)
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      title={entry.term}
                      className={`${styles.entryItem} ${
                        selectedEntryId === entry.id ? styles.entryItemActive : ''
                      }`}
                      onClick={() => setSelectedEntryId(entry.id)}
                    >
                      <div className={styles.entryTitleRow}>
                        <span className={styles.entryTerm}>
                          {renderHighlightedText(entry.term, highlightRegex)}
                        </span>
                        {entry.autoApproved && (
                          <span
                            className={`${styles.badge} ${styles.badgeAuto}`}
                            title={
                              isZh
                                ? '由高置信度自动写入知识库'
                                : 'Auto-saved via high-confidence rule'
                            }
                          >
                            {isZh ? '自动收录' : 'Auto'}
                          </span>
                        )}
                      </div>
                      {(domainTags.length > 0 || siteTags.length > 0) && (
                        <div className={styles.entryTagRow}>
                          {domainTags.map((tag) => (
                            <span key={`d-${tag}`} className={styles.badge}>
                              #{renderHighlightedText(tag, highlightRegex)}
                            </span>
                          ))}
                          {siteTags.map((tag) => (
                            <span key={`s-${tag}`} className={styles.badge}>
                              @{renderHighlightedText(tag, highlightRegex)}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className={styles.entryMeta}>
                        <span>{entry.updatedAt.slice(0, 10)}</span>
                        <span>·</span>
                        <span>
                          {isZh
                            ? `${entry.occurrences.length} 次出现`
                            : `${entry.occurrences.length} occ`}
                        </span>
                        {entry.revisions.length > 0 && (
                          <>
                            <span>·</span>
                            <span>
                              {isZh
                                ? `${entry.revisions.length} 次修订`
                                : `${entry.revisions.length} rev`}
                            </span>
                          </>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>

              <div className={styles.detailPane}>
                {selectedEntry ? (
                  <>
                    <div className={styles.detailHeader}>
                      <div>
                        <h2 className={styles.detailTitle}>
                          {renderHighlightedText(selectedEntry.term, highlightRegex)}
                        </h2>
                        <div className={styles.entryMeta} style={{ marginTop: 6 }}>
                          {parseDomainTags(selectedEntry.domain).length > 0 ? (
                            parseDomainTags(selectedEntry.domain).map((tag) => (
                              <span key={`d-${tag}`} className={styles.badge}>
                                #{renderHighlightedText(tag, highlightRegex)}
                              </span>
                            ))
                          ) : (
                            <span className={styles.badge}>{isZh ? '通用领域' : 'General'}</span>
                          )}
                          {parseSiteTags(selectedEntry.site).map((tag) => (
                            <span key={`s-${tag}`} className={styles.badge}>
                              @{renderHighlightedText(tag, highlightRegex)}
                            </span>
                          ))}
                          <span className={styles.badge}>{selectedEntry.kind}</span>
                          <span className={styles.badge}>
                            {isZh ? '置信度' : 'Confidence'}: {selectedEntry.confidence}
                          </span>
                          {selectedEntry.autoApproved && (
                            <span
                              className={`${styles.badge} ${styles.badgeAuto}`}
                              title={
                                isZh
                                  ? '由高置信度自动写入知识库'
                                  : 'Auto-saved via high-confidence rule'
                              }
                            >
                              {isZh ? '自动收录' : 'Auto-saved'}
                            </span>
                          )}
                          <span>
                            {isZh ? '更新于 ' : 'Updated '}
                            {selectedEntry.updatedAt.slice(0, 19).replace('T', ' ')}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                        disabled={busy}
                        onClick={() => void handleEditEntryAsDraft(selectedEntry.id)}
                      >
                        {isZh ? '编辑' : 'Edit'}
                      </button>
                    </div>

                    <section className={styles.card}>
                      <h3 className={styles.cardTitle}>{isZh ? '核心含义' : 'Core Meaning'}</h3>
                      <p className={styles.coreMeaning}>
                        {renderHighlightedText(
                          formatReadableAnswerText(selectedEntry.coreMeaning),
                          highlightRegex,
                        )}
                      </p>
                    </section>

                    {selectedEntry.keyPoints.length > 0 && (
                      <section className={styles.card}>
                        <h3 className={styles.cardTitle}>{isZh ? '要点' : 'Key Points'}</h3>
                        <ul className={styles.bulletList}>
                          {selectedEntry.keyPoints.map((pt, idx) => (
                            <li key={`${idx}-${pt.slice(0, 16)}`}>
                              {renderHighlightedText(pt, highlightRegex)}
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}

                    <section className={styles.card}>
                      <h3 className={styles.cardTitle}>
                        {isZh
                          ? `出现记录（${selectedEntry.occurrences.length}）`
                          : `Occurrences (${selectedEntry.occurrences.length})`}
                      </h3>
                      {selectedEntry.occurrences.map((occ) => (
                        <div key={occ.id} className={styles.occItem}>
                          <p className={styles.occQuote}>
                            {occ.evidenceQuote
                              ? renderHighlightedText(occ.evidenceQuote, highlightRegex)
                              : isZh
                                ? '（无原文摘录）'
                                : '(No quote)'}
                          </p>
                          <div className={styles.occMeta}>
                            <span>{occ.capturedAt.slice(0, 19).replace('T', ' ')}</span>
                            {occ.sourceApp && (
                              <span>{renderHighlightedText(occ.sourceApp, highlightRegex)}</span>
                            )}
                            {occ.sourceTitle && (
                              <span>{renderHighlightedText(occ.sourceTitle, highlightRegex)}</span>
                            )}
                            {occ.sourceUrl && (
                              <span>{renderHighlightedText(occ.sourceUrl, highlightRegex)}</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </section>

                    {selectedEntry.revisions.length > 0 && (
                      <section className={styles.card}>
                        <h3 className={styles.cardTitle}>
                          {isZh
                            ? `修订历史（${selectedEntry.revisions.length}）`
                            : `Revision History (${selectedEntry.revisions.length})`}
                        </h3>
                        {selectedEntry.revisions.map((rev) => (
                          <div key={rev.id} className={styles.occItem}>
                            <div className={styles.occMeta}>
                              <span>{rev.revisedAt.slice(0, 19).replace('T', ' ')}</span>
                            </div>
                            <div>
                              <strong>{isZh ? '修订前：' : 'Before: '}</strong>
                              {renderHighlightedText(rev.previousCoreMeaning, highlightRegex)}
                            </div>
                            <div>
                              <strong>{isZh ? '修订后：' : 'After: '}</strong>
                              {renderHighlightedText(rev.newCoreMeaning, highlightRegex)}
                            </div>
                          </div>
                        ))}
                      </section>
                    )}
                  </>
                ) : (
                  <div className={styles.emptyState}>
                    {isZh ? '从左侧选择词条查看详情' : 'Select an entry to inspect'}
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {tab === 'drafts' && (
        <>
          <div className={styles.toolbar}>
            <div className={styles.toolbarGroup}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={
                    activeDrafts.length > 0 && selectedDraftIds.length === activeDrafts.length
                  }
                  onChange={(e) =>
                    setSelectedDraftIds(e.target.checked ? activeDrafts.map((d) => d.id) : [])
                  }
                />
                <span>
                  {isZh
                    ? `全选（已选 ${selectedDraftIds.length}）`
                    : `Select All (${selectedDraftIds.length})`}
                </span>
              </label>
            </div>
            <div className={styles.toolbarGroup}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy || selectedDraftIds.length === 0}
                onClick={() => void handleBatchApprove()}
              >
                {isZh ? '批量确认写入' : 'Batch Approve'}
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={busy || selectedDraftIds.length === 0}
                onClick={() =>
                  setPendingConfirm({
                    title: isZh
                      ? `确认批量丢弃所选 ${selectedDraftIds.length} 条草稿？`
                      : `Discard ${selectedDraftIds.length} Selected Drafts?`,
                    description: isZh
                      ? '丢弃后这些待审核词条将移入历史记录（标记为已放弃），不会写入知识库。'
                      : 'Selected pending drafts will be marked as rejected and moved to history.',
                    confirmLabel: isZh ? '确认丢弃' : 'Confirm Discard',
                    onConfirm: handleBatchReject,
                  })
                }
              >
                {isZh ? '批量丢弃' : 'Batch Discard'}
              </button>
            </div>
          </div>

          <div className={styles.fullListPane}>
            {batchMessage && (
              <div className={styles.batchBanner} role="status">
                <strong>{batchMessage}</strong>
                {batchInvalids.map((inv) => (
                  <span key={`${inv.draftId}-${inv.field ?? 'all'}`}>
                    {inv.draftId.slice(0, 8)}: {inv.message}
                  </span>
                ))}
              </div>
            )}

            {activeDrafts.length === 0 ? (
              <div className={styles.emptyState}>
                {isZh ? '当前没有待审核或待处理的词条草稿。' : 'No pending drafts.'}
              </div>
            ) : (
              activeDrafts.map((draft) => {
                const report = sinkReportsByDraftId[draft.id]
                const canRetry = Boolean(
                  report &&
                  report.results.some(
                    (r) =>
                      r.status === 'failed' || r.status === 'blocked' || r.status === 'pending',
                  ),
                )
                const canStop = Boolean(
                  draft.status === 'partial' &&
                  report &&
                  report.results.some((r) => r.status === 'pending' || r.status === 'failed'),
                )
                return (
                  <div key={draft.id} className={styles.draftRow}>
                    <input
                      type="checkbox"
                      aria-label={draft.review.term}
                      checked={selectedDraftIds.includes(draft.id)}
                      onChange={() => toggleDraftSelection(draft.id)}
                    />
                    <div className={styles.draftMain}>
                      <div className={styles.entryTitleRow}>
                        <span className={styles.entryTerm}>{draft.review.term}</span>
                        <div className={styles.toolbarGroup}>
                          <span
                            className={`${styles.badge} ${
                              draft.status === 'partial'
                                ? styles.badgeWarn
                                : draft.status === 'failed'
                                  ? styles.badgeDanger
                                  : ''
                            }`}
                          >
                            {statusBadgeText(draft.status, isZh)}
                          </span>
                          {parseDomainTags(draft.review.domain).map((tag) => (
                            <span key={`dd-${tag}`} className={styles.badge}>
                              #{tag}
                            </span>
                          ))}
                          {parseSiteTags(draft.review.site).map((tag) => (
                            <span key={`ds-${tag}`} className={styles.badge}>
                              @{tag}
                            </span>
                          ))}
                          {draft.duplicateOf && (
                            <span className={`${styles.badge} ${styles.badgeWarn}`}>
                              {draft.mergeMode === 'merge'
                                ? isZh
                                  ? '将合并已有词条'
                                  : 'Will Merge'
                                : isZh
                                  ? '新建独立条目'
                                  : 'Create Separate'}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className={styles.entrySnippet}>{draft.review.coreMeaning}</div>
                      {report && (
                        <div className={styles.entryMeta}>
                          {report.results.map((r) => (
                            <span key={r.sink} className={styles.badge}>
                              {r.sink}: {r.status}
                              {r.code ? ` (${r.code})` : ''}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className={styles.draftActions}>
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => void handleOpenDraftReview(draft.id)}
                      >
                        {isZh ? '审核编辑' : 'Review'}
                      </button>
                      {canRetry && report && (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnPrimary}`}
                          disabled={busy}
                          onClick={() => void handleRetrySink(report.entryId)}
                        >
                          {isZh ? '重试写入' : 'Retry'}
                        </button>
                      )}
                      {canStop && report && (
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={busy}
                          onClick={() => void handleStopRetry(report.entryId)}
                        >
                          {isZh ? '停止重试' : 'Stop Retry'}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </>
      )}

      {tab === 'history' && (
        <>
          <div className={styles.toolbar}>
            <div className={styles.toolbarGroup}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={
                    historyDrafts.length > 0 && selectedHistoryIds.length === historyDrafts.length
                  }
                  onChange={(e) =>
                    setSelectedHistoryIds(e.target.checked ? historyDrafts.map((d) => d.id) : [])
                  }
                />
                <span>
                  {isZh
                    ? `全选终态草稿（已选 ${selectedHistoryIds.length}）`
                    : `Select All (${selectedHistoryIds.length})`}
                </span>
              </label>
            </div>
            <div className={styles.toolbarGroup}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={busy || selectedHistoryIds.length === 0}
                onClick={() =>
                  setPendingConfirm({
                    title: isZh
                      ? `确认永久清理所选 ${selectedHistoryIds.length} 条历史草稿？`
                      : `Purge ${selectedHistoryIds.length} Selected Drafts?`,
                    description: isZh
                      ? '此操作将永久删除选中的终态草稿记录，且无法恢复（已收录进知识库的词条本身会保留）。'
                      : 'Permanently removes selected terminal draft records. Approved glossary entries remain intact.',
                    confirmLabel: isZh ? '确认清理' : 'Confirm Purge',
                    onConfirm: handlePurgeHistory,
                  })
                }
              >
                {isZh ? '清理所选历史草稿' : 'Purge Selected'}
              </button>
            </div>
          </div>

          <div className={styles.fullListPane}>
            {historyDrafts.length === 0 ? (
              <div className={styles.emptyState}>
                {isZh ? '暂无已收录或已放弃的历史草稿记录。' : 'No terminal draft history.'}
              </div>
            ) : (
              historyDrafts.map((draft) => (
                <div key={draft.id} className={styles.draftRow}>
                  <input
                    type="checkbox"
                    aria-label={draft.review.term}
                    checked={selectedHistoryIds.includes(draft.id)}
                    onChange={() => toggleHistorySelection(draft.id)}
                  />
                  <div className={styles.draftMain}>
                    <div className={styles.entryTitleRow}>
                      <span className={styles.entryTerm}>{draft.review.term}</span>
                      <div className={styles.entryTagRow}>
                        {draft.autoApproved && (
                          <span className={`${styles.badge} ${styles.badgeAuto}`}>
                            {isZh ? '自动收录' : 'Auto'}
                          </span>
                        )}
                        <span
                          className={`${styles.badge} ${
                            draft.status === 'written' ? styles.badgeOk : ''
                          }`}
                        >
                          {statusBadgeText(draft.status, isZh)}
                        </span>
                      </div>
                    </div>
                    <div className={styles.entrySnippet}>{draft.review.coreMeaning}</div>
                    <div className={styles.entryMeta}>
                      <span>{draft.updatedAt.slice(0, 19).replace('T', ' ')}</span>
                      {parseDomainTags(draft.review.domain).map((tag) => (
                        <span key={`hd-${tag}`} className={styles.badge}>
                          #{tag}
                        </span>
                      ))}
                      {parseSiteTags(draft.review.site).map((tag) => (
                        <span key={`hs-${tag}`} className={styles.badge}>
                          @{tag}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className={styles.draftActions}>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void handleOpenDraftReview(draft.id)}
                    >
                      {isZh ? '查看详情' : 'Inspect'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      )}

      {manualModalOpen && (
        <div
          className={styles.modalBackdrop}
          role="presentation"
          onClick={() => closeManualModal()}
        >
          <div
            className={styles.modalCard}
            role="dialog"
            aria-modal="true"
            aria-label={isZh ? '手动添加词条' : 'Add Glossary Entry'}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <h2 className={styles.modalTitle}>
                {isZh ? '手动添加词条到知识库' : 'Add Glossary Entry Manually'}
              </h2>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => closeManualModal()}
              >
                ×
              </button>
            </div>

            <div className={styles.modalBody}>
              {manualError && (
                <div className={styles.modalError} role="alert">
                  {manualError}
                </div>
              )}

              <label className={styles.modalField}>
                <span className={styles.modalLabel}>{isZh ? '术语 / 标题 *' : 'Term *'}</span>
                <input
                  className={styles.modalInput}
                  aria-label={isZh ? '手动术语' : 'Manual Term'}
                  placeholder={isZh ? '例如：CoT、RAG、MCP…' : 'e.g. CoT, RAG, MCP…'}
                  value={manualTerm}
                  onChange={(e) => setManualTerm(e.target.value)}
                />
              </label>

              <div className={styles.modalField}>
                <span className={styles.modalLabel}>
                  {isZh ? '领域标签（可选，回车生成标签）' : 'Domain Tags (optional, Enter to add)'}
                </span>
                <DomainTagInput
                  kind="domain"
                  ariaLabel={isZh ? '手动领域标签' : 'Manual Domain Tags'}
                  value={manualDomain}
                  suggestions={availableDomains}
                  isZh={isZh}
                  onChange={setManualDomain}
                  onCommit={setManualDomain}
                />
              </div>

              <div className={styles.modalField}>
                <span className={styles.modalLabel}>
                  {isZh ? '站点标签（可选，回车生成标签）' : 'Site Tags (optional, Enter to add)'}
                </span>
                <DomainTagInput
                  kind="site"
                  ariaLabel={isZh ? '手动站点标签' : 'Manual Site Tags'}
                  value={manualSite}
                  suggestions={availableSites}
                  isZh={isZh}
                  onChange={setManualSite}
                  onCommit={setManualSite}
                />
              </div>

              <label className={styles.modalField}>
                <span className={styles.modalLabel}>{isZh ? '核心含义 *' : 'Core Meaning *'}</span>
                <AutoGrowTextarea
                  className={styles.modalInput}
                  aria-label={isZh ? '手动核心含义' : 'Manual Core Meaning'}
                  placeholder={
                    isZh
                      ? '输入清晰、独立可读的释义说明…'
                      : 'Write a clear, self-contained explanation…'
                  }
                  value={manualMeaning}
                  onChange={(e) => setManualMeaning(e.target.value)}
                />
              </label>

              <label className={styles.modalField}>
                <span className={styles.modalLabel}>
                  {isZh ? '补充要点（可选，每行一条）' : 'Key Points (optional, one per line)'}
                </span>
                <AutoGrowTextarea
                  className={styles.modalInput}
                  aria-label={isZh ? '手动补充要点' : 'Manual Key Points'}
                  placeholder={
                    isZh ? '按 Enter 换行输入多条要点…' : 'Press Enter for multiple key points…'
                  }
                  value={manualKeyPoints}
                  onChange={(e) => setManualKeyPoints(e.target.value)}
                />
              </label>

              <label className={styles.modalField}>
                <span className={styles.modalLabel}>
                  {isZh ? '例句 / 来源备注（可选）' : 'Quote / Source Note (optional)'}
                </span>
                <AutoGrowTextarea
                  className={styles.modalInput}
                  aria-label={isZh ? '手动来源备注' : 'Manual Source Note'}
                  placeholder={isZh ? '可选填写出处或示例片段…' : 'Optional quote or reference…'}
                  value={manualEvidence}
                  onChange={(e) => setManualEvidence(e.target.value)}
                />
              </label>
            </div>

            <div className={styles.modalFooter}>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => closeManualModal()}
              >
                {isZh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => void handleSubmitManualEntry(false)}
              >
                {isZh ? '存为待审核' : 'Save as Draft'}
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy}
                onClick={() => void handleSubmitManualEntry(true)}
              >
                {isZh ? '确认并收录' : 'Approve & Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description ?? ''}
        confirmLabel={
          busy
            ? isZh
              ? '处理中…'
              : 'Working…'
            : (pendingConfirm?.confirmLabel ?? (isZh ? '确认' : 'Confirm'))
        }
        cancelLabel={isZh ? '取消' : 'Cancel'}
        busy={busy}
        onCancel={() => {
          if (!busy && !actionBusyRef.current) setPendingConfirm(null)
        }}
        onConfirm={() => {
          if (!pendingConfirm || busy || actionBusyRef.current) return
          const action = pendingConfirm.onConfirm
          void action().finally(() => {
            setPendingConfirm(null)
          })
        }}
      />

      {toast && (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
