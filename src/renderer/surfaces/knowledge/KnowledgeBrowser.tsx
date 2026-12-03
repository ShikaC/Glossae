import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatReadableAnswerText } from '@contracts/facade'
import type {
  AppError,
  DraftEntryView,
  GlossaryEntry,
  KnowledgeStatus,
  ReviewFieldError,
  SinkReport,
} from '@contracts/types'
import { parseDomainTags } from '@renderer/components/DomainTagInput'
import styles from './KnowledgeBrowser.module.css'

/**
 * 可复用知识库与待审核队列浏览器（M4 · 同时承载独立术语库窗口与主工作台内嵌视图）：
 * - 已收录视图：FTS5/JSONL 全文检索、领域筛选、词条详情（证据/出现记录/修订历史）、“编辑后重新审核”与索引重建
 * - 待审核视图：按 draft / approved / partial / failed 加载活跃草稿、多选批量确认/批量丢弃、单条审核编辑与失败重试/停止重试
 * - 历史视图：展示 written / rejected 终态草稿并支持 draft:purge 批量清理
 */

export type KnowledgeBrowserTab = 'entries' | 'drafts' | 'history'

export interface KnowledgeBrowserProps {
  initialTab?: KnowledgeBrowserTab
  initialQuery?: string
  initialDomain?: string
  isZh: boolean
  onOpenKnowledgeSettings?: () => void
  onStartChat?: () => void
}

function statusBadgeText(status: DraftEntryView['status'], isZh: boolean): string {
  switch (status) {
    case 'draft':
      return isZh ? '待审核' : 'Draft'
    case 'approved':
      return isZh ? '写入中' : 'Approved'
    case 'written':
      return isZh ? '已收录' : 'Written'
    case 'partial':
      return isZh ? '部分写入' : 'Partial'
    case 'failed':
      return isZh ? '写入失败' : 'Failed'
    case 'rejected':
      return isZh ? '已放弃' : 'Rejected'
  }
}

