import fs from 'node:fs'
import path from 'node:path'

/**
 * 知识库通用持久化基础原语：
 * - 原子写入（临时文件 + fsync + 可选 .bak 备份 + rename）
 * - JSONL 单行追加（写入 + fsync）
 * - JSONL latest-wins 读取（忽略尾部未闭合半行，跳过损坏中间行并统计损坏行数，AC-69）
 */

export function renameWithWinRetrySync(fromPath: string, toPath: string): void {
  const maxAttempts = process.platform === 'win32' ? 4 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(fromPath, toPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (attempt < maxAttempts && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        // Windows 杀软或同步工具短暂占用目标文件时短退避重试
        const until = Date.now() + attempt * 20
        while (Date.now() < until) {
          // short synchronous spin backoff
        }
        continue
      }
      throw err
    }
  }
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  if (process.platform === 'win32') return
  let dirFd: number | null = null
  try {
    dirFd = fs.openSync(dirPath, 'r')
    fs.fsyncSync(dirFd)
  } catch {
    // 某些只读或虚拟文件系统不支持目录 fsync，忽略降级
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd)
      } catch {
        // ignore
      }
    }
  }
}

function isSymlinkPathSync(targetPath: string): boolean {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink()
  } catch {
    return false
  }
}

export function atomicWriteFileSync(
  filePath: string,
  content: string | Buffer,
  options?: { backupPath?: string },
): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  let fd: number | null = null
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600)
    if (typeof content === 'string') {
      fs.writeFileSync(fd, content, 'utf8')
    } else {
      fs.writeFileSync(fd, content)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null

    if (options?.backupPath && fs.existsSync(filePath)) {
      let backupTmp: string | null = null
      try {
        // 直接使用 lstatSync 检测符号链接（包括悬空符号链接），拒绝向符号链接路径写备份
        const backupIsSymlink = isSymlinkPathSync(options.backupPath)
        if (!backupIsSymlink) {
          backupTmp = `${options.backupPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
          fs.copyFileSync(filePath, backupTmp)
          renameWithWinRetrySync(backupTmp, options.backupPath)
          backupTmp = null
        }
      } catch {
        // 备份失败时仍优先保证主写入或让调用方按需处理
      } finally {
        if (backupTmp && fs.existsSync(backupTmp)) {
          try {
            fs.unlinkSync(backupTmp)
          } catch {
            // ignore cleanup error
          }
        }
      }
    }

    renameWithWinRetrySync(tmpPath, filePath)
    fsyncDirectoryBestEffort(dir)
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
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  let prefix = ''
  // 若磁盘现有文件非空且末尾缺少换行符（例如未修复的崩溃半行），前置补齐换行符防止新记录与半行粘连丢数
  try {
    const stat = fs.statSync(filePath)
    if (stat.size > 0) {
      const readFd = fs.openSync(filePath, 'r')
      try {
        const lastByte = Buffer.alloc(1)
        fs.readSync(readFd, lastByte, 0, 1, stat.size - 1)
        if (lastByte[0] !== 0x0a) {
          prefix = '\n'
        }
      } finally {
        fs.closeSync(readFd)
      }
    }
  } catch {
    // 文件尚未创建时直接追加
  }
  const line = `${prefix}${JSON.stringify(record)}\n`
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

/**
 * 将损坏的持久化 JSON 文件备份为 `<prefix>.corrupt-<timestamp>.json`（权限尽量收紧至 0o600）。
 * 返回是否备份成功；备份失败时调用方应启用只读保护，避免覆写原文件。
 */
export function backupCorruptFileSync(filePath: string, prefix: string): boolean {
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const backupPath = path.join(path.dirname(filePath), `${prefix}.corrupt-${ts}.json`)
    fs.copyFileSync(filePath, backupPath)
    try {
      fs.chmodSync(backupPath, 0o600)
    } catch {
      // Windows 不支持 POSIX chmod
    }
    return true
  } catch {
    return false
  }
}
