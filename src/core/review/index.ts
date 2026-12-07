import type { ModelActionId } from '../actions/index'
import type { AnswerPayload } from '../answer/index'
import {
  buildDedupeKey,
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  type GlossaryEntry,
} from '../glossary/index'

/**
 * 草稿状态迁移、审核字段校验与写入目标状态纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.7.1、6.7.4、9.3 与 9.6。
 */

export const DRAFT_STATUSES = [
  'draft',
  'approved',
  'written',
  'partial',
  'failed',
  'rejected',
] as const

export type DraftStatus = (typeof DRAFT_STATUSES)[number]
export type DraftKind = 'auto' | 'revision'
export type MergeMode = 'merge' | 'create'
export type SinkTarget = 'jsonl' | 'obsidian' | 'sqlite'
export type SinkTargetStatus = 'pending' | 'ok' | 'failed' | 'blocked'
export type SinkTargetErrorCode = 'E_SINK_WRITE_FAILED' | 'E_SINK_BLOCKED'
export type SinkErrorCode = SinkTargetErrorCode | 'E_SINK_STORE_CORRUPT'

export interface DraftReview {
  term: string
  domain: string | null
  site?: string | null
  coreMeaning: string
  keyPoints: string[]
  evidenceQuote: string
}

export type DraftPatch = Partial<DraftReview> & {
  mergeMode?: MergeMode
}

export type DraftSkipReasonCode =
  'partialProtected' | 'approvedProtected' | 'notRejectable' | 'notPurgeable' | 'notFound'

export interface DraftSkipReason {
  draftId: string
  reason: DraftSkipReasonCode
}

export type ReviewErrorField =
  'term' | 'domain' | 'site' | 'coreMeaning' | 'keyPoints' | 'evidenceQuote' | 'mergeMode'

export interface ReviewFieldError {
  draftId: string
  code: 'E_REVIEW_INVALID'
  field?: ReviewErrorField
  message: string
}

export interface DraftEntry {
  id: string
  status: DraftStatus
  draftKind: DraftKind
  baseRequestId: string | null
  sourceRequestId: string | null
  action: ModelActionId
  answer: AnswerPayload
  review: DraftReview
  sinkTargets: SinkTarget[]
  sourceApp: string | null
  sourceTitle: string | null
  sourceUrl: string | null
  capturedAt: string
  createdAt: string
  updatedAt: string
  model: string
  duplicateOf: string | null
  /** 若由已收录术语触发原地编辑，记录被编辑的源条目 ID，避免误判重复写入或虚增出现次数 */
  editingEntryId?: string | null
  /** 标记该草稿是否由高置信度开关自动确认写入 */
  autoApproved?: boolean
  /** 标记该草稿已因版本单调或去重冲突被永久终止重试，启动恢复时跳过意图重建与自动重放 */
  retryTerminated?: boolean
  mergeMode: MergeMode
  reviewedAt: string | null
}

export type DraftEntryView = Omit<DraftEntry, 'answer'> & {
  answer: Omit<AnswerPayload, 'ocrText'>
}

export interface SinkRetryTargetState {
  sink: SinkTarget
  status: SinkTargetStatus
  code?: SinkTargetErrorCode
  attempts: number
}

export interface SinkRetryRecord {
  entryId: string
  draftId: string
  snapshot: GlossaryEntry
  targets: SinkRetryTargetState[]
  createdAt: string
  updatedAt: string
}

export interface SinkReportItem {
  sink: SinkTarget
  status: SinkTargetStatus
  code?: SinkTargetErrorCode
  attempts: number
  updatedAt: string
  retryQueued: boolean
}

export interface SinkReport {
  entryId: string
  draftId: string
  results: SinkReportItem[]
  updatedAt: string
  /** 是否由高置信度自动收录规则写入 */
  autoApproved?: boolean
}

export const DRAFT_QUEUE_LIMIT = 500
export const DRAFT_BATCH_LIMIT = 500
export const DEFAULT_DRAFT_RETENTION_DAYS = 7

/**
 * 按 PROJECT-SPEC.md 6.7.1 单一校验表校验审核字段。
 */
