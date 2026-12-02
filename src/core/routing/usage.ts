/**
 * 模型使用量统计（请求数、输入/输出/总 Token、最近使用时间）纯领域规则。
 * 遵循 PROJECT-SPEC.md 6.8 与 9.4：
 * - 上游未返回 usage 字段时回退至本地估算 Token，并标记 hasEstimatedTokens = true
 */

export interface ModelUsageStats {
  profileId: string
  totalRequests: number
  successRequests: number
  failedRequests: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  hasEstimatedTokens: boolean
  lastUsedAt: string | null
}

export interface UsageSuccessInput {
  promptTokens: number
  completionTokens: number
  totalTokens?: number
  estimated: boolean
  timestamp?: string
}

export interface UsageFailureInput {
  timestamp?: string
}

export function createEmptyModelUsageStats(profileId: string): ModelUsageStats {
  return {
    profileId,
    totalRequests: 0,
    successRequests: 0,
    failedRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    hasEstimatedTokens: false,
    lastUsedAt: null,
  }
}

export function applyUsageSuccess(
  prev: ModelUsageStats | undefined,
  profileId: string,
  input: UsageSuccessInput,
): ModelUsageStats {
  const base = prev ?? createEmptyModelUsageStats(profileId)
  const promptTokens = Math.max(0, Math.round(input.promptTokens))
  const completionTokens = Math.max(0, Math.round(input.completionTokens))
  const totalTokens = Math.max(
    promptTokens + completionTokens,
    Math.round(input.totalTokens ?? promptTokens + completionTokens),
  )

  return {
    profileId,
    totalRequests: base.totalRequests + 1,
    successRequests: base.successRequests + 1,
    failedRequests: base.failedRequests,
    promptTokens: base.promptTokens + promptTokens,
    completionTokens: base.completionTokens + completionTokens,
    totalTokens: base.totalTokens + totalTokens,
    hasEstimatedTokens: base.hasEstimatedTokens || input.estimated,
    lastUsedAt: input.timestamp ?? new Date().toISOString(),
  }
}

export function applyUsageFailure(
  prev: ModelUsageStats | undefined,
  profileId: string,
  input?: UsageFailureInput,
): ModelUsageStats {
  const base = prev ?? createEmptyModelUsageStats(profileId)
  return {
    ...base,
    totalRequests: base.totalRequests + 1,
    failedRequests: base.failedRequests + 1,
    lastUsedAt: input?.timestamp ?? new Date().toISOString(),
  }
}

export function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens))
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(2)}M`
  }
  if (safe >= 10_000) {
    return `${(safe / 1_000).toFixed(1)}K`
  }
  return safe.toLocaleString('en-US')
}
