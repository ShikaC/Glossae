/**
 * 模型使用量统计（请求数、输入/输出 Token、累计费用）纯领域规则。
 * 遵循 PROJECT-SPEC.md 6.7.2 与 9.4：
 * - 单价采用每百万 Token 计费（USD 或 CNY），属于模型可选字段
 * - 每次请求按当时的模型单价累加费用，后续修改单价不影响历史累计金额
 * - 上游未返回 usage 字段时回退至本地估算 Token，并标记 hasEstimatedTokens = true
 */

export type PricingCurrency = 'USD' | 'CNY'

export interface ModelPricing {
  inputPerMillion: number
  outputPerMillion: number
  currency: PricingCurrency
}

export interface ModelUsageStats {
  profileId: string
  totalRequests: number
  successRequests: number
  failedRequests: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  estimatedCost: number
  currency: PricingCurrency
  hasCostData: boolean
  hasEstimatedTokens: boolean
  lastUsedAt: string | null
}

export interface UsageSuccessInput {
  promptTokens: number
  completionTokens: number
  totalTokens?: number
  estimated: boolean
  pricing?: ModelPricing
  timestamp?: string
}

export interface UsageFailureInput {
  pricing?: ModelPricing
  timestamp?: string
}

export function createEmptyModelUsageStats(
  profileId: string,
  currency: PricingCurrency = 'USD',
): ModelUsageStats {
  return {
    profileId,
    totalRequests: 0,
    successRequests: 0,
    failedRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCost: 0,
    currency,
    hasCostData: false,
    hasEstimatedTokens: false,
    lastUsedAt: null,
  }
}

/**
 * 计算单次请求的估算费用（保留足够精度避免极小费用被截断为 0）。
 */
export function calculateRequestCost(
  promptTokens: number,
  completionTokens: number,
  pricing?: ModelPricing,
): { cost: number; currency: PricingCurrency; hasCostData: boolean } {
  if (!pricing) {
    return { cost: 0, currency: 'USD', hasCostData: false }
  }
  const safePrompt = Math.max(0, Number.isFinite(promptTokens) ? promptTokens : 0)
  const safeCompletion = Math.max(0, Number.isFinite(completionTokens) ? completionTokens : 0)
  const inputCost = (safePrompt / 1_000_000) * Math.max(0, pricing.inputPerMillion)
  const outputCost = (safeCompletion / 1_000_000) * Math.max(0, pricing.outputPerMillion)
  const total = Math.round((inputCost + outputCost) * 1_000_000) / 1_000_000
  return {
    cost: total,
    currency: pricing.currency,
    hasCostData: true,
  }
}

export function applyUsageSuccess(
  prev: ModelUsageStats | undefined,
  profileId: string,
  input: UsageSuccessInput,
): ModelUsageStats {
  const base = prev ?? createEmptyModelUsageStats(profileId, input.pricing?.currency ?? 'USD')
  const promptTokens = Math.max(0, Math.round(input.promptTokens))
  const completionTokens = Math.max(0, Math.round(input.completionTokens))
  const totalTokens = Math.max(
    promptTokens + completionTokens,
    Math.round(input.totalTokens ?? promptTokens + completionTokens),
  )
  const costResult = calculateRequestCost(promptTokens, completionTokens, input.pricing)
  const nextCurrency = input.pricing?.currency ?? base.currency
  const nextCost =
    costResult.hasCostData && base.currency === nextCurrency
      ? Math.round((base.estimatedCost + costResult.cost) * 1_000_000) / 1_000_000
      : costResult.hasCostData
        ? costResult.cost
        : base.estimatedCost

  return {
    profileId,
    totalRequests: base.totalRequests + 1,
    successRequests: base.successRequests + 1,
    failedRequests: base.failedRequests,
    promptTokens: base.promptTokens + promptTokens,
    completionTokens: base.completionTokens + completionTokens,
    totalTokens: base.totalTokens + totalTokens,
    estimatedCost: nextCost,
    currency: nextCurrency,
    hasCostData: base.hasCostData || costResult.hasCostData,
    hasEstimatedTokens: base.hasEstimatedTokens || input.estimated,
    lastUsedAt: input.timestamp ?? new Date().toISOString(),
  }
}

export function applyUsageFailure(
  prev: ModelUsageStats | undefined,
  profileId: string,
  input?: UsageFailureInput,
): ModelUsageStats {
  const base = prev ?? createEmptyModelUsageStats(profileId, input?.pricing?.currency ?? 'USD')
  return {
    ...base,
    totalRequests: base.totalRequests + 1,
    failedRequests: base.failedRequests + 1,
    currency: input?.pricing?.currency ?? base.currency,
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

export function formatUsageCost(cost: number, currency: PricingCurrency): string {
  const symbol = currency === 'CNY' ? '¥' : '$'
  const safe = Math.max(0, Number.isFinite(cost) ? cost : 0)
  if (safe === 0) return `${symbol}0.00`
  if (safe < 0.01) return `${symbol}${safe.toFixed(4)}`
  return `${symbol}${safe.toFixed(2)}`
}
