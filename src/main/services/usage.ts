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

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isSafeProfileKey(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !FORBIDDEN_PROTO_KEYS.has(id)
}

function createNullProtoMap(): Record<string, ModelUsageStats> {
  return Object.create(null) as Record<string, ModelUsageStats>
}

export class ModelUsageService {
  private readonly filePath: string
  private readonly logger?: StructuredLogger
  private byProfile: Record<string, ModelUsageStats> = createNullProtoMap()

  constructor(options: ModelUsageServiceOptions) {
    this.filePath = path.join(options.userDataDir, USAGE_FILE_NAME)
    this.logger = options.logger
    this.loadFromDisk()
  }

  getAll(): Record<string, ModelUsageStats> {
    const copy: Record<string, ModelUsageStats> = {}
    for (const [id, stats] of Object.entries(this.byProfile)) {
      if (!isSafeProfileKey(id)) continue
      copy[id] = { ...stats }
    }
    return copy
  }

  getForProfile(profileId: string): ModelUsageStats {
    if (!isSafeProfileKey(profileId)) {
      return createEmptyModelUsageStats(profileId)
    }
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
    if (!isSafeProfileKey(params.profileId)) {
      return createEmptyModelUsageStats(params.profileId)
    }
    const prev = this.byProfile[params.profileId]
    const next = applyUsageSuccess(prev, params.profileId, {
      promptTokens: params.promptTokens,
      completionTokens: params.completionTokens,
      ...(params.totalTokens !== undefined ? { totalTokens: params.totalTokens } : {}),
      estimated: params.estimated,
    })
    this.byProfile[params.profileId] = next
    if (!this.saveToDisk()) {
      if (prev) this.byProfile[params.profileId] = prev
      else delete this.byProfile[params.profileId]
      return prev ? { ...prev } : createEmptyModelUsageStats(params.profileId)
    }
    return { ...next }
  }

  recordFailure(params: {
    profileId: string
    promptTokens?: number
    completionTokens?: number
    totalTokens?: number
    estimated?: boolean
  }): ModelUsageStats {
    if (!isSafeProfileKey(params.profileId)) {
      return createEmptyModelUsageStats(params.profileId)
    }
    const prev = this.byProfile[params.profileId]
    const next = applyUsageFailure(prev, params.profileId, {
      ...(params.promptTokens !== undefined ? { promptTokens: params.promptTokens } : {}),
      ...(params.completionTokens !== undefined
        ? { completionTokens: params.completionTokens }
        : {}),
      ...(params.totalTokens !== undefined ? { totalTokens: params.totalTokens } : {}),
      ...(params.estimated !== undefined ? { estimated: params.estimated } : {}),
    })
    this.byProfile[params.profileId] = next
    if (!this.saveToDisk()) {
      if (prev) this.byProfile[params.profileId] = prev
      else delete this.byProfile[params.profileId]
      return prev ? { ...prev } : createEmptyModelUsageStats(params.profileId)
    }
    return { ...next }
  }

  resetProfile(profileId: string): ModelUsageStats {
    if (!isSafeProfileKey(profileId)) {
      return createEmptyModelUsageStats(profileId)
    }
    const prev = this.byProfile[profileId]
    const empty = createEmptyModelUsageStats(profileId)
    this.byProfile[profileId] = empty
    if (!this.saveToDisk()) {
      if (prev) this.byProfile[profileId] = prev
      else delete this.byProfile[profileId]
      return prev ? { ...prev } : createEmptyModelUsageStats(profileId)
    }
    return { ...empty }
  }

  resetAll(): ModelUsageStats {
    const prev = this.byProfile
    this.byProfile = createNullProtoMap()
    if (!this.saveToDisk()) {
      this.byProfile = prev
      const entries = Object.values(prev)
      let latestUsedAt: string | null = null
      for (const s of entries) {
        if (s.lastUsedAt && (!latestUsedAt || s.lastUsedAt > latestUsedAt)) {
          latestUsedAt = s.lastUsedAt
        }
      }
      return {
        ...createEmptyModelUsageStats('__global__'),
        totalRequests: entries.reduce((sum, s) => sum + s.totalRequests, 0),
        successRequests: entries.reduce((sum, s) => sum + s.successRequests, 0),
        failedRequests: entries.reduce((sum, s) => sum + s.failedRequests, 0),
        promptTokens: entries.reduce((sum, s) => sum + s.promptTokens, 0),
        completionTokens: entries.reduce((sum, s) => sum + s.completionTokens, 0),
        totalTokens: entries.reduce((sum, s) => sum + s.totalTokens, 0),
        hasEstimatedTokens: entries.some((s) => s.hasEstimatedTokens),
        lastUsedAt: latestUsedAt,
      }
    }
    return createEmptyModelUsageStats('__global__')
  }

  pruneUnknownProfiles(validProfileIds: ReadonlySet<string>): void {
    const removed: Array<[string, ModelUsageStats]> = []
    for (const id of Object.keys(this.byProfile)) {
      if (!validProfileIds.has(id)) {
        removed.push([id, this.byProfile[id]!])
        delete this.byProfile[id]
      }
    }
    if (removed.length > 0 && !this.saveToDisk()) {
      for (const [id, stats] of removed) {
        this.byProfile[id] = stats
      }
    }
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.byProfile = createNullProtoMap()
      return
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedUsageFile>
      const loaded = createNullProtoMap()
      if (parsed.byProfile && typeof parsed.byProfile === 'object') {
        for (const [id, entry] of Object.entries(parsed.byProfile)) {
          if (isSafeProfileKey(id) && isValidUsageRecord(entry)) {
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
      this.byProfile = createNullProtoMap()
      this.logger?.warn('usage', {
        message: 'model-usage.json 解析失败，已备份原文件并回退为空统计',
      })
    }
  }

  private saveToDisk(): boolean {
    try {
      const payload: PersistedUsageFile = {
        version: 1,
        byProfile: this.byProfile,
      }
      atomicWriteFileSync(this.filePath, `${JSON.stringify(payload, null, 2)}\n`)
      return true
    } catch {
      this.logger?.warn('usage', { message: '写入 model-usage.json 失败' })
      return false
    }
  }
}