export function validateDraftReview(params: {
  draftId: string
  review: DraftReview
  mergeMode: MergeMode
  duplicateOf: string | null
  duplicateEntryDomain?: string | null
}): ReviewFieldError | null {
  const { draftId, review, mergeMode, duplicateOf, duplicateEntryDomain } = params

  const term = review.term.trim()
  if (term.length < 1 || term.length > 80 || !normalizeTerm(term)) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'term',
      message: '术语不能为空，且不超过 80 个字符',
    }
  }

  const normalizedDomain = normalizeDomain(review.domain)
  if (normalizedDomain !== null && normalizedDomain.length > 80) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'domain',
      message: '领域标签不能超过 80 个字符',
    }
  }

  const normalizedSite = normalizeSite(review.site)
  if (normalizedSite !== null && normalizedSite.length > 80) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'site',
      message: '站点标签不能超过 80 个字符',
    }
  }

  const coreMeaning = review.coreMeaning.trim()
  if (coreMeaning.length < 1 || coreMeaning.length > 4000) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'coreMeaning',
      message: '核心含义不能为空，且不超过 4,000 个字符',
    }
  }

  if (review.keyPoints.length > 12) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'keyPoints',
      message: '要点最多 12 条，每条 1–500 个字符，合计不超过 4,000 个字符',
    }
  }
  let totalKeyPointsLength = 0
  for (const item of review.keyPoints) {
    const trimmed = item.trim()
    if (trimmed.length < 1 || trimmed.length > 500) {
      return {
        draftId,
        code: 'E_REVIEW_INVALID',
        field: 'keyPoints',
        message: '要点最多 12 条，每条 1–500 个字符，合计不超过 4,000 个字符',
      }
    }
    totalKeyPointsLength += trimmed.length
  }
  if (totalKeyPointsLength > 4000) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'keyPoints',
      message: '要点最多 12 条，每条 1–500 个字符，合计不超过 4,000 个字符',
    }
  }

  const evidenceQuote = review.evidenceQuote.trim()
  if (evidenceQuote.length > 2000) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'evidenceQuote',
      message: '证据片段不能超过 2,000 个字符',
    }
  }

  if (mergeMode === 'merge' && !duplicateOf) {
    return {
      draftId,
      code: 'E_REVIEW_INVALID',
      field: 'mergeMode',
      message: '合并模式需要命中同词同域条目；新建独立条目需要填写不同的领域',
    }
  }

  if (mergeMode === 'create' && duplicateOf) {
    const dupDomain = normalizeDomain(duplicateEntryDomain ?? null)
    const targetKey = buildDedupeKey(term, normalizedDomain)
    const dupKey = buildDedupeKey(term, dupDomain)
    if (normalizedDomain === null || targetKey === dupKey) {
      return {
        draftId,
        code: 'E_REVIEW_INVALID',
        field: 'domain',
        message: '合并模式需要命中同词同域条目；新建独立条目需要填写不同的领域',
      }
    }
  }

  return null
}

/**
 * 判断草稿是否允许通过 draft:purge 清理（仅限终态 written 与 rejected）。
 */
export function canPurgeDraft(status: DraftStatus): boolean {
  return status === 'written' || status === 'rejected'
}

/**
 * 判断草稿是否允许被拒绝，并给出具体保护原因。
 */
export function evaluateDraftRejectability(params: {
  status: DraftStatus
  hasOkTarget: boolean
  hasPendingOrFailedTarget: boolean
  isWriteLocked: boolean
}): { allowed: true } | { allowed: false; reason: DraftSkipReasonCode } {
  const { status, hasOkTarget, hasPendingOrFailedTarget, isWriteLocked } = params

  if (status === 'draft' || status === 'failed') {
    return { allowed: true }
  }
  if (status === 'approved') {
    if (isWriteLocked || hasOkTarget) {
      return { allowed: false, reason: 'approvedProtected' }
    }
    return { allowed: true }
  }
  if (status === 'partial') {
    if (hasPendingOrFailedTarget) {
      return { allowed: false, reason: 'partialProtected' }
    }
    return { allowed: true }
  }

  return { allowed: false, reason: 'notRejectable' }
}
