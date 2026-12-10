import type { ModelActionId } from './index'
import { getPromptLocaleBundle, type PromptLocaleBundle } from './prompt-locales'
import type { ConversationTurn, WebSourceRef } from '../answer/index'
import {
  allocateContextBudget,
  estimateTokens,
  truncateByCodePoints,
  type ContextSnapshot,
} from '../context/index'
import type { GlossaryEntry } from '../glossary/index'
import type { ProviderMessage } from '../ports/index'
import { formatGlossaryFeedbackBlock } from '../review/transitions'
import type { DocumentSegment } from '../routing/index'
import { matchPromptLocale, resolvePromptLocale } from '../settings/index'

/**
 * 动作提示词构造与修复重试提示词纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.2、6.3、6.5、8.8 与 9.2，并支持按用户设置的回答语言全量同步多国语言约束提示词。
 */

interface ResolvedPromptContext {
  bundle: PromptLocaleBundle
  /** 用于显式语言指令的展示名（内置 8 语种使用本地名称，自定义语言保留用户设定值） */
  targetLanguageLabel: string
}

function resolvePromptContext(answerLanguage?: string): ResolvedPromptContext {
  const locale = resolvePromptLocale(answerLanguage)
  const bundle = getPromptLocaleBundle(locale)
  const trimmed = (answerLanguage ?? '').trim()
  const matched = matchPromptLocale(trimmed)
  const targetLanguageLabel =
    !trimmed || trimmed.toLowerCase() === 'auto' || matched ? bundle.languageDisplayName : trimmed
  return { bundle, targetLanguageLabel }
}

function formatWebSourcesBlock(
  webSources: readonly WebSourceRef[],
  bundle: PromptLocaleBundle,
): string {
  const formatted = webSources
    .map(
      (src, i) =>
        `[${i + 1}] ${src.title}\nURL: ${src.url}${src.snippet ? `\n${bundle.labelSnippet}${src.snippet}` : ''}`,
    )
    .join('\n\n')
  return `${bundle.blockWebSources}\n${formatted}`
}

export const MAX_FOLLOWUP_HISTORY_TURNS = 20

function selectJsonContract(
  bundle: PromptLocaleBundle,
  actionId?: ModelActionId,
  isFollowUp?: boolean,
): string {
  if (isFollowUp) return bundle.followUpJsonContract
  if (actionId === 'polish') return bundle.polishJsonContract
  if (actionId === 'translate') return bundle.translateJsonContract
  if (actionId === 'summarize') return bundle.summarizeJsonContract
  return bundle.jsonContract
}

function getActionInstruction(
  bundle: PromptLocaleBundle,
  actionId: ModelActionId,
  translationTargetLanguage: string,
  instruction?: string,
  isCaptureOrigin?: boolean,
  isFollowUp?: boolean,
): { taskLine: string; effectiveTranslationTarget: string } {
  if (isFollowUp) {
    return {
      taskLine: bundle.actionFollowUp,
      effectiveTranslationTarget: translationTargetLanguage,
    }
  }
  switch (actionId) {
    case 'explain':
      return {
        taskLine:
          isCaptureOrigin && instruction?.trim()
            ? bundle.actionExplainCaptureWithQuestion
            : bundle.actionExplain,
        effectiveTranslationTarget: translationTargetLanguage,
      }
    case 'translate': {
      // 仅首轮将 instruction 视为目标语言覆盖；追问轮次保留原目标语言，追问文本走末尾 user 消息
      const target =
        !isFollowUp && instruction?.trim() ? instruction.trim() : translationTargetLanguage
      return {
        taskLine: bundle.actionTranslate(target),
        effectiveTranslationTarget: target,
      }
    }
    case 'summarize':
      return {
        taskLine: bundle.actionSummarize,
        effectiveTranslationTarget: translationTargetLanguage,
      }
    case 'polish':
      return {
        taskLine: bundle.actionPolish,
        effectiveTranslationTarget: translationTargetLanguage,
      }
  }
}

function getOutputLanguageInstruction(
  bundle: PromptLocaleBundle,
  actionId: ModelActionId,
  targetLanguageLabel: string,
  effectiveTranslationTarget: string,
  isFollowUp?: boolean,
): string {
  if (isFollowUp) {
    return bundle.outputLanguageFollowUp(targetLanguageLabel, actionId, effectiveTranslationTarget)
  }
  if (actionId === 'translate') {
    return bundle.outputLanguageTranslate(effectiveTranslationTarget, targetLanguageLabel)
  }
  if (actionId === 'polish') {
    return bundle.outputLanguagePolish(targetLanguageLabel)
  }
  return bundle.outputLanguageExplainOrSummarize(targetLanguageLabel)
}

