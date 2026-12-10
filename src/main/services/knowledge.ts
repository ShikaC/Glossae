import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { GlossaeError } from '@contracts/errors'
import type {
  AnswerPayload,
  DraftEntry,
  DraftEntryView,
  DraftKind,
  DraftPatch,
  DraftSkipReason,
  DraftStatus,
  GlossaryEntry,
  KnowledgeStatus,
  MergeMode,
  ModelActionId,
  ObsidianSettings,
  ReviewFieldError,
  SinkReport,
  SinkReportItem,
  SinkRetryRecord,
  SinkRetryTargetState,
  SinkTarget,
  SinkTargetErrorCode,
} from '@contracts/types'
import {
  buildDedupeKey,
  matchesGlossaryTagFilter,
  matchesInlineGlossaryTag,
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  parseGlossarySearchQuery,
  parseGlossaryTagFilter,
} from '@core/glossary/index'
import {
  canPurgeDraft,
  DRAFT_BATCH_LIMIT,
  DRAFT_QUEUE_LIMIT,
  DRAFT_STATUSES,
  evaluateDraftRejectability,
  validateDraftReview,
} from '@core/review/index'
import {
  buildGlossaryEntryFromDraft,
  buildInitialDraftReview,
  stripOcrTextFromAnswer,
  toDraftEntryView,
} from '@core/review/transitions'
import {
  appendJsonlLineSync,
  atomicWriteFileSync,
  readJsonlLatestWinsSync,
} from '../storage/jsonl-store'
import { ObsidianSinkAdapter, ObsidianSinkError } from '../storage/obsidian-sink'
import { SqliteGlossaryIndex } from '../storage/sqlite-index'
import type { StructuredLogger } from './logger'
import type { SettingsService } from './settings'

/**
 * M4 知识库、草稿审核队列与多目标持久化单一权威服务（PROJECT-SPEC.md 6.7、AC-02..AC-72）：
 * - 真相源：glossary.jsonl（append-only latest-wins）
 * - 草稿队列：drafts.jsonl（append-only latest-wins，容量 500 唯一 id，剔除 answer.ocrText）
 * - 崩溃恢复意图：sink-retry.json（临时文件 + fsync + 原子 rename + 损坏备份与自动重建）
 * - 派生目标：Obsidian Markdown（托管块保护，绝不覆盖未托管文件）与 SQLite FTS5（可从 JSONL 全量重建）
 * - 写入门禁：严格按 jsonl → obsidian → sqlite 顺序执行，JSONL 失败立即终止后续派生目标
 */

const SINK_ORDER: readonly SinkTarget[] = ['jsonl', 'obsidian', 'sqlite']

export interface CreateDraftInput {
  action: ModelActionId
  answer: AnswerPayload
  selectionFallbackTerm: string
  baseRequestId: string | null
  sourceRequestId: string | null
  sourceApp: string | null
  sourceTitle: string | null
  sourceUrl: string | null
  capturedAt: string
  model: string
}

export interface KnowledgeServiceOptions {
  userDataDir: string
  settingsService: Pick<SettingsService, 'getKnowledgeSettings'>
  logger?: StructuredLogger
  now?: () => Date
  onSinkStatus?: (report: SinkReport) => void
  onIndexStatus?: (status: KnowledgeStatus) => void
  /** 可选注入，便于集成测试精准模拟各目标故障与隔离行为 */
  appendGlossaryEntry?: (entry: GlossaryEntry) => void
  writeObsidianEntry?: (entry: GlossaryEntry, settings: ObsidianSettings) => void
  upsertSqliteEntry?: (entry: GlossaryEntry) => void
}

const VALID_DRAFT_STATUSES = new Set<string>(DRAFT_STATUSES)

function isValidGlossaryRecord(raw: unknown): GlossaryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    typeof r.term !== 'string' ||
    typeof r.normalizedTerm !== 'string' ||
    typeof r.action !== 'string' ||
    typeof r.kind !== 'string' ||
    typeof r.coreMeaning !== 'string' ||
    !Array.isArray(r.keyPoints) ||
    typeof r.evidenceQuote !== 'string' ||
    typeof r.capturedAt !== 'string' ||
    typeof r.confidence !== 'string' ||
    typeof r.reviewedAt !== 'string' ||
    typeof r.updatedAt !== 'string' ||
    !Array.isArray(r.occurrences) ||
    !Array.isArray(r.revisions)
  ) {
    return null
  }
  return raw as GlossaryEntry
}

function isValidDraftRecord(raw: unknown): DraftEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const review = r.review as Record<string, unknown> | undefined
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    typeof r.status !== 'string' ||
    !VALID_DRAFT_STATUSES.has(r.status) ||
    !Array.isArray(r.sinkTargets) ||
    !review ||
    typeof review !== 'object' ||
    typeof review.term !== 'string' ||
    typeof review.coreMeaning !== 'string' ||
    typeof review.evidenceQuote !== 'string' ||
    !Array.isArray(review.keyPoints) ||
    !r.answer ||
    typeof r.answer !== 'object'
  ) {
    return null
  }
  return raw as DraftEntry
}

function deduplicateIdsInOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
    if (out.length >= DRAFT_BATCH_LIMIT) break
  }
  return out
}

export class KnowledgeService {
  private readonly userDataDir: string
  private readonly glossaryPath: string
  private readonly draftsPath: string
  private readonly sinkRetryPath: string
  private readonly sinkRetryBackupPath: string
  private readonly sqliteIndex: SqliteGlossaryIndex
  private readonly obsidianSink: ObsidianSinkAdapter
  private readonly settingsService: Pick<SettingsService, 'getKnowledgeSettings'>
  private readonly logger?: StructuredLogger
  private readonly now: () => Date
  private readonly onSinkStatus?: (report: SinkReport) => void
  private readonly onIndexStatus?: (status: KnowledgeStatus) => void
  private readonly appendGlossaryEntryFn: (entry: GlossaryEntry) => void
  private readonly writeObsidianEntryFn: (entry: GlossaryEntry, settings: ObsidianSettings) => void
  private readonly upsertSqliteEntryFn: (entry: GlossaryEntry) => void

  private entries = new Map<string, GlossaryEntry>()
  private drafts = new Map<string, DraftEntry>()
  /** 未完成的多目标写入重试意图（以 draftId 为主键，避免同词条多草稿互相覆写驱逐） */
  private retryRecords = new Map<string, SinkRetryRecord>()
  /** 正在执行 sink 写入的 entryId 集合（用于保护 approved 草稿与控制 retryQueued） */
  private readonly writeLocks = new Set<string>()

  private jsonlOk = true
  private draftStoreOk = true
  private sinkRetryOk = true
  /** 磁盘读取遭遇文件系统异常或损坏原文件备份受阻时置位，阻断覆写/清空既有持久化状态 */
  private glossaryLoadReadOnly = false
  private draftsLoadReadOnly = false
  private sinkRetryLoadReadOnly = false
  private lastRebuiltAt: string | null = null
  private initialized = false

  constructor(options: KnowledgeServiceOptions) {
    this.userDataDir = options.userDataDir
    this.glossaryPath = path.join(options.userDataDir, 'glossary.jsonl')
    this.draftsPath = path.join(options.userDataDir, 'drafts.jsonl')
    this.sinkRetryPath = path.join(options.userDataDir, 'sink-retry.json')
    this.sinkRetryBackupPath = `${this.sinkRetryPath}.bak`
    this.sqliteIndex = new SqliteGlossaryIndex(path.join(options.userDataDir, 'glossary.db'))
    this.obsidianSink = new ObsidianSinkAdapter()
    this.settingsService = options.settingsService
    this.logger = options.logger
    this.now = options.now ?? (() => new Date())
    this.onSinkStatus = options.onSinkStatus
    this.onIndexStatus = options.onIndexStatus

    this.appendGlossaryEntryFn =
      options.appendGlossaryEntry ??
      ((entry) => {
        appendJsonlLineSync(this.glossaryPath, entry)
      })
    this.writeObsidianEntryFn =
      options.writeObsidianEntry ??
      ((entry, obsidianSettings) => {
        this.obsidianSink.writeEntry(entry, obsidianSettings)
      })
    this.upsertSqliteEntryFn =
      options.upsertSqliteEntry ??
      ((entry) => {
        this.sqliteIndex.upsert(entry)
      })

    fs.mkdirSync(this.userDataDir, { recursive: true })
  }

  /**
   * 启动加载、存储健康检查、损坏 sink-retry 重建、崩溃恢复重放与过期草稿清理（AC-37 / AC-51 / AC-69）。
   */
  initializeAndRecover(): KnowledgeStatus {
    this.loadGlossaryFromDisk()
    this.loadDraftsFromDisk()
    this.initSqliteOnStartup()
    // 磁盘基础状态加载完毕即置位 initialized，防止后续只读接口因清理写盘失败反复重入启动恢复与重放
    this.initialized = true
    this.loadAndRecoverSinkRetry()
    this.replayPendingAndFailedOnStartup()
    try {
      this.runRetentionCleanup()
    } catch (err) {
      this.draftStoreOk = false
      this.logger?.warn('knowledge', {
        code: 'E_DRAFT_STORE_FAILED',
        message: `启动过期草稿清理写盘失败，已降级继续运行：${err instanceof Error ? err.message : String(err)}`,
      })
    }

    const status = this.getStatus()
    this.onIndexStatus?.(status)
    return status
  }

  close(): void {
    this.sqliteIndex.close()
  }

  getStatus(): KnowledgeStatus {
    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    let pendingDraftCount = 0
    for (const draft of this.drafts.values()) {
      if (
        draft.status === 'draft' ||
        draft.status === 'approved' ||
        draft.status === 'partial' ||
        draft.status === 'failed'
      ) {
        pendingDraftCount += 1
      }
    }

    return {
      jsonlPath: this.glossaryPath,
      jsonlOk: this.jsonlOk,
      draftStoreOk: this.draftStoreOk,
      sinkRetryOk: this.sinkRetryOk,
      sqliteEnabled: knowledgeSettings.sqlite.enabled && this.sqliteIndex.isAvailable(),
      sqlitePath: this.sqliteIndex.getPath(),
      indexVersion: this.sqliteIndex.getIndexVersion(),
      entryCount: this.entries.size,
      draftCount: pendingDraftCount,
      incompleteSinkCount: this.retryRecords.size,
      lastRebuiltAt: this.lastRebuiltAt,
    }
  }

  // ==================== 草稿生命周期 ====================

  /**
   * 首轮模型动作完成后自动生成 draftKind = 'auto' 草稿（AC-13 / AC-54 / AC-72）。
   * 仅写入草稿队列，绝不触碰 JSONL / Obsidian / SQLite。
   */
  createAutoDraft(input: CreateDraftInput): DraftEntryView {
    this.ensureInitialized()

    const sanitizedAnswer = stripOcrTextFromAnswer(input.answer)
    const initialReview = buildInitialDraftReview({
      answer: sanitizedAnswer,
      selectionFallbackTerm: input.selectionFallbackTerm,
      sourceUrl: input.sourceUrl,
      preferAnswerContent: false,
    })
    const duplicate = this.findEntryByDedupeKey(
      buildDedupeKey(initialReview.term, initialReview.domain),
    )

    const review = duplicate
      ? buildInitialDraftReview({
          answer: sanitizedAnswer,
          selectionFallbackTerm: input.selectionFallbackTerm,
          sourceUrl: input.sourceUrl,
          existingDuplicate: duplicate,
          preferAnswerContent: false,
        })
      : initialReview

    const nowIso = this.now().toISOString()
    // 仅当 sourceRequestId 非空且已有未提交 draft 自动草稿时原地刷新；先判复用再检满队容量
    let existingAutoDraft: DraftEntry | null = null
    if (input.sourceRequestId) {
      for (const candidate of this.drafts.values()) {
        if (
          candidate.sourceRequestId === input.sourceRequestId &&
          candidate.draftKind === 'auto' &&
          candidate.status === 'draft'
        ) {
          existingAutoDraft = candidate
          break
        }
      }
    }
    if (!existingAutoDraft) {
      this.ensureDraftCapacityForNew()
    }

    const draft: DraftEntry = {
      id: existingAutoDraft ? existingAutoDraft.id : randomUUID(),
      status: 'draft',
      draftKind: 'auto',
      baseRequestId: input.baseRequestId,
      sourceRequestId: input.sourceRequestId,
      action: input.action,
      answer: sanitizedAnswer,
      review,
      sinkTargets: [],
      sourceApp: input.sourceApp,
      sourceTitle: input.sourceTitle,
      sourceUrl: input.sourceUrl,
      capturedAt: input.capturedAt,
      createdAt: existingAutoDraft ? existingAutoDraft.createdAt : nowIso,
      updatedAt: nowIso,
      model: input.model,
      duplicateOf: duplicate ? duplicate.id : null,
      mergeMode: duplicate ? 'merge' : 'create',
      reviewedAt: null,
    }

    this.persistDraftAppend(draft)
    this.notifyIndexStatus()
    return toDraftEntryView(draft)
  }

