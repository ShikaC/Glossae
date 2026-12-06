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
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  estimated?: boolean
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
  const promptTokens = Math.max(0, Math.round(input?.promptTokens ?? 0))
  const completionTokens = Math.max(0, Math.round(input?.completionTokens ?? 0))
  const totalTokens = Math.max(
    promptTokens + completionTokens,
    Math.round(input?.totalTokens ?? promptTokens + completionTokens),
  )
  return {
    ...base,
    totalRequests: base.totalRequests + 1,
    failedRequests: base.failedRequests + 1,
    promptTokens: base.promptTokens + promptTokens,
    completionTokens: base.completionTokens + completionTokens,
    totalTokens: base.totalTokens + totalTokens,
    hasEstimatedTokens: base.hasEstimatedTokens || Boolean(input?.estimated && totalTokens > 0),
    lastUsedAt: input?.timestamp ?? new Date().toISOString(),
  }
}

export interface GlobalModelUsageSummary extends ModelUsageStats {
  activeModelCount: number
  lastUsedProfileId: string | null
}

/**
 * 汇总所有模型的全局累计使用量，按最新时间戳记录最近一次调用所属模型档案。
 */
export function aggregateModelUsage(
  byProfile: Readonly<Record<string, ModelUsageStats>>,
): GlobalModelUsageSummary {
  let totalRequests = 0
  let successRequests = 0
  let failedRequests = 0
  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  let hasEstimatedTokens = false
  let lastUsedAt: string | null = null
  let lastUsedMs = -1
  let lastUsedProfileId: string | null = null
  let activeModelCount = 0

  for (const [id, stats] of Object.entries(byProfile)) {
    if (!stats) continue
    if (stats.totalRequests > 0) {
      activeModelCount += 1
    }
    totalRequests += stats.totalRequests
    successRequests += stats.successRequests
    failedRequests += stats.failedRequests
    promptTokens += stats.promptTokens
    completionTokens += stats.completionTokens
    totalTokens += stats.totalTokens
    hasEstimatedTokens = hasEstimatedTokens || Boolean(stats.hasEstimatedTokens)
    if (stats.lastUsedAt) {
      const ts = Date.parse(stats.lastUsedAt)
      if (Number.isFinite(ts) && ts > lastUsedMs) {
        lastUsedMs = ts
        lastUsedAt = stats.lastUsedAt
        lastUsedProfileId = stats.profileId || id
      }
    }
  }

  return {
    profileId: '__global__',
    totalRequests,
    successRequests,
    failedRequests,
    promptTokens,
    completionTokens,
    totalTokens,
    hasEstimatedTokens,
    lastUsedAt,
    activeModelCount,
    lastUsedProfileId,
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
