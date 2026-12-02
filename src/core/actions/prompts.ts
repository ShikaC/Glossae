import type { ModelActionId } from './index'
import type { ConversationTurn } from '../answer/index'
import { allocateContextBudget, type ContextSnapshot } from '../context/index'
import type { ProviderMessage } from '../ports/index'

/**
 * 动作提示词构造与修复重试提示词纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.2、6.3、6.5、8.8 与 9.2。
 */

export const MAX_FOLLOWUP_HISTORY_TURNS = 20

const JSON_CONTRACT_INSTRUCTION = [
  '你必须且只能返回一个合法的 JSON 对象，不要包含 Markdown 代码围栏或额外前后说明文字。',
  '请严格按以下字段顺序输出（务必最先输出 coreMeaning，以便界面流式实时展示）：',
  '{',
  '  "coreMeaning": "核心回答正文（解释动作写核心含义，翻译动作写译文，总结动作写摘要，润色动作写改写结果）",',
  '  "keyPoints": ["补充要点1", "补充要点2"],',
  '  "evidenceSpan": "从上方提供的语境中逐字复制的一段原文依据子串；若无合适原文则为空字符串",',
  '  "title": "简短术语或标题",',
  '  "kind": "term" | "phrase" | "sentence" | "passage" | "document",',
  '  "confidence": "high" | "medium" | "low",',
  '  "alternatives": ["备选含义或替代译法（可为空数组）"],',
  '  "domain": "推断的领域或站点名（无法判断时为 null）"',
  '}',
  '严格要求：evidenceSpan 必须逐字取自提供的语境文本，不得自行改写或编造。',
].join('\n')

function getActionInstruction(
  actionId: ModelActionId,
  translationTargetLanguage: string,
  instruction?: string,
  isCaptureOrigin?: boolean,
): string {
  switch (actionId) {
    case 'explain':
      if (isCaptureOrigin && instruction?.trim()) {
        return '任务：结合所给截图与语境，直接、准确、简洁地回答用户基于图片提出的具体问题。'
      }
      return '任务：结合所给语境，清晰准确地解释选中文本在当前语境下的含义，优先排除跨领域歧义。'
    case 'translate': {
      const target = instruction?.trim() || translationTargetLanguage
      return `任务：将选中文本准确自然地翻译为 ${target}，保留原文语气与专业术语准确性。`
    }
    case 'summarize':
      return '任务：提炼核心结论写入 coreMeaning，并在 keyPoints 中列出结构化分节要点。'
    case 'polish':
      return '任务：润色改写选中文本，使其表达更清晰流畅、自然得体，保留原意；改写结果写入 coreMeaning，修改说明写入 keyPoints。'
  }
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
  instruction?: string
  history?: readonly ConversationTurn[]
  includeDocumentText?: boolean
  hasAttachedImage?: boolean
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const allocated = allocateContextBudget(params.context)
  const imageHint = params.hasAttachedImage
    ? '本次请求附带了用户框选的屏幕截图。请优先结合截图中的视觉内容与下方提供的语境进行准确解释；若下方无 OCR 文本或原文摘录，evidenceSpan 请置为空字符串。'
    : ''
  const system = [
    '你是 Glossae 桌面阅读助手，专注于结合阅读现场语境提供准确、简洁、可查证的释义与文本处理。',
    getActionInstruction(
      params.actionId,
      params.translationTargetLanguage,
      params.instruction,
      params.context.origin === 'capture',
    ),
    ...(imageHint ? [imageHint] : []),
    JSON_CONTRACT_INSTRUCTION,
  ].join('\n\n')

  const contextBlocks: string[] = []
  if (allocated.selection.trim()) {
    contextBlocks.push(
      params.context.origin === 'capture'
        ? `[截图识别文本 L0]\n${allocated.selection}`
        : `[选区 L0]\n${allocated.selection}`,
    )
  } else if (params.hasAttachedImage) {
    contextBlocks.push('[截图内容]\n请直接根据附带的屏幕截图进行解释。')
  } else {
    contextBlocks.push(`[选区 L0]\n${allocated.selection}`)
  }
  if (allocated.sourceApp || allocated.windowTitle) {
    const appPart = allocated.sourceApp ? `应用：${allocated.sourceApp}` : ''
    const titlePart = allocated.windowTitle ? `窗口标题：${allocated.windowTitle}` : ''
    contextBlocks.push(`[来源信息 L1]\n${[appPart, titlePart].filter(Boolean).join('\n')}`)
  }
  if (allocated.pageUrl) {
    contextBlocks.push(`[页面链接 L3]\n${allocated.pageUrl}`)
  }
  if (allocated.surrounding) {
    contextBlocks.push(`[选区前后文 L2]\n${allocated.surrounding}`)
  }
  if (params.includeDocumentText && allocated.documentExcerpt) {
    contextBlocks.push(`[正文摘录 L4]\n${allocated.documentExcerpt}`)
  }

  const baseUserMessage = contextBlocks.join('\n\n')
  const messages: ProviderMessage[] = [{ role: 'user', content: baseUserMessage }]

  const history = normalizeConversationHistory(params.history)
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

  if (params.instruction?.trim() && params.actionId !== 'translate') {
    const label =
      params.context.origin === 'capture' && history.length === 0 ? '[用户提问]' : '[用户补充指令]'
    const followUpPrompt = `${label}\n${params.instruction.trim()}`
    const last = messages[messages.length - 1]
    if (last && last.role === 'user') {
      last.content = `${last.content}\n\n${followUpPrompt}`
    } else {
      messages.push({ role: 'user', content: followUpPrompt })
    }
  }

  return {
    system,
    messages,
    estimatedInputTokens: allocated.usedTokens,
  }
}

export function buildSchemaRepairPrompt(rawOutput: string): {
  system: string
  messages: ProviderMessage[]
} {
  return {
    system: [
      '你的上一次输出未能解析为合法的 JSON 对象。请在不改变核心结论的前提下，将其严格整理为单个合法 JSON 对象。',
      JSON_CONTRACT_INSTRUCTION,
    ].join('\n\n'),
    messages: [
      {
        role: 'user',
        content: `请将以下内容修复为严格符合要求的单个 JSON 对象：\n\n${rawOutput}`,
      },
    ],
  }
}

export function buildEvidenceRepairPrompt(params: {
  previousJson: string
  evidenceSources: readonly string[]
}): {
  system: string
  messages: ProviderMessage[]
} {
  return {
    system: [
      '你的上一次输出中的 evidenceSpan 未能在提供的语境原文中逐字找到。',
      '请保留原有回答结构，仅把 evidenceSpan 修改为从下方语境中逐字复制的一段连续子串（若确实无原文依据则置为空字符串）。',
      JSON_CONTRACT_INSTRUCTION,
    ].join('\n\n'),
    messages: [
      {
        role: 'user',
        content: [
          '[可用语境原文]',
          ...params.evidenceSources.map((src, idx) => `--- 语境 ${idx + 1} ---\n${src}`),
          '',
          '[上一次输出 JSON]',
          params.previousJson,
        ].join('\n'),
      },
    ],
  }
}