  /**
   * 结果面板点击“更新术语”创建或复用修订草稿（AC-54 / AC-63）：
   * 1. 先查 sourceRequestId === requestId 且 status === 'draft' 的草稿
   * 2. 再查同一 baseRequestId 且 status === 'draft' 的草稿
   * 3. 命中则复用 id 与 createdAt，刷新 answer/review/duplicateOf/mergeMode，设为 revision
   * 4. 未命中（如旧草稿已 approved/written/rejected）则新建 revision 草稿
   */
  createOrUpdateRevisionDraft(input: CreateDraftInput): { draftId: string; draft: DraftEntryView } {
    this.ensureInitialized()
    const sanitizedAnswer = stripOcrTextFromAnswer(input.answer)
    const nowIso = this.now().toISOString()

    const existing = this.findReusableDraftForRevision(input.sourceRequestId, input.baseRequestId)

    const initialReview = buildInitialDraftReview({
      answer: sanitizedAnswer,
      selectionFallbackTerm: input.selectionFallbackTerm,
      sourceUrl: input.sourceUrl,
      preferAnswerContent: true,
    })
    const duplicate = this.findEntryByDedupeKey(
      buildDedupeKey(initialReview.term, initialReview.domain),
    )

    const review = duplicate
      ? buildInitialDraftReview({
          answer: sanitizedAnswer,
          selectionFallbackTerm: input.selectionFallbackTerm,
          sourceUrl: input.sourceUrl,
          existingDuplicate: duplicate,
          preferAnswerContent: true,
        })
      : initialReview

    if (existing) {
      const updated: DraftEntry = {
        ...existing,
        draftKind: 'revision',
        baseRequestId: input.baseRequestId,
        sourceRequestId: input.sourceRequestId,
        action: input.action,
        answer: sanitizedAnswer,
        review,
        sourceApp: input.sourceApp,
        sourceTitle: input.sourceTitle,
        sourceUrl: input.sourceUrl,
        capturedAt: input.capturedAt,
        updatedAt: nowIso,
        model: input.model,
        duplicateOf: duplicate ? duplicate.id : null,
        mergeMode: duplicate ? 'merge' : 'create',
      }
      this.persistDraftAppend(updated)
      this.notifyIndexStatus()
      return { draftId: updated.id, draft: toDraftEntryView(updated) }
    }

    this.ensureDraftCapacityForNew()
    const created: DraftEntry = {
      id: randomUUID(),
      status: 'draft',
      draftKind: 'revision',
      baseRequestId: input.baseRequestId,
      sourceRequestId: input.sourceRequestId,
      action: input.action,
      answer: sanitizedAnswer,
      review,
      sinkTargets: [],
      sourceApp: input.sourceApp,
      sourceTitle: input.sourceTitle,
      sourceUrl: input.sourceUrl,
      capturedAt: input.capturedAt,
      createdAt: nowIso,
      updatedAt: nowIso,
      model: input.model,
      duplicateOf: duplicate ? duplicate.id : null,
      mergeMode: duplicate ? 'merge' : 'create',
      reviewedAt: null,
    }
    this.persistDraftAppend(created)
    this.notifyIndexStatus()
    return { draftId: created.id, draft: toDraftEntryView(created) }
  }

  /**
   * 已收录术语详情点击“编辑后重新审核”（6.7.1 / AC-42）：
   * 按原条目快照初始化 review / answer / source，duplicateOf 指向原条目，mergeMode = 'merge'。
   */
  createDraftFromEntry(entryId: string): { draftId: string; draft: DraftEntryView } {
    this.ensureInitialized()
    const entry = this.entries.get(entryId)
    if (!entry) {
      throw new GlossaeError('E_ENTRY_NOT_FOUND', `未找到指定术语条目：${entryId}`)
    }

    this.ensureDraftCapacityForNew()
    const nowIso = this.now().toISOString()

    const displayAnswer: Omit<AnswerPayload, 'ocrText'> = {
      title: entry.term,
      kind: entry.kind,
      coreMeaning: entry.coreMeaning,
      keyPoints: [...entry.keyPoints],
      evidenceSpan: entry.evidenceQuote,
      confidence: entry.confidence,
      alternatives: [...entry.alternatives],
      domain: entry.domain,
    }

    const draft: DraftEntry = {
      id: randomUUID(),
      status: 'draft',
      draftKind: 'revision',
      baseRequestId: null,
      sourceRequestId: null,
      action: entry.action,
      answer: displayAnswer,
      review: {
        term: entry.term,
        domain: entry.domain,
        ...(entry.site ? { site: entry.site } : {}),
        coreMeaning: entry.coreMeaning,
        keyPoints: [...entry.keyPoints],
        evidenceQuote: entry.evidenceQuote,
      },
      sinkTargets: [],
      sourceApp: entry.sourceApp,
      sourceTitle: entry.sourceTitle,
      sourceUrl: entry.sourceUrl,
      capturedAt: entry.capturedAt,
      createdAt: nowIso,
      updatedAt: nowIso,
      model: entry.model,
      duplicateOf: entry.id,
      editingEntryId: entry.id,
      mergeMode: 'merge',
      reviewedAt: null,
    }

    this.persistDraftAppend(draft)
    this.notifyIndexStatus()
    return { draftId: draft.id, draft: toDraftEntryView(draft) }
  }

  /**
   * 知识库手动添加词条入口：构造用户自主编写的草稿（走统一校验、去重与多目标写入管线）。
   */
  createManualDraft(input: {
    term: string
    domain?: string | null
    site?: string | null
    coreMeaning: string
    keyPoints?: string[]
    evidenceQuote?: string
    mergeMode?: MergeMode
  }): { draftId: string; draft: DraftEntryView } {
    this.ensureInitialized()

    const nowIso = this.now().toISOString()
    const term = input.term.trim()
    const domain = normalizeDomain(input.domain)
    const site = normalizeSite(input.site)
    const coreMeaning = input.coreMeaning.trim()
    const keyPoints = (input.keyPoints ?? []).map((item) => item.trim()).filter(Boolean)
    const evidenceQuote = (input.evidenceQuote ?? '').trim()

    const duplicate = normalizeTerm(term)
      ? this.findEntryByDedupeKey(buildDedupeKey(term, domain))
      : null
    // 禁止产生 mergeMode: 'merge' 但 duplicateOf: null 的非法草稿
    const mergeMode: MergeMode = duplicate ? (input.mergeMode ?? 'merge') : 'create'

    const reviewError = validateDraftReview({
      draftId: '__manual__',
      review: {
        term,
        domain,
        ...(site !== null ? { site } : {}),
        coreMeaning,
        keyPoints,
        evidenceQuote,
      },
      mergeMode,
      duplicateOf: duplicate ? duplicate.id : null,
      duplicateEntryDomain: duplicate ? duplicate.domain : null,
    })
    if (reviewError) {
      throw new GlossaeError('E_REVIEW_INVALID', reviewError.message, {
        details: { fieldError: reviewError },
      })
    }

    // 校验通过后再检查并回收容量，避免非法输入产生删除既有终态草稿的副作用
    this.ensureDraftCapacityForNew()

    const displayAnswer: Omit<AnswerPayload, 'ocrText'> = {
      title: term,
      kind: 'term',
      coreMeaning,
      keyPoints: [...keyPoints],
      evidenceSpan: evidenceQuote,
      confidence: 'high',
      alternatives: [],
      domain,
    }

    const draft: DraftEntry = {
      id: randomUUID(),
      status: 'draft',
      draftKind: 'revision',
      baseRequestId: null,
      sourceRequestId: null,
      action: 'explain',
      answer: displayAnswer,
      review: {
        term,
        domain,
        ...(site !== null ? { site } : {}),
        coreMeaning,
        keyPoints,
        evidenceQuote,
      },
      sinkTargets: [],
      sourceApp: 'Glossae',
      sourceTitle: '手动添加',
      sourceUrl: null,
      capturedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      model: 'manual',
      duplicateOf: duplicate ? duplicate.id : null,
      mergeMode,
      reviewedAt: null,
    }

    this.persistDraftAppend(draft)
    this.notifyIndexStatus()
    return { draftId: draft.id, draft: toDraftEntryView(draft) }
  }

  /**
   * 对待审核草稿按当前已收录词库实时刷新 duplicateOf / mergeMode：
   * 防止同词同域草稿 A 先入库后，此前生成的草稿 B 仍持有陈旧 duplicateOf=null 导致审核窗隐藏合并切换或批量审批失败。
   * 注意：不原地修改 draft.review.site，避免只读查询引起 80 字符越界或改域新建时的跨词条站点污染；
   * 双站点并集保留统一在合并写入 buildGlossaryEntryFromDraft 时完成。
   */
  private syncLiveDuplicateState(draft: DraftEntry): DraftEntry {
    if (draft.status !== 'draft' || draft.editingEntryId) {
      return draft
    }
    const normalized = normalizeTerm(draft.review.term)
    const matched = normalized
      ? this.findEntryByDedupeKey(buildDedupeKey(draft.review.term, draft.review.domain))
      : null

    if (matched) {
      if (draft.duplicateOf === matched.id) {
        return draft
      }
      const next: DraftEntry = {
        ...draft,
        duplicateOf: matched.id,
        mergeMode: 'merge',
      }
      this.drafts.set(next.id, next)
      return next
    }

    if (draft.duplicateOf !== null) {
      const next: DraftEntry = {
        ...draft,
        duplicateOf: null,
        mergeMode: 'create',
      }
      this.drafts.set(next.id, next)
      return next
    }
    return draft
  }

  listDrafts(status?: DraftStatus): DraftEntryView[] {
    this.ensureInitialized()
    const list: DraftEntry[] = []
    for (const draft of this.drafts.values()) {
      if (!status || draft.status === status) {
        list.push(this.syncLiveDuplicateState(draft))
      }
    }
    list.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return list.map((item) => toDraftEntryView(item))
  }

  getDraft(draftId: string): DraftEntryView {
    this.ensureInitialized()
    const draft = this.drafts.get(draftId)
    if (!draft) {
      throw new GlossaeError('E_DRAFT_NOT_FOUND', `未找到指定草稿：${draftId}`)
    }
    return toDraftEntryView(this.syncLiveDuplicateState(draft))
  }

  hasDraft(draftId: string): boolean {
    this.ensureInitialized()
    return this.drafts.has(draftId)
  }

