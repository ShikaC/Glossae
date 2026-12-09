import { getPromptLocaleBundle } from '../actions/prompt-locales'
import type { AnswerPayload } from '../answer/index'
import {
  extractSiteTagFromUrl,
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  parseDomainTags,
  parseSiteTags,
  type GlossaryEntry,
  type Occurrence,
  type Revision,
} from '../glossary/index'
import { resolvePromptLocale } from '../settings/index'
import type { DraftEntry, DraftEntryView, DraftReview } from './index'

/**
 * 清理模型输出中依赖阅读现场的模糊指代词（如“在当前语境（XXX）中”“当前语境下”“此处指”），
 * 使收录进知识库的术语释义与要点脱离原页面后依然清晰自包含。
 */
export function sanitizeTermTextForGlossary(raw: string, domain: string | null): string {
  let text = raw.trim()
  if (!text) return ''

  // 1. “在当前语境（Agent 推理模式、ReAct 相关章节）中，” -> “在 Agent 推理模式、ReAct 相关章节 中，”
  text = text.replace(
    /在?\s*(?:当前|该|此|本)\s*(?:语境|上下文)\s*[（(]\s*([^）)]+?)\s*[）)]\s*(?:中|下|里)?/g,
    (_m, inner: string) => `在 ${inner.trim()} 中`,
  )

  const domainTags = parseDomainTags(domain)
  const domainPrefix = domainTags.length > 0 ? `在 ${domainTags.join(' / ')} 领域中，` : ''

  // 2. 句首或逗号后的“在当前语境下，” / “当前语境下，” / “在此语境中，”
  text = text.replace(
    /(^|[。；;\n])\s*在?\s*(?:当前|该|此|本)\s*(?:语境|上下文|场景)\s*(?:下|中|里)\s*[，,]?\s*/g,
    (_m, boundary: string) => `${boundary}${domainPrefix}`,
  )

  // 3. 句首“此处指 / 这里指 / 本文中指” -> “指”
  text = text.replace(
    /(^|[。；;\n])\s*(?:此处|这里|文中|本文中)\s*(?=指|表示|用于|通常|主要)/g,
    '$1',
  )

  // 4. 多语言句首模糊语境指代清理（En / Ja / Ko / Fr / De / Es）
  text = text.replace(
    /(^|[.;!?\n])\s*(?:In\s+(?:this|the\s+current)\s+(?:context|article|post|thread)\s*,\s*|Dans\s+(?:ce|le)\s+contexte(?:\s+actuel)?\s*,\s*|Im\s+(?:aktuellen|vorliegenden)\s+Kontext\s*,?\s*|En\s+(?:este|el)\s+contexto(?:\s+actual)?\s*,\s*)/gi,
    '$1',
  )
  text = text.replace(
    /(^|[。！？\n])\s*(?:(?:現在|本|この)(?:の)?(?:文脈|記事|投稿)では[、,]?\s*|현재\s*맥락에서는?\s*,?\s*|이\s*(?:글|문맥)에서는?\s*,?\s*)/g,
    '$1',
  )

  return text.replace(/\s{2,}/g, ' ').trim()
}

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
  sourceUrl?: string | null
  existingDuplicate?: GlossaryEntry | null
  preferAnswerContent?: boolean
}): DraftReview {
  const { answer, selectionFallbackTerm, sourceUrl, existingDuplicate, preferAnswerContent } =
    params
  const rawTerm = (answer.title || selectionFallbackTerm || '未命名术语').trim().slice(0, 80)
  const term = rawTerm || '未命名术语'

  // 仅使用本次回答与当前来源 URL 识别出的站点剔除 domain 中的重复站点词，避免二阶段查重引入既有词条站点后改变 dedupeKey
  const ownSiteCandidates = [
    ...(answer.site ? [answer.site] : []),
    ...(sourceUrl ? [extractSiteTagFromUrl(sourceUrl) ?? ''] : []),
  ].filter(Boolean)
  const siteCandidates = [
    ...ownSiteCandidates,
    ...(existingDuplicate?.site ? [existingDuplicate.site] : []),
  ].filter(Boolean)
  const mergedSite = siteCandidates.length > 0 ? normalizeSite(siteCandidates.join(', ')) : null

  const ownSiteTagSet = new Set(
    parseSiteTags(ownSiteCandidates.join(', ')).map((t) => t.toLowerCase()),
  )
  const cleanedDomainTags = parseDomainTags(answer.domain).filter((tag) => {
    if (ownSiteTagSet.size === 0) return true
    const normalizedAsSite = parseSiteTags(tag)[0]?.toLowerCase() ?? tag.toLowerCase()
    return !ownSiteTagSet.has(tag.toLowerCase()) && !ownSiteTagSet.has(normalizedAsSite)
  })
  const domain = cleanedDomainTags.length > 0 ? cleanedDomainTags.join(', ') : null
  const evidenceQuote = (answer.evidenceSpan || '').trim().slice(0, 2000)

  if (existingDuplicate && !preferAnswerContent) {
    const dupSite = mergedSite ?? existingDuplicate.site ?? null
    return {
      term: existingDuplicate.term,
      domain: existingDuplicate.domain,
      ...(dupSite ? { site: dupSite } : {}),
      coreMeaning: existingDuplicate.coreMeaning,
      keyPoints: [...existingDuplicate.keyPoints],
      evidenceQuote,
    }
  }

  return {
    term,
    domain,
    ...(mergedSite ? { site: mergedSite } : {}),
    coreMeaning: sanitizeTermTextForGlossary(answer.coreMeaning || '', domain).slice(0, 4000),
    keyPoints: answer.keyPoints
      .map((item) => sanitizeTermTextForGlossary(item, domain))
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
 * 合并已有词条与新草稿的站点标签（去重并集，受 80 字符上限保护），
 * 防止多条待审合并草稿先后合入时互相覆写丢失前序站点标签。
 */
function mergeSiteTagsForAppend(
  existingSite: string | null | undefined,
  incomingSite: string | null | undefined,
  maxLength = 80,
): string | null {
  const combined = parseSiteTags([existingSite, incomingSite].filter(Boolean).join(', '))
  if (combined.length === 0) return null
  const kept: string[] = []
  let curLen = 0
  for (const tag of combined) {
    const addedLen = kept.length === 0 ? tag.length : tag.length + 2
    if (kept.length > 0 && curLen + addedLen > maxLength) break
    kept.push(tag)
    curLen += addedLen
  }
  return kept.length > 0 ? kept.join(', ') : null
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
  const site = normalizeSite(draft.review.site)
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
    // 原地编辑已有词条时只更新词条内容与修订历史，保持真实阅读“出现次数”不变
    const isInPlaceEdit = Boolean(draft.editingEntryId && draft.editingEntryId === existingEntry.id)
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

    const { autoApproved: prevAutoApproved, ...baseExisting } = existingEntry
    // 人工已审核词条合并时保持人工确认态；仅当原词条与本次草稿均为自动收录时保留 autoApproved 标记
    const keepAutoApproved = Boolean(draft.autoApproved && prevAutoApproved)

    const mergedSite = isInPlaceEdit
      ? site !== null
        ? site
        : draft.review.site === null
          ? null
          : existingEntry.site
      : draft.review.site === null
        ? null
        : mergeSiteTagsForAppend(existingEntry.site, site)

    return {
      ...baseExisting,
      term,
      normalizedTerm,
      domain,
      ...(mergedSite !== undefined ? { site: mergedSite } : {}),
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
      ...(keepAutoApproved ? { autoApproved: true } : {}),
      updatedAt: reviewedAt,
      occurrences: isInPlaceEdit
        ? [...existingEntry.occurrences]
        : [...existingEntry.occurrences, newOccurrence],
      revisions: nextRevisions,
    }
  }

  return {
    id: entryId,
    term,
    normalizedTerm,
    domain,
    ...(site !== null ? { site } : {}),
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
    ...(draft.autoApproved ? { autoApproved: true } : {}),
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
export function formatGlossaryFeedbackBlock(
  entries: readonly GlossaryEntry[],
  answerLanguage?: string,
): string {
  const eligible = entries
    .filter((item) => item.confidence === 'high' || item.confidence === 'medium')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 3)

  if (eligible.length === 0) return ''

  const bundle = getPromptLocaleBundle(resolvePromptLocale(answerLanguage))
  const lines = eligible.map((item, idx) =>
    bundle.formatGlossaryLine({
      index: idx + 1,
      term: item.term,
      domainText: item.domain ?? 'general',
      coreMeaning: item.coreMeaning.trim(),
      evidenceQuote: item.evidenceQuote.trim(),
    }),
  )

  return `${bundle.blockGlossaryHeader}\n${lines.join('\n')}`
}
