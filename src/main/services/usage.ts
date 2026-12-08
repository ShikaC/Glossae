import fs from 'node:fs'
import path from 'node:path'
import { GlossaeError, getErrorMessage } from '@contracts/errors'
import type { ModelUsageStats } from '@contracts/types'
import {
  applyUsageFailure,
  applyUsageSuccess,
  createEmptyModelUsageStats,
} from '@core/routing/index'
import type { StructuredLogger } from './logger'
import { atomicWriteFileSync, backupCorruptFileSync } from '../storage/jsonl-store'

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

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeProfileKey(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !FORBIDDEN_PROTO_KEYS.has(id)
}

export class ModelUsageService {
  private readonly filePath: string
  private readonly logger?: StructuredLogger
  private byProfile = new Map<string, ModelUsageStats>()
  private loadReadOnly = false

  constructor(options: ModelUsageServiceOptions) {
    this.filePath = path.join(options.userDataDir, USAGE_FILE_NAME)
    this.logger = options.logger
    this.loadFromDisk()
  }

  getAll(): Record<string, ModelUsageStats> {
    const copy: Record<string, ModelUsageStats> = {}
    for (const [id, stats] of this.byProfile.entries()) {
      copy[id] = { ...stats }
    }
    return copy
  }

  getForProfile(profileId: string): ModelUsageStats {
    const existing = this.byProfile.get(profileId)
    return existing ? { ...existing } : createEmptyModelUsageStats(profileId)
  }

  recordSuccess(params: {
    profileId: string
    promptTokens: number
    completionTokens: number
    totalTokens?: number
    estimated: boolean
  }): ModelUsageStats {
    return this.mutateProfile(params.profileId, (prev) =>
      applyUsageSuccess(prev, params.profileId, {
        promptTokens: params.promptTokens,
        completionTokens: params.completionTokens,
        ...(params.totalTokens !== undefined ? { totalTokens: params.totalTokens } : {}),
        estimated: params.estimated,
      }),
    )
  }

  recordFailure(params: {
    profileId: string
    promptTokens?: number
    completionTokens?: number
    totalTokens?: number
    estimated?: boolean
  }): ModelUsageStats {
    return this.mutateProfile(params.profileId, (prev) =>
      applyUsageFailure(prev, params.profileId, {
        ...(params.promptTokens !== undefined ? { promptTokens: params.promptTokens } : {}),
        ...(params.completionTokens !== undefined
          ? { completionTokens: params.completionTokens }
          : {}),
        ...(params.totalTokens !== undefined ? { totalTokens: params.totalTokens } : {}),
        ...(params.estimated !== undefined ? { estimated: params.estimated } : {}),
      }),
    )
  }

  resetProfile(profileId: string): ModelUsageStats {
    return this.mutateProfile(profileId, () => createEmptyModelUsageStats(profileId), true)
  }

  resetAll(): ModelUsageStats {
    const prev = new Map(this.byProfile)
    this.byProfile.clear()
    if (!this.saveToDisk()) {
      this.byProfile = prev
      throw new GlossaeError('E_STORE_CORRUPT', '清零模型使用量统计失败，请检查本地存储空间与权限')
    }
    return createEmptyModelUsageStats('__global__')
  }

  pruneUnknownProfiles(validProfileIds: ReadonlySet<string>): void {
    const removed: Array<[string, ModelUsageStats]> = []
    for (const [id, stats] of this.byProfile.entries()) {
      if (!validProfileIds.has(id)) {
        removed.push([id, stats])
        this.byProfile.delete(id)
      }
    }
    if (removed.length > 0 && !this.saveToDisk()) {
      for (const [id, stats] of removed) {
        this.byProfile.set(id, stats)
      }
    }
  }

  private mutateProfile(
    profileId: string,
    buildNext: (prev: ModelUsageStats | undefined) => ModelUsageStats,
    throwOnPersistFailure = false,
  ): ModelUsageStats {
    if (!isSafeProfileKey(profileId)) {
      return createEmptyModelUsageStats(profileId)
    }
    const prev = this.byProfile.get(profileId)
    const next = buildNext(prev)
    this.byProfile.set(profileId, next)
    if (!this.saveToDisk()) {
      if (prev) this.byProfile.set(profileId, prev)
      else this.byProfile.delete(profileId)
      if (throwOnPersistFailure) {
        throw new GlossaeError(
          'E_STORE_CORRUPT',
          '保存模型使用量统计失败，请检查本地存储空间与权限',
        )
      }
      return prev ? { ...prev } : createEmptyModelUsageStats(profileId)
    }
    return { ...next }
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.byProfile = new Map()
      return
    }
    let raw: string
    try {
      raw = fs.readFileSync(this.filePath, 'utf8')
    } catch (err) {
      this.loadReadOnly = true
      this.byProfile = new Map()
      this.logger?.warn('usage', {
        message: `读取 model-usage.json 遭遇文件系统异常，已启用只读保护防止覆写历史用量: ${getErrorMessage(err)}`,
      })
      return
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedUsageFile>
      const loaded = new Map<string, ModelUsageStats>()
      if (parsed.byProfile && typeof parsed.byProfile === 'object') {
        for (const [id, entry] of Object.entries(parsed.byProfile)) {
          if (isSafeProfileKey(id) && isValidUsageRecord(entry)) {
            loaded.set(id, {
              profileId: entry.profileId!,
              totalRequests: entry.totalRequests!,
              successRequests: entry.successRequests!,
              failedRequests: entry.failedRequests!,
              promptTokens: entry.promptTokens!,
              completionTokens: entry.completionTokens!,
              totalTokens: entry.totalTokens!,
              hasEstimatedTokens: Boolean(entry.hasEstimatedTokens),
              lastUsedAt: typeof entry.lastUsedAt === 'string' ? entry.lastUsedAt : null,
            })
          }
        }
      }
      this.byProfile = loaded
    } catch {
      const backedUp = backupCorruptFileSync(this.filePath, 'model-usage')
      if (!backedUp) {
        this.loadReadOnly = true
      }
      this.byProfile = new Map()
      this.logger?.warn('usage', {
        message: backedUp
          ? 'model-usage.json 解析失败，已备份原文件并回退为空统计'
          : 'model-usage.json 解析失败且备份受阻，已启用只读保护并保留原文件',
      })
    }
  }

  private saveToDisk(): boolean {
    if (this.loadReadOnly) {
      return false
    }
    try {
      const payload: PersistedUsageFile = {
        version: 1,
        byProfile: this.getAll(),
      }
      atomicWriteFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`)
      return true
    } catch {
      this.logger?.warn('usage', { message: '写入 model-usage.json 失败' })
      return false
    }
  }
}