  /**
   * 审核窗口编辑草稿字段并实时重算 duplicateOf 与 mergeMode（AC-54 / AC-68）：
   * - 仅允许 status === 'draft' 修改
   * - 修改 term 或 domain 后按最新去重键重新查重：命中保留选择（新命中且未传 mergeMode 默认 merge），未命中清空 duplicateOf 并置为 create
   */
  updateDraft(draftId: string, patch: DraftPatch): DraftEntryView {
    this.ensureInitialized()
    const existing = this.drafts.get(draftId)
    if (!existing) {
      throw new GlossaeError('E_DRAFT_NOT_FOUND', `未找到指定草稿：${draftId}`)
    }
    if (existing.status !== 'draft') {
      throw new GlossaeError('E_DRAFT_STATE', `当前草稿状态为 ${existing.status}，不允许编辑`)
    }

    const nextSite = patch.site !== undefined ? normalizeSite(patch.site) : existing.review.site
    const nextReview = {
      term: patch.term !== undefined ? patch.term : existing.review.term,
      domain: patch.domain !== undefined ? normalizeDomain(patch.domain) : existing.review.domain,
      ...(nextSite !== undefined ? { site: nextSite } : {}),
      coreMeaning:
        patch.coreMeaning !== undefined ? patch.coreMeaning : existing.review.coreMeaning,
      keyPoints:
        patch.keyPoints !== undefined ? [...patch.keyPoints] : [...existing.review.keyPoints],
      evidenceQuote:
        patch.evidenceQuote !== undefined ? patch.evidenceQuote : existing.review.evidenceQuote,
    }

    const dedupeKey = buildDedupeKey(nextReview.term, nextReview.domain)
    const matchedEntry = normalizeTerm(nextReview.term)
      ? this.findEntryByDedupeKey(dedupeKey)
      : null

    let nextMergeMode: MergeMode = patch.mergeMode ?? existing.mergeMode
    let nextDuplicateOf: string | null = matchedEntry ? matchedEntry.id : null
    if (
      existing.editingEntryId &&
      nextMergeMode === 'merge' &&
      this.entries.has(existing.editingEntryId)
    ) {
      // 原地编辑已有词条时始终锚定原条目 ID，绝不因修改术语/领域撞键而静默改写其他词条；
      // 真正撞键时由 validateDraftForApprove 明确拦截并提示修改领域标签。
      nextDuplicateOf = existing.editingEntryId
    } else if (!matchedEntry) {
      nextMergeMode = 'create'
    } else if (!existing.duplicateOf && patch.mergeMode === undefined) {
      nextMergeMode = 'merge'
    }

    const updated: DraftEntry = {
      ...existing,
      review: nextReview,
      duplicateOf: nextDuplicateOf,
      mergeMode: nextMergeMode,
      updatedAt: this.now().toISOString(),
    }

    this.persistDraftAppend(updated)
    return toDraftEntryView(updated)
  }

  /**
   * 单条丢弃 / 结束处理（6.7.1 / AC-54 / AC-63）。
   */
  rejectDraft(draftId: string): DraftEntryView {
    this.ensureInitialized()
    const draft = this.drafts.get(draftId)
    if (!draft) {
      throw new GlossaeError('E_DRAFT_NOT_FOUND', `未找到指定草稿：${draftId}`)
    }
    const rejectability = this.checkDraftRejectability(draft)
    if (!rejectability.allowed) {
      throw new GlossaeError(
        'E_DRAFT_STATE',
        `当前草稿状态不允许放弃（原因：${rejectability.reason}）`,
        { details: { reason: rejectability.reason } },
      )
    }

    const updated: DraftEntry = {
      ...draft,
      status: 'rejected',
      updatedAt: this.now().toISOString(),
    }
    this.persistDraftAppend(updated)
    this.removeRetryRecordForDraft(draft.id)
    this.notifyIndexStatus()
    return toDraftEntryView(updated)
  }

  /**
   * 批量丢弃 / 结束处理（AC-63）：按输入顺序去重，受保护条目返回 skips。
   */
  rejectDraftsBatch(draftIds: readonly string[]): {
    rejected: number
    skipped: number
    skips: DraftSkipReason[]
  } {
    this.ensureInitialized()
    const uniqueIds = deduplicateIdsInOrder(draftIds)
    let rejected = 0
    const skips: DraftSkipReason[] = []

    for (const draftId of uniqueIds) {
      const draft = this.drafts.get(draftId)
      if (!draft) {
        skips.push({ draftId, reason: 'notFound' })
        continue
      }
      const check = this.checkDraftRejectability(draft)
      if (!check.allowed) {
        skips.push({ draftId, reason: check.reason })
        continue
      }

      const updated: DraftEntry = {
        ...draft,
        status: 'rejected',
        updatedAt: this.now().toISOString(),
      }
      this.persistDraftAppend(updated)
      this.removeRetryRecordForDraft(draft.id)
      rejected += 1
    }

    if (rejected > 0) {
      this.notifyIndexStatus()
    }
    return { rejected, skipped: skips.length, skips }
  }

  /**
   * 清理终态草稿（仅允许 written 与 rejected，AC-69），原子重写 drafts.jsonl。
   */
  purgeDrafts(draftIds: readonly string[]): {
    purged: number
    skipped: number
    skips: DraftSkipReason[]
  } {
    this.ensureInitialized()
    const uniqueIds = deduplicateIdsInOrder(draftIds)
    const toPurgeIds: string[] = []
    const skips: DraftSkipReason[] = []

    for (const draftId of uniqueIds) {
      const draft = this.drafts.get(draftId)
      if (!draft) {
        skips.push({ draftId, reason: 'notFound' })
        continue
      }
      if (!canPurgeDraft(draft.status)) {
        skips.push({ draftId, reason: 'notPurgeable' })
        continue
      }
      toPurgeIds.push(draftId)
    }

    if (toPurgeIds.length > 0) {
      // 先完成原子落盘再删除内存状态，避免磁盘写失败造成内存与 drafts.jsonl 分叉
      const remaining = Array.from(this.drafts.values()).filter((d) => !toPurgeIds.includes(d.id))
      this.rewriteDraftsAtomically(remaining)
      for (const draftId of toPurgeIds) {
        this.drafts.delete(draftId)
      }
      this.notifyIndexStatus()
    }
    return { purged: toPurgeIds.length, skipped: skips.length, skips }
  }

  // ==================== 审核确认、多目标写入与重试 ====================

  /**
   * 单条或批量确认写入（6.7.1 / 6.7.4 / AC-14 / AC-17 / AC-27 / AC-60 / AC-68）：
   * - 只处理 status === 'draft'，其他状态计入 skipped
   * - 逐条校验字段并实时复验去重键，校验失败进入 invalid 且保持 draft，不阻断同批其他草稿
   * - 校验通过后冻结启用目标集合、持久化 approved、写入 sink-retry 意图，再按 jsonl → obsidian → sqlite 顺序执行
   */
  approveDrafts(
    draftIds: readonly string[],
    options?: { autoApproved?: boolean },
  ): {
    reports: SinkReport[]
    skipped: number
    invalid: ReviewFieldError[]
  } {
    this.ensureInitialized()
    const uniqueIds = deduplicateIdsInOrder(draftIds)
    const reports: SinkReport[] = []
    const invalid: ReviewFieldError[] = []
    let skipped = 0

    for (const draftId of uniqueIds) {
      const rawDraft = this.drafts.get(draftId)
      if (!rawDraft || rawDraft.status !== 'draft') {
        skipped += 1
        continue
      }

      // 同批包含多条同词同域旧草稿（或他处已先入库）时，对陈旧 duplicateOf 实时刷新，同时保留用户显式切回 create 的碰撞拦截
      const draft = this.syncLiveDuplicateState(rawDraft)

      const validationErr = this.validateDraftForApprove(draft)
      if (validationErr) {
        invalid.push(validationErr)
        continue
      }

      const report = this.approveValidatedDraft(draft, options)
      reports.push(report)
    }

    if (reports.length > 0) {
      this.notifyIndexStatus()
    }
    return { reports, skipped, invalid }
  }

  /**
   * 手动重试指定 entryId 的未完成或被阻断目标（6.7.4 / AC-37）。
   * 若存在多条尚未写入 JSONL 的合并失败记录，按 snapshot.updatedAt 升序逐条基于最新 JSONL 快照重合并，
   * 避免逆序先落盘最新记录导致较早合并草稿被永久终止并丢失其出现记录与修订。
   */
  retrySink(entryId: string): SinkReport {
    this.ensureInitialized()
    const candidates = this.listRetryRecordsByEntryId(entryId).filter((rec) =>
      rec.targets.some(
        (t) => t.status === 'failed' || t.status === 'blocked' || t.status === 'pending',
      ),
    )
    if (candidates.length === 0) {
      throw new GlossaeError('E_SINK_STATE', `条目 ${entryId} 没有可重试的写入目标`)
    }

    const jsonlPending = candidates
      .filter((rec) => rec.targets.find((t) => t.sink === 'jsonl')?.status !== 'ok')
      .sort((a, b) => Date.parse(a.snapshot.updatedAt) - Date.parse(b.snapshot.updatedAt))
    // JSONL 已 ok 但派生目标仍失败的记录必须一并重试，否则会在批处理分支被永久跳过。
    const derivedOnly = candidates.filter(
      (rec) =>
        rec.targets.find((t) => t.sink === 'jsonl')?.status === 'ok' &&
        rec.targets.some(
          (t) => t.sink !== 'jsonl' && (t.status === 'failed' || t.status === 'pending'),
        ),
    )

    if (jsonlPending.length > 1 || derivedOnly.length > 0) {
      let lastReport: SinkReport | null = null
      for (const retry of jsonlPending) {
        if (!this.retryRecords.has(retry.draftId)) continue
        const currentInJsonl = this.entries.get(retry.entryId)
        if (
          currentInJsonl &&
          currentInJsonl.draftId !== retry.draftId &&
          Date.parse(currentInJsonl.updatedAt) < Date.parse(retry.snapshot.updatedAt)
        ) {
          const sourceDraft = this.drafts.get(retry.draftId)
          const snapshotHasCurrent =
            retry.snapshot.occurrences.some((occ) => occ.draftId === currentInJsonl.draftId) ||
            retry.snapshot.revisions.some((rev) => rev.sourceDraftId === currentInJsonl.draftId)
          if (sourceDraft && !snapshotHasCurrent) {
            const prevMs = Date.parse(currentInJsonl.updatedAt)
            const origMs = Date.parse(retry.snapshot.updatedAt)
            const mergedTs = new Date(
              Math.max(
                Number.isFinite(origMs) ? origMs : Date.now(),
                (Number.isFinite(prevMs) ? prevMs : Date.now()) + 1,
              ),
            ).toISOString()
            retry.snapshot = buildGlossaryEntryFromDraft({
              draft: sourceDraft,
              existingEntry: currentInJsonl,
              entryId: currentInJsonl.id,
              occurrenceId: randomUUID(),
              revisionId: randomUUID(),
              reviewedAt: mergedTs,
            })
            retry.updatedAt = this.now().toISOString()
            this.persistSinkRetrySafe()
          }
        }
        lastReport = this.executeSinkPipeline(retry, { includeBlocked: true })
        const jsonlRes = lastReport.results.find((r) => r.sink === 'jsonl')
        if (jsonlRes && jsonlRes.status !== 'ok') {
          break
        }
      }
      // JSONL 真相源已就绪的记录最后执行；executeSinkPipeline 会把快照升级到最新已落盘版本，
      // 因此即便前面的 JSONL 重放失败中断，也不会用旧内容覆盖派生目标。
      for (const retry of derivedOnly) {
        if (!this.retryRecords.has(retry.draftId)) continue
        lastReport = this.executeSinkPipeline(retry, { includeBlocked: true })
      }
      this.notifyIndexStatus()
      if (lastReport) return lastReport
      throw new GlossaeError('E_SINK_STATE', `条目 ${entryId} 没有可重试的写入目标`)
    }

    // 优先选择仍存在 failed/pending 目标的记录（避免仅剩 blocked 的历史记录饿死待重试的新草稿），
    // 同优先级下按 updatedAt 降序选择最新记录
    candidates.sort((a, b) => {
      const aActive = a.targets.some((t) => t.status === 'failed' || t.status === 'pending') ? 1 : 0
      const bActive = b.targets.some((t) => t.status === 'failed' || t.status === 'pending') ? 1 : 0
      if (aActive !== bActive) return bActive - aActive
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    })
    const retry = candidates[0]!

    const report = this.executeSinkPipeline(retry, { includeBlocked: true })
    this.notifyIndexStatus()
    return report
  }

