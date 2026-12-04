import fs from 'node:fs'
import path from 'node:path'
import type { ModelUsageStats } from '@contracts/types'
import {
  applyUsageFailure,
  applyUsageSuccess,
  createEmptyModelUsageStats,
} from '@core/routing/index'
import type { StructuredLogger } from './logger'
import { atomicWriteFileSync } from '../storage/jsonl-store'

/**
 * 模型使用量统计持久化单一权威（<userData>/model-usage.json）：
 * - 记录每个模型的累计请求次数（成功/失败）、输入/输出/总 Token 与最近使用时间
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

function isValidUsageRecord(value: unknown): value is Partial<ModelUsageStats> {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Partial<ModelUsageStats>
  return (
    typeof rec.profileId === 'string' &&
    rec.profileId.length > 0 &&
    typeof rec.totalRequests === 'number' &&
    Number.isFinite(rec.totalRequests) &&
    rec.totalRequests >= 0 &&
    typeof rec.successRequests === 'number' &&
    Number.isFinite(rec.successRequests) &&
    rec.successRequests >= 0 &&
    typeof rec.failedRequests === 'number' &&
    Number.isFinite(rec.failedRequests) &&
    rec.failedRequests >= 0 &&
    typeof rec.promptTokens === 'number' &&
    Number.isFinite(rec.promptTokens) &&
    rec.promptTokens >= 0 &&
    typeof rec.completionTokens === 'number' &&
    Number.isFinite(rec.completionTokens) &&
    rec.completionTokens >= 0 &&
    typeof rec.totalTokens === 'number' &&
    Number.isFinite(rec.totalTokens) &&
    rec.totalTokens >= 0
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

  getForProfile(profileId: string): ModelUsageStats {
    const existing = this.byProfile[profileId]
    return existing ? { ...existing } : createEmptyModelUsageStats(profileId)
  }

  recordSuccess(params: {
    profileId: string
    promptTokens: number
    completionTokens: number
    totalTokens?: number
    estimated: boolean
  }): ModelUsageStats {
    const next = applyUsageSuccess(this.byProfile[params.profileId], params.profileId, {
      promptTokens: params.promptTokens,
      completionTokens: params.completionTokens,
      ...(params.totalTokens !== undefined ? { totalTokens: params.totalTokens } : {}),
      estimated: params.estimated,
    })
    this.byProfile[params.profileId] = next
    this.saveToDisk()
    return { ...next }
  }

  recordFailure(params: { profileId: string }): ModelUsageStats {
    const next = applyUsageFailure(this.byProfile[params.profileId], params.profileId)
    this.byProfile[params.profileId] = next
    this.saveToDisk()
    return { ...next }
  }

  resetProfile(profileId: string): ModelUsageStats {
    const empty = createEmptyModelUsageStats(profileId)
    this.byProfile[profileId] = empty
    this.saveToDisk()
    return { ...empty }
  }

  resetAll(): ModelUsageStats {
    this.byProfile = {}
    this.saveToDisk()
    return createEmptyModelUsageStats('__global__')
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
              profileId: entry.profileId!,
              totalRequests: entry.totalRequests!,
              successRequests: entry.successRequests!,
              failedRequests: entry.failedRequests!,
              promptTokens: entry.promptTokens!,
              completionTokens: entry.completionTokens!,
              totalTokens: entry.totalTokens!,
              hasEstimatedTokens: Boolean(entry.hasEstimatedTokens),
              lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
            }
          }
        }
      }
      this.byProfile = loaded
    } catch {
      try {
        const ts = new Date().toISOString().replace(/[:.]/g, '-')
        const backupPath = path.join(path.dirname(this.filePath), `model-usage.corrupt-${ts}.json`)
        fs.copyFileSync(this.filePath, backupPath)
      } catch {
        // 忽略备份失败
      }
      this.byProfile = {}
      this.logger?.warn('usage', {
        message: 'model-usage.json 解析失败，已备份原文件并回退为空统计',
      })
    }
  }

  private saveToDisk(): void {
    try {
      const payload: PersistedUsageFile = {
        version: 1,
        byProfile: this.byProfile,
      }
      atomicWriteFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`)
    } catch {
      this.logger?.warn('usage', { message: '写入 model-usage.json 失败' })
    }
  }
}
