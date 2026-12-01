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

export function isModelActionId(id: string): id is ModelActionId {
  return (MODEL_ACTION_IDS as readonly string[]).includes(id)
}

export function getActionDefinition(id: ActionId): ActionDefinition {
  return ACTION_REGISTRY[id]
}
