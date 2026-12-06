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
  '  "coreMeaning": "【仅写纯粹的核心定义】解释动作只用 1–2 句词典式定义直接说明该词条本身是什么（例如：Muse 常指 Meta 推出的个人 AI agent 产品（muse.ai、ai.meta.com/muse）），不写帖子/页面背景、版块名、邀请码等场景叙述或检索过程；翻译动作写译文，总结动作写摘要，润色动作写改写结果",',
  '  "keyPoints": ["补充说明：将使用背景、产品细节、常见搭配或阅读场景相关的延伸说明放在此处（每条简洁清晰）"],',
  '  "evidenceSpan": "从上方提供的语境中逐字复制的一段原文依据子串；若无合适原文则为空字符串",',
  '  "title": "简短术语或标题",',
  '  "kind": "term" | "phrase" | "sentence" | "passage" | "document",',
  '  "confidence": "high" | "medium" | "low",',
  '  "alternatives": ["1-3 个极简备选词义或替代译法（每项不超过 15 字，禁止整句解释；无则为空数组）"],',
  '  "domain": "1-3 个纯粹的学科/行业/技术领域标签，多个标签用英文逗号分隔（如 \\"AI, Agent\\" 或 \\"游戏外设, 硬件\\"），严禁写入网站域名或社区/平台名（如 linux.do、LINUX DO、github.com、知乎）；无法判断时为 null",',
  '  "site": "来源网站或社区的站点标签，统一使用简洁小写域名（如 \\"linux.do\\"、\\"github.com\\"、\\"zhihu.com\\"、\\"arxiv.org\\"；来源为 LINUX DO 时写 \\"linux.do\\"，多个用英文逗号分隔）；无法判断来源站点时为 null"',
  '}',
  '严格要求：evidenceSpan 必须逐字取自提供的语境文本，不得自行改写或编造。',
  '可读性要求：当 coreMeaning 中包含 1、2、3 或 ①、②、③ 等分点列举时，务必在每个分点前使用换行符 \\n 独立成行，便于阅读。',
  '核心含义纯粹性要求（最高优先级，必须严格遵守）：',
  '- coreMeaning 只写词条本身客观、独立、可直接收录进术语词典的核心定义（通常 1–2 句话），直接以词条名称作主语开篇。',
  '- 严禁在 coreMeaning 中出现任何具体页面、帖子、版块、站点或检索过程叙述（例如“这篇”“该帖”“本帖”“福利羊毛”“论坛帖子”“结合互联网参考来源”“在当前场景下”“用于分享邀请码”等）。',
  '- ❌ 错误示例（严禁模仿）：「在 LINUX DO 论坛“福利羊毛”版的这篇帖子中，“Muse”是一个应用或产品名称，该帖专门集中分享邀请码……结合互联网参考来源，Muse 常指 Meta 推出的个人 AI agent 产品……」「在《xxx》这篇文章中，……」',
  '- ✅ 正确示例（请严格遵循）：coreMeaning 仅写「Muse 常指 Meta 推出的个人 AI agent 产品（muse.ai、ai.meta.com/muse），用于协助处理日常任务与信息管理。」或「GPW 是 Logitech G PRO Wireless 的缩写，指罗技推出的轻量级无线游戏鼠标。」',
  '- 一切非核心定义本身的延伸信息（如常见用途、版本演进、场景背景、产品官网细节等）统一写入 keyPoints（补充），不干扰 coreMeaning 的定义纯度。',
  '- 来源窗口标题仅用于辅助推断所属领域及填写 evidenceSpan，不可作为释义主语或场景定语写入 coreMeaning。',
  '表达风格要求（必须严格遵守）：',
  '- 优先使用正面、直接陈述，直接说明目标词条在所属领域中的定义、用途与事实。',
  '- 禁止在回答中使用“不是 A，而是 B”这类对比否定句式（除非确有绝对必要）。',
  '- 禁止使用“不能”“不等于”“不把”“不是”“不能看作”这类表达做边界限定，除非用户明确追问边界。',
  '严格按语境消歧要求：当术语存在多个同名实体或多重含义时，先结合上下文及对话历史所属领域判断最吻合的义项，在 coreMeaning 与 keyPoints 中仅解释该目标义项；直接忽略与该领域无关的同名检索结果，不要在正文或补充要点中提及或解释无关同名项（例如严禁写“同名还有英国摇滚乐队”“检索到的 xxx 与本话题无关”）；若确有需要备注的次要词义，仅可极简放入 alternatives 数组。',
  '置信度（confidence）判定标准：',
  '- high：词条在所属领域中有明确、稳定、可核验的定义（公认专业术语、行业标准缩写，或经上下文/互联网来源明确确认的产品与概念），且释义准确完整。',
  '- medium：上下文线索有限、存在一定推断成分，或仍有多种相近解释可能。',
  '- low：缺乏足够依据、原文残缺或高度不确定。',
].join('\n')

function getActionInstruction(
  actionId: ModelActionId,
  translationTargetLanguage: string,
  instruction?: string,
  isCaptureOrigin?: boolean,
  isFollowUp?: boolean,
): string {
  switch (actionId) {
    case 'explain':
      if (isCaptureOrigin && instruction?.trim()) {
        return '任务：结合所给截图与语境，直接、准确、简洁地回答用户基于图片提出的具体问题。'
      }
      return '任务：先根据所给背景信息与对话历史判断选中词条所属领域，再在 coreMeaning 中仅用 1–2 句词典式定义直接说明该词条的核心含义（不夹杂帖子/页面/版块背景叙述），将其他延伸说明与场景补充写入 keyPoints，并忽略跨领域无关义项。'
    case 'translate': {
      // 仅首轮将 instruction 视为目标语言覆盖；追问轮次保留原目标语言，追问文本走末尾 user 消息
      const target =
        !isFollowUp && instruction?.trim() ? instruction.trim() : translationTargetLanguage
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
  const history = normalizeConversationHistory(params.history)
  const isFollowUp = history.length > 0

  const system = [
    '你是 Glossae 桌面阅读助手，专注于结合阅读现场语境提供准确、简洁、可查证的释义与文本处理。',
    getActionInstruction(
      params.actionId,
      params.translationTargetLanguage,
      params.instruction,
      params.context.origin === 'capture',
      isFollowUp,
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
      params.context.origin === 'capture' && !isFollowUp ? '[用户提问]' : '[用户补充指令]'
    const followUpPrompt = `${label}\n${trimmedInstruction}`
    const last = messages[messages.length - 1]
    if (last && last.role === 'user') {
      last.content = `${last.content}\n\n${followUpPrompt}`
    } else {
      messages.push({ role: 'user', content: followUpPrompt })
    }
  } else if (messages[messages.length - 1]?.role === 'assistant') {
    // 保证发往模型的消息列表始终以 user 结尾，兼容严格校验角色交替与禁止 assistant prefill 的协议
    messages.push({ role: 'user', content: '[用户补充指令]\n请基于以上内容继续补充说明。' })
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
