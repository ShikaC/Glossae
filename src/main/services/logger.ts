import fs from 'node:fs'
import path from 'node:path'
import type { ErrorCode } from '@contracts/errors'

/**
 * 结构化 JSON 行日志器：写入 {userData}/logs/，单文件上限 5MB，保留 5 个文件。
 * 遵循 PROJECT-SPEC.md 8.11 脱敏约定：正文区严禁记录选区原文、模型输出、密钥或窗口标题。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogRecord {
  ts: string
  level: LogLevel
  scope: string
  appVersion: string
  requestId?: string
  baseRequestId?: string
  code?: ErrorCode | string
  durationMs?: number
  provider?: string
  model?: string
  promptVersion?: string
  retryKind?: 'local' | 'model'
  mode?: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
  }
  message?: string
}

const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_ROTATED_FILES = 5

/**
 * 脱敏日志文本：遮蔽 Bearer / sk- 密钥形态、URL 查询参数与用户信息，防止敏感片段落盘。
 */
export function sanitizeLogMessage(raw: string): string {
  return raw
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(
      /\b(sk-[A-Za-z0-9_-]{8,}|tvly-[A-Za-z0-9_-]{8,}|BSA[A-Za-z0-9_-]{8,})\b/g,
      '[REDACTED]',
    )
    .replace(/(https?:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[REDACTED]')
}

export class StructuredLogger {
  private readonly logDir: string
  private readonly appVersion: string
  private readonly baseFilePath: string

  constructor(logDir: string, appVersion: string) {
    this.logDir = logDir
    this.appVersion = appVersion
    this.baseFilePath = path.join(logDir, 'glossae.log')
    fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 })
  }

  getLogDir(): string {
    return this.logDir
  }

  log(
    level: LogLevel,
    scope: string,
    fields?: Omit<LogRecord, 'ts' | 'level' | 'scope' | 'appVersion'>,
  ): void {
    const safeFields = fields?.message
      ? { ...fields, message: sanitizeLogMessage(fields.message) }
      : fields
    const entry: LogRecord = {
      ts: new Date().toISOString(),
      level,
      scope,
      appVersion: this.appVersion,
      ...safeFields,
    }

    try {
      this.rotateIfNeeded()
      fs.appendFileSync(this.baseFilePath, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      })
    } catch {
      // 日志写入失败时静默降级，避免阻断主业务流程
    }
  }

  info(scope: string, fields?: Omit<LogRecord, 'ts' | 'level' | 'scope' | 'appVersion'>): void {
    this.log('info', scope, fields)
  }

  warn(scope: string, fields?: Omit<LogRecord, 'ts' | 'level' | 'scope' | 'appVersion'>): void {
    this.log('warn', scope, fields)
  }

  error(scope: string, fields?: Omit<LogRecord, 'ts' | 'level' | 'scope' | 'appVersion'>): void {
    this.log('error', scope, fields)
  }

  private rotateIfNeeded(): void {
    if (!fs.existsSync(this.baseFilePath)) return
    const stat = fs.statSync(this.baseFilePath)
    if (stat.size < MAX_FILE_BYTES) return

    // 按 glossae.log.4 -> 删除, glossae.log.3 -> .4, ..., glossae.log -> .1 轮转
    for (let idx = MAX_ROTATED_FILES - 1; idx >= 1; idx -= 1) {
      const src = idx === 1 ? this.baseFilePath : `${this.baseFilePath}.${idx - 1}`
      const dst = `${this.baseFilePath}.${idx}`
      if (fs.existsSync(src)) {
        if (idx === MAX_ROTATED_FILES - 1 && fs.existsSync(dst)) {
          fs.unlinkSync(dst)
        }
        fs.renameSync(src, dst)
      }
    }
  }
}
