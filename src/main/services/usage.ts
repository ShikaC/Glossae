import fs from 'node:fs'
import path from 'node:path'
import type { ModelPricing, ModelUsageStats, PricingCurrency } from '@contracts/types'
import {
  applyUsageFailure,
  applyUsageSuccess,
  createEmptyModelUsageStats,
} from '@core/routing/index'
import type { StructuredLogger } from './logger'

/**
 * 模型使用量统计持久化单一权威（<userData>/model-usage.json）：
 * - 记录每个模型档案的累计请求次数（成功/失败）、输入/输出/总 Token、累计估算费用与最近使用时间
 * - 采用临时文件原子替换写入，仅存储聚合数值，不保存任何用户正文或密钥
 */

const USAGE_FILE_NAME = 'model-usage.json'

interface PersistedUsageFile {
  version: number
  byProfile: Record<string, ModelUsageStats>
}

export interface ModelUsageServiceOptions {
  userDataDir: string
  logger?: StructuredLogger
}

function isValidUsageRecord(value: unknown): value is ModelUsageStats {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Partial<ModelUsageStats>
  return (
    typeof rec.profileId === 'string' &&
    rec.profileId.length > 0 &&
    typeof rec.totalRequests === 'number' &&
    typeof rec.successRequests === 'number' &&
    typeof rec.failedRequests === 'number' &&
    typeof rec.promptTokens === 'number' &&
    typeof rec.completionTokens === 'number' &&
    typeof rec.totalTokens === 'number' &&
    typeof rec.estimatedCost === 'number' &&
    (rec.currency === 'USD' || rec.currency === 'CNY')
  )
}

export class ModelUsageService {
  private readonly filePath: string
  private readonly logger?: StructuredLogger
  private byProfile: Record<string, ModelUsageStats> = {}

  constructor(options: ModelUsageServiceOptions) {
    this.filePath = path.join(options.userDataDir, USAGE_FILE_NAME)
    this.logger = options.logger
    this.loadFromDisk()
  }

  getAll(): Record<string, ModelUsageStats> {
    const copy: Record<string, ModelUsageStats> = {}
    for (const [id, stats] of Object.entries(this.byProfile)) {
      copy[id] = { ...stats }
    }
    return copy
  }

  getForProfile(profileId: string, defaultCurrency: PricingCurrency = 'USD'): ModelUsageStats {
    const existing = this.byProfile[profileId]
    return existing ? { ...existing } : createEmptyModelUsageStats(profileId, defaultCurrency)
  }

  recordSuccess(params: {
    profileId: string
    promptTokens: number
    completionTokens: number
    totalTokens?: number
    estimated: boolean
    pricing?: ModelPricing
  }): ModelUsageStats {
    const next = applyUsageSuccess(this.byProfile[params.profileId], params.profileId, {
      promptTokens: params.promptTokens,
      completionTokens: params.completionTokens,
      ...(params.totalTokens !== undefined ? { totalTokens: params.totalTokens } : {}),
      estimated: params.estimated,
      ...(params.pricing ? { pricing: params.pricing } : {}),
    })
    this.byProfile[params.profileId] = next
    this.saveToDisk()
    return { ...next }
  }

  recordFailure(params: { profileId: string; pricing?: ModelPricing }): ModelUsageStats {
    const next = applyUsageFailure(this.byProfile[params.profileId], params.profileId, {
      ...(params.pricing ? { pricing: params.pricing } : {}),
    })
    this.byProfile[params.profileId] = next
    this.saveToDisk()
    return { ...next }
  }

  resetProfile(profileId: string, currency: PricingCurrency = 'USD'): ModelUsageStats {
    const empty = createEmptyModelUsageStats(profileId, currency)
    this.byProfile[profileId] = empty
    this.saveToDisk()
    return { ...empty }
  }

  pruneUnknownProfiles(validProfileIds: ReadonlySet<string>): void {
    let changed = false
    for (const id of Object.keys(this.byProfile)) {
      if (!validProfileIds.has(id)) {
        delete this.byProfile[id]
        changed = true
      }
    }
    if (changed) {
      this.saveToDisk()
    }
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.byProfile = {}
      return
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedUsageFile>
      const loaded: Record<string, ModelUsageStats> = {}
      if (parsed.byProfile && typeof parsed.byProfile === 'object') {
        for (const [id, entry] of Object.entries(parsed.byProfile)) {
          if (isValidUsageRecord(entry)) {
            loaded[id] = {
              ...entry,
              hasCostData: Boolean(entry.hasCostData),
              hasEstimatedTokens: Boolean(entry.hasEstimatedTokens),
              lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
            }
          }
        }
      }
      this.byProfile = loaded
    } catch {
      this.byProfile = {}
      this.logger?.warn('usage', { message: 'model-usage.json 解析失败，已回退为空统计' })
    }
  }

  private saveToDisk(): void {
    try {
      const dir = path.dirname(this.filePath)
      fs.mkdirSync(dir, { recursive: true })
      const payload: PersistedUsageFile = {
        version: 1,
        byProfile: this.byProfile,
      }
      const tmpPath = `${this.filePath}.tmp`
      fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      fs.renameSync(tmpPath, this.filePath)
    } catch {
      this.logger?.warn('usage', { message: '写入 model-usage.json 失败' })
    }
  }
}
