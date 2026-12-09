import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildObsidianCandidateFileNames,
  extractSiteTagFromUrl,
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  parseSiteTags,
  renderNewObsidianNote,
  renderObsidianSubfolder,
  validateDraftReview,
} from '@contracts/facade'
import type {
  AppError,
  DraftEntryView,
  GlossaryEntry,
  MergeMode,
  ReviewFieldError,
  SinkReport,
  SinkTarget,
} from '@contracts/types'
import { AutoGrowTextarea } from '@renderer/components/AutoGrowTextarea'
import { ConfirmDialog } from '@renderer/components/ConfirmDialog'
import { DomainTagInput, parseDomainTags } from '@renderer/components/DomainTagInput'
import { useRuntimeConfig } from '@renderer/hooks/useRuntimeConfig'
import { useToast } from '@renderer/hooks/useToast'
import { formatDraftStatusLabel } from '@renderer/utils/formatters'
import { isImeComposing } from '@renderer/utils/keyboard'
import styles from './ReviewSurface.module.css'

/**
 * 独立术语审核窗口（M4 · 720 × 720 单实例，PROJECT-SPEC.md 6.7.1 / AC-08 / AC-09 / AC-14 / AC-57 / AC-68）：
 * - 接收 draft:init { draftId } 后立即调用 draft:get 与 knowledge:getSinkStatus 完成 2 秒握手
 * - 支持编辑术语、领域、核心含义、要点与证据片段，失焦或确认前通过 draft:update 落入草稿队列
 * - 命中同词同域条目时展示已有含义与出现次数，支持在“合并证据”与“新建独立条目”间切换
 * - 展示冻结的写入目标状态（JSONL / Obsidian / SQLite）以及重试 / 停止重试 / 结束处理操作
 */

const statusLabel = formatDraftStatusLabel

function sinkStatusLabel(status: SinkReport['results'][number]['status'], isZh: boolean): string {
  switch (status) {
    case 'ok':
      return isZh ? '已写入' : 'OK'
    case 'pending':
      return isZh ? '待写入' : 'Pending'
    case 'failed':
      return isZh ? '写入失败（待重试）' : 'Failed'
    case 'blocked':
      return isZh ? '已阻断（需手动处理）' : 'Blocked'
  }
}

function sinkLabel(sink: SinkTarget): string {
  switch (sink) {
    case 'jsonl':
      return 'JSONL'
    case 'obsidian':
      return 'Obsidian'
    case 'sqlite':
      return 'SQLite'
  }
}

