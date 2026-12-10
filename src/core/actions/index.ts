/**
 * 动作注册表：全应用唯一权威定义，对应 PROJECT-SPEC.md 6.2 与 15.3。
 */

export const ACTION_IDS = ['explain', 'translate', 'summarize', 'polish', 'search', 'copy'] as const

export type ActionId = (typeof ACTION_IDS)[number]

export const MODEL_ACTION_IDS = ['explain', 'translate', 'summarize', 'polish'] as const
export type ModelActionId = (typeof MODEL_ACTION_IDS)[number]

export type AnswerKind = 'term' | 'phrase' | 'sentence' | 'passage' | 'document'

export interface ActionDefinition {
  id: ActionId
  requiresModel: boolean
  icon: string
  promptVersion: string | null
  defaultKind: AnswerKind | null
  labelKey: string
  primaryResultLabelKey: string | null
  keyPointsLabelKey: string | null
}

export const ACTION_REGISTRY: Readonly<Record<ActionId, ActionDefinition>> = {
  explain: {
    id: 'explain',
    requiresModel: true,
    icon: 'sparkles',
    promptVersion: 'explain-v1',
    defaultKind: 'term',
    labelKey: 'actions.explain',
    primaryResultLabelKey: 'result.labels.explain.primary',
    keyPointsLabelKey: 'result.labels.explain.keyPoints',
  },
  translate: {
    id: 'translate',
    requiresModel: true,
    icon: 'languages',
    promptVersion: 'translate-v1',
    defaultKind: 'sentence',
    labelKey: 'actions.translate',
    primaryResultLabelKey: 'result.labels.translate.primary',
    keyPointsLabelKey: 'result.labels.translate.keyPoints',
  },
  summarize: {
    id: 'summarize',
    requiresModel: true,
    icon: 'file-text',
    promptVersion: 'summarize-v1',
    defaultKind: 'passage',
    labelKey: 'actions.summarize',
    primaryResultLabelKey: 'result.labels.summarize.primary',
    keyPointsLabelKey: 'result.labels.summarize.keyPoints',
  },
  polish: {
    id: 'polish',
    requiresModel: true,
    icon: 'wand',
    promptVersion: 'polish-v1',
    defaultKind: 'sentence',
    labelKey: 'actions.polish',
    primaryResultLabelKey: 'result.labels.polish.primary',
    keyPointsLabelKey: 'result.labels.polish.keyPoints',
  },
  search: {
    id: 'search',
    requiresModel: false,
    icon: 'search',
    promptVersion: null,
    defaultKind: null,
    labelKey: 'actions.search',
    primaryResultLabelKey: null,
    keyPointsLabelKey: null,
  },
  copy: {
    id: 'copy',
    requiresModel: false,
    icon: 'copy',
    promptVersion: null,
    defaultKind: null,
    labelKey: 'actions.copy',
    primaryResultLabelKey: null,
    keyPointsLabelKey: null,
  },
}

export interface ActionCapabilities {
  /** 首轮请求前是否等待慢速 L2 周边屏幕 OCR */
  readonly awaitPendingL2: boolean
  /** 首轮与追问是否默认响应全局“自动联网”配置 */
  readonly autoWebSearch: boolean
  /** 是否向提示词注入个人术语表回灌 */
  readonly glossaryFeedback: boolean
  /** 首轮是否执行原文 evidenceSpan 强校验与模型修复重试 */
  readonly verifyEvidence: boolean
  /** 首轮完成后是否进入待审核术语草稿队列 */
  readonly glossaryReview: boolean
  /** 首轮回答是否展示“证据片段”与“定位原文”卡片 */
  readonly showEvidenceCard: boolean
  /** 首轮底部元信息栏是否展示“置信度 / 领域 / 站点”词条标签 */
  readonly showTermMetaBadges: boolean
  /** 底部元信息栏是否允许展示“备选”标签 */
  readonly showAlternativesBadge: boolean
  /** 结果面板左下角是否展示“联网查证”与“查术语库”快捷入口 */
  readonly showExplainQuickTools: boolean
}

export const MODEL_ACTION_CAPABILITIES: Readonly<Record<ModelActionId, ActionCapabilities>> = {
  explain: {
    awaitPendingL2: true,
    autoWebSearch: true,
    glossaryFeedback: true,
    verifyEvidence: true,
    glossaryReview: true,
    showEvidenceCard: true,
    showTermMetaBadges: true,
    showAlternativesBadge: true,
    showExplainQuickTools: true,
  },
  translate: {
    awaitPendingL2: false,
    autoWebSearch: false,
    glossaryFeedback: false,
    verifyEvidence: false,
    glossaryReview: false,
    showEvidenceCard: false,
    showTermMetaBadges: false,
    showAlternativesBadge: true,
    showExplainQuickTools: false,
  },
  summarize: {
    awaitPendingL2: false,
    autoWebSearch: false,
    glossaryFeedback: false,
    verifyEvidence: false,
    glossaryReview: false,
    showEvidenceCard: false,
    showTermMetaBadges: false,
    showAlternativesBadge: false,
    showExplainQuickTools: false,
  },
  polish: {
    awaitPendingL2: false,
    autoWebSearch: false,
    glossaryFeedback: false,
    verifyEvidence: false,
    glossaryReview: false,
    showEvidenceCard: false,
    showTermMetaBadges: false,
    showAlternativesBadge: false,
    showExplainQuickTools: false,
  },
}

export function getActionCapabilities(actionId: ModelActionId): ActionCapabilities {
  return MODEL_ACTION_CAPABILITIES[actionId]
}

/**
 * 判断翻译源文本是否属于单词或极短词组，用于决定是否允许保留极简备选译法（alternatives）。
 * 整句、多句或包含分句标点的文本一律返回 false，确保长句翻译只输出纯净译文。
 */
export function isShortTranslationTerm(rawText: string): boolean {
  const text = rawText.trim()
  if (!text) return false
  if (/[\r\n]/.test(text)) return false
  if (/[。！？!?;；,，、]/.test(text)) return false
  if (/\.\s|\.$/.test(text)) return false
  const chars = Array.from(text)
  if (chars.length > 32) return false
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length > 4) return false
  return true
}

export function isModelActionId(id: string): id is ModelActionId {
  return (MODEL_ACTION_IDS as readonly string[]).includes(id)
}

export function getActionDefinition(id: ActionId): ActionDefinition {
  return ACTION_REGISTRY[id]
}
