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
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  parseDomainTags,
  parseSiteTags,
} from '@core/glossary/index'
import {
  canPurgeDraft,
  DRAFT_BATCH_LIMIT,
  DRAFT_QUEUE_LIMIT,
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

function isValidGlossaryRecord(raw: unknown): GlossaryEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    typeof r.term !== 'string' ||
    typeof r.normalizedTerm !== 'string' ||
    typeof r.coreMeaning !== 'string' ||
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
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    typeof r.status !== 'string' ||
    !r.review ||
    typeof r.review !== 'object' ||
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
    this.loadAndRecoverSinkRetry()
    this.replayPendingAndFailedOnStartup()
    this.runRetentionCleanup()
    this.initialized = true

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
    this.ensureDraftCapacityForNew()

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

    const displayAnswer: Omit<AnswerPayload, 'ocrText'> = {
      title: term || '未命名术语',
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

  listDrafts(status?: DraftStatus): DraftEntryView[] {
    this.ensureInitialized()
    const list: DraftEntry[] = []
    for (const draft of this.drafts.values()) {
      if (!status || draft.status === status) {
        list.push(draft)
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
    return toDraftEntryView(draft)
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
      const draft = this.drafts.get(draftId)
      if (!draft || draft.status !== 'draft') {
        skipped += 1
        continue
      }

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
   * 响应设置中 SQLite 开关的热切换：开启时打开并在缺失/落后时同步重建索引，关闭时释放句柄并通知状态变更。
   */
  syncSqliteSetting(enabled: boolean): KnowledgeStatus {
    this.ensureInitialized()
    if (!enabled) {
      this.sqliteIndex.close()
      const status = this.getStatus()
      this.onIndexStatus?.(status)
      return status
    }

    let opened = this.sqliteIndex.open()
    if (!opened.ok) {
      opened = this.sqliteIndex.resetCorruptDatabase()
    }
    if (opened.ok) {
      let needsRebuild = opened.needsRebuild
      if (!needsRebuild) {
        try {
          needsRebuild = this.isSqliteOutOfSync()
        } catch {
          needsRebuild = true
        }
      }
      if (needsRebuild) {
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
          this.reconcileSqliteRetriesAfterRebuild()
        }
      }
    }

    const status = this.getStatus()
    this.onIndexStatus?.(status)
    return status
  }

  private reconcileSqliteRetriesAfterRebuild(): void {
    let retryChanged = false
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
          this.transitionDraftAfterSinks(record.draftId, 'written')
          this.retryRecords.delete(draftKey)
        }
        this.onSinkStatus?.(this.buildSinkReport(record))
      }
    }
    if (retryChanged) {
      this.persistSinkRetrySafe()
    }
  }

  /**
   * 从 JSONL 全量重建 SQLite FTS5 索引并推送 knowledge:indexStatus（6.7.7 / AC-51）。
   */
  rebuildIndex(): KnowledgeStatus {
    this.ensureInitialized()
    this.loadGlossaryFromDisk()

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
        this.sqliteIndex.rebuild(allEntries)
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
      this.entries = read.items
      this.jsonlOk = read.corruptLines === 0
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
      this.entries = new Map()
      this.jsonlOk = false
      this.logger?.error('knowledge', {
        code: 'E_STORE_CORRUPT',
        message: `读取 glossary.jsonl 失败：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  private loadDraftsFromDisk(): void {
    try {
      const read = readJsonlLatestWinsSync(this.draftsPath, isValidDraftRecord)
      this.drafts = read.items
      this.draftStoreOk = read.corruptLines === 0
      if (read.ignoredTrailingHalfLine) {
        const safeToRewrite =
          read.corruptLines === 0 || this.backupFileBeforeRepair(this.draftsPath, 'drafts')
        if (safeToRewrite) {
          this.rewriteDraftsAtomically()
        }
      }
      if (read.corruptLines > 0) {
        this.logger?.error('knowledge', {
          code: 'E_STORE_CORRUPT',
          message: `drafts.jsonl 跳过 ${read.corruptLines} 行损坏记录`,
        })
      }
    } catch (err) {
      this.drafts = new Map()
      this.draftStoreOk = false
      this.logger?.error('knowledge', {
        code: 'E_STORE_CORRUPT',
        message: `读取 drafts.jsonl 失败：${err instanceof Error ? err.message : String(err)}`,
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

  private initSqliteOnStartup(): void {
    const knowledgeSettings = this.settingsService.getKnowledgeSettings()
    if (!knowledgeSettings.sqlite.enabled) {
      this.sqliteIndex.close()
      return
    }
    let opened = this.sqliteIndex.open()
    if (!opened.ok) {
      opened = this.sqliteIndex.resetCorruptDatabase()
    }
    if (!opened.ok) {
      this.logger?.warn('knowledge', {
        code: 'E_SINK_WRITE_FAILED',
        message: '启动打开 SQLite 索引失败，将自动回退 JSONL 线性检索',
      })
      return
    }
    if (opened.needsRebuild || this.isSqliteOutOfSync()) {
      try {
        this.sqliteIndex.rebuild(Array.from(this.entries.values()))
        this.lastRebuiltAt = this.now().toISOString()
      } catch {
        const recovered = this.sqliteIndex.resetCorruptDatabase()
        if (recovered.ok) {
          try {
            this.sqliteIndex.rebuild(Array.from(this.entries.values()))
            this.lastRebuiltAt = this.now().toISOString()
            return
          } catch {
            // fall through to close
          }
        }
        this.sqliteIndex.close()
      }
    }
  }

  /**
   * 加载 sink-retry.json，若损坏则备份为 sink-retry.corrupt-<ts>.json 并从草稿与 JSONL 重建意图（AC-69）。
   * 同时为任何缺少 sink-retry 记录的 approved / partial / failed 草稿补建意图（6.7.4）。
   */
  private loadAndRecoverSinkRetry(): void {
    this.retryRecords.clear()
    let corruptDetected = false

    const tryLoadRetryFile = (filePath: string): boolean => {
      const raw = fs.readFileSync(filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) {
        throw new Error('sink-retry.json root is not array')
      }
      for (const item of parsed) {
        if (!this.isValidRetryRecord(item)) {
          throw new Error('invalid SinkRetryRecord item')
        }
        // 已进入终态（written / rejected）的草稿不再恢复重试意图，防止旧 .bak 复活已结束草稿
        const linkedDraft = this.drafts.get(item.draftId)
        if (!linkedDraft || linkedDraft.status === 'written' || linkedDraft.status === 'rejected') {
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
      try {
        tryLoadRetryFile(this.sinkRetryPath)
        this.sinkRetryOk = true
      } catch {
        corruptDetected = true
        this.sinkRetryOk = false
        this.retryRecords.clear()
        const corruptBackup = path.join(this.userDataDir, `sink-retry.corrupt-${Date.now()}.json`)
        try {
          fs.copyFileSync(this.sinkRetryPath, corruptBackup)
        } catch {
          // ignore backup error
        }
        // 主文件损坏时优先尝试回退校验 .bak 备份
        if (fs.existsSync(this.sinkRetryBackupPath)) {
          try {
            tryLoadRetryFile(this.sinkRetryBackupPath)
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
        this.transitionDraftAfterSinks(draft.id, 'written')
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

    // 6.7.4：若 JSONL 已有同一 draftId 的快照，直接复用该快照，不重复追加
    const existingByDraft = this.findEntryByDraftId(draft.id)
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
    const records = Array.from(this.retryRecords.values())
    for (const record of records) {
      const currentInJsonl = this.entries.get(record.entryId)
      if (
        currentInJsonl &&
        currentInJsonl.draftId !== record.draftId &&
        Date.parse(currentInJsonl.updatedAt) > Date.parse(record.snapshot.updatedAt)
      ) {
        const oldJsonlOk = record.targets.find((t) => t.sink === 'jsonl')?.status === 'ok'
        if (!oldJsonlOk) {
          // 从未落盘 JSONL 的过期草稿迁移为 failed 并清理重试记录，绝不误标为 written
          this.transitionDraftAfterSinks(record.draftId, 'failed')
          this.retryRecords.delete(record.draftId)
          this.persistSinkRetrySafe()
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
          this.transitionDraftAfterSinks(record.draftId, 'written')
          this.retryRecords.delete(record.draftId)
          this.persistSinkRetrySafe()
          continue
        }
        // 仍存在未被新草稿覆盖的派生目标时，升级使用 JSONL 最新快照续跑派生目标，防止旧快照回写覆盖新版本
        record.snapshot = currentInJsonl
        record.updatedAt = this.now().toISOString()
        this.persistSinkRetrySafe()
      }

      const allOk = record.targets.every((t) => t.status === 'ok')
      if (allOk) {
        this.transitionDraftAfterSinks(record.draftId, 'written')
        this.retryRecords.delete(record.draftId)
        this.persistSinkRetrySafe()
        continue
      }

      // 若 approved 草稿在崩溃前已出现 ok 目标但无 pending/failed（例如仅剩 blocked），先迁移为 partial
      const hasAutoRetryable = record.targets.some(
        (t) => t.status === 'pending' || t.status === 'failed',
      )
      if (!hasAutoRetryable) {
        const jsonlOk = record.targets.find((t) => t.sink === 'jsonl')?.status === 'ok'
        if (jsonlOk) {
          this.transitionDraftAfterSinks(record.draftId, 'partial')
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

    const { autoApproved: _prevAuto, ...baseDraft } = draft
    void _prevAuto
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
        try {
          // 幂等性检查（AC-37）：仅当 JSONL 已有同一 draftId 且 updatedAt 与修订数一致的快照时跳过重复追加
          const existing = this.entries.get(entryId)
          const alreadyPersisted =
            existing !== undefined &&
            existing.draftId === record.snapshot.draftId &&
            existing.updatedAt === record.snapshot.updatedAt &&
            existing.revisions.length === record.snapshot.revisions.length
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
        // 新快照已落盘 JSONL：仅收敛目标已被当前新记录完整接管的同词条历史旧重试记录
        if (options.supersededRetries && options.supersededRetries.length > 0) {
          const currentTargetSet = new Set(record.targets.map((t) => t.sink))
          for (const oldRetry of options.supersededRetries) {
            const oldJsonlOk = oldRetry.targets.find((t) => t.sink === 'jsonl')?.status === 'ok'
            const oldUnfinishedSinks = oldRetry.targets
              .filter((t) => t.sink !== 'jsonl' && t.status !== 'ok')
              .map((t) => t.sink)
            const allCoveredByCurrent = oldUnfinishedSinks.every((sink) =>
              currentTargetSet.has(sink),
            )
            if (!oldJsonlOk) {
              this.retryRecords.delete(oldRetry.draftId)
              this.transitionDraftAfterSinksSafe(oldRetry.draftId, 'failed')
            } else if (allCoveredByCurrent) {
              this.retryRecords.delete(oldRetry.draftId)
              this.transitionDraftAfterSinksSafe(oldRetry.draftId, 'written')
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
        // 6.7.4：全部成功后先将草稿迁移为 written，再删除 sink-retry 记录
        this.transitionDraftAfterSinksSafe(record.draftId, 'written')
        this.retryRecords.delete(record.draftId)
        this.persistSinkRetrySafe()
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
  ): void {
    try {
      this.transitionDraftAfterSinks(draftId, nextStatus)
    } catch (err) {
      this.draftStoreOk = false
      this.logger?.warn('knowledge', {
        code: 'E_DRAFT_STORE_FAILED',
        message: `推进草稿终态（${nextStatus}）写盘失败：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }

  private transitionDraftAfterSinks(
    draftId: string,
    nextStatus: 'written' | 'partial' | 'failed',
  ): void {
    const draft = this.drafts.get(draftId)
    if (!draft) return
    if (draft.status === nextStatus) return
    const updated: DraftEntry = {
      ...draft,
      status: nextStatus,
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
    } catch (err) {
      throw new GlossaeError(
        'E_DRAFT_STORE_FAILED',
        `重写草稿队列失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private rewriteGlossaryAtomically(): void {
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

  private findLatestRetryRecordByEntryId(entryId: string): SinkRetryRecord | null {
    const matches = this.listRetryRecordsByEntryId(entryId)
    if (matches.length === 0) return null
    matches.sort((a, b) => {
      const aJsonlOk = a.targets.find((t) => t.sink === 'jsonl')?.status === 'ok' ? 1 : 0
      const bJsonlOk = b.targets.find((t) => t.sink === 'jsonl')?.status === 'ok' ? 1 : 0
      if (aJsonlOk !== bJsonlOk) return bJsonlOk - aJsonlOk
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    })
    return matches[0] ?? null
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
    }
    return null
  }

  private searchInMemoryEntries(params: {
    query?: string
    domain?: string
    limit: number
    offset: number
  }): GlossaryEntry[] {
    const q = params.query?.trim().toLowerCase() ?? ''
    const rawD = params.domain?.trim() ?? ''
    const prefixMatch = /^(domain|site):(.*)$/i.exec(rawD)
    const filterKind = prefixMatch ? prefixMatch[1]!.toLowerCase() : 'any'
    const d = (prefixMatch ? prefixMatch[2]! : rawD).trim().toLowerCase()

    const filtered: GlossaryEntry[] = []
    for (const entry of this.entries.values()) {
      if (d) {
        const rawDomain = (entry.domain ?? '').trim()
        const rawSite = (entry.site ?? '').trim()
        const domainMatch =
          rawDomain.toLowerCase() === d ||
          parseDomainTags(rawDomain)
            .map((t) => t.toLowerCase())
            .includes(d)
        const siteMatch =
          rawSite.toLowerCase() === d ||
          parseSiteTags(rawSite)
            .map((t) => t.toLowerCase())
            .includes(d)
        const ok =
          filterKind === 'domain'
            ? domainMatch
            : filterKind === 'site'
              ? siteMatch
              : domainMatch || siteMatch
        if (!ok) {
          continue
        }
      }
      if (q) {
        const hay =
          `${entry.term}\n${entry.normalizedTerm}\n${entry.coreMeaning}\n${entry.domain ?? ''}\n${entry.site ?? ''}`.toLowerCase()
        if (!hay.includes(q)) continue
      }
      filtered.push(entry)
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