export function ReviewSurface() {
  const { config, isZh } = useRuntimeConfig()
  const [draft, setDraft] = useState<DraftEntryView | null>(null)
  const [duplicateEntry, setDuplicateEntry] = useState<GlossaryEntry | null>(null)
  const [sinkReport, setSinkReport] = useState<SinkReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmRejectOpen, setConfirmRejectOpen] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [fieldError, setFieldError] = useState<ReviewFieldError | null>(null)
  const { toast, showToast } = useToast(3200)
  const [existingDomainTags, setExistingDomainTags] = useState<string[]>([])
  const [existingSiteTags, setExistingSiteTags] = useState<string[]>([])

  // 可编辑表单本地状态（切换 draftId 时由 loadDraft 重置）
  const [term, setTerm] = useState('')
  const [domain, setDomain] = useState('')
  const [site, setSite] = useState('')
  const [coreMeaning, setCoreMeaning] = useState('')
  const [keyPointsText, setKeyPointsText] = useState('')
  const [evidenceQuote, setEvidenceQuote] = useState('')
  const [mergeMode, setMergeMode] = useState<MergeMode>('create')
  const [dirty, setDirty] = useState(false)

  const activeDraftIdRef = useRef<string | null>(null)
  const saveSeqRef = useRef(0)
  const editSeqRef = useRef(0)
  const pendingSaveRef = useRef<Promise<DraftEntryView | null> | null>(null)
  const dirtyRef = useRef(false)
  const persistDraftEditsRef = useRef<(() => Promise<DraftEntryView | null>) | null>(null)
  const autoCloseTimerRef = useRef<number | null>(null)

  const markDirty = useCallback(() => {
    editSeqRef.current += 1
    dirtyRef.current = true
    setDirty(true)
  }, [])

  const clearAutoCloseTimer = useCallback(() => {
    if (autoCloseTimerRef.current !== null) {
      window.clearTimeout(autoCloseTimerRef.current)
      autoCloseTimerRef.current = null
    }
  }, [])

  const scheduleAutoClose = useCallback(
    (delayMs = 650) => {
      clearAutoCloseTimer()
      autoCloseTimerRef.current = window.setTimeout(() => {
        autoCloseTimerRef.current = null
        void window.glossae.invoke('review:close')
      }, delayMs)
    },
    [clearAutoCloseTimer],
  )

  const formRef = useRef<{
    term: string
    domain: string
    site: string
    coreMeaning: string
    keyPointsText: string
    evidenceQuote: string
    mergeMode: MergeMode
  }>({
    term: '',
    domain: '',
    site: '',
    coreMeaning: '',
    keyPointsText: '',
    evidenceQuote: '',
    mergeMode: 'create',
  })
  const mergeModeEditSeqRef = useRef(0)
  const mergeModeTouchedRef = useRef(false)
  const siteTouchedRef = useRef(false)
  const duplicateLoadSeqRef = useRef(0)
  const sinkRefreshSeqRef = useRef(0)
  const closingRef = useRef(false)

  const applyDraftToForm = useCallback((next: DraftEntryView) => {
    formRef.current = {
      term: next.review.term,
      domain: next.review.domain ?? '',
      site: next.review.site ?? '',
      coreMeaning: next.review.coreMeaning,
      keyPointsText: next.review.keyPoints.join('\n'),
      evidenceQuote: next.review.evidenceQuote,
      mergeMode: next.mergeMode,
    }
    mergeModeTouchedRef.current = false
    siteTouchedRef.current = false
    setDraft(next)
    setTerm(next.review.term)
    setDomain(next.review.domain ?? '')
    setSite(next.review.site ?? '')
    setCoreMeaning(next.review.coreMeaning)
    setKeyPointsText(next.review.keyPoints.join('\n'))
    setEvidenceQuote(next.review.evidenceQuote)
    setMergeMode(next.mergeMode)
    setDirty(false)
    dirtyRef.current = false
    setFieldError(null)
  }, [])

  const loadSeqRef = useRef(0)
  const actionBusyRef = useRef(false)

  const loadDuplicateEntry = useCallback(
    async (entryId: string | null, expectedDraftId: string) => {
      const dupSeq = ++duplicateLoadSeqRef.current
      if (!entryId) {
        if (activeDraftIdRef.current === expectedDraftId) {
          setDuplicateEntry(null)
        }
        return
      }
      try {
        const entry = await window.glossae.invoke('knowledge:getEntry', { entryId })
        if (
          activeDraftIdRef.current !== expectedDraftId ||
          duplicateLoadSeqRef.current !== dupSeq
        ) {
          return
        }
        setDuplicateEntry(entry)
      } catch {
        if (
          activeDraftIdRef.current !== expectedDraftId ||
          duplicateLoadSeqRef.current !== dupSeq
        ) {
          return
        }
        setDuplicateEntry(null)
      }
    },
    [],
  )

  const loadDraft = useCallback(
    async (draftId: string) => {
      const seq = ++loadSeqRef.current
      // 打开新草稿时取消上一条审核完成触发的延迟自动关闭，并关闭残留的丢弃确认框，避免误操作新草稿
      clearAutoCloseTimer()
      setConfirmRejectOpen(false)
      // 切换至另一草稿前先刷盘当前未保存改动，避免丢失编辑
      if (activeDraftIdRef.current && activeDraftIdRef.current !== draftId) {
        if (pendingSaveRef.current) {
          await pendingSaveRef.current.catch(() => null)
        }
        if (dirtyRef.current && persistDraftEditsRef.current) {
          await persistDraftEditsRef.current().catch(() => null)
        }
      }
      // 刷盘期间若已有更新的 loadDraft(C) 触发，直接放弃旧请求避免将窗口覆写回旧草稿
      if (loadSeqRef.current !== seq) return
      activeDraftIdRef.current = draftId
      saveSeqRef.current += 1
      duplicateLoadSeqRef.current += 1
      sinkRefreshSeqRef.current += 1
      // 切草稿瞬间清空旧草稿表单与状态，防止新草稿加载失败时界面混排旧草稿或误批旧草稿
      formRef.current = {
        term: '',
        domain: '',
        site: '',
        coreMeaning: '',
        keyPointsText: '',
        evidenceQuote: '',
        mergeMode: 'create',
      }
      setDraft(null)
      setDuplicateEntry(null)
      setSinkReport(null)
      setFieldError(null)
      setDirty(false)
      dirtyRef.current = false
      setLoading(true)
      setLoadError(null)
      try {
        const [loadedDraft, report] = await Promise.all([
          window.glossae.invoke('draft:get', { draftId }),
          window.glossae.invoke('knowledge:getSinkStatus', { draftId }),
        ])
        if (loadSeqRef.current !== seq || activeDraftIdRef.current !== draftId) return
        applyDraftToForm(loadedDraft)
        setSinkReport(report)
        await loadDuplicateEntry(loadedDraft.duplicateOf, draftId)
      } catch (err) {
        if (loadSeqRef.current !== seq || activeDraftIdRef.current !== draftId) return
        const appErr = err as AppError
        setLoadError(appErr.message || '加载草稿失败')
      } finally {
        if (loadSeqRef.current === seq && activeDraftIdRef.current === draftId) {
          setLoading(false)
        }
      }
    },
    [applyDraftToForm, clearAutoCloseTimer, loadDuplicateEntry],
  )

  useEffect(() => {
    let alive = true
    void window.glossae
      .invoke('knowledge:list', { limit: 200, offset: 0 })
      .then((entries) => {
        if (!alive) return
        const domainSet = new Set<string>()
        const siteSet = new Set<string>()
        for (const entry of entries) {
          for (const tag of parseDomainTags(entry.domain)) {
            domainSet.add(tag)
          }
          for (const tag of parseSiteTags(entry.site)) {
            siteSet.add(tag)
          }
        }
        setExistingDomainTags(Array.from(domainSet))
        setExistingSiteTags(Array.from(siteSet))
      })
      .catch(() => undefined)

    const unsubInit = window.glossae.on('draft:init', ({ draftId }) => {
      void loadDraft(draftId)
    })

    const unsubSink = window.glossae.on('knowledge:sinkStatus', (report) => {
      if (activeDraftIdRef.current && report.draftId === activeDraftIdRef.current) {
        setSinkReport(report)
        const refreshSeq = ++sinkRefreshSeqRef.current
        void window.glossae
          .invoke('draft:get', { draftId: report.draftId })
          .then((latest) => {
            if (
              activeDraftIdRef.current === report.draftId &&
              sinkRefreshSeqRef.current === refreshSeq
            ) {
              setDraft(latest)
            }
          })
          .catch(() => undefined)
      }
    })

    return () => {
      alive = false
      clearAutoCloseTimer()
      unsubInit()
      unsubSink()
    }
  }, [clearAutoCloseTimer, loadDraft])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return
      if (e.key === 'Escape' && !busy && !actionBusyRef.current && !closingRef.current) {
        const closingSeq = loadSeqRef.current
        if (dirtyRef.current && persistDraftEditsRef.current) {
          closingRef.current = true
          void persistDraftEditsRef
            .current()
            .catch(() => null)
            .finally(() => {
              closingRef.current = false
              // 若刷盘期间主进程推送了新草稿 draft:init，或用户已发起确认写入/放弃动作，中止关闭防止误关或遮蔽写入结果
              if (loadSeqRef.current === closingSeq && !actionBusyRef.current) {
                void window.glossae.invoke('review:close').catch(() => undefined)
              }
            })
        } else {
          void window.glossae.invoke('review:close').catch(() => undefined)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy])

  const parsedKeyPoints = useMemo(
    () =>
      keyPointsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [keyPointsText],
  )

  const persistDraftEdits = useCallback(
    async (override?: {
      mergeMode?: MergeMode
      domain?: string
      site?: string
    }): Promise<DraftEntryView | null> => {
      if (!draft || draft.status !== 'draft') return draft
      if (activeDraftIdRef.current !== draft.id) return null
      const targetDraftId = draft.id
      if (override?.domain !== undefined) formRef.current.domain = override.domain
      if (override?.site !== undefined) {
        formRef.current.site = override.site
        siteTouchedRef.current = true
      }
      if (override?.mergeMode !== undefined) {
        formRef.current.mergeMode = override.mergeMode
        mergeModeTouchedRef.current = true
        mergeModeEditSeqRef.current += 1
      }
      const mySeq = ++saveSeqRef.current
      const previous = pendingSaveRef.current

      const task = (async (): Promise<DraftEntryView | null> => {
        // 串行排队，轮到执行时从同步 formRef 现取最新各字段值，杜绝陈旧渲染闭包互相覆盖并先做 trim 对齐单一校验表
        if (previous) {
          await previous.catch(() => null)
        }
        if (activeDraftIdRef.current !== targetDraftId) return null
        const capturedEditSeq = editSeqRef.current
        const capturedMergeSeq = mergeModeEditSeqRef.current
        const snap = formRef.current
        const trimmedTerm = snap.term.trim()
        const trimmedDomain = snap.domain.trim()
        const trimmedSite = snap.site.trim()
        const trimmedMeaning = snap.coreMeaning.trim()
        const trimmedEvidence = snap.evidenceQuote.trim()
        const currentKeyPoints = snap.keyPointsText
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)

        // 先走本地单一校验表，超限时直接标红对应字段并返回中文提示，不向 draft:update 发送超限载荷
        const localErr = validateDraftReview({
          draftId: targetDraftId,
          review: {
            term: trimmedTerm,
            domain: trimmedDomain ? trimmedDomain : null,
            ...(trimmedSite ? { site: trimmedSite } : {}),
            coreMeaning: trimmedMeaning,
            keyPoints: currentKeyPoints,
            evidenceQuote: trimmedEvidence,
          },
          mergeMode: snap.mergeMode,
          duplicateOf: draft.duplicateOf,
          duplicateEntryDomain: duplicateEntry?.domain ?? null,
        })
        if (
          localErr &&
          (localErr.field === 'term' ||
            localErr.field === 'coreMeaning' ||
            localErr.field === 'keyPoints' ||
            localErr.field === 'evidenceQuote')
        ) {
          setFieldError(localErr)
          showToast(localErr.message)
          return null
        }

        try {
          const shouldSendMergeMode =
            override?.mergeMode !== undefined || mergeModeTouchedRef.current
          const shouldSendSite = trimmedSite.length > 0 || siteTouchedRef.current
          const updated = await window.glossae.invoke('draft:update', {
            draftId: targetDraftId,
            patch: {
              term: trimmedTerm,
              domain: trimmedDomain ? trimmedDomain : null,
              ...(shouldSendSite ? { site: trimmedSite ? trimmedSite : null } : {}),
              coreMeaning: trimmedMeaning,
              keyPoints: currentKeyPoints,
              evidenceQuote: trimmedEvidence,
              ...(shouldSendMergeMode ? { mergeMode: snap.mergeMode } : {}),
            },
          })
          if (activeDraftIdRef.current !== targetDraftId || saveSeqRef.current !== mySeq) {
            return updated
          }
          setDraft(updated)
          setFieldError(null)
          // 仅当用户未手动修改 mergeMode 时始终同步服务端查重判定的 mergeMode，避免持续打字吞掉 merge 回写
          if (mergeModeEditSeqRef.current === capturedMergeSeq) {
            formRef.current.mergeMode = updated.mergeMode
            setMergeMode(updated.mergeMode)
          }
          // 仅当保存期间用户未继续键入新内容时才回写服务端规范化字段并清除脏标记
          if (editSeqRef.current === capturedEditSeq) {
            formRef.current.domain = updated.review.domain ?? ''
            formRef.current.site = updated.review.site ?? ''
            setDomain(updated.review.domain ?? '')
            setSite(updated.review.site ?? '')
            setDirty(false)
            dirtyRef.current = false
          }
          await loadDuplicateEntry(updated.duplicateOf, targetDraftId)
          return updated
        } catch (err) {
          if (activeDraftIdRef.current === targetDraftId) {
            const appErr = err as AppError
            showToast(
              appErr.message || (isZh ? '保存草稿修改失败' : 'Failed to save draft changes'),
            )
          }
          return null
        }
      })()

      pendingSaveRef.current = task
      try {
        return await task
      } finally {
        if (pendingSaveRef.current === task) {
          pendingSaveRef.current = null
        }
      }
    },
    [draft, duplicateEntry?.domain, isZh, loadDuplicateEntry, showToast],
  )

  useEffect(() => {
    persistDraftEditsRef.current = () => persistDraftEdits()
  }, [persistDraftEdits])

  useEffect(() => {
    dirtyRef.current = dirty
  }, [dirty])

  async function handleApprove(): Promise<void> {
    if (
      !draft ||
      draft.status !== 'draft' ||
      actionBusyRef.current ||
      closingRef.current ||
      activeDraftIdRef.current !== draft.id
    ) {
      return
    }
    const targetDraftId = draft.id
    actionBusyRef.current = true
    setBusy(true)
    setFieldError(null)
    try {
      // 等待在途失焦保存完成；若在途保存因校验失败返回 null，直接中止避免重复提交两次
      let latest: DraftEntryView | null = draft
      if (pendingSaveRef.current) {
        const awaited = await pendingSaveRef.current
        if (activeDraftIdRef.current !== targetDraftId) return
        if (!awaited) return
        latest = awaited
      }
      if (dirtyRef.current) {
        latest = await (persistDraftEditsRef.current
          ? persistDraftEditsRef.current()
          : persistDraftEdits())
        if (activeDraftIdRef.current !== targetDraftId) return
      }
      if (!latest || activeDraftIdRef.current !== targetDraftId) return
      const res = await window.glossae.invoke('knowledge:approve', { draftIds: [latest.id] })
      if (activeDraftIdRef.current !== targetDraftId) return
      if (res.invalid.length > 0) {
        const firstErr = res.invalid[0]!
        // 审批校验失败（如他处先入库导致重复状态变化）时重新拉取草稿与重复词条信息，立即露出合并切换控件避免审核窗死锁
        try {
          const refreshed = await window.glossae.invoke('draft:get', { draftId: latest.id })
          if (activeDraftIdRef.current !== targetDraftId) return
          setDraft(refreshed)
          formRef.current.mergeMode = refreshed.mergeMode
          setMergeMode(refreshed.mergeMode)
          mergeModeTouchedRef.current = false
          await loadDuplicateEntry(refreshed.duplicateOf, targetDraftId)
        } catch {
          // 忽略拉取异常，仍展示校验报错
        }
        if (activeDraftIdRef.current !== targetDraftId) return
        setFieldError(firstErr)
        showToast(firstErr.message)
        return
      }
      if (res.reports.length > 0) {
        const report = res.reports[0]!
        setSinkReport(report)
        const refreshed = await window.glossae.invoke('draft:get', { draftId: latest.id })
        if (activeDraftIdRef.current !== targetDraftId) return
        applyDraftToForm(refreshed)
        const okCount = report.results.filter((r) => r.status === 'ok').length
        const total = report.results.length
        const allOk = total > 0 && okCount === total
        const editingExisting = Boolean(refreshed.editingEntryId)
        showToast(
          allOk
            ? editingExisting
              ? isZh
                ? '已保存修改'
                : 'Changes saved'
              : isZh
                ? '已成功写入知识库'
                : 'Saved to knowledge base'
            : isZh
              ? `部分目标未完成（已写入 ${okCount}/${total}），请查看下方状态`
              : `Partial write (${okCount}/${total})`,
        )
        if (allOk) {
          scheduleAutoClose(180)
        }
      } else if (res.skipped > 0) {
        const refreshed = await window.glossae.invoke('draft:get', { draftId: latest.id })
        if (activeDraftIdRef.current !== targetDraftId) return
        applyDraftToForm(refreshed)
        showToast(
          isZh ? '草稿状态已变更，已同步最新记录' : 'Draft state changed, synced latest status',
        )
      }
    } catch (err) {
      if (activeDraftIdRef.current !== targetDraftId) return
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '确认写入失败' : 'Approve failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleReject(): Promise<void> {
    if (
      !draft ||
      actionBusyRef.current ||
      closingRef.current ||
      activeDraftIdRef.current !== draft.id
    )
      return
    const targetDraftId = draft.id
    const wasEditingExisting = Boolean(draft.editingEntryId)
    actionBusyRef.current = true
    setBusy(true)
    try {
      const updated = await window.glossae.invoke('draft:reject', { draftId: targetDraftId })
      if (activeDraftIdRef.current !== targetDraftId) return
      applyDraftToForm(updated)
      setSinkReport(null)
      showToast(
        wasEditingExisting
          ? isZh
            ? '已放弃本次编辑'
            : 'Edit discarded'
          : isZh
            ? '已放弃该草稿'
            : 'Draft rejected',
      )
      scheduleAutoClose(150)
    } catch (err) {
      if (activeDraftIdRef.current !== targetDraftId) return
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '操作失败' : 'Action failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleRetrySink(): Promise<void> {
    if (!sinkReport || !draft || actionBusyRef.current || activeDraftIdRef.current !== draft.id) {
      return
    }
    const targetDraftId = draft.id
    actionBusyRef.current = true
    setBusy(true)
    try {
      const report = await window.glossae.invoke('knowledge:retrySink', {
        entryId: sinkReport.entryId,
      })
      if (activeDraftIdRef.current !== targetDraftId) return
      setSinkReport(report)
      const latest = await window.glossae.invoke('draft:get', { draftId: targetDraftId })
      if (activeDraftIdRef.current !== targetDraftId) return
      setDraft(latest)
      const allOk = report.results.length > 0 && report.results.every((r) => r.status === 'ok')
      showToast(
        allOk
          ? isZh
            ? '重试写入全部完成'
            : 'All sinks saved'
          : isZh
            ? '已执行重试写入'
            : 'Sink retry finished',
      )
      if (allOk) {
        scheduleAutoClose(180)
      }
    } catch (err) {
      if (activeDraftIdRef.current !== targetDraftId) return
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '重试失败' : 'Retry failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  async function handleStopRetry(): Promise<void> {
    if (!sinkReport || !draft || actionBusyRef.current || activeDraftIdRef.current !== draft.id) {
      return
    }
    const targetDraftId = draft.id
    actionBusyRef.current = true
    setBusy(true)
    try {
      const report = await window.glossae.invoke('knowledge:stopRetry', {
        entryId: sinkReport.entryId,
      })
      if (activeDraftIdRef.current !== targetDraftId) return
      setSinkReport(report)
      showToast(isZh ? '已停止重试，已写入的 JSONL 条目已保留' : 'Retry stopped')
    } catch (err) {
      if (activeDraftIdRef.current !== targetDraftId) return
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '停止重试失败' : 'Stop retry failed'))
    } finally {
      actionBusyRef.current = false
      setBusy(false)
    }
  }

  const previewInfo = useMemo(() => {
    if (!draft) return null
    const nowIso = draft.updatedAt
    const rawTerm = term.trim() || draft.review.term || 'term'
    const normalizedDomainValue = normalizeDomain(domain)
    const normalizedSiteValue = normalizeSite(site)
    const previewEntry: GlossaryEntry = {
      id: draft.duplicateOf ?? draft.id,
      term: rawTerm,
      normalizedTerm: normalizeTerm(rawTerm),
      domain: normalizedDomainValue,
      ...(normalizedSiteValue ? { site: normalizedSiteValue } : {}),
      action: draft.action,
      kind: draft.answer.kind,
      coreMeaning: coreMeaning.trim() || draft.review.coreMeaning,
      keyPoints: parsedKeyPoints,
      evidenceQuote: evidenceQuote.trim(),
      sourceUrl: draft.sourceUrl,
      sourceApp: draft.sourceApp,
      sourceTitle: draft.sourceTitle,
      capturedAt: draft.capturedAt,
      reviewedAt: nowIso,
      draftId: draft.id,
      model: draft.model,
      confidence: draft.answer.confidence,
      alternatives: draft.answer.alternatives,
      createdAt: duplicateEntry?.createdAt ?? nowIso,
      updatedAt: nowIso,
      occurrences: [
        ...(mergeMode === 'merge' && duplicateEntry ? duplicateEntry.occurrences : []),
        {
          id: 'preview',
          evidenceQuote: evidenceQuote.trim(),
          sourceUrl: draft.sourceUrl,
          sourceApp: draft.sourceApp,
          sourceTitle: draft.sourceTitle,
          capturedAt: draft.capturedAt,
          reviewedAt: nowIso,
          draftId: draft.id,
          model: draft.model,
          confidence: draft.answer.confidence,
        },
      ],
      revisions: duplicateEntry?.revisions ?? [],
    }
    const folderTemplate = config?.knowledge.obsidian.folder ?? 'Glossae'
    const fileTemplate = config?.knowledge.obsidian.fileNameTemplate ?? '{{term}}.md'
    const subfolder = renderObsidianSubfolder(folderTemplate, previewEntry.domain)
    const fileName =
      buildObsidianCandidateFileNames({
        template: fileTemplate,
        term: previewEntry.term,
        domain: previewEntry.domain,
      })[0] ?? 'term.md'
    return {
      relativePath: `${subfolder}/${fileName}`,
      markdown: renderNewObsidianNote(previewEntry),
    }
  }, [
    config?.knowledge.obsidian.fileNameTemplate,
    config?.knowledge.obsidian.folder,
    coreMeaning,
    domain,
    draft,
    duplicateEntry,
    evidenceQuote,
    mergeMode,
    parsedKeyPoints,
    site,
    term,
  ])

  const siteSuggestions = useMemo(() => {
    const detected = extractSiteTagFromUrl(draft?.sourceUrl)
    return detected ? [detected, ...existingSiteTags] : existingSiteTags
  }, [draft?.sourceUrl, existingSiteTags])

  const isEditable = draft?.status === 'draft'
  const isEntryEdit = Boolean(draft?.editingEntryId)
  // 原地编辑已有词条时，duplicateOf 指向自身属于正常编辑目标，仅在改名/改领域撞上其他词条时显示重复提示
  const showDuplicateBanner = Boolean(
    duplicateEntry && (!draft?.editingEntryId || duplicateEntry.id !== draft.editingEntryId),
  )
  const canRetrySink = Boolean(
    sinkReport &&
    sinkReport.results.some(
      (r) => r.status === 'failed' || r.status === 'blocked' || r.status === 'pending',
    ),
  )
  const canStopRetry = Boolean(
    draft?.status === 'partial' &&
    sinkReport &&
    sinkReport.results.some((r) => r.status === 'pending' || r.status === 'failed'),
  )
  const canFinishPartial = Boolean(
    draft?.status === 'partial' &&
    sinkReport &&
    sinkReport.results.length > 0 &&
    sinkReport.results.every((r) => r.status === 'ok' || r.status === 'blocked'),
  )
  const canRejectDraft = Boolean(
    draft &&
    (draft.status === 'draft' ||
      draft.status === 'failed' ||
      canFinishPartial ||
      (draft.status === 'approved' &&
        (!sinkReport || sinkReport.results.every((r) => r.status !== 'ok')))),
  )

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <h1 className={styles.title}>
            {isEntryEdit
              ? isZh
                ? '编辑术语'
                : 'Edit Term'
              : isZh
                ? '术语审核与收录'
                : 'Glossary Review'}
          </h1>
          {draft && (
            <>
              <span
                className={`${styles.badge} ${
                  draft.status === 'written'
                    ? styles.badgeOk
                    : draft.status === 'partial'
                      ? styles.badgeWarn
                      : draft.status === 'failed'
                        ? styles.badgeDanger
                        : styles.badgePrimary
                }`}
              >
                {isEntryEdit && draft.status === 'draft'
                  ? isZh
                    ? '编辑中'
                    : 'Editing'
                  : statusLabel(draft.status, isZh)}
              </span>
              {!isEntryEdit && (
                <span className={styles.badge}>
                  {draft.draftKind === 'revision'
                    ? isZh
                      ? '修订草稿'
                      : 'Revision'
                    : isZh
                      ? '自动草稿'
                      : 'Auto Draft'}
                </span>
              )}
              <span className={styles.badge}>{draft.answer.kind}</span>
            </>
          )}
        </div>
      </header>

      {loading && (
        <div className={styles.emptyState}>{isZh ? '正在加载词条草稿…' : 'Loading draft…'}</div>
      )}

      {!loading && loadError && (
        <div className={styles.emptyState} role="alert">
          {loadError}
        </div>
      )}

      {!loading && !loadError && !draft && (
        <div className={styles.emptyState}>
          {isZh ? '等待选择待审核词条…' : 'Waiting for draft…'}
        </div>
      )}

      {!loading && !loadError && draft && (
        <>
          <main className={styles.body}>
            {showDuplicateBanner && duplicateEntry && (
              <section
                className={styles.dupBanner}
                aria-label={isZh ? '重复词条提示' : 'Duplicate entry'}
              >
                <div className={styles.dupTitle}>
                  {isZh
                    ? `检测到同词同域已有词条「${duplicateEntry.term}」（已记录 ${duplicateEntry.occurrences.length} 次出现）`
                    : `Existing entry matched: "${duplicateEntry.term}" (${duplicateEntry.occurrences.length} occurrences)`}
                </div>
                <p className={styles.dupPreview}>
                  {isZh ? '已有核心含义：' : 'Existing meaning: '}
                  {duplicateEntry.coreMeaning}
                </p>
                {isEditable && (
                  <div className={styles.radioRow}>
                    <label className={styles.radioLabel}>
                      <input
                        type="radio"
                        name="mergeMode"
                        checked={mergeMode === 'merge'}
                        onChange={() => {
                          formRef.current.mergeMode = 'merge'
                          mergeModeEditSeqRef.current += 1
                          setMergeMode('merge')
                          markDirty()
                          void persistDraftEdits({ mergeMode: 'merge' })
                        }}
                      />
                      <span>
                        {isZh ? '合并证据到已有词条（推荐）' : 'Merge into existing entry'}
                      </span>
                    </label>
                    <label className={styles.radioLabel}>
                      <input
                        type="radio"
                        name="mergeMode"
                        checked={mergeMode === 'create'}
                        onChange={() => {
                          formRef.current.mergeMode = 'create'
                          mergeModeEditSeqRef.current += 1
                          setMergeMode('create')
                          markDirty()
                          void persistDraftEdits({ mergeMode: 'create' })
                        }}
                      />
                      <span>
                        {isZh
                          ? '新建独立条目（需填写不同领域）'
                          : 'Create separate entry (new domain)'}
                      </span>
                    </label>
                  </div>
                )}
                {fieldError?.field === 'mergeMode' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </section>
            )}

            <section className={styles.card}>
              <h2 className={styles.cardTitle}>{isZh ? '基本信息与释义' : 'Term & Meaning'}</h2>
              <label className={styles.field}>
                <span className={styles.label}>{isZh ? '术语 / 标题' : 'Term'}</span>
                <input
                  className={`${styles.input} ${fieldError?.field === 'term' ? styles.inputError : ''}`}
                  aria-label={isZh ? '术语' : 'Term'}
                  disabled={!isEditable}
                  value={term}
                  onChange={(e) => {
                    formRef.current.term = e.target.value
                    setTerm(e.target.value)
                    markDirty()
                  }}
                  onBlur={() => void persistDraftEdits()}
                />
                {fieldError?.field === 'term' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </label>

              <div className={styles.field}>
                <span className={styles.label}>
                  {isZh ? '领域标签（可选，回车生成标签）' : 'Domain Tags (optional, Enter to add)'}
                </span>
                <DomainTagInput
                  key={`${draft.id}-domain`}
                  kind="domain"
                  ariaLabel={isZh ? '领域' : 'Domain'}
                  value={domain}
                  disabled={!isEditable}
                  hasError={fieldError?.field === 'domain'}
                  suggestions={existingDomainTags}
                  isZh={isZh}
                  onChange={(nextDomain) => {
                    formRef.current.domain = nextDomain
                    setDomain(nextDomain)
                    markDirty()
                  }}
                  onCommit={(nextDomain) => {
                    formRef.current.domain = nextDomain
                    setDomain(nextDomain)
                    markDirty()
                    void persistDraftEdits({ domain: nextDomain })
                  }}
                />
                {fieldError?.field === 'domain' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </div>

              <div className={styles.field}>
                <span className={styles.label}>
                  {isZh ? '站点标签（可选，回车生成标签）' : 'Site Tags (optional, Enter to add)'}
                </span>
                <DomainTagInput
                  key={`${draft.id}-site`}
                  kind="site"
                  ariaLabel={isZh ? '站点' : 'Site'}
                  value={site}
                  disabled={!isEditable}
                  hasError={fieldError?.field === 'site'}
                  suggestions={siteSuggestions}
                  isZh={isZh}
                  onChange={(nextSite) => {
                    formRef.current.site = nextSite
                    siteTouchedRef.current = true
                    setSite(nextSite)
                    markDirty()
                  }}
                  onCommit={(nextSite) => {
                    formRef.current.site = nextSite
                    siteTouchedRef.current = true
                    setSite(nextSite)
                    markDirty()
                    void persistDraftEdits({ site: nextSite })
                  }}
                />
                {fieldError?.field === 'site' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </div>

              <label className={styles.field}>
                <span className={styles.label}>{isZh ? '核心含义' : 'Core Meaning'}</span>
                <AutoGrowTextarea
                  className={`${styles.textarea} ${fieldError?.field === 'coreMeaning' ? styles.inputError : ''}`}
                  aria-label={isZh ? '核心含义' : 'Core Meaning'}
                  disabled={!isEditable}
                  value={coreMeaning}
                  onChange={(e) => {
                    formRef.current.coreMeaning = e.target.value
                    setCoreMeaning(e.target.value)
                    markDirty()
                  }}
                  onBlur={() => void persistDraftEdits()}
                />
                {fieldError?.field === 'coreMeaning' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </label>

              <label className={styles.field}>
                <span className={styles.label}>
                  {isZh ? '要点（每行一条，最多 12 条）' : 'Key Points (one per line, max 12)'}
                </span>
                <AutoGrowTextarea
                  className={`${styles.textarea} ${fieldError?.field === 'keyPoints' ? styles.inputError : ''}`}
                  aria-label={isZh ? '要点' : 'Key Points'}
                  disabled={!isEditable}
                  value={keyPointsText}
                  onChange={(e) => {
                    formRef.current.keyPointsText = e.target.value
                    setKeyPointsText(e.target.value)
                    markDirty()
                  }}
                  onBlur={() => void persistDraftEdits()}
                />
                {fieldError?.field === 'keyPoints' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </label>

              <label className={styles.field}>
                <span className={styles.label}>{isZh ? '证据片段' : 'Evidence Quote'}</span>
                <AutoGrowTextarea
                  className={`${styles.textarea} ${fieldError?.field === 'evidenceQuote' ? styles.inputError : ''}`}
                  aria-label={isZh ? '证据片段' : 'Evidence Quote'}
                  disabled={!isEditable}
                  value={evidenceQuote}
                  onChange={(e) => {
                    formRef.current.evidenceQuote = e.target.value
                    setEvidenceQuote(e.target.value)
                    markDirty()
                  }}
                  onBlur={() => void persistDraftEdits()}
                />
                {fieldError?.field === 'evidenceQuote' && (
                  <span className={styles.fieldError}>{fieldError.message}</span>
                )}
              </label>
            </section>

            <section className={styles.card}>
              <h2 className={styles.cardTitle}>{isZh ? '写入目标与状态' : 'Write Targets'}</h2>
              <div className={styles.sinkList}>
                {sinkReport ? (
                  sinkReport.results.map((item) => (
                    <div key={item.sink} className={styles.sinkRow}>
                      <div>
                        <span className={styles.sinkName}>{sinkLabel(item.sink)}</span>
                        {item.code && <span className={styles.sinkPath}> · {item.code}</span>}
                      </div>
                      <span
                        className={`${styles.badge} ${
                          item.status === 'ok'
                            ? styles.badgeOk
                            : item.status === 'blocked'
                              ? styles.badgeWarn
                              : item.status === 'failed'
                                ? styles.badgeDanger
                                : styles.badgePrimary
                        }`}
                      >
                        {sinkStatusLabel(item.status, isZh)}
                      </span>
                    </div>
                  ))
                ) : (
                  <>
                    <div className={styles.sinkRow}>
                      <span className={styles.sinkName}>JSONL</span>
                      <span className={styles.sinkPath}>
                        {config?.knowledge.jsonlPath ?? 'glossary.jsonl'}
                      </span>
                      <span className={`${styles.badge} ${styles.badgeOk}`}>
                        {isZh ? '始终启用' : 'Always On'}
                      </span>
                    </div>
                    <div className={styles.sinkRow}>
                      <span className={styles.sinkName}>Obsidian</span>
                      <span className={styles.sinkPath}>
                        {config?.knowledge.obsidian.enabled
                          ? `${config.knowledge.obsidian.vaultPath ?? ''} / ${previewInfo?.relativePath ?? ''}`
                          : isZh
                            ? '当前未启用（可在设置中开启）'
                            : 'Disabled'}
                      </span>
                      <span
                        className={`${styles.badge} ${
                          config?.knowledge.obsidian.enabled ? styles.badgeOk : ''
                        }`}
                      >
                        {config?.knowledge.obsidian.enabled
                          ? isZh
                            ? '已启用'
                            : 'Enabled'
                          : isZh
                            ? '未启用'
                            : 'Off'}
                      </span>
                    </div>
                    <div className={styles.sinkRow}>
                      <span className={styles.sinkName}>SQLite FTS5</span>
                      <span className={styles.sinkPath}>glossary.db</span>
                      <span
                        className={`${styles.badge} ${
                          config?.knowledge.sqlite.enabled ? styles.badgeOk : ''
                        }`}
                      >
                        {config?.knowledge.sqlite.enabled
                          ? isZh
                            ? '已启用'
                            : 'Enabled'
                          : isZh
                            ? '未启用'
                            : 'Off'}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </section>

            <section className={styles.card}>
              <h2 className={styles.cardTitle}>{isZh ? '来源信息' : 'Source'}</h2>
              <div className={styles.metaGrid}>
                <div className={styles.metaItem}>
                  <span className={styles.label}>{isZh ? '来源应用' : 'Source App'}</span>
                  <span className={styles.metaValue}>{draft.sourceApp || '—'}</span>
                </div>
                <div className={styles.metaItem}>
                  <span className={styles.label}>{isZh ? '窗口标题' : 'Window Title'}</span>
                  <span className={styles.metaValue}>{draft.sourceTitle || '—'}</span>
                </div>
                <div className={styles.metaItem}>
                  <span className={styles.label}>{isZh ? '页面链接' : 'Source URL'}</span>
                  <span className={styles.metaValue}>{draft.sourceUrl || '—'}</span>
                </div>
                <div className={styles.metaItem}>
                  <span className={styles.label}>
                    {isZh ? '捕获时间 / 模型' : 'Captured / Model'}
                  </span>
                  <span className={styles.metaValue}>
                    {draft.capturedAt.slice(0, 19).replace('T', ' ')} · {draft.model}
                  </span>
                </div>
              </div>
            </section>

            {previewInfo && (
              <details className={styles.previewDetails}>
                <summary className={styles.previewSummary}>
                  {isZh
                    ? `Obsidian 笔记预览（${previewInfo.relativePath}）`
                    : `Obsidian Note Preview (${previewInfo.relativePath})`}
                </summary>
                <pre className={styles.previewPre}>{previewInfo.markdown}</pre>
              </details>
            )}
          </main>

          <footer className={styles.footer}>
            <div className={styles.footerGroup}>
              {canRejectDraft && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  disabled={busy}
                  onClick={() => setConfirmRejectOpen(true)}
                >
                  {canFinishPartial
                    ? isZh
                      ? '结束处理'
                      : 'Finish'
                    : isEntryEdit
                      ? isZh
                        ? '放弃编辑'
                        : 'Discard Edit'
                      : isZh
                        ? '丢弃'
                        : 'Discard'}
                </button>
              )}
              {canStopRetry && (
                <button
                  type="button"
                  className={styles.btn}
                  disabled={busy}
                  onClick={() => void handleStopRetry()}
                >
                  {isZh ? '停止重试' : 'Stop Retry'}
                </button>
              )}
            </div>

            <div className={styles.footerGroup}>
              {canRetrySink && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy}
                  onClick={() => void handleRetrySink()}
                >
                  {isZh ? '重试写入' : 'Retry Write'}
                </button>
              )}
              {isEditable && (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy}
                  onClick={() => void handleApprove()}
                >
                  {isEntryEdit
                    ? isZh
                      ? '保存修改'
                      : 'Save Changes'
                    : isZh
                      ? '确认写入'
                      : 'Approve & Save'}
                </button>
              )}
            </div>
          </footer>
        </>
      )}

      <ConfirmDialog
        open={confirmRejectOpen}
        title={
          canFinishPartial
            ? isZh
              ? '确认结束处理该词条？'
              : 'Finish Processing Draft?'
            : isEntryEdit
              ? isZh
                ? '确认放弃本次编辑？'
                : 'Discard Current Edit?'
              : isZh
                ? '确认丢弃该待审核词条？'
                : 'Discard Pending Draft?'
        }
        description={
          canFinishPartial
            ? isZh
              ? '将结束本次部分写入记录的后续处理并关闭当前窗口。'
              : 'Marks this partial-write draft as finished and closes the window.'
            : isEntryEdit
              ? isZh
                ? '将放弃本次尚未保存的修改并关闭窗口，原已收录词条保持不变。'
                : 'Discards unsaved edits and closes the window. The existing glossary entry stays unchanged.'
              : isZh
                ? `将丢弃词条「${term.trim() || draft?.review.term || ''}」并移入已放弃历史，不再写入知识库。`
                : `Discards "${term.trim() || draft?.review.term || ''}" without saving it to the glossary.`
        }
        confirmLabel={
          busy
            ? isZh
              ? '处理中…'
              : 'Working…'
            : canFinishPartial
              ? isZh
                ? '确认结束'
                : 'Confirm Finish'
              : isEntryEdit
                ? isZh
                  ? '确认放弃'
                  : 'Discard Edit'
                : isZh
                  ? '确认丢弃'
                  : 'Confirm Discard'
        }
        cancelLabel={isZh ? '取消' : 'Cancel'}
        busy={busy}
        onCancel={() => {
          if (!busy) setConfirmRejectOpen(false)
        }}
        onConfirm={() => {
          void handleReject().finally(() => {
            setConfirmRejectOpen(false)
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
