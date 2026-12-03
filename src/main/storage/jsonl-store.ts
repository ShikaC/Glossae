import fs from 'node:fs'
import path from 'node:path'

/**
 * 知识库通用持久化基础原语：
 * - 原子写入（临时文件 + fsync + 可选 .bak 备份 + rename）
 * - JSONL 单行追加（写入 + fsync）
 * - JSONL latest-wins 读取（忽略尾部未闭合半行，跳过损坏中间行并统计损坏行数，AC-69）
 */

export function atomicWriteFileSync(
  filePath: string,
  content: string,
  options?: { backupPath?: string },
): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })

  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  let fd: number | null = null
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600)
    fs.writeFileSync(fd, content, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null

    if (options?.backupPath && fs.existsSync(filePath)) {
      try {
        fs.copyFileSync(filePath, options.backupPath)
      } catch {
        // 备份失败时仍优先保证主写入或让调用方按需处理
      }
    }

    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // ignore cleanup error
    }
    throw err
  }
}

export function appendJsonlLineSync(filePath: string, record: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const line = `${JSON.stringify(record)}\n`
  const fd = fs.openSync(filePath, 'a', 0o600)
  try {
    fs.writeFileSync(fd, line, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

export interface JsonlReadResult<T> {
  items: Map<string, T>
  corruptLines: number
  ignoredTrailingHalfLine: boolean
}

/**
 * 按行顺序读取 JSONL，同一 id 后写覆盖先写：
 * - 尾部未以换行符结尾的最后一段若无法解析，视为崩溃导致的半行并忽略（不标记损坏）
 * - 中间完整行若无法解析或校验失败，跳过该行并累加 corruptLines（用于将 jsonlOk / draftStoreOk 置为 false）
 */
export function readJsonlLatestWinsSync<T extends { id: string }>(
  filePath: string,
  parseRecord: (raw: unknown) => T | null,
): JsonlReadResult<T> {
  const items = new Map<string, T>()
  if (!fs.existsSync(filePath)) {
    return { items, corruptLines: 0, ignoredTrailingHalfLine: false }
  }

  const rawText = fs.readFileSync(filePath, 'utf8')
  if (!rawText) {
    return { items, corruptLines: 0, ignoredTrailingHalfLine: false }
  }

  const endsWithNewline = rawText.endsWith('\n')
  const rawLines = rawText.split('\n')
  let corruptLines = 0
  let ignoredTrailingHalfLine = false

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]?.replace(/\r$/, '') ?? ''
    if (!line.trim()) continue

    const isTrailingWithoutNewline = !endsWithNewline && i === rawLines.length - 1
    try {
      const parsed: unknown = JSON.parse(line)
      const validated = parseRecord(parsed)
      if (!validated) {
        if (isTrailingWithoutNewline) {
          ignoredTrailingHalfLine = true
        } else {
          corruptLines += 1
        }
        continue
      }
      items.set(validated.id, validated)
    } catch {
      if (isTrailingWithoutNewline) {
        ignoredTrailingHalfLine = true
      } else {
        corruptLines += 1
      }
    }
  }

  return { items, corruptLines, ignoredTrailingHalfLine }
}