  /**
   * 停止重试指定 entryId 的未完成目标（6.7.4 / AC-63）：
   * - 要求对应草稿为 partial 且存在 pending 或 failed 目标
   * - 把 pending/failed 标记为 blocked，保留 ok 目标与 JSONL 条目，草稿保持 partial
   */
  stopRetry(entryId: string): SinkReport {
    this.ensureInitialized()
    const allForEntry = this.listRetryRecordsByEntryId(entryId)
    if (allForEntry.length === 0) {
      throw new GlossaeError('E_SINK_STATE', `条目 ${entryId} 不存在未完成的写入记录`)
    }
    const partialRecords = allForEntry.filter(
      (rec) => this.drafts.get(rec.draftId)?.status === 'partial',
    )
    if (partialRecords.length === 0) {
      throw new GlossaeError('E_SINK_STATE', '仅 partial 状态的词条支持停止重试')
    }
    const stoppable = partialRecords
      .filter((rec) => rec.targets.some((t) => t.status === 'pending' || t.status === 'failed'))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    if (stoppable.length === 0) {
      throw new GlossaeError('E_SINK_STATE', '当前没有未完成的写入目标可停止重试')
    }

    const nowIso = this.now().toISOString()
    const previousSnapshots = stoppable.map((retry) => ({
      retry,
      updatedAt: retry.updatedAt,
      targets: retry.targets.map((t) => ({ ...t })),
    }))
    for (const retry of stoppable) {
      for (const target of retry.targets) {
        if (target.status === 'pending' || target.status === 'failed') {
          target.status = 'blocked'
          target.code = target.code ?? 'E_SINK_BLOCKED'
        }
      }
      retry.updatedAt = nowIso
    }
    try {
      this.persistSinkRetryAtomically()
    } catch (err) {
      // 持久化失败时回滚内存态，防止内存 blocked 与磁盘 failed 分叉
      for (const snap of previousSnapshots) {
        snap.retry.updatedAt = snap.updatedAt
        snap.retry.targets = snap.targets
      }
      throw err
    }

    let primaryReport: SinkReport | null = null
    for (const retry of stoppable) {
      const report = this.buildSinkReport(retry)
      if (!primaryReport) primaryReport = report
      this.onSinkStatus?.(report)
    }
    return primaryReport!
  }

  /**
   * 获取指定草稿当前的写入目标状态报告（9.6）。
   */
  getSinkStatus(draftId: string): SinkReport | null {
    this.ensureInitialized()
    const draft = this.drafts.get(draftId)
    if (!draft) return null

    const retry = this.findRetryRecordByDraftId(draftId)
    if (retry) {
      return this.buildSinkReport(retry)
    }

    if (draft.status === 'written') {
      const matchedEntry = this.findEntryByDraftId(draftId)
      const entryId = matchedEntry?.id ?? draft.duplicateOf ?? draft.id
      const targets: SinkTarget[] = draft.sinkTargets.length > 0 ? draft.sinkTargets : ['jsonl']
      const updatedAt = draft.reviewedAt ?? draft.updatedAt
      const isAutoApproved = Boolean(draft.autoApproved || matchedEntry?.autoApproved)
      return {
        entryId,
        draftId: draft.id,
        updatedAt,
        ...(isAutoApproved ? { autoApproved: true } : {}),
        results: targets.map((sink) => ({
          sink,
          status: 'ok',
          attempts: 1,
          updatedAt,
          retryQueued: false,
        })),
      }
    }

    return null
  }

  // ==================== 知识库检索、查询、回灌与索引重建 ====================

  /**
   * 检索已收录术语：优先使用 SQLite FTS5，索引不可用或停用时自动回退 JSONL 线性扫描（AC-16 / AC-51）。
   */
  searchEntries(query: string, domain?: string): GlossaryEntry[] {
    this.ensureInitialized()
    return this.listEntries({ query, domain, limit: 200, offset: 0 })
  }

  listEntries(params: {
    query?: string
    domain?: string
    limit: number
    offset: number
  }): GlossaryEntry[] {
    this.ensureInitialized()
    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    if (knowledgeSettings.sqlite.enabled && this.sqliteIndex.isAvailable()) {
      try {
        return this.sqliteIndex.search(params)
      } catch {
        // AC-51：SQLite 查询异常时静默回退到 JSONL 线性扫描
      }
    }
    return this.searchInMemoryEntries(params)
  }

  getEntry(entryId: string): GlossaryEntry {
    this.ensureInitialized()
    const entry = this.entries.get(entryId)
    if (!entry) {
      throw new GlossaeError('E_ENTRY_NOT_FOUND', `未找到指定术语条目：${entryId}`)
    }
    return entry
  }

