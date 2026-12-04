import type { ModelActionId } from './index'
import type { ConversationTurn, WebSourceRef } from '../answer/index'
import { allocateContextBudget, estimateTokens, type ContextSnapshot } from '../context/index'
import type { GlossaryEntry } from '../glossary/index'
import type { ProviderMessage } from '../ports/index'
import { formatGlossaryFeedbackBlock } from '../review/transitions'
import type { DocumentSegment } from '../routing/index'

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
  '  "alternatives": ["1-3 个极简备选词义或替代译法（每项不超过 15 字，禁止整句解释；无则为空数组）"],',
  '  "domain": "1-3 个简洁的领域或站点标签，多个标签用英文逗号分隔（如 \\"AI, Agent\\" 或 \\"linux.do, 编程\\"），禁止用斜杠合并；无法判断时为 null"',
  '}',
  '严格要求：evidenceSpan 必须逐字取自提供的语境文本，不得自行改写或编造。',
  '可读性要求：当 coreMeaning 中包含 1、2、3 或 ①、②、③ 等分点列举时，务必在每个分点前使用换行符 \\n 独立成行，便于阅读。',
  '知识库自包含与领域抽象要求（必须严格遵守）：',
  '- coreMeaning 与 keyPoints 必须写成可长期收录进知识库的通用释义，避免出现“当前语境”“该语境”“此处”“本页”“文中”“上述内容”等现场指代词。',
  '- 严禁在 coreMeaning 与 keyPoints 中照搬、引用或复述具体的窗口标题、论坛名、版块名或帖子标题。',
  '- ❌ 错误示例（严禁模仿）：「在 LINUX DO 论坛帖子“muse+甲骨文云的新玩法”中，Muse 是……」「在《xxx》这篇文章标题里，……」「在 LINUX DO 等论坛的外设讨论中……」',
  '- ✅ 正确示例（请遵循此风格）：「在 AI 智能体与云服务应用领域，Muse 是 Meta 推出的个人 AI 智能体，用于……」「在游戏外设领域，GPW 是 Logitech G PRO Wireless 的缩写，指罗技推出的无线游戏鼠标……」',
  '- 来源窗口标题仅用于辅助判断所属领域及填写 evidenceSpan，直接抽象为稳定领域名称写入 coreMeaning 与 keyPoints。',
  '表达风格要求（必须严格遵守）：',
  '- 优先使用正面、直接陈述，直接说明目标词条在所属领域中的定义、用途与事实。',
  '- 禁止在回答中使用“不是 A，而是 B”这类对比否定句式（除非确有绝对必要）。',
  '- 禁止使用“不能”“不等于”“不把”“不是”“不能看作”这类表达做边界限定，除非用户明确追问边界。',
  '严格按语境消歧要求：当术语存在多个同名实体或多重含义时，先结合上下文及对话历史所属领域判断最吻合的义项，在 coreMeaning 与 keyPoints 中仅解释该目标义项；直接忽略与该领域无关的同名检索结果，不要在正文或补充要点中提及或解释无关同名项（例如严禁写“检索到的 xxx 与本话题无关，属于同名缩写”）；若确有需要备注的次要词义，仅可极简放入 alternatives 数组。',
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
      return '任务：结合所给背景信息与对话历史，先归类选中文本所属的稳定领域（不照搬具体帖子或窗口标题），再准确、客观地解释它在该领域中的核心含义，并过滤掉与该领域无关的其他同名义项。'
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
  webSources?: readonly WebSourceRef[]
  glossaryEntries?: readonly GlossaryEntry[]
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const allocated = allocateContextBudget(params.context)
  const imageHint = params.hasAttachedImage
    ? '本次请求附带了用户框选的屏幕截图。请优先结合截图中的视觉内容与下方提供的语境进行准确解释；若下方无 OCR 文本或原文摘录，evidenceSpan 请置为空字符串。'
    : ''
  const webHint =
    params.webSources && params.webSources.length > 0
      ? '下方附带了实时互联网检索结果（[互联网参考来源]）。请结合原问题与对话历史所属领域筛选相关来源，只采纳并正面解释与该领域吻合的实体或概念，直接忽略跨领域同名结果且无需在回答中提及无关来源，严格基于已获取信息作答。'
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
    ...(webHint ? [webHint] : []),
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
    contextBlocks.push(
      `[来源参考 L1（仅用于推断所属领域与填写 evidenceSpan，严禁在 coreMeaning 或 keyPoints 中照搬下方窗口标题、站点或帖子名称）]\n${[appPart, titlePart].filter(Boolean).join('\n')}`,
    )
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
  if (params.webSources && params.webSources.length > 0) {
    const formattedSources = params.webSources
      .map(
        (src, i) =>
          `[${i + 1}] ${src.title}\nURL: ${src.url}${src.snippet ? `\n摘要: ${src.snippet}` : ''}`,
      )
      .join('\n\n')
    contextBlocks.push(`[互联网参考来源]\n${formattedSources}`)
  }
  if (params.glossaryEntries && params.glossaryEntries.length > 0) {
    const glossaryBlock = formatGlossaryFeedbackBlock(params.glossaryEntries)
    if (glossaryBlock) {
      contextBlocks.push(glossaryBlock)
    }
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

/**
 * M3 长文分段 map 阶段提示词：提炼单个分片的精炼要点（纯文本输出，降低 token 消耗）。
 */
export function buildSegmentMapPrompt(params: {
  segment: DocumentSegment
  actionId: ModelActionId
  documentTitle?: string
  translationTargetLanguage: string
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const taskLine =
    params.actionId === 'translate'
      ? `请将以下文档第 ${params.segment.index}/${params.segment.total} 节准确翻译为 ${params.translationTargetLanguage}，保留原意与关键术语。`
      : params.actionId === 'explain'
        ? `请提炼以下文档第 ${params.segment.index}/${params.segment.total} 节的核心概念、背景含义与关键事实。`
        : `请提炼以下文档第 ${params.segment.index}/${params.segment.total} 节的核心结论与 2–4 条关键要点（附带 1 句原文关键引文）。`

  const system = [
    '你是 Glossae 长文分片分析助手。请用简洁清晰的中文输出本节摘要，无需输出 JSON 或多余开场白。',
    taskLine,
  ].join('\n\n')

  const headerParts = [
    params.documentTitle ? `文档标题：${params.documentTitle}` : '',
    params.segment.heading ? `本节标题：${params.segment.heading}` : '',
    `分片序号：第 ${params.segment.index} / ${params.segment.total} 节`,
  ].filter(Boolean)

  const content = `${headerParts.join('\n')}\n\n[正文片段]\n${params.segment.text}`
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
  instruction?: string
  webSources?: readonly WebSourceRef[]
}): {
  system: string
  messages: ProviderMessage[]
  estimatedInputTokens: number
} {
  const system = [
    '你是 Glossae 桌面阅读助手。请汇总各分节摘要，先在 coreMeaning 中给出整体结论，再在 keyPoints 中按逻辑顺序列出结构化分节要点。',
    getActionInstruction(params.actionId, params.translationTargetLanguage, params.instruction),
    JSON_CONTRACT_INSTRUCTION,
  ].join('\n\n')

  const blocks: string[] = []
  if (params.context.selection.trim()) {
    blocks.push(`[文档标题/锚点 L0]\n${params.context.selection.trim()}`)
  }
  if (params.context.pageUrl) {
    blocks.push(`[页面链接 L3]\n${params.context.pageUrl}`)
  }
  const summaryText = params.segmentSummaries
    .map(
      (item) =>
        `### 第 ${item.index} 节${item.heading ? `：${item.heading}` : ''}\n${item.summary.trim()}`,
    )
    .join('\n\n')
  blocks.push(`[分节摘要汇总]\n${summaryText}`)

  if (params.webSources && params.webSources.length > 0) {
    const formattedSources = params.webSources
      .map(
        (src, i) =>
          `[${i + 1}] ${src.title}\nURL: ${src.url}${src.snippet ? `\n摘要: ${src.snippet}` : ''}`,
      )
      .join('\n\n')
    blocks.push(`[互联网参考来源]\n${formattedSources}`)
  }
  if (params.instruction?.trim()) {
    blocks.push(`[用户补充指令]\n${params.instruction.trim()}`)
  }

  const content = blocks.join('\n\n')
  return {
    system,
    messages: [{ role: 'user', content }],
    estimatedInputTokens: estimateTokens(system) + estimateTokens(content),
  }
}
