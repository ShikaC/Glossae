import type { AnswerPayload } from '../answer/index'
import {
  normalizeDomain,
  normalizeTerm,
  type GlossaryEntry,
  type Occurrence,
  type Revision,
} from '../glossary/index'
import type { DraftEntry, DraftEntryView, DraftReview } from './index'

/**
 * 草稿视图净化（剔除 OCR 全文，AC-72）、初始审核字段构造、
 * 术语条目合并/修订生成（AC-09 / AC-27 / AC-42）与术语回灌格式化（6.7.5）纯逻辑。
 */

/**
 * 剔除 AnswerPayload.ocrText，保证草稿与磁盘存储永不包含截图 OCR 全文（AC-72）。
 */
export function stripOcrTextFromAnswer(answer: AnswerPayload): Omit<AnswerPayload, 'ocrText'> {
  const { ocrText: _ocrText, ...rest } = answer
  void _ocrText
  return { ...rest }
}

/**
 * 将 DraftEntry 转为可安全落盘与通过 IPC 传输的 DraftEntryView（不含 answer.ocrText）。
 */
export function toDraftEntryView(draft: DraftEntry): DraftEntryView {
  return {
    ...draft,
    answer: stripOcrTextFromAnswer(draft.answer),
    review: {
      ...draft.review,
      keyPoints: [...draft.review.keyPoints],
    },
    sinkTargets: [...draft.sinkTargets],
  }
}

/**
 * 从模型回答与选区构建草稿初始 review 字段：
 * - 若命中同词同域已有条目，默认以已有条目的 coreMeaning / keyPoints 作为审核初值（6.7.4 合并规则）
 * - 修订草稿（如追问后“更新术语”）可通过 preferAnswerContent = true 优先使用最新回答内容
 */
export function buildInitialDraftReview(params: {
  answer: AnswerPayload
  selectionFallbackTerm: string
  existingDuplicate?: GlossaryEntry | null
  preferAnswerContent?: boolean
}): DraftReview {
  const { answer, selectionFallbackTerm, existingDuplicate, preferAnswerContent } = params
  const rawTerm = (answer.title || selectionFallbackTerm || '未命名术语').trim().slice(0, 80)
  const term = rawTerm || '未命名术语'
  const domain = normalizeDomain(answer.domain)
  const evidenceQuote = (answer.evidenceSpan || '').trim().slice(0, 2000)

  if (existingDuplicate && !preferAnswerContent) {
    return {
      term: existingDuplicate.term,
      domain: existingDuplicate.domain,
      coreMeaning: existingDuplicate.coreMeaning,
      keyPoints: [...existingDuplicate.keyPoints],
      evidenceQuote,
    }
  }

  return {
    term,
    domain,
    coreMeaning: (answer.coreMeaning || '').trim().slice(0, 4000),
    keyPoints: answer.keyPoints
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 12)
      .map((item) => item.slice(0, 500)),
    evidenceQuote,
  }
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 将通过校验的草稿构造成新的或合并后的完整 GlossaryEntry 快照（6.7.2、6.7.4、AC-09、AC-27）：
 * - 新建模式：创建首条 Occurrence，revisions 为空数组
 * - 合并模式：追加新 Occurrence，更新顶层来源与 updatedAt，保留 createdAt；
 *   仅当最终 coreMeaning 或 keyPoints 与已有条目不同时追加一条 Revision
 */
export function buildGlossaryEntryFromDraft(params: {
  draft: DraftEntry
  existingEntry: GlossaryEntry | null
  entryId: string
  occurrenceId: string
  revisionId: string
  reviewedAt: string
}): GlossaryEntry {
  const { draft, existingEntry, entryId, occurrenceId, revisionId, reviewedAt } = params
  const term = draft.review.term.trim()
  const normalizedTerm = normalizeTerm(term)
  const domain = normalizeDomain(draft.review.domain)
  const coreMeaning = draft.review.coreMeaning.trim()
  const keyPoints = draft.review.keyPoints.map((pt) => pt.trim()).filter(Boolean)
  const evidenceQuote = draft.review.evidenceQuote.trim()

  const newOccurrence: Occurrence = {
    id: occurrenceId,
    evidenceQuote,
    sourceUrl: draft.sourceUrl,
    sourceApp: draft.sourceApp,
    sourceTitle: draft.sourceTitle,
    capturedAt: draft.capturedAt,
    reviewedAt,
    draftId: draft.id,
    model: draft.model,
    confidence: draft.answer.confidence,
  }

  if (draft.mergeMode === 'merge' && existingEntry) {
    const meaningChanged =
      existingEntry.coreMeaning.trim() !== coreMeaning ||
      !areStringArraysEqual(
        existingEntry.keyPoints.map((k) => k.trim()),
        keyPoints,
      )

    const nextRevisions: Revision[] = meaningChanged
      ? [
          ...existingEntry.revisions,
          {
            id: revisionId,
            revisedAt: reviewedAt,
            previousCoreMeaning: existingEntry.coreMeaning,
            previousKeyPoints: [...existingEntry.keyPoints],
            newCoreMeaning: coreMeaning,
            newKeyPoints: [...keyPoints],
            sourceDraftId: draft.id,
          },
        ]
      : [...existingEntry.revisions]

    return {
      ...existingEntry,
      term,
      normalizedTerm,
      domain,
      coreMeaning,
      keyPoints,
      evidenceQuote,
      sourceUrl: draft.sourceUrl,
      sourceApp: draft.sourceApp,
      sourceTitle: draft.sourceTitle,
      capturedAt: draft.capturedAt,
      reviewedAt,
      draftId: draft.id,
      model: draft.model,
      confidence: draft.answer.confidence,
      alternatives: [...draft.answer.alternatives],
      updatedAt: reviewedAt,
      occurrences: [...existingEntry.occurrences, newOccurrence],
      revisions: nextRevisions,
    }
  }

  return {
    id: entryId,
    term,
    normalizedTerm,
    domain,
    action: draft.action,
    kind: draft.answer.kind,
    coreMeaning,
    keyPoints,
    evidenceQuote,
    sourceUrl: draft.sourceUrl,
    sourceApp: draft.sourceApp,
    sourceTitle: draft.sourceTitle,
    capturedAt: draft.capturedAt,
    reviewedAt,
    draftId: draft.id,
    model: draft.model,
    confidence: draft.answer.confidence,
    alternatives: [...draft.answer.alternatives],
    createdAt: reviewedAt,
    updatedAt: reviewedAt,
    occurrences: [newOccurrence],
    revisions: [],
  }
}

/**
 * 按 6.7.5 规则格式化 [用户术语表] 回灌块：
 * - 仅取高、中置信度条目，最多 3 条
 * - 包含词、领域、核心含义与证据，严格排除来源应用的完整窗口标题（sourceTitle）
 */
export function formatGlossaryFeedbackBlock(entries: readonly GlossaryEntry[]): string {
  const eligible = entries
    .filter((item) => item.confidence === 'high' || item.confidence === 'medium')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 3)

  if (eligible.length === 0) return ''

  const lines = eligible.map((item, idx) => {
    const domainText = item.domain ?? 'general'
    const evidenceLine = item.evidenceQuote.trim() ? `\n   证据：${item.evidenceQuote.trim()}` : ''
    return `${idx + 1}. 术语：${item.term}（领域：${domainText}）\n   核心含义：${item.coreMeaning.trim()}${evidenceLine}`
  })

  return `[用户术语表]\n${lines.join('\n')}`
}