  /**
   * 6.7.5 术语回灌：解释动作前按 normalizedTerm 查本地高/中置信度匹配条目（最多 3 条）。
   */
  lookupFeedbackEntries(rawTerm: string): GlossaryEntry[] {
    this.ensureInitialized()
    const normalized = normalizeTerm(rawTerm)
    if (!normalized) return []

    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    let matched: GlossaryEntry[] = []

    if (knowledgeSettings.sqlite.enabled && this.sqliteIndex.isAvailable()) {
      try {
        matched = this.sqliteIndex.lookupByNormalizedTerm(normalized)
      } catch {
        matched = []
      }
    }

    if (matched.length === 0) {
      for (const entry of this.entries.values()) {
        if (entry.normalizedTerm === normalized) {
          matched.push(entry)
        }
      }
    }

    return matched
      .filter(
        (item) =>
          !item.autoApproved && (item.confidence === 'high' || item.confidence === 'medium'),
      )
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 3)
  }

  /**
   * 响应设置中 SQLite 开关的热切换：开启时通过统一自愈入口打开并按需同步索引，关闭时释放句柄并通知状态变更。
   */
  syncSqliteSetting(enabled: boolean): KnowledgeStatus {
    this.ensureInitialized()
    if (!enabled) {
      this.sqliteIndex.close()
      const status = this.getStatus()
      this.onIndexStatus?.(status)
      return status
    }

    this.openAndSyncSqliteIndex({ reconcileRetries: true, logContext: 'setting' })
    const status = this.getStatus()
    this.onIndexStatus?.(status)
    return status
  }

  private reconcileSqliteRetriesAfterRebuild(): void {
    let retryChanged = false
    try {
      for (const [draftKey, record] of Array.from(this.retryRecords.entries())) {
        const jsonlOk = record.targets.find((t) => t.sink === 'jsonl')?.status === 'ok'
        const currentEntry = this.entries.get(record.entryId)
        const sqliteTarget = record.targets.find((t) => t.sink === 'sqlite')
        if (
          jsonlOk &&
          sqliteTarget &&
          sqliteTarget.status !== 'ok' &&
          currentEntry &&
          Date.parse(currentEntry.updatedAt) >= Date.parse(record.snapshot.updatedAt)
        ) {
          sqliteTarget.status = 'ok'
          delete sqliteTarget.code
          record.updatedAt = this.now().toISOString()
          retryChanged = true
          if (record.targets.every((t) => t.status === 'ok')) {
            const transitioned = this.transitionDraftAfterSinksSafe(record.draftId, 'written')
            if (transitioned) {
              this.retryRecords.delete(draftKey)
            }
          }
          this.onSinkStatus?.(this.buildSinkReport(record))
        }
      }
    } finally {
      if (retryChanged) {
        this.persistSinkRetrySafe()
      }
    }
  }

  /**
   * 从 JSONL 全量重建 SQLite FTS5 索引并推送 knowledge:indexStatus（6.7.7 / AC-51）。
   */
  rebuildIndex(): KnowledgeStatus {
    this.ensureInitialized()
    this.loadGlossaryFromDisk()
    if (this.glossaryLoadReadOnly) {
      throw new GlossaeError(
        'E_STORE_CORRUPT',
        '读取 glossary.jsonl 时发生文件系统异常，为防止清空现有 SQLite 索引已暂停重建，请检查文件权限后重试',
      )
    }

    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    if (knowledgeSettings.sqlite.enabled) {
      let opened = this.sqliteIndex.open()
      if (!opened.ok) {
        opened = this.sqliteIndex.resetCorruptDatabase()
      }
      if (!opened.ok) {
        throw new GlossaeError('E_SINK_WRITE_FAILED', '无法打开或重建 SQLite 索引数据库')
      }
      const allEntries = Array.from(this.entries.values())
      try {
        this.sqliteIndex.rebuild(allEntries)
      } catch {
        const recovered = this.sqliteIndex.resetCorruptDatabase()
        if (!recovered.ok) {
          throw new GlossaeError('E_SINK_WRITE_FAILED', 'SQLite 索引损坏且重建失败')
        }
        try {
          this.sqliteIndex.rebuild(allEntries)
        } catch (err) {
          // 二次重建失败时必须关闭刚重置的空库，使查询平滑回退 JSONL 线性扫描而非持续返回空列表
          this.sqliteIndex.close()
          throw new GlossaeError(
            'E_SINK_WRITE_FAILED',
            `SQLite 索引重建失败：${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      this.lastRebuiltAt = this.now().toISOString()

      // 全量重建成功后，仅对 JSONL 已落盘且版本不早于当前重建快照的重试记录收敛 sqlite 目标
      this.reconcileSqliteRetriesAfterRebuild()
    } else {
      this.lastRebuiltAt = this.now().toISOString()
    }

    const status = this.getStatus()
    this.onIndexStatus?.(status)
    return status
  }

  // ==================== 内部核心流程 ====================

  private ensureInitialized(): void {
    if (!this.initialized) {
      this.initializeAndRecover()
    }
  }

  private backupFileBeforeRepair(filePath: string, prefix: string): boolean {
    try {
      if (!fs.existsSync(filePath)) return true
      const ts = this.now().toISOString().replace(/[:.]/g, '-')
      const backupPath = path.join(path.dirname(filePath), `${prefix}.corrupt-${ts}.jsonl`)
      fs.copyFileSync(filePath, backupPath)
      return true
    } catch {
      return false
    }
  }

  private loadGlossaryFromDisk(): void {
    try {
      const read = readJsonlLatestWinsSync(this.glossaryPath, isValidGlossaryRecord)
      const normalizedEntries = new Map<string, GlossaryEntry>()
      for (const [id, entry] of read.items.entries()) {
        // 兼容历史 normalizeTerm 规则升级（如保留成对尾部闭括号），确保旧词条术语回灌与检索即时生效
        const canonicalNormalized = normalizeTerm(entry.term)
        if (canonicalNormalized && entry.normalizedTerm !== canonicalNormalized) {
          normalizedEntries.set(id, { ...entry, normalizedTerm: canonicalNormalized })
        } else {
          normalizedEntries.set(id, entry)
        }
      }
      this.entries = normalizedEntries
      this.jsonlOk = read.corruptLines === 0
      this.glossaryLoadReadOnly = false
      if (read.ignoredTrailingHalfLine) {
        // 若同时存在中间损坏行，先留存备份再重写，防止可抢救损坏记录被无备份擦除
        const safeToRewrite =
          read.corruptLines === 0 || this.backupFileBeforeRepair(this.glossaryPath, 'glossary')
        if (safeToRewrite) {
          this.rewriteGlossaryAtomically()
        }
      }
      if (read.corruptLines > 0) {
        this.logger?.error('knowledge', {
          code: 'E_STORE_CORRUPT',
          message: `glossary.jsonl 跳过 ${read.corruptLines} 行损坏记录`,
        })
      }
    } catch (err) {
      // 启动首次读失败清空未初始化映射；运行期重建读失败保留内存中已有健康条目
      if (!this.initialized) {
        this.entries = new Map()
      }
      this.jsonlOk = false
      this.glossaryLoadReadOnly = true
      this.logger?.error('knowledge', {
        code: 'E_STORE_CORRUPT',
        message: `读取 glossary.jsonl 失败，已启用只读保护防止清空索引或破坏去重：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  private loadDraftsFromDisk(): void {
    let read: ReturnType<typeof readJsonlLatestWinsSync<DraftEntry>>
    try {
      read = readJsonlLatestWinsSync(this.draftsPath, isValidDraftRecord)
    } catch (err) {
      this.drafts = new Map()
      this.draftStoreOk = false
      this.draftsLoadReadOnly = true
      this.logger?.error('knowledge', {
        code: 'E_STORE_CORRUPT',
        message: `读取 drafts.jsonl 失败，已启用只读保护防止覆写草稿队列与写入意图：${err instanceof Error ? err.message : String(err)}`,
      })
      return
    }

    this.drafts = read.items
    this.draftStoreOk = read.corruptLines === 0
    this.draftsLoadReadOnly = false

    // 尾部半行自修写盘与读取阶段严格隔离：写盘受阻（如 ENOSPC/EROFS）时保留已完整读出的草稿并放行恢复流程
    if (read.ignoredTrailingHalfLine) {
      try {
        const safeToRewrite =
          read.corruptLines === 0 || this.backupFileBeforeRepair(this.draftsPath, 'drafts')
        if (safeToRewrite) {
          this.rewriteDraftsAtomically()
        }
      } catch (err) {
        this.draftStoreOk = false
        this.logger?.warn('knowledge', {
          code: 'E_DRAFT_STORE_FAILED',
          message: `修复 drafts.jsonl 尾部半行写盘失败，已保留已加载草稿继续运行：${err instanceof Error ? err.message : String(err)}`,
        })
      }
    }

    if (read.corruptLines > 0) {
      this.logger?.error('knowledge', {
        code: 'E_STORE_CORRUPT',
        message: `drafts.jsonl 跳过 ${read.corruptLines} 行损坏记录`,
      })
    }
  }

  /**
   * 对比 SQLite 与 JSONL 真相源的条数及最大 updatedAt 指纹，检测停用期间改词/合并引发的内容漂移。
   */
  private isSqliteOutOfSync(): boolean {
    const fp = this.sqliteIndex.getSyncFingerprint()
    if (fp.count !== this.entries.size) return true
    if (this.entries.size === 0) return false
    let maxJsonlUpdatedAt: string | null = null
    for (const entry of this.entries.values()) {
      if (maxJsonlUpdatedAt === null || entry.updatedAt > maxJsonlUpdatedAt) {
        maxJsonlUpdatedAt = entry.updatedAt
      }
    }
    return fp.maxUpdatedAt !== maxJsonlUpdatedAt
  }

  /**
   * 启动与设置热切换共用的 SQLite 打开、指纹校验与损坏自愈单一权威入口：
   * - glossaryLoadReadOnly 置位时严格跳过同步，守住磁盘既有健康索引不被空内存覆写
   * - isSqliteOutOfSync() 遭遇数据页/索引页损坏异常时转为 needsRebuild 并走重置重建链路
   * - 重建二次失败时关闭 SQLite 句柄平滑回退 JSONL 线性检索，确保不阻断初始化状态机
   */
  private openAndSyncSqliteIndex(options: {
    reconcileRetries: boolean
    logContext: 'startup' | 'setting'
  }): void {
    if (this.glossaryLoadReadOnly) {
      this.logger?.warn('knowledge', {
        code: 'E_STORE_CORRUPT',
        message:
          options.logContext === 'startup'
            ? 'glossary.jsonl 处于只读保护状态，已跳过启动 SQLite 同步重建以保留现有索引'
            : 'glossary.jsonl 处于只读保护状态，已跳过热切换 SQLite 同步重建以保留现有索引',
      })
      return
    }
    let opened = this.sqliteIndex.open()
    if (!opened.ok) {
      opened = this.sqliteIndex.resetCorruptDatabase()
    }
    if (!opened.ok) {
      this.logger?.warn('knowledge', {
        code: 'E_SINK_WRITE_FAILED',
        message:
          options.logContext === 'startup'
            ? '启动打开 SQLite 索引失败，将自动回退 JSONL 线性检索'
            : '热切换打开 SQLite 索引失败，将自动回退 JSONL 线性检索',
      })
      return
    }
    let needsRebuild = opened.needsRebuild
    if (!needsRebuild) {
      try {
        needsRebuild = this.isSqliteOutOfSync()
      } catch {
        needsRebuild = true
      }
    }
    if (!needsRebuild) {
      return
    }
    const allEntries = Array.from(this.entries.values())
    let rebuilt = false
    try {
      this.sqliteIndex.rebuild(allEntries)
      rebuilt = true
    } catch {
      const recovered = this.sqliteIndex.resetCorruptDatabase()
      if (recovered.ok) {
        try {
          this.sqliteIndex.rebuild(allEntries)
          rebuilt = true
        } catch {
          this.sqliteIndex.close()
        }
      } else {
        this.sqliteIndex.close()
      }
    }
    if (rebuilt) {
      this.lastRebuiltAt = this.now().toISOString()
      if (options.reconcileRetries) {
        this.reconcileSqliteRetriesAfterRebuild()
      }
    }
  }

  private initSqliteOnStartup(): void {
    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    if (!knowledgeSettings.sqlite.enabled) {
      this.sqliteIndex.close()
      return
    }
    this.openAndSyncSqliteIndex({ reconcileRetries: false, logContext: 'startup' })
  }

  /**
   * 加载 sink-retry.json，若损坏则备份为 sink-retry.corrupt-<ts>.json 并从草稿与 JSONL 重建意图（AC-69）。
   * 同时为任何缺少 sink-retry 记录的 approved / partial / failed 草稿补建意图（6.7.4）。
   */
  private loadAndRecoverSinkRetry(): void {
    this.retryRecords.clear()
    if (this.draftsLoadReadOnly || this.glossaryLoadReadOnly) {
      // 草稿或真相源读取失败时跳过裁切与落盘，保留磁盘上的全部历史未完成写入意图
      this.sinkRetryLoadReadOnly = true
      this.sinkRetryOk = false
      this.logger?.warn('knowledge', {
        code: 'E_STORE_CORRUPT',
        message:
          'glossary.jsonl 或 drafts.jsonl 处于只读保护状态，已暂停加载与修改 sink-retry.json',
      })
      return
    }

    let corruptDetected = false

    const parseAndLoadRetryRaw = (raw: string): boolean => {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) {
        throw new Error('sink-retry.json root is not array')
      }
      for (const item of parsed) {
        if (!this.isValidRetryRecord(item)) {
          throw new Error('invalid SinkRetryRecord item')
        }
        // 已进入终态（written / rejected）或已永久终止重试的草稿不再恢复重试意图，防止旧 .bak 复活已结束/已终止草稿
        const linkedDraft = this.drafts.get(item.draftId)
        if (
          !linkedDraft ||
          linkedDraft.status === 'written' ||
          linkedDraft.status === 'rejected' ||
          linkedDraft.retryTerminated === true
        ) {
          continue
        }
        const prev = this.retryRecords.get(item.draftId)
        if (!prev || Date.parse(item.updatedAt) >= Date.parse(prev.updatedAt)) {
          this.retryRecords.set(item.draftId, item)
        }
      }
      return true
    }

    if (fs.existsSync(this.sinkRetryPath)) {
      let primaryRaw: string
      try {
        primaryRaw = fs.readFileSync(this.sinkRetryPath, 'utf8')
      } catch (readErr) {
        this.sinkRetryLoadReadOnly = true
        this.sinkRetryOk = false
        this.logger?.error('knowledge', {
          code: 'E_SINK_STORE_CORRUPT',
          message: `读取 sink-retry.json 遭遇文件系统异常，已启用只读保护防止覆写历史写入意图：${readErr instanceof Error ? readErr.message : String(readErr)}`,
        })
        return
      }
      try {
        parseAndLoadRetryRaw(primaryRaw)
        this.sinkRetryOk = true
      } catch {
        corruptDetected = true
        this.sinkRetryOk = false
        this.retryRecords.clear()
        const corruptBackup = path.join(this.userDataDir, `sink-retry.corrupt-${Date.now()}.json`)
        let backedUp: boolean
        try {
          fs.copyFileSync(this.sinkRetryPath, corruptBackup)
          backedUp = true
        } catch {
          backedUp = false
        }
        if (!backedUp) {
          this.sinkRetryLoadReadOnly = true
          this.logger?.error('knowledge', {
            code: 'E_SINK_STORE_CORRUPT',
            message: 'sink-retry.json 损坏且备份受阻，已启用只读保护并保留原文件',
          })
          return
        }
        // 主文件损坏且已完成备份时优先尝试回退校验 .bak 备份
        if (fs.existsSync(this.sinkRetryBackupPath)) {
          try {
            const backupRaw = fs.readFileSync(this.sinkRetryBackupPath, 'utf8')
            parseAndLoadRetryRaw(backupRaw)
          } catch {
            this.retryRecords.clear()
          }
        }
        this.logger?.error('knowledge', {
          code: 'E_SINK_STORE_CORRUPT',
          message: `sink-retry.json 损坏，已备份至 ${path.basename(corruptBackup)} 并重建写入意图`,
        })
      }
    } else {
      this.sinkRetryOk = true
    }

    // 为缺少 sink-retry 记录的未完成草稿（approved / partial / failed）重建意图；
    // 若对应词条已有更新版本快照，先收敛旧草稿为 written，防止产生孤立僵尸 partial 草稿与幽灵重放。
    let rebuiltCount = 0
    let unrecoverableCount = 0

    for (const draft of this.drafts.values()) {
      if (draft.status !== 'approved' && draft.status !== 'partial' && draft.status !== 'failed') {
        continue
      }
      // 已被版本单调/去重冲突/supersededMap 永久终止的草稿绝不重建意图或自动重放
      if (draft.retryTerminated === true) {
        continue
      }
      if (this.findRetryRecordByDraftId(draft.id)) {
        continue
      }
      const existingEntry = this.findEntryByDraftId(draft.id)
      const draftStamp = Date.parse(draft.reviewedAt ?? draft.updatedAt)
      const hasNewerRetryCoveringTargets =
        existingEntry !== null &&
        this.listRetryRecordsByEntryId(existingEntry.id).some((rec) => {
          if (rec.draftId === draft.id) return false
          const targetSet = new Set(rec.targets.map((t) => t.sink))
          return draft.sinkTargets.filter((s) => s !== 'jsonl').every((s) => targetSet.has(s))
        })
      if (
        draft.status !== 'failed' &&
        existingEntry &&
        existingEntry.draftId !== draft.id &&
        Date.parse(existingEntry.updatedAt) > draftStamp &&
        (draft.sinkTargets.every((s) => s === 'jsonl') || hasNewerRetryCoveringTargets)
      ) {
        this.transitionDraftAfterSinksSafe(draft.id, 'written')
        continue
      }
      const rebuilt = this.rebuildRetryIntentForDraft(draft)
      if (rebuilt) {
        this.retryRecords.set(rebuilt.draftId, rebuilt)
        rebuiltCount += 1
      } else {
        unrecoverableCount += 1
      }
    }

    if (corruptDetected) {
      const persisted = this.persistSinkRetrySafe()
      this.sinkRetryOk = unrecoverableCount === 0 && persisted
    } else if (rebuiltCount > 0) {
      this.persistSinkRetrySafe()
    }
  }

  private rebuildRetryIntentForDraft(draft: DraftEntry): SinkRetryRecord | null {
    const frozenTargets: SinkTarget[] =
      draft.sinkTargets.length > 0 ? this.orderTargets(draft.sinkTargets) : ['jsonl']
    const nowIso = this.now().toISOString()

    // 6.7.4：若 JSONL 已有同一 draftId 的快照（或原地编辑草稿处于 partial 且目标条目已存在），直接复用，不重复追加
    const existingByDraft =
      this.findEntryByDraftId(draft.id) ??
      (draft.editingEntryId && draft.status === 'partial'
        ? (this.entries.get(draft.editingEntryId) ?? null)
        : null)
    if (existingByDraft) {
      return {
        entryId: existingByDraft.id,
        draftId: draft.id,
        snapshot: existingByDraft,
        targets: frozenTargets.map((sink) => ({
          sink,
          status: sink === 'jsonl' ? 'ok' : 'pending',
          attempts: sink === 'jsonl' ? 1 : 0,
        })),
        createdAt: draft.reviewedAt ?? draft.updatedAt,
        updatedAt: nowIso,
      }
    }

    // 否则按草稿当前 review 与 JSONL 最新快照重建意图
    const existingDup = draft.duplicateOf ? (this.entries.get(draft.duplicateOf) ?? null) : null
    if (draft.mergeMode === 'merge' && !existingDup) {
      return null
    }
    const entryId = draft.mergeMode === 'merge' && existingDup ? existingDup.id : randomUUID()
    const snapshot = buildGlossaryEntryFromDraft({
      draft,
      existingEntry: existingDup,
      entryId,
      occurrenceId: randomUUID(),
      revisionId: randomUUID(),
      reviewedAt: draft.reviewedAt ?? draft.updatedAt,
    })

    return {
      entryId: snapshot.id,
      draftId: draft.id,
      snapshot,
      targets: frozenTargets.map((sink) => ({
        sink,
        status: 'pending',
        attempts: 0,
      })),
      createdAt: draft.reviewedAt ?? draft.updatedAt,
      updatedAt: nowIso,
    }
  }

  /**
   * 启动崩溃恢复重放（6.7.4 / AC-37）：
   * - 若 JSONL 已有更新版本的快照，丢弃陈旧重试记录避免覆盖新版本
   * - 若全部目标已为 ok，先迁移草稿为 written 再清理重试记录
   * - 重放 pending 与 failed 目标（绝不自动重试 blocked），严格遵守 JSONL 门禁
   */
  private replayPendingAndFailedOnStartup(): void {
    // 按快照时间戳升序重放，使同词条的多条历史待落盘合并记录能够按先后次序叠加而不丢更新
    const records = Array.from(this.retryRecords.values()).sort(
      (a, b) => Date.parse(a.snapshot.updatedAt) - Date.parse(b.snapshot.updatedAt),
    )
    for (const record of records) {
      // 若已被前序同词条记录收敛删除则跳过
      if (!this.retryRecords.has(record.draftId)) {
        continue
      }
      const currentInJsonl = this.entries.get(record.entryId)
      const jsonlTarget = record.targets.find((t) => t.sink === 'jsonl')
      const oldJsonlOk = jsonlTarget?.status === 'ok'

      if (
        currentInJsonl &&
        currentInJsonl.draftId !== record.draftId &&
        Date.parse(currentInJsonl.updatedAt) >= Date.parse(record.snapshot.updatedAt)
      ) {
        if (!oldJsonlOk) {
          // 从未落盘 JSONL 的过期草稿标记永久终止并迁移为 failed，清理重试记录，绝不误标为 written 或在后续重启复活
          const transitioned = this.transitionDraftAfterSinksSafe(record.draftId, 'failed', {
            retryTerminated: true,
          })
          if (transitioned) {
            this.retryRecords.delete(record.draftId)
            this.persistSinkRetrySafe()
          }
          continue
        }
        const unfinishedDerived = record.targets
          .filter((t) => t.sink !== 'jsonl' && t.status !== 'ok')
          .map((t) => t.sink)
        const coveredBySibling = this.listRetryRecordsByEntryId(record.entryId).some((other) => {
          if (other.draftId === record.draftId) return false
          if (Date.parse(other.snapshot.updatedAt) <= Date.parse(record.snapshot.updatedAt)) {
            return false
          }
          const otherSinks = new Set(other.targets.map((t) => t.sink))
          return unfinishedDerived.every((sink) => otherSinks.has(sink))
        })
        if (unfinishedDerived.length === 0 || coveredBySibling) {
          const transitioned = this.transitionDraftAfterSinksSafe(record.draftId, 'written')
          if (transitioned) {
            this.retryRecords.delete(record.draftId)
            this.persistSinkRetrySafe()
          }
          continue
        }
        // 仍存在未被新草稿覆盖的派生目标时，升级使用 JSONL 最新快照续跑派生目标，防止旧快照回写覆盖新版本
        record.snapshot = currentInJsonl
        record.updatedAt = this.now().toISOString()
        this.persistSinkRetrySafe()
      } else if (
        !oldJsonlOk &&
        currentInJsonl &&
        currentInJsonl.draftId !== record.draftId &&
        Date.parse(currentInJsonl.updatedAt) < Date.parse(record.snapshot.updatedAt)
      ) {
        // 同词条前序重放已推进 JSONL 版本：基于最新 JSONL 快照重新合并当前草稿，保留前序出现记录与修订不丢更新
        const sourceDraft = this.drafts.get(record.draftId)
        const snapshotHasCurrent =
          record.snapshot.occurrences.some((occ) => occ.draftId === currentInJsonl.draftId) ||
          record.snapshot.revisions.some((rev) => rev.sourceDraftId === currentInJsonl.draftId)
        if (sourceDraft && !snapshotHasCurrent) {
          const prevMs = Date.parse(currentInJsonl.updatedAt)
          const origMs = Date.parse(record.snapshot.updatedAt)
          const mergedTs = new Date(
            Math.max(
              Number.isFinite(origMs) ? origMs : Date.now(),
              (Number.isFinite(prevMs) ? prevMs : Date.now()) + 1,
            ),
          ).toISOString()
          record.snapshot = buildGlossaryEntryFromDraft({
            draft: sourceDraft,
            existingEntry: currentInJsonl,
            entryId: currentInJsonl.id,
            occurrenceId: randomUUID(),
            revisionId: randomUUID(),
            reviewedAt: mergedTs,
          })
          record.updatedAt = this.now().toISOString()
          this.persistSinkRetrySafe()
        }
      }

      const allOk = record.targets.every((t) => t.status === 'ok')
      if (allOk) {
        const transitioned = this.transitionDraftAfterSinksSafe(record.draftId, 'written')
        if (transitioned) {
          this.retryRecords.delete(record.draftId)
          this.persistSinkRetrySafe()
        }
        continue
      }

      // 若 approved 草稿在崩溃前已出现 ok 目标但无 pending/failed（例如仅剩 blocked），先迁移为 partial
      const hasAutoRetryable = record.targets.some(
        (t) => t.status === 'pending' || t.status === 'failed',
      )
      if (!hasAutoRetryable) {
        if (oldJsonlOk) {
          this.transitionDraftAfterSinksSafe(record.draftId, 'partial')
        }
        continue
      }

      this.executeSinkPipeline(record, { includeBlocked: false })
    }
  }

  private validateDraftForApprove(draft: DraftEntry): ReviewFieldError | null {
    const existingDup = draft.duplicateOf ? (this.entries.get(draft.duplicateOf) ?? null) : null
    const baseErr = validateDraftReview({
      draftId: draft.id,
      review: draft.review,
      mergeMode: draft.mergeMode,
      duplicateOf: draft.duplicateOf,
      duplicateEntryDomain: existingDup?.domain ?? null,
    })
    if (baseErr) return baseErr

    // 6.7.1 & AC-68：按最终 term 与 domain 实时复验去重键
    const finalKey = buildDedupeKey(draft.review.term, draft.review.domain)
    const activeMatch = this.findEntryByDedupeKey(finalKey)

    if (draft.mergeMode === 'merge') {
      const hasEditingTarget = Boolean(
        draft.editingEntryId && this.entries.has(draft.editingEntryId),
      )
      if (hasEditingTarget) {
        if (draft.duplicateOf !== draft.editingEntryId) {
          return {
            draftId: draft.id,
            code: 'E_REVIEW_INVALID',
            field: 'domain',
            message: '原地编辑草稿目标词条不一致，请刷新草稿后重试',
          }
        }
        if (activeMatch && activeMatch.id !== draft.editingEntryId) {
          return {
            draftId: draft.id,
            code: 'E_REVIEW_INVALID',
            field: 'domain',
            message: '该术语在相同领域已存在其他词条，请修改领域标签避免冲突',
          }
        }
      } else if (!activeMatch || activeMatch.id !== draft.duplicateOf) {
        return {
          draftId: draft.id,
          code: 'E_REVIEW_INVALID',
          field: 'mergeMode',
          message: '合并模式需要命中同词同域条目；请刷新草稿或改为新建独立条目',
        }
      }
    } else if (activeMatch) {
      return {
        draftId: draft.id,
        code: 'E_REVIEW_INVALID',
        field: 'domain',
        message: '该术语在相同领域已存在，请填写不同的领域或切换为合并模式',
      }
    }

    return null
  }

  private approveValidatedDraft(
    draft: DraftEntry,
    options?: { autoApproved?: boolean },
  ): SinkReport {
    if (this.glossaryLoadReadOnly || this.draftsLoadReadOnly || this.sinkRetryLoadReadOnly) {
      throw new GlossaeError(
        'E_STORE_CORRUPT',
        '知识库启动读取发生文件系统异常，为防止破坏唯一去重与既有写入意图已暂停写入，请检查文件权限后重启',
      )
    }
    const frozenTargets = this.computeFrozenSinkTargets()

    const existingEntry =
      draft.mergeMode === 'merge' && draft.duplicateOf
        ? (this.entries.get(draft.duplicateOf) ?? null)
        : null
    const entryId = existingEntry ? existingEntry.id : randomUUID()

    // 确保同词条连续合并时的 updatedAt 严格单调递增，消除同毫秒幂等判重跳过 JSONL 写盘
    let nowMs = this.now().getTime()
    if (existingEntry) {
      const prevMs = Date.parse(existingEntry.updatedAt)
      if (Number.isFinite(prevMs) && nowMs <= prevMs) {
        nowMs = prevMs + 1
      }
    }
    const nowIso = new Date(nowMs).toISOString()

    const { autoApproved: _prevAuto, retryTerminated: _prevTerminated, ...baseDraft } = draft
    void _prevAuto
    void _prevTerminated
    const approvedDraft: DraftEntry = {
      ...baseDraft,
      status: 'approved',
      sinkTargets: frozenTargets,
      ...(options?.autoApproved ? { autoApproved: true } : {}),
      reviewedAt: nowIso,
      updatedAt: nowIso,
    }

    const snapshot = buildGlossaryEntryFromDraft({
      draft: approvedDraft,
      existingEntry,
      entryId,
      occurrenceId: randomUUID(),
      revisionId: randomUUID(),
      reviewedAt: nowIso,
    })

    // 1. 先将 approved 草稿（含冻结目标集合）持久化到 drafts.jsonl
    this.persistDraftAppend(approvedDraft)

    // 2. 以 draftId 为主键记录本次 sink-retry 意图，避免覆写同 entryId 的历史未完成草稿意图
    const supersededRetries = this.listRetryRecordsByEntryId(snapshot.id).filter(
      (item) => item.draftId !== approvedDraft.id,
    )
    const retryRecord: SinkRetryRecord = {
      entryId: snapshot.id,
      draftId: approvedDraft.id,
      snapshot,
      targets: frozenTargets.map((sink) => ({
        sink,
        status: 'pending',
        attempts: 0,
      })),
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    this.retryRecords.set(retryRecord.draftId, retryRecord)
    this.persistSinkRetrySafe()

    // 3. 按 jsonl → obsidian → sqlite 严格顺序执行写入
    return this.executeSinkPipeline(retryRecord, {
      includeBlocked: false,
      supersededRetries,
    })
  }

  private persistSinkRetrySafe(): boolean {
    try {
      this.persistSinkRetryAtomically()
      return true
    } catch (err) {
      this.sinkRetryOk = false
      this.logger?.warn('knowledge', {
        code: 'E_SINK_WRITE_FAILED',
        message: `持久化 sink-retry.json 失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  private executeSinkPipeline(
    record: SinkRetryRecord,
    options: {
      includeBlocked: boolean
      supersededRetries?: readonly SinkRetryRecord[]
    },
  ): SinkReport {
    if (this.glossaryLoadReadOnly) {
      throw new GlossaeError(
        'E_STORE_CORRUPT',
        '启动读取 glossary.jsonl 时发生文件系统异常，为防止破坏去重不变量与历史词库已暂停写入，请检查文件权限后重启',
      )
    }
    const { entryId } = record
    this.writeLocks.add(entryId)

    try {
      const jsonlTarget = record.targets.find((t) => t.sink === 'jsonl')
      if (!jsonlTarget) {
        throw new GlossaeError('E_SINK_STATE', '写入目标集合缺少 JSONL 真相源')
      }

      // === 门禁 1：JSONL 真相源 ===
      if (jsonlTarget.status !== 'ok') {
        jsonlTarget.attempts += 1
        const existing = this.entries.get(entryId)
        const alreadyPersisted =
          existing !== undefined &&
          existing.draftId === record.snapshot.draftId &&
          existing.updatedAt === record.snapshot.updatedAt &&
          existing.revisions.length === record.snapshot.revisions.length

        // 版本单调门禁：严禁不同 draftId 的旧版快照倒灌覆盖 JSONL 真相源中更新的已确认版本
        const staleVersionConflict =
          existing !== undefined &&
          existing.draftId !== record.snapshot.draftId &&
          Date.parse(existing.updatedAt) >= Date.parse(record.snapshot.updatedAt)

        // 去重复验（覆盖新建与原地改词/改域两条路径）：防止同 (term, domain) 的不同词条经 retrySink / 启动重放绕过唯一不变量
        const duplicateCreateConflict = (() => {
          const dup = this.findEntryByDedupeKey(
            buildDedupeKey(record.snapshot.term, record.snapshot.domain),
          )
          return dup !== null && dup.id !== entryId
        })()

        if (staleVersionConflict || duplicateCreateConflict) {
          jsonlTarget.status = 'failed'
          jsonlTarget.code = 'E_SINK_WRITE_FAILED'
          record.updatedAt = this.now().toISOString()
          const transitioned = this.transitionDraftAfterSinksSafe(record.draftId, 'failed', {
            retryTerminated: true,
          })
          if (transitioned) {
            this.retryRecords.delete(record.draftId)
          }
          this.persistSinkRetrySafe()
          this.logger?.warn('knowledge', {
            code: 'E_SINK_WRITE_FAILED',
            message: staleVersionConflict
              ? `拒绝将过期草稿快照（${record.draftId}）倒灌至已更新词条 ${entryId}`
              : `拒绝将冲突新建草稿（${record.draftId}）写入已存在同词同域词条`,
          })
          this.writeLocks.delete(entryId)
          const rejectedReport = this.buildSinkReport(record)
          this.onSinkStatus?.(rejectedReport)
          return rejectedReport
        }

        try {
          if (!alreadyPersisted) {
            this.appendGlossaryEntryFn(record.snapshot)
            this.entries.set(entryId, record.snapshot)
          }
          jsonlTarget.status = 'ok'
          delete jsonlTarget.code
        } catch (err) {
          jsonlTarget.status = 'failed'
          jsonlTarget.code = 'E_SINK_WRITE_FAILED'
          record.updatedAt = this.now().toISOString()
          this.persistSinkRetrySafe()
          this.transitionDraftAfterSinksSafe(record.draftId, 'failed')
          this.logger?.error('knowledge', {
            code: 'E_SINK_WRITE_FAILED',
            message: `JSONL 写入失败，已阻断派生目标：${err instanceof Error ? err.message : String(err)}`,
          })
          // 释放锁前确保最终报告 retryQueued 准确反映持久化排队状态
          this.writeLocks.delete(entryId)
          const failedReport = this.buildSinkReport(record)
          this.onSinkStatus?.(failedReport)
          return failedReport
        }
        record.updatedAt = this.now().toISOString()

        // 统一收敛同词条更早的历史重试记录（覆盖 approveValidatedDraft、retrySink 与启动重放全部入口）
        const currentSnapshotMs = Date.parse(record.snapshot.updatedAt)
        const supersededMap = new Map<string, SinkRetryRecord>()
        if (options.supersededRetries) {
          for (const item of options.supersededRetries) {
            if (item.draftId !== record.draftId) {
              supersededMap.set(item.draftId, item)
            }
          }
        }
        for (const sibling of this.listRetryRecordsByEntryId(entryId)) {
          if (
            sibling.draftId !== record.draftId &&
            Date.parse(sibling.snapshot.updatedAt) <= currentSnapshotMs
          ) {
            supersededMap.set(sibling.draftId, sibling)
          }
        }
        if (supersededMap.size > 0) {
          const currentTargetSet = new Set(record.targets.map((t) => t.sink))
          for (const oldRetry of supersededMap.values()) {
            const oldJsonlOk = oldRetry.targets.find((t) => t.sink === 'jsonl')?.status === 'ok'
            const oldUnfinishedSinks = oldRetry.targets
              .filter((t) => t.sink !== 'jsonl' && t.status !== 'ok')
              .map((t) => t.sink)
            const allCoveredByCurrent = oldUnfinishedSinks.every((sink) =>
              currentTargetSet.has(sink),
            )
            if (!oldJsonlOk) {
              const transitioned = this.transitionDraftAfterSinksSafe(oldRetry.draftId, 'failed', {
                retryTerminated: true,
              })
              if (transitioned) {
                this.retryRecords.delete(oldRetry.draftId)
              }
            } else if (allCoveredByCurrent) {
              const transitioned = this.transitionDraftAfterSinksSafe(oldRetry.draftId, 'written')
              if (transitioned) {
                this.retryRecords.delete(oldRetry.draftId)
              }
            } else {
              // 保留尚未被当前目标集合接管的旧派生重试记录时，同步升级快照至最新已落盘释义，防止手动重试倒灌旧内容
              oldRetry.snapshot = record.snapshot
              oldRetry.updatedAt = this.now().toISOString()
            }
          }
        }
        this.persistSinkRetrySafe()
      }

      // === 门禁 2：仅当 JSONL 为 ok 时才执行 Obsidian 与 SQLite 派生目标 ===
      // 派生写入前若真相源已有更新快照，强制升级 record.snapshot 防止旧快照倒灌 Obsidian / SQLite
      const latestTruthEntry = this.entries.get(entryId)
      if (
        latestTruthEntry &&
        Date.parse(latestTruthEntry.updatedAt) > Date.parse(record.snapshot.updatedAt)
      ) {
        record.snapshot = latestTruthEntry
        record.updatedAt = this.now().toISOString()
        this.persistSinkRetrySafe()
      }
      const knowledgeSettings = this.settingsService.getKnowledgeSettings()

      for (const target of record.targets) {
        if (target.sink === 'jsonl') continue
        if (target.status === 'ok') continue
        if (target.status === 'blocked' && !options.includeBlocked) continue

        if (target.sink === 'obsidian') {
          if (!knowledgeSettings.obsidian.enabled) {
            // 用户已停用 Obsidian 同步，不再写入并直接跳过该派生目标
            target.status = 'ok'
            delete target.code
            record.updatedAt = this.now().toISOString()
            this.persistSinkRetrySafe()
            continue
          }
          target.attempts += 1
          try {
            this.writeObsidianEntryFn(record.snapshot, knowledgeSettings.obsidian)
            target.status = 'ok'
            delete target.code
          } catch (err) {
            const code: SinkTargetErrorCode =
              err instanceof ObsidianSinkError ? err.code : 'E_SINK_WRITE_FAILED'
            target.status = code === 'E_SINK_BLOCKED' ? 'blocked' : 'failed'
            target.code = code
            this.logger?.warn('knowledge', {
              code,
              message: `Obsidian 写入未完成（${target.status}）：${err instanceof Error ? err.message : String(err)}`,
            })
          }
        } else if (target.sink === 'sqlite') {
          if (!knowledgeSettings.sqlite.enabled) {
            // 用户已停用 SQLite 索引，禁止通过重试路径静默重开数据库
            target.status = 'ok'
            delete target.code
            record.updatedAt = this.now().toISOString()
            this.persistSinkRetrySafe()
            continue
          }
          target.attempts += 1
          try {
            this.upsertSqliteEntryFn(record.snapshot)
            target.status = 'ok'
            delete target.code
          } catch (err) {
            target.status = 'failed'
            target.code = 'E_SINK_WRITE_FAILED'
            this.logger?.warn('knowledge', {
              code: 'E_SINK_WRITE_FAILED',
              message: `SQLite 写入失败：${err instanceof Error ? err.message : String(err)}`,
            })
          }
        }
        record.updatedAt = this.now().toISOString()
        this.persistSinkRetrySafe()
      }

      const allOk = record.targets.every((t) => t.status === 'ok')
      if (allOk) {
        // 6.7.4：全部成功后先将草稿迁移为 written 并确认落盘成功，再删除 sink-retry 记录，防止 drafts.jsonl 写失败导致状态机卡死
        const transitioned = this.transitionDraftAfterSinksSafe(record.draftId, 'written')
        if (transitioned) {
          this.retryRecords.delete(record.draftId)
          this.persistSinkRetrySafe()
        }
      } else {
        this.transitionDraftAfterSinksSafe(record.draftId, 'partial')
      }

      this.writeLocks.delete(entryId)
      const finalReport = this.buildSinkReport(record)
      this.onSinkStatus?.(finalReport)
      return finalReport
    } finally {
      this.writeLocks.delete(entryId)
    }
  }

  private transitionDraftAfterSinksSafe(
    draftId: string,
    nextStatus: 'written' | 'partial' | 'failed',
    options?: { retryTerminated?: boolean },
  ): boolean {
    try {
      this.transitionDraftAfterSinks(draftId, nextStatus, options)
      return true
    } catch (err) {
      this.draftStoreOk = false
      this.logger?.warn('knowledge', {
        code: 'E_DRAFT_STORE_FAILED',
        message: `推进草稿终态（${nextStatus}）写盘失败：${err instanceof Error ? err.message : String(err)}`,
      })
      return false
    }
  }

  private transitionDraftAfterSinks(
    draftId: string,
    nextStatus: 'written' | 'partial' | 'failed',
    options?: { retryTerminated?: boolean },
  ): void {
    const draft = this.drafts.get(draftId)
    if (!draft) return
    const nextRetryTerminated =
      nextStatus === 'failed' ? Boolean(options?.retryTerminated || draft.retryTerminated) : false
    if (draft.status === nextStatus && Boolean(draft.retryTerminated) === nextRetryTerminated) {
      return
    }
    const { retryTerminated: _prevTerminated, ...restDraft } = draft
    void _prevTerminated
    const updated: DraftEntry = {
      ...restDraft,
      status: nextStatus,
      ...(nextRetryTerminated ? { retryTerminated: true } : {}),
      updatedAt: this.now().toISOString(),
    }
    this.persistDraftAppend(updated)
  }

  private computeFrozenSinkTargets(): SinkTarget[] {
    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    const targets: SinkTarget[] = ['jsonl']
    if (knowledgeSettings.obsidian.enabled) {
      targets.push('obsidian')
    }
    if (knowledgeSettings.sqlite.enabled) {
      targets.push('sqlite')
    }
    return targets
  }

  private orderTargets(targets: readonly SinkTarget[]): SinkTarget[] {
    const set = new Set<SinkTarget>(targets)
    set.add('jsonl')
    return SINK_ORDER.filter((sink) => set.has(sink))
  }

  private buildSinkReport(record: SinkRetryRecord): SinkReport {
    const isLocked = this.writeLocks.has(record.entryId)
    const isPersisted = this.retryRecords.has(record.draftId)
    const orderedTargets = [...record.targets].sort(
      (a, b) => SINK_ORDER.indexOf(a.sink) - SINK_ORDER.indexOf(b.sink),
    )

    const results: SinkReportItem[] = orderedTargets.map((item) => ({
      sink: item.sink,
      status: item.status,
      ...(item.code ? { code: item.code } : {}),
      attempts: item.attempts,
      updatedAt: record.updatedAt,
      // 9.6：retryQueued 仅在 failed、已持久化且未持写入锁时为 true
      retryQueued: item.status === 'failed' && isPersisted && !isLocked,
    }))

    return {
      entryId: record.entryId,
      draftId: record.draftId,
      results,
      updatedAt: record.updatedAt,
      ...(record.snapshot.autoApproved ? { autoApproved: true } : {}),
    }
  }

  private checkDraftRejectability(draft: DraftEntry) {
    const retry = this.findRetryRecordByDraftId(draft.id)
    const hasOkTarget = retry ? retry.targets.some((t) => t.status === 'ok') : false
    const hasPendingOrFailedTarget = retry
      ? retry.targets.some((t) => t.status === 'pending' || t.status === 'failed')
      : draft.status === 'partial'
    const isWriteLocked = retry ? this.writeLocks.has(retry.entryId) : false

    return evaluateDraftRejectability({
      status: draft.status,
      hasOkTarget,
      hasPendingOrFailedTarget,
      isWriteLocked,
    })
  }

  private runRetentionCleanup(): number {
    if (this.draftsLoadReadOnly) {
      return 0
    }
    const retentionDays = Math.max(
      1,
      this.settingsService.getKnowledgeSettings().draftRetentionDays,
    )
    const cutoffMs = this.now().getTime() - retentionDays * 24 * 60 * 60 * 1000
    const toRemoveIds: string[] = []

    for (const [id, draft] of this.drafts.entries()) {
      // 6.7.1：仅清理 draft / written / rejected；approved / partial / failed 永不因保留期删除
      if (draft.status !== 'draft' && draft.status !== 'written' && draft.status !== 'rejected') {
        continue
      }
      const updatedMs = Date.parse(draft.updatedAt)
      if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) {
        toRemoveIds.push(id)
      }
    }

    if (toRemoveIds.length > 0) {
      const remaining = Array.from(this.drafts.values()).filter((d) => !toRemoveIds.includes(d.id))
      this.rewriteDraftsAtomically(remaining)
      for (const id of toRemoveIds) {
        this.drafts.delete(id)
      }
    }
    return toRemoveIds.length
  }

  private ensureDraftCapacityForNew(): void {
    if (this.drafts.size < DRAFT_QUEUE_LIMIT) return
    this.runRetentionCleanup()
    if (this.drafts.size >= DRAFT_QUEUE_LIMIT) {
      // 容量紧张时优先淘汰最旧的终态历史草稿（written / rejected），避免 7 天内已处理的记录阻塞新划词
      const terminalDrafts = Array.from(this.drafts.values())
        .filter((d) => d.status === 'written' || d.status === 'rejected')
        .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      if (terminalDrafts.length > 0) {
        const overflow = this.drafts.size - DRAFT_QUEUE_LIMIT + 1
        const evictIds = new Set(terminalDrafts.slice(0, overflow).map((d) => d.id))
        const remaining = Array.from(this.drafts.values()).filter((d) => !evictIds.has(d.id))
        this.rewriteDraftsAtomically(remaining)
        for (const id of evictIds) {
          this.drafts.delete(id)
        }
      }
    }
    if (this.drafts.size >= DRAFT_QUEUE_LIMIT) {
      throw new GlossaeError(
        'E_DRAFT_LIMIT',
        `草稿队列已达到 ${DRAFT_QUEUE_LIMIT} 条上限，请先处理或清理较早的草稿`,
      )
    }
  }

  private persistDraftAppend(draft: DraftEntry): void {
    if (this.draftsLoadReadOnly) {
      throw new GlossaeError(
        'E_DRAFT_STORE_FAILED',
        '启动读取 drafts.jsonl 时发生文件系统异常，为防止覆写或损坏历史草稿已暂停写入，请检查文件权限后重启',
      )
    }
    const sanitized: DraftEntry = {
      ...draft,
      answer: stripOcrTextFromAnswer(draft.answer),
    }
    try {
      appendJsonlLineSync(this.draftsPath, sanitized)
      this.drafts.set(sanitized.id, sanitized)
    } catch (err) {
      throw new GlossaeError(
        'E_DRAFT_STORE_FAILED',
        `写入草稿队列失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private rewriteDraftsAtomically(sourceDrafts?: readonly DraftEntry[]): void {
    if (this.draftsLoadReadOnly) {
      throw new GlossaeError(
        'E_DRAFT_STORE_FAILED',
        '启动读取 drafts.jsonl 时发生文件系统异常，为防止覆写历史草稿已暂停重写，请检查文件权限后重启',
      )
    }
    // 若磁盘上曾检测到中间损坏行，重写前必须先备份原文件以保留人工抢救窗口
    if (!this.draftStoreOk) {
      const backedUp = this.backupFileBeforeRepair(this.draftsPath, 'drafts')
      if (!backedUp) {
        throw new GlossaeError('E_DRAFT_STORE_FAILED', '备份受损 drafts.jsonl 失败，已中止重写')
      }
    }
    const list = sourceDrafts ?? Array.from(this.drafts.values())
    const lines = list
      .map((draft) =>
        JSON.stringify({
          ...draft,
          answer: stripOcrTextFromAnswer(draft.answer),
        }),
      )
      .join('\n')
    const content = lines ? `${lines}\n` : ''
    try {
      atomicWriteFileSync(this.draftsPath, content)
      this.draftStoreOk = true
    } catch (err) {
      throw new GlossaeError(
        'E_DRAFT_STORE_FAILED',
        `重写草稿队列失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private rewriteGlossaryAtomically(): void {
    if (this.glossaryLoadReadOnly) {
      return
    }
    const lines = Array.from(this.entries.values())
      .map((entry) => JSON.stringify(entry))
      .join('\n')
    const content = lines ? `${lines}\n` : ''
    try {
      atomicWriteFileSync(this.glossaryPath, content)
    } catch {
      this.jsonlOk = false
      this.logger?.warn('knowledge', {
        code: 'E_SINK_WRITE_FAILED',
        message: '修复 glossary.jsonl 尾部半行失败',
      })
    }
  }

  private persistSinkRetryAtomically(): void {
    if (this.sinkRetryLoadReadOnly || this.draftsLoadReadOnly || this.glossaryLoadReadOnly) {
      throw new GlossaeError(
        'E_STORE_CORRUPT',
        '知识库持久化处于只读保护状态，已暂停覆写 sink-retry.json',
      )
    }
    const payload = JSON.stringify(Array.from(this.retryRecords.values()), null, 2)
    atomicWriteFileSync(this.sinkRetryPath, payload, {
      backupPath: this.sinkRetryBackupPath,
    })
  }

  private removeRetryRecordForDraft(draftId: string): void {
    const existing = this.retryRecords.get(draftId)
    if (!existing) return
    this.retryRecords.delete(draftId)
    if (!this.persistSinkRetrySafe()) {
      this.retryRecords.set(draftId, existing)
    }
  }

  private findRetryRecordByDraftId(draftId: string): SinkRetryRecord | null {
    return this.retryRecords.get(draftId) ?? null
  }

  private listRetryRecordsByEntryId(entryId: string): SinkRetryRecord[] {
    const matches: SinkRetryRecord[] = []
    for (const record of this.retryRecords.values()) {
      if (record.entryId === entryId) {
        matches.push(record)
      }
    }
    return matches
  }

  private findReusableDraftForRevision(
    sourceRequestId: string | null,
    baseRequestId: string | null,
  ): DraftEntry | null {
    if (sourceRequestId) {
      for (const draft of this.drafts.values()) {
        if (draft.status === 'draft' && draft.sourceRequestId === sourceRequestId) {
          return draft
        }
      }
    }
    if (baseRequestId) {
      let best: DraftEntry | null = null
      for (const draft of this.drafts.values()) {
        if (draft.status === 'draft' && draft.baseRequestId === baseRequestId) {
          if (!best || Date.parse(draft.updatedAt) > Date.parse(best.updatedAt)) {
            best = draft
          }
        }
      }
      if (best) return best
    }
    return null
  }

  private findEntryByDedupeKey(dedupeKey: string): GlossaryEntry | null {
    for (const entry of this.entries.values()) {
      if (buildDedupeKey(entry.term, entry.domain) === dedupeKey) {
        return entry
      }
    }
    return null
  }

  private findEntryByDraftId(draftId: string): GlossaryEntry | null {
    for (const entry of this.entries.values()) {
      if (entry.draftId === draftId) return entry
      if (entry.occurrences.some((occ) => occ.draftId === draftId)) return entry
      if (entry.revisions.some((rev) => rev.sourceDraftId === draftId)) return entry
    }
    return null
  }

  private searchInMemoryEntries(params: {
    query?: string
    domain?: string
    limit: number
    offset: number
  }): GlossaryEntry[] {
    const parsedQuery = parseGlossarySearchQuery(params.query)
    const inlineTags = parsedQuery.inlineTags
    const tagFilter = parseGlossaryTagFilter(params.domain)

    const runFilter = (rawText: string, tags: typeof inlineTags): GlossaryEntry[] => {
      const terms = rawText.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
      const matched: GlossaryEntry[] = []
      for (const entry of this.entries.values()) {
        if (tagFilter && !matchesGlossaryTagFilter(entry, tagFilter)) {
          continue
        }
        if (tags.some((t) => !matchesInlineGlossaryTag(entry, t))) {
          continue
        }
        if (terms.length > 0) {
          const hay =
            `${entry.term}\n${entry.normalizedTerm}\n${entry.coreMeaning}\n${entry.domain ?? ''}\n${entry.site ?? ''}`.toLowerCase()
          if (!terms.every((token) => hay.includes(token))) continue
        }
        matched.push(entry)
      }
      return matched
    }

    let filtered = runFilter(parsedQuery.textQuery, inlineTags)
    // 若 #/@ 被解析为内联标签但无命中，回退按原词做字面子串检索，避免劫持 #define / @Override / @types/node 等前缀术语
    if (filtered.length === 0 && inlineTags.length > 0 && params.query?.trim()) {
      filtered = runFilter(params.query.trim(), [])
    }

    filtered.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return filtered.slice(params.offset, params.offset + params.limit)
  }

  private isValidRetryRecord(raw: unknown): raw is SinkRetryRecord {
    if (!raw || typeof raw !== 'object') return false
    const r = raw as Record<string, unknown>
    if (
      typeof r.entryId !== 'string' ||
      !r.entryId ||
      typeof r.draftId !== 'string' ||
      !r.draftId ||
      !isValidGlossaryRecord(r.snapshot) ||
      !Array.isArray(r.targets) ||
      typeof r.createdAt !== 'string' ||
      typeof r.updatedAt !== 'string'
    ) {
      return false
    }
    for (const target of r.targets) {
      if (!target || typeof target !== 'object') return false
      const t = target as Record<string, unknown>
      if (
        (t.sink !== 'jsonl' && t.sink !== 'obsidian' && t.sink !== 'sqlite') ||
        (t.status !== 'pending' &&
          t.status !== 'ok' &&
          t.status !== 'failed' &&
          t.status !== 'blocked') ||
        typeof t.attempts !== 'number'
      ) {
        return false
      }
    }
    return true
  }

  private notifyIndexStatus(): void {
    this.onIndexStatus?.(this.getStatus())
  }
}

export type { SinkRetryTargetState, DraftKind }