export function KnowledgeBrowser({
  initialTab = 'entries',
  initialQuery = '',
  initialDomain = '',
  isZh,
  onOpenKnowledgeSettings,
  onStartChat,
}: KnowledgeBrowserProps) {
  const [tab, setTab] = useState<KnowledgeBrowserTab>(initialTab)
  const [query, setQuery] = useState(initialQuery)
  const [domainFilter, setDomainFilter] = useState(initialDomain)
  const [entries, setEntries] = useState<GlossaryEntry[]>([])
  const [allKnownDomains, setAllKnownDomains] = useState<string[]>([])
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null)
  const [activeDrafts, setActiveDrafts] = useState<DraftEntryView[]>([])
  const [historyDrafts, setHistoryDrafts] = useState<DraftEntryView[]>([])
  const [sinkReportsByDraftId, setSinkReportsByDraftId] = useState<Record<string, SinkReport>>({})
  const [selectedDraftIds, setSelectedDraftIds] = useState<string[]>([])
  const [selectedHistoryIds, setSelectedHistoryIds] = useState<string[]>([])
  const [indexStatus, setIndexStatus] = useState<KnowledgeStatus | null>(null)
  const [batchMessage, setBatchMessage] = useState<string | null>(null)
  const [batchInvalids, setBatchInvalids] = useState<ReviewFieldError[]>([])
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState<string | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev))
    }, 3200)
  }, [])

  const loadEntries = useCallback(async (q: string, dom: string) => {
    try {
      const list = await window.glossae.invoke('knowledge:list', {
        ...(q.trim() ? { query: q.trim() } : {}),
        ...(dom.trim() ? { domain: dom.trim() } : {}),
        limit: 200,
        offset: 0,
      })
      setEntries(list)
      setSelectedEntryId((prev) =>
        prev && list.some((e) => e.id === prev) ? prev : (list[0]?.id ?? null),
      )
    } catch {
      setEntries([])
    }
  }, [])

  const loadDrafts = useCallback(async () => {
    try {
      const [drafts, approved, partial, failed, written, rejected] = await Promise.all([
        window.glossae.invoke('draft:list', { status: 'draft' }),
        window.glossae.invoke('draft:list', { status: 'approved' }),
        window.glossae.invoke('draft:list', { status: 'partial' }),
        window.glossae.invoke('draft:list', { status: 'failed' }),
        window.glossae.invoke('draft:list', { status: 'written' }),
        window.glossae.invoke('draft:list', { status: 'rejected' }),
      ])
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
    await Promise.all([loadEntries(query, domainFilter), loadDrafts()])
  }, [domainFilter, loadDrafts, loadEntries, query])

  useEffect(() => {
    let active = true
    const run = async () => {
      try {
        const list = await window.glossae.invoke('knowledge:list', {
          ...(query.trim() ? { query: query.trim() } : {}),
          ...(domainFilter.trim() ? { domain: domainFilter.trim() } : {}),
          limit: 200,
          offset: 0,
        })
        if (!active) return
        setEntries(list)
        if (!query.trim() && !domainFilter.trim()) {
          const tags = new Set<string>()
          for (const item of list) {
            for (const tag of parseDomainTags(item.domain)) {
              tags.add(tag)
            }
          }
          setAllKnownDomains(Array.from(tags).sort())
        }
        setSelectedEntryId((prev) =>
          prev && list.some((e) => e.id === prev) ? prev : (list[0]?.id ?? null),
        )
      } catch {
        if (active) setEntries([])
      }
    }
    void run()
    return () => {
      active = false
    }
  }, [domainFilter, query])

  useEffect(() => {
    let active = true
    const run = async () => {
      try {
        const [drafts, approved, partial, failed, written, rejected] = await Promise.all([
          window.glossae.invoke('draft:list', { status: 'draft' }),
          window.glossae.invoke('draft:list', { status: 'approved' }),
          window.glossae.invoke('draft:list', { status: 'partial' }),
          window.glossae.invoke('draft:list', { status: 'failed' }),
          window.glossae.invoke('draft:list', { status: 'written' }),
          window.glossae.invoke('draft:list', { status: 'rejected' }),
        ])
        if (!active) return
        const activeList = [...partial, ...failed, ...approved, ...drafts].sort(
          (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        )
        const hist = [...written, ...rejected].sort(
          (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        )
        setActiveDrafts(activeList)
        setHistoryDrafts(hist)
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
          if (!active) return
          const nextMap: Record<string, SinkReport> = {}
          for (const pair of fetched) {
            if (pair) nextMap[pair[0]] = pair[1]
          }
          setSinkReportsByDraftId(nextMap)
        } else {
          setSinkReportsByDraftId({})
        }
      } catch {
        // ignore initial load error
      }
    }
    void run()
    return () => {
      active = false
    }
  }, [])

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

  const selectedEntry = useMemo(
    () => entries.find((item) => item.id === selectedEntryId) ?? null,
    [entries, selectedEntryId],
  )

  async function handleRebuildIndex(): Promise<void> {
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
      setBusy(false)
    }
  }

  async function handleEditEntryAsDraft(entryId: string): Promise<void> {
    setBusy(true)
    try {
      const { draftId } = await window.glossae.invoke('draft:createFromEntry', { entryId })
      await window.glossae.invoke('draft:open', { draftId })
      await loadDrafts()
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '创建修订草稿失败' : 'Failed to create revision draft'))
    } finally {
      setBusy(false)
    }
  }

  async function handleBatchApprove(): Promise<void> {
    if (selectedDraftIds.length === 0) return
    setBusy(true)
    setBatchMessage(null)
    setBatchInvalids([])
    try {
      const res = await window.glossae.invoke('knowledge:approve', {
        draftIds: selectedDraftIds,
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
      setBusy(false)
    }
  }

  async function handleBatchReject(): Promise<void> {
    if (selectedDraftIds.length === 0) return
    setBusy(true)
    setBatchMessage(null)
    setBatchInvalids([])
    try {
      const res = await window.glossae.invoke('knowledge:reject', {
        draftIds: selectedDraftIds,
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
      setBusy(false)
    }
  }

  async function handlePurgeHistory(): Promise<void> {
    if (selectedHistoryIds.length === 0) return
    setBusy(true)
    try {
      const res = await window.glossae.invoke('draft:purge', {
        draftIds: selectedHistoryIds,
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
      setBusy(false)
    }
  }

  async function handleRetrySink(entryId: string): Promise<void> {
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
      setBusy(false)
    }
  }

  async function handleStopRetry(entryId: string): Promise<void> {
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
            className={styles.btn}
            disabled={busy}
            onClick={() => void handleRebuildIndex()}
          >
            {isZh ? '重建索引' : 'Rebuild Index'}
          </button>
          {onOpenKnowledgeSettings && (
            <button type="button" className={styles.btn} onClick={onOpenKnowledgeSettings}>
              {isZh ? '知识库设置' : 'KB Settings'}
            </button>
          )}
          {onStartChat && (
            <button type="button" className={styles.btn} onClick={onStartChat}>
              {isZh ? '返回会话' : 'Back to Chats'}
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
              <select
                className={styles.select}
                aria-label={isZh ? '按领域筛选' : 'Filter by domain'}
                value={domainFilter}
                onChange={(e) => setDomainFilter(e.target.value)}
              >
                <option value="">{isZh ? '全部领域' : 'All domains'}</option>
                {availableDomains.map((dom) => (
                  <option key={dom} value={dom}>
                    {dom}
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.toolbarGroup}>
              <span className={styles.badge}>
                {isZh ? `共 ${entries.length} 条结果` : `${entries.length} results`}
              </span>
            </div>
          </div>

          {availableDomains.length > 0 && (
            <div
              className={styles.tagFilterBar}
              aria-label={isZh ? '领域标签快速筛选' : 'Domain tag filters'}
            >
              <button
                type="button"
                className={`${styles.tagChip} ${domainFilter === '' ? styles.tagChipActive : ''}`}
                onClick={() => setDomainFilter('')}
              >
                {isZh ? '全部' : 'All'}
              </button>
              {availableDomains.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`${styles.tagChip} ${domainFilter === tag ? styles.tagChipActive : ''}`}
                  onClick={() => setDomainFilter((prev) => (prev === tag ? '' : tag))}
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}

          {entries.length === 0 ? (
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
                {entries.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    className={`${styles.entryItem} ${
                      selectedEntryId === entry.id ? styles.entryItemActive : ''
                    }`}
                    onClick={() => setSelectedEntryId(entry.id)}
                  >
                    <div className={styles.entryTitleRow}>
                      <span className={styles.entryTerm}>{entry.term}</span>
                      <div className={styles.toolbarGroup}>
                        {parseDomainTags(entry.domain).map((tag) => (
                          <span key={tag} className={styles.badge}>
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className={styles.entrySnippet}>{entry.coreMeaning}</div>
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
                ))}
              </div>

              <div className={styles.detailPane}>
                {selectedEntry ? (
                  <>
                    <div className={styles.detailHeader}>
                      <div>
                        <h2 className={styles.detailTitle}>{selectedEntry.term}</h2>
                        <div className={styles.entryMeta} style={{ marginTop: 6 }}>
                          {parseDomainTags(selectedEntry.domain).length > 0 ? (
                            parseDomainTags(selectedEntry.domain).map((tag) => (
                              <span key={tag} className={styles.badge}>
                                #{tag}
                              </span>
                            ))
                          ) : (
                            <span className={styles.badge}>{isZh ? '通用领域' : 'General'}</span>
                          )}
                          <span className={styles.badge}>{selectedEntry.kind}</span>
                          <span className={styles.badge}>
                            {isZh ? '置信度' : 'Confidence'}: {selectedEntry.confidence}
                          </span>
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
                        {isZh ? '编辑后重新审核' : 'Edit & Re-review'}
                      </button>
                    </div>

                    <section className={styles.card}>
                      <h3 className={styles.cardTitle}>{isZh ? '核心含义' : 'Core Meaning'}</h3>
                      <p className={styles.coreMeaning}>
                        {formatReadableAnswerText(selectedEntry.coreMeaning)}
                      </p>
                    </section>

                    {selectedEntry.keyPoints.length > 0 && (
                      <section className={styles.card}>
                        <h3 className={styles.cardTitle}>{isZh ? '要点' : 'Key Points'}</h3>
                        <ul className={styles.bulletList}>
                          {selectedEntry.keyPoints.map((pt, idx) => (
                            <li key={`${idx}-${pt.slice(0, 16)}`}>{pt}</li>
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
                            {occ.evidenceQuote || (isZh ? '（无原文摘录）' : '(No quote)')}
                          </p>
                          <div className={styles.occMeta}>
                            <span>{occ.capturedAt.slice(0, 19).replace('T', ' ')}</span>
                            {occ.sourceApp && <span>{occ.sourceApp}</span>}
                            {occ.sourceTitle && <span>{occ.sourceTitle}</span>}
                            {occ.sourceUrl && <span>{occ.sourceUrl}</span>}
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
                              {rev.previousCoreMeaning}
                            </div>
                            <div>
                              <strong>{isZh ? '修订后：' : 'After: '}</strong>
                              {rev.newCoreMeaning}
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
                onClick={() => void handleBatchReject()}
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
                          {draft.review.domain && (
                            <span className={styles.badge}>{draft.review.domain}</span>
                          )}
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
                        onClick={() =>
                          void window.glossae.invoke('draft:open', { draftId: draft.id })
                        }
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
                onClick={() => void handlePurgeHistory()}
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
                      <span
                        className={`${styles.badge} ${
                          draft.status === 'written' ? styles.badgeOk : ''
                        }`}
                      >
                        {statusBadgeText(draft.status, isZh)}
                      </span>
                    </div>
                    <div className={styles.entrySnippet}>{draft.review.coreMeaning}</div>
                    <div className={styles.entryMeta}>
                      <span>{draft.updatedAt.slice(0, 19).replace('T', ' ')}</span>
                      {draft.review.domain && <span>· {draft.review.domain}</span>}
                    </div>
                  </div>
                  <div className={styles.draftActions}>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() =>
                        void window.glossae.invoke('draft:open', { draftId: draft.id })
                      }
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

      {toast && (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