/**
 * 按 9.2 规则规范化对话历史：最多保留最近 20 轮，并确保 user / assistant 角色交替。
 */
export function normalizeConversationHistory(
  history?: readonly ConversationTurn[],
): ProviderMessage[] {
  if (!history || history.length === 0) return []

  const trimmed = history.slice(-MAX_FOLLOWUP_HISTORY_TURNS * 2)
  const normalized: ProviderMessage[] = []

  for (const turn of trimmed) {
    const content = turn.content.trim()
    if (!content) continue
    const last = normalized[normalized.length - 1]
    if (last && last.role === turn.role) {
      last.content = `${last.content}\n\n${content}`
    } else {
      normalized.push({ role: turn.role, content })
    }
  }

  return normalized
}

/**
 * 组装发送给 ProviderPort.stream 的 system 与 messages。
 */
export function buildActionPrompt(params: {
  actionId: ModelActionId
  context: ContextSnapshot
  translationTargetLanguage: string
  /** 可选：最终回答语言（默认 zh-CN）；用于选择对应语言的完整约束提示词与显式语言要求 */
  answerLanguage?: string
  instruction?: string
  history?: readonly ConversationTurn[]
  includeDocumentText?: boolean
  hasAttachedImage?: boolean
  webSources?: readonly WebSourceRef[]
  glossaryEntries?: readonly GlossaryEntry[]
  /** 可选：当前模型可用输入 Token 上限（contextWindow - maxOutputTokens），用于文档直读扩容与历史裁剪 */
  maxInputTokens?: number
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const { bundle, targetLanguageLabel } = resolvePromptContext(params.answerLanguage)

  // 文档直读模式（strategy = 'direct'）下将 L4 预算动态放宽至模型安全窗口上限，避免 2k–8k 中等长度文档被默认 1200 预算截断
  const effectiveContext: ContextSnapshot =
    params.includeDocumentText && params.context.mode === 'document' && params.context.documentText
      ? {
          ...params.context,
          budgetTokens: Math.max(
            params.context.budgetTokens,
            Math.min(
              params.maxInputTokens
                ? Math.max(1200, Math.floor(params.maxInputTokens * 0.65))
                : 8000,
              8000,
            ),
          ),
        }
      : params.context
  const allocated = allocateContextBudget(effectiveContext)
  const imageHint = params.hasAttachedImage ? bundle.imageHint : ''
  const webHint = params.webSources && params.webSources.length > 0 ? bundle.webHint : ''
  const untrustedBoundaryHint =
    (params.webSources && params.webSources.length > 0) ||
    (params.includeDocumentText && Boolean(allocated.documentExcerpt))
      ? bundle.untrustedBoundaryHint
      : ''
  const rawHistory = normalizeConversationHistory(params.history)
  const isFollowUp = rawHistory.length > 0
  const { taskLine, effectiveTranslationTarget } = getActionInstruction(
    bundle,
    params.actionId,
    params.translationTargetLanguage,
    params.instruction,
    params.context.origin === 'capture',
    isFollowUp,
  )
  const languageDirective = getOutputLanguageInstruction(
    bundle,
    params.actionId,
    targetLanguageLabel,
    effectiveTranslationTarget,
    isFollowUp,
  )

  const jsonContract = selectJsonContract(bundle, params.actionId, isFollowUp)

  const system = [
    bundle.roleAssistant,
    languageDirective,
    taskLine,
    ...(imageHint ? [imageHint] : []),
    ...(webHint ? [webHint] : []),
    ...(untrustedBoundaryHint ? [untrustedBoundaryHint] : []),
    jsonContract,
  ].join('\n\n')

  const contextBlocks: string[] = []
  if (allocated.selection.trim()) {
    contextBlocks.push(
      params.context.origin === 'capture'
        ? `${bundle.blockCaptureOcr}\n${allocated.selection}`
        : `${bundle.blockSelection}\n${allocated.selection}`,
    )
  } else if (params.hasAttachedImage) {
    contextBlocks.push(`${bundle.blockCaptureImageOnly}\n${bundle.blockCaptureImagePrompt}`)
  } else if (!params.instruction?.trim()) {
    contextBlocks.push(`${bundle.blockSelection}\n${allocated.selection}`)
  }
  if (allocated.sourceApp || allocated.windowTitle) {
    const appPart = allocated.sourceApp ? `${bundle.labelApp}${allocated.sourceApp}` : ''
    const titlePart = allocated.windowTitle
      ? `${bundle.labelWindowTitle}${allocated.windowTitle}`
      : ''
    contextBlocks.push(
      `${bundle.blockSourceRefHeader}\n${[appPart, titlePart].filter(Boolean).join('\n')}`,
    )
  }
  if (allocated.pageUrl) {
    contextBlocks.push(`${bundle.blockPageUrl}\n${allocated.pageUrl}`)
  }
  if (allocated.surrounding) {
    contextBlocks.push(`${bundle.blockSurrounding}\n${allocated.surrounding}`)
  }
  if (params.includeDocumentText && allocated.documentExcerpt) {
    contextBlocks.push(`${bundle.blockDocumentExcerpt}\n${allocated.documentExcerpt}`)
  }
  if (params.webSources && params.webSources.length > 0) {
    contextBlocks.push(formatWebSourcesBlock(params.webSources, bundle))
  }
  if (params.glossaryEntries && params.glossaryEntries.length > 0) {
    const glossaryBlock = formatGlossaryFeedbackBlock(params.glossaryEntries, params.answerLanguage)
    if (glossaryBlock) {
      contextBlocks.push(glossaryBlock)
    }
  }

  const baseUserMessage = contextBlocks.join('\n\n')
  const messages: ProviderMessage[] = baseUserMessage
    ? [{ role: 'user', content: baseUserMessage }]
    : []

  // 若指定了模型可用输入窗口，从最旧轮次起裁剪超窗历史对话，防止多轮追问击穿上下文上限
  let history = rawHistory
  if (params.maxInputTokens && params.maxInputTokens > 0 && rawHistory.length > 0) {
    const fixedTokens =
      estimateTokens(system) +
      (baseUserMessage ? estimateTokens(baseUserMessage) : 0) +
      (params.instruction?.trim() ? estimateTokens(params.instruction.trim()) : 0) +
      256
    const historyBudget = Math.max(0, params.maxInputTokens - fixedTokens)
    const kept: ConversationTurn[] = []
    let used = 0
    for (let idx = rawHistory.length - 1; idx >= 0; idx -= 1) {
      const turn = rawHistory[idx]!
      const cost = estimateTokens(turn.content) + 12
      if (used + cost > historyBudget) break
      kept.push(turn)
      used += cost
    }
    kept.reverse()
    // 悬浮结果面板历史以 assistant 起始；仅在发生超窗裁剪且原历史以 assistant 开头时向后对齐，
    // 避免工作台自由对话（历史以首轮 user 提问开头）在续聊时无条件丢失首轮原始提问
    if (kept.length < rawHistory.length && rawHistory[0]!.role === 'assistant') {
      while (kept.length > 0 && kept[0]!.role !== 'assistant') {
        kept.shift()
      }
    }
    history = kept
  }

  if (history.length > 0) {
    for (const turn of history) {
      const last = messages[messages.length - 1]
      if (last && last.role === turn.role) {
        last.content = `${last.content}\n\n${turn.content}`
      } else {
        messages.push({ ...turn })
      }
    }
  }

  const trimmedInstruction = params.instruction?.trim()
  const shouldAppendInstruction = Boolean(
    trimmedInstruction && (params.actionId !== 'translate' || isFollowUp),
  )
  if (shouldAppendInstruction && trimmedInstruction) {
    const label =
      params.context.origin === 'capture' && !isFollowUp
        ? bundle.blockUserQuestion
        : bundle.blockUserInstruction
    let safeInstruction = trimmedInstruction
    // 自由对话粘贴超长文本时按剩余上下文预算安全裁剪，避免单条 instruction 击穿模型 maxInputTokens
    if (params.maxInputTokens && params.maxInputTokens > 0) {
      const usedBeforeInstruction =
        estimateTokens(system) +
        messages.reduce((sum, item) => sum + estimateTokens(item.content), 0) +
        estimateTokens(label) +
        96
      const remainingBudget = Math.max(256, params.maxInputTokens - usedBeforeInstruction)
      if (estimateTokens(safeInstruction) > remainingBudget) {
        let charCap = Math.max(200, Math.floor(remainingBudget * 1.35))
        safeInstruction = truncateByCodePoints(safeInstruction, charCap)
        while (estimateTokens(safeInstruction) > remainingBudget && charCap > 200) {
          charCap = Math.max(200, Math.floor(charCap * 0.8))
          safeInstruction = truncateByCodePoints(trimmedInstruction, charCap)
        }
      }
    }
    const followUpPrompt = `${label}\n${safeInstruction}`
    const last = messages[messages.length - 1]
    if (last && last.role === 'user') {
      last.content = `${last.content}\n\n${followUpPrompt}`
    } else {
      messages.push({ role: 'user', content: followUpPrompt })
    }
  } else if (messages.length === 0 || messages[messages.length - 1]?.role === 'assistant') {
    // 保证发往模型的消息列表始终以 user 结尾，兼容严格校验角色交替与禁止 assistant prefill 的协议
    messages.push({
      role: 'user',
      content: `${bundle.blockUserInstruction}\n${bundle.defaultContinueInstruction}`,
    })
  }

  const totalEstimatedTokens = Math.max(
    allocated.usedTokens,
    estimateTokens(system) + messages.reduce((sum, item) => sum + estimateTokens(item.content), 0),
  )

  return {
    system,
    messages,
    estimatedInputTokens: totalEstimatedTokens,
  }
}

export function buildSchemaRepairPrompt(
  rawOutput: string,
  answerLanguage?: string,
  actionId?: ModelActionId,
): {
  system: string
  messages: ProviderMessage[]
} {
  const { bundle } = resolvePromptContext(answerLanguage)
  const jsonContract = selectJsonContract(bundle, actionId, false)
  return {
    system: [bundle.schemaRepairSystemLead, jsonContract].join('\n\n'),
    messages: [
      {
        role: 'user',
        content: `${bundle.schemaRepairUserPrompt}\n\n${rawOutput}`,
      },
    ],
  }
}

export function buildEvidenceRepairPrompt(params: {
  previousJson: string
  evidenceSources: readonly string[]
  answerLanguage?: string
}): {
  system: string
  messages: ProviderMessage[]
} {
  const { bundle } = resolvePromptContext(params.answerLanguage)
  return {
    system: [...bundle.evidenceRepairSystemLines, bundle.jsonContract].join('\n\n'),
    messages: [
      {
        role: 'user',
        content: [
          bundle.evidenceRepairContextHeader,
          ...params.evidenceSources.map(
            (src, idx) => `${bundle.evidenceRepairContextItem(idx + 1)}\n${src}`,
          ),
          '',
          bundle.evidenceRepairPrevJsonHeader,
          params.previousJson,
        ].join('\n'),
      },
    ],
  }
}

/**
 * M3 长文分段 map 阶段提示词：提炼单个分片的精炼要点（纯文本输出，降低 token 消耗）。
 */
export function buildSegmentMapPrompt(params: {
  segment: DocumentSegment
  actionId: ModelActionId
  documentTitle?: string
  translationTargetLanguage: string
  answerLanguage?: string
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const { bundle, targetLanguageLabel } = resolvePromptContext(params.answerLanguage)

  const taskLine =
    params.actionId === 'translate'
      ? bundle.segmentMapTaskTranslate(
          params.segment.index,
          params.segment.total,
          params.translationTargetLanguage,
        )
      : params.actionId === 'polish'
        ? bundle.segmentMapTaskPolish(params.segment.index, params.segment.total)
        : params.actionId === 'explain'
          ? bundle.segmentMapTaskExplain(
              params.segment.index,
              params.segment.total,
              targetLanguageLabel,
            )
          : bundle.segmentMapTaskSummarize(
              params.segment.index,
              params.segment.total,
              targetLanguageLabel,
            )

  const roleHeader =
    params.actionId === 'translate'
      ? bundle.segmentMapRoleTranslate(params.translationTargetLanguage)
      : params.actionId === 'polish'
        ? bundle.segmentMapRolePolish
        : bundle.segmentMapRoleAnalyze(targetLanguageLabel)

  const system = [roleHeader, bundle.segmentMapSecurityBoundary, taskLine].join('\n\n')

  const headerParts = [
    params.documentTitle ? `${bundle.labelDocTitle}${params.documentTitle}` : '',
    params.segment.heading ? `${bundle.labelSectionHeading}${params.segment.heading}` : '',
    bundle.formatSegmentNumber(params.segment.index, params.segment.total),
  ].filter(Boolean)

  const content = `${headerParts.join('\n')}\n\n${bundle.blockSegmentBody}\n${params.segment.text}`
  return {
    system,
    messages: [{ role: 'user', content }],
    estimatedInputTokens: estimateTokens(system) + estimateTokens(content),
  }
}

/**
 * M3 长文分段 reduce 阶段提示词：汇总全部分片摘要，输出统一 AnswerPayload JSON（先整体结论，再分节要点）。
 */
export function buildSegmentReducePrompt(params: {
  segmentSummaries: ReadonlyArray<{ index: number; heading?: string; summary: string }>
  context: ContextSnapshot
  actionId: ModelActionId
  translationTargetLanguage: string
  answerLanguage?: string
  instruction?: string
  webSources?: readonly WebSourceRef[]
  /** 可选：当前模型可用输入 Token 上限，用于按节比例收敛超长分片汇总防止 Reduce 超窗 */
  maxInputTokens?: number
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const { bundle, targetLanguageLabel } = resolvePromptContext(params.answerLanguage)
  const { taskLine, effectiveTranslationTarget } = getActionInstruction(
    bundle,
    params.actionId,
    params.translationTargetLanguage,
    params.instruction,
  )
  const languageDirective = getOutputLanguageInstruction(
    bundle,
    params.actionId,
    targetLanguageLabel,
    effectiveTranslationTarget,
  )

  const reduceRole =
    params.actionId === 'polish' ? bundle.segmentReduceRolePolish : bundle.segmentReduceRole
  const reduceContract = selectJsonContract(bundle, params.actionId, false)

  const system = [
    reduceRole,
    languageDirective,
    bundle.segmentReduceSecurityBoundary,
    taskLine,
    reduceContract,
  ].join('\n\n')

  const blocks: string[] = []
  if (params.context.selection.trim()) {
    blocks.push(`${bundle.blockDocAnchor}\n${params.context.selection.trim()}`)
  }
  if (params.context.pageUrl) {
    blocks.push(`${bundle.blockPageUrl}\n${params.context.pageUrl}`)
  }

  let effectiveSummaries = params.segmentSummaries.map((item) => ({
    ...item,
    summary: item.summary.trim(),
  }))
  const trailingBlocks: string[] = []
  if (params.webSources && params.webSources.length > 0) {
    trailingBlocks.push(formatWebSourcesBlock(params.webSources, bundle))
  }
  if (params.instruction?.trim()) {
    trailingBlocks.push(`${bundle.blockUserInstruction}\n${params.instruction.trim()}`)
  }

  const buildSummaryText = (items: typeof effectiveSummaries) =>
    items
      .map(
        (item) =>
          `${bundle.formatSectionSummaryHeading(item.index, item.heading)}\n${item.summary}`,
      )
      .join('\n\n')

  let summaryText = buildSummaryText(effectiveSummaries)

  if (params.maxInputTokens && params.maxInputTokens > 0 && effectiveSummaries.length > 0) {
    const fixedOverhead =
      estimateTokens(system) +
      blocks.reduce((sum, b) => sum + estimateTokens(b), 0) +
      trailingBlocks.reduce((sum, b) => sum + estimateTokens(b), 0) +
      estimateTokens(bundle.blockSegmentSummaries) +
      96
    const summaryBudget = Math.max(256, params.maxInputTokens - fixedOverhead)
    if (estimateTokens(summaryText) > summaryBudget) {
      // 无高下限钳位：先按分节数等比收缩，避免 4K/8K 窗口下超多分段（如 20–100 段）突破 maxInputTokens
      const perSegHeaderTokens =
        effectiveSummaries.reduce(
          (acc, item) =>
            acc + estimateTokens(bundle.formatSectionSummaryHeading(item.index, item.heading)) + 4,
          0,
        ) / effectiveSummaries.length
      const perSegTokenCap = Math.max(
        8,
        Math.floor(summaryBudget / effectiveSummaries.length - perSegHeaderTokens),
      )
      const perSegCharCap = Math.max(16, Math.floor(perSegTokenCap * 1.1))
      effectiveSummaries = effectiveSummaries.map((item) => ({
        ...item,
        summary: truncateByCodePoints(item.summary, perSegCharCap),
      }))
      summaryText = buildSummaryText(effectiveSummaries)

      // 若分节数量极大连精简标题汇总仍超预算，则按最终硬预算收口，数学上确保不超过 maxInputTokens
      if (estimateTokens(summaryText) > summaryBudget) {
        let hardCharCap = Math.max(120, Math.floor(summaryBudget * 1.25))
        summaryText = truncateByCodePoints(summaryText, hardCharCap)
        while (estimateTokens(summaryText) > summaryBudget && hardCharCap > 120) {
          hardCharCap = Math.max(120, Math.floor(hardCharCap * 0.8))
          summaryText = truncateByCodePoints(summaryText, hardCharCap)
        }
      }
    }
  }

  blocks.push(`${bundle.blockSegmentSummaries}\n${summaryText}`)
  blocks.push(...trailingBlocks)

  const content = blocks.join('\n\n')
  return {
    system,
    messages: [{ role: 'user', content }],
    estimatedInputTokens: estimateTokens(system) + estimateTokens(content),
  }
}
