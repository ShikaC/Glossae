import { createAppError, type AppError } from '../errors'

export {
  extractSearchQueryFromContext,
  extractUrlFromSelection,
  splitDocumentIntoSegments,
  type DocumentSegment,
} from './segmentation'
export {
  aggregateModelUsage,
  applyUsageFailure,
  applyUsageSuccess,
  createEmptyModelUsageStats,
  formatTokenCount,
  type GlobalModelUsageSummary,
  type ModelUsageStats,
  type UsageFailureInput,
  type UsageSuccessInput,
} from './usage'

/**
 * 模型档案默认值、校验规则与长文/图片分流策略。
 * 遵循 PROJECT-SPEC.md 6.4.3 与 9.4。
 */

export type ModelProtocol = 'openai' | 'anthropic'

export interface ModelProfileInput {
  id: string
  name: string
  protocol: ModelProtocol
  baseUrl: string
  model: string
  contextWindow: number
  maxOutputTokens: number
  vision: boolean
  temperature: number
  jsonMode: boolean
}

export interface ModelProfile extends ModelProfileInput {
  apiKeyRef: string
}

export interface ModelProfileView extends ModelProfileInput {
  apiKeyLastFour: string | null
}

export const MODEL_PROFILE_DEFAULTS = {
  contextWindow: 8192,
  maxOutputTokens: 2048,
  temperature: 0.7,
  vision: false,
  jsonMode: false,
} as const

export const MIN_AVAILABLE_CONTEXT_WINDOW = 1536
export const DEFAULT_DOCUMENT_THRESHOLD_CAP = 8000
export const MAX_SEGMENT_TARGET_TOKENS = 5000
export const MIN_SEGMENT_TARGET_TOKENS = 1024
export const SEGMENT_OVERLAP_RATIO = 0.1
export const PROVIDER_TIMEOUT_MS = 60_000
export const PROVIDER_FIRST_TOKEN_TIMEOUT_MS = 15_000

/**
 * 校验字符串是否为合法 http 或 https URL。
 */
export function isHttpOrHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 校验服务基础地址：仅允许 http/https，禁止携带 userinfo、query（?）与 fragment（#），
 * 防止后续路径拼接时被 # 或 ? 截断形成任意路径 SSRF。
 */
export function isCleanHttpBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#')) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return !parsed.username && !parsed.password && !parsed.search && !parsed.hash
  } catch {
    return false
  }
}

/**
 * 校验模型档案参数合法性：
 * - contextWindow 必须大于 maxOutputTokens
 * - contextWindow - maxOutputTokens 必须至少为 1,536
 * - temperature 范围 [0, 2]
 * - baseUrl 必须为 http 或 https 地址
 */
export function validateModelProfileInput(profile: ModelProfileInput): AppError | null {
  const id = profile.id.trim()
  const name = profile.name.trim()
  const model = profile.model.trim()
  const baseUrl = profile.baseUrl.trim()

  if (!id || id.length > 128) {
    return createAppError('E_MODEL_PROFILE_INVALID', '模型档案标识不能为空且不超过 128 字符')
  }
  if (!name || name.length > 80) {
    return createAppError('E_MODEL_PROFILE_INVALID', '模型档案名称不能为空且不超过 80 字符')
  }
  if (!model || model.length > 128) {
    return createAppError('E_MODEL_PROFILE_INVALID', '模型名不能为空且不超过 128 字符')
  }
  if (!baseUrl || baseUrl.length > 2048) {
    return createAppError('E_MODEL_PROFILE_INVALID', '服务地址不能为空且不超过 2048 字符')
  }

  if (!isHttpOrHttpsUrl(baseUrl)) {
    return createAppError('E_MODEL_PROFILE_INVALID', '服务地址必须为合法的 http 或 https URL')
  }
  if (!isCleanHttpBaseUrl(baseUrl)) {
    return createAppError(
      'E_MODEL_PROFILE_INVALID',
      '服务基础地址禁止包含凭据、查询参数（?）或锚点（#）',
    )
  }

  if (
    !Number.isInteger(profile.contextWindow) ||
    !Number.isInteger(profile.maxOutputTokens) ||
    profile.contextWindow <= 0 ||
    profile.maxOutputTokens <= 0 ||
    profile.contextWindow <= profile.maxOutputTokens ||
    profile.contextWindow - profile.maxOutputTokens < MIN_AVAILABLE_CONTEXT_WINDOW
  ) {
    return createAppError(
      'E_MODEL_PROFILE_INVALID',
      `上下文窗口与最大输出 token 必须为正整数，且可用窗口至少为 ${MIN_AVAILABLE_CONTEXT_WINDOW} token`,
    )
  }

  if (!Number.isFinite(profile.temperature) || profile.temperature < 0 || profile.temperature > 2) {
    return createAppError('E_MODEL_PROFILE_INVALID', '采样温度必须在 0 到 2 之间')
  }

  return null
}

/**
 * 计算分档阈值 D = floor(min(8000, 0.4 * W, W - O))。
 */
export function computeDocumentThresholdD(contextWindow: number, maxOutputTokens: number): number {
  return Math.floor(
    Math.min(DEFAULT_DOCUMENT_THRESHOLD_CAP, 0.4 * contextWindow, contextWindow - maxOutputTokens),
  )
}

/**
 * 计算分段块目标大小 target = min(5000, max(1024, W - O - 512), D)。
 */
export function computeSegmentTargetTokens(contextWindow: number, maxOutputTokens: number): number {
  const thresholdD = computeDocumentThresholdD(contextWindow, maxOutputTokens)
  return Math.min(
    MAX_SEGMENT_TARGET_TOKENS,
    Math.max(MIN_SEGMENT_TARGET_TOKENS, contextWindow - maxOutputTokens - 512),
    thresholdD,
  )
}

export type TextRouteStrategy = 'direct' | 'segmented' | 'forcedSegmented'

export interface TextRouteDecision {
  strategy: TextRouteStrategy
  thresholdD: number
  availableWindow: number
  segmentTargetTokens: number
}

/**
 * 根据输入 token 估算值 T 与模型窗口参数决定直读或分段策略。
 */
export function decideTextRoute(
  estimatedInputTokens: number,
  contextWindow: number,
  maxOutputTokens: number,
): TextRouteDecision {
  const availableWindow = contextWindow - maxOutputTokens
  const thresholdD = computeDocumentThresholdD(contextWindow, maxOutputTokens)
  const segmentTargetTokens = computeSegmentTargetTokens(contextWindow, maxOutputTokens)

  let strategy: TextRouteStrategy
  if (estimatedInputTokens < thresholdD) {
    strategy = 'direct'
  } else if (estimatedInputTokens < availableWindow) {
    strategy = 'segmented'
  } else {
    strategy = 'forcedSegmented'
  }

  return {
    strategy,
    thresholdD,
    availableWindow,
    segmentTargetTokens,
  }
}

/**
 * 构建多模型顺序故障转移候选链：
 * - 首选 activeProfileId 排在第 1 位
 * - 其余已配置模型按列表原有顺序依次排在后面作为备选
 */
export function buildOrderedModelFailoverChain<T extends { id: string }>(
  profiles: readonly T[],
  activeProfileId: string | null,
): T[] {
  if (profiles.length === 0) return []
  if (!activeProfileId) return [...profiles]
  const primary = profiles.find((p) => p.id === activeProfileId)
  if (!primary) return [...profiles]
  return [primary, ...profiles.filter((p) => p.id !== activeProfileId)]
}
