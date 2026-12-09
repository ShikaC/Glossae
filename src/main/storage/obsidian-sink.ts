import fs from 'node:fs'
import path from 'node:path'
import type { GlossaryEntry, ObsidianSettings, SinkTargetErrorCode } from '@contracts/types'
import {
  buildObsidianCandidateFileNames,
  mergeObsidianManagedNote,
  parseObsidianNote,
  renderNewObsidianNote,
  renderObsidianSubfolder,
} from '@core/glossary/obsidian'
import {
  isValidObsidianFileNameTemplate,
  isValidObsidianRelativeFolder,
} from '@core/settings/index'
import { atomicWriteFileSync } from './jsonl-store'

/**
 * Obsidian 笔记库写入适配器（PROJECT-SPEC.md 6.7.6、AC-08、AC-38）：
 * - 严格校验目标路径位于 vaultPath 内部，禁止越界写入
 * - 维护 glossae_id → 文件路径扫描索引，重命名后自动定位；同一 glossae_id 命中多个文件时返回 E_SINK_BLOCKED
 * - 绝不覆盖未托管用户文件，冲突时按 “(领域)” → “-2”..“-20” 递增候选名，耗尽则返回 E_SINK_BLOCKED
 * - 更新托管文件时仅覆盖 8 个固定 frontmatter 键与 <!-- glossae:begin/end --> 托管块，保留用户内容并生成 .bak
 */

export class ObsidianSinkError extends Error {
  readonly code: SinkTargetErrorCode

  constructor(code: SinkTargetErrorCode, message: string) {
    super(message)
    this.name = 'ObsidianSinkError'
    this.code = code
  }
}

export interface ObsidianWriteResult {
  filePath: string
  reusedManagedFile: boolean
  avoidedUnmanagedCollision: boolean
}

function isPathInsideDirectory(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir)
  const resolvedCandidate = path.resolve(candidatePath)
  const rel = path.relative(resolvedParent, resolvedCandidate)
  if (!rel) return true
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * 核验目标路径链不含符号链接，且真实物理路径严格落在 realVaultRoot 目录内部，防止 Vault 越界读写。
 */
function assertNoSymlinkEscape(realVaultRoot: string, candidatePath: string): void {
  const resolved = path.resolve(candidatePath)
  if (!isPathInsideDirectory(realVaultRoot, resolved)) {
    throw new ObsidianSinkError('E_SINK_BLOCKED', 'Obsidian 目标路径越出 Vault 根目录，已阻断写入')
  }
  const rel = path.relative(realVaultRoot, resolved)
  if (!rel) return
  const parts = rel.split(path.sep).filter(Boolean)
  let current = realVaultRoot
  for (const part of parts) {
    current = path.join(current, part)
    let stat: fs.Stats
    try {
      // 直接调用 lstatSync 以捕获悬空符号链接（existsSync 对悬空符号链接返回 false）
      stat = fs.lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break
      }
      throw new ObsidianSinkError('E_SINK_BLOCKED', '无法验证 Obsidian 目标路径状态，已阻断写入')
    }
    if (stat.isSymbolicLink()) {
      throw new ObsidianSinkError(
        'E_SINK_BLOCKED',
        '检测到 Obsidian 目标路径包含符号链接，已阻断写入以防越界',
      )
    }
    const realCurrent = fs.realpathSync(current)
    if (!isPathInsideDirectory(realVaultRoot, realCurrent)) {
      throw new ObsidianSinkError(
        'E_SINK_BLOCKED',
        'Obsidian 目标真实路径越出 Vault 根目录，已阻断写入',
      )
    }
  }
}

function collectMarkdownFiles(rootDir: string, realVaultRoot: string, maxDepth = 10): string[] {
  if (!fs.existsSync(rootDir)) return []
  const result: string[] = []

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of entries) {
      if (item.name.startsWith('.') || item.isSymbolicLink()) continue
      const full = path.join(dir, item.name)
      try {
        const realFull = fs.realpathSync(full)
        if (!isPathInsideDirectory(realVaultRoot, realFull)) continue
      } catch {
        continue
      }
      if (item.isDirectory()) {
        walk(full, depth + 1)
      } else if (item.isFile() && item.name.toLowerCase().endsWith('.md')) {
        result.push(full)
      }
    }
  }

  walk(rootDir, 0)
  return result
}

export class ObsidianSinkAdapter {
  /**
   * 扫描指定根目录（通常为配置子目录根或目标子目录）下所有包含 glossae_id 的托管 Markdown 文件。
   */
  scanManagedIndex(searchRoot: string, realVaultRoot?: string): Map<string, string[]> {
    const index = new Map<string, string[]>()
    const rootBoundary = realVaultRoot
      ? path.resolve(realVaultRoot)
      : fs.existsSync(searchRoot)
        ? fs.realpathSync(searchRoot)
        : path.resolve(searchRoot)
    const files = collectMarkdownFiles(searchRoot, rootBoundary)
    for (const filePath of files) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8')
        const parsed = parseObsidianNote(raw)
        if (parsed.glossaeId) {
          const list = index.get(parsed.glossaeId) ?? []
          list.push(filePath)
          index.set(parsed.glossaeId, list)
        }
      } catch {
        // 扫描时忽略不可读文件，避免中断其他条目定位
      }
    }
    return index
  }

  /**
   * 将已确认的 GlossaryEntry 快照写入 Obsidian 笔记库。
   */
  writeEntry(entry: GlossaryEntry, settings: ObsidianSettings): ObsidianWriteResult {
    const vaultPath = settings.vaultPath?.trim()
    if (!vaultPath) {
      throw new ObsidianSinkError('E_SINK_WRITE_FAILED', '未配置 Obsidian Vault 目录路径')
    }
    if (!fs.existsSync(vaultPath) || !fs.statSync(vaultPath).isDirectory()) {
      throw new ObsidianSinkError('E_SINK_WRITE_FAILED', `Obsidian Vault 目录不存在：${vaultPath}`)
    }

    if (!isValidObsidianRelativeFolder(settings.folder)) {
      throw new ObsidianSinkError('E_SINK_BLOCKED', 'Obsidian 子目录设置不合法，已阻断写入')
    }
    if (!isValidObsidianFileNameTemplate(settings.fileNameTemplate)) {
      throw new ObsidianSinkError('E_SINK_BLOCKED', 'Obsidian 文件名模板不合法，已阻断写入')
    }

    const realVaultRoot = fs.realpathSync(vaultPath)
    const renderedSubfolder = renderObsidianSubfolder(settings.folder, entry.domain)
    const targetDir = path.resolve(realVaultRoot, renderedSubfolder)
    assertNoSymlinkEscape(realVaultRoot, targetDir)

    // 扫描根目录：若子目录包含 {{domain}} 变量，从固定前缀目录向上扫描；
    // 当 {{domain}} 位于路径段中间（如 Glossae/domain-{{domain}}）时回退至其父目录，避免拼接出不存在的前缀路径导致托管文件失联
    const hasTemplateVar = settings.folder.includes('{{')
    const rawPrefixBeforeVar = settings.folder.split('{{')[0] ?? ''
    const endsWithSeparator = /[/\\]$/.test(rawPrefixBeforeVar)
    const trimmedPrefix = rawPrefixBeforeVar.replace(/[/\\]+$/, '')
    let scanPrefixDir = ''
    if (hasTemplateVar && trimmedPrefix) {
      if (endsWithSeparator) {
        scanPrefixDir = trimmedPrefix
      } else {
        const parentDir = path.posix.dirname(trimmedPrefix.replace(/\\/g, '/'))
        scanPrefixDir = parentDir === '.' ? '' : parentDir
      }
    }
    const scanRoot = hasTemplateVar
      ? scanPrefixDir
        ? path.resolve(realVaultRoot, scanPrefixDir)
        : realVaultRoot
      : targetDir
    const effectiveScanRoot = isPathInsideDirectory(realVaultRoot, scanRoot) ? scanRoot : targetDir

    const managedIndex = this.scanManagedIndex(effectiveScanRoot, realVaultRoot)
    const existingMatches = managedIndex.get(entry.id) ?? []

    if (existingMatches.length > 1) {
      throw new ObsidianSinkError(
        'E_SINK_BLOCKED',
        `同一术语编号 ${entry.id} 命中了 ${existingMatches.length} 个 Obsidian 文件，请手动保留一份后重试`,
      )
    }

    if (existingMatches.length === 1) {
      const existingPath = existingMatches[0]!
      assertNoSymlinkEscape(realVaultRoot, existingPath)
      const existingRaw = this.readFileSafe(existingPath)
      const merged = mergeObsidianManagedNote(existingRaw, entry)
      if (!merged.ok) {
        throw new ObsidianSinkError('E_SINK_BLOCKED', merged.message)
      }
      this.writeManagedFileAtomic(existingPath, merged.content, true)
      return {
        filePath: existingPath,
        reusedManagedFile: true,
        avoidedUnmanagedCollision: false,
      }
    }

    // 无已托管文件：按模板及回退候选序列寻找可安全落盘的路径
    try {
      fs.mkdirSync(targetDir, { recursive: true })
    } catch (err) {
      throw new ObsidianSinkError(
        'E_SINK_WRITE_FAILED',
        `创建 Obsidian 子目录失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
    assertNoSymlinkEscape(realVaultRoot, targetDir)

    const candidates = buildObsidianCandidateFileNames({
      template: settings.fileNameTemplate,
      term: entry.term,
      domain: entry.domain,
    })

    let avoidedUnmanagedCollision = false

    for (const fileName of candidates) {
      const candidatePath = path.resolve(targetDir, fileName)
      if (!isPathInsideDirectory(targetDir, candidatePath)) {
        continue
      }
      assertNoSymlinkEscape(realVaultRoot, candidatePath)

      if (!fs.existsSync(candidatePath)) {
        const content = renderNewObsidianNote(entry)
        this.writeManagedFileAtomic(candidatePath, content, false)
        return {
          filePath: candidatePath,
          reusedManagedFile: false,
          avoidedUnmanagedCollision,
        }
      }

      // 若目标路径已被同名目录占用，视为碰撞继续尝试后续候选后缀而非抛 EISDIR 中止回退
      let candidateStat: fs.Stats
      try {
        candidateStat = fs.lstatSync(candidatePath)
      } catch {
        avoidedUnmanagedCollision = true
        continue
      }
      if (!candidateStat.isFile()) {
        avoidedUnmanagedCollision = true
        continue
      }

      // 目标已存在：检查是否为同 glossae_id 托管文件（含 YAML 异常的既有托管文件，交由 mergeObsidianManagedNote 返回 E_SINK_BLOCKED）；
      // 否则绝不覆盖未托管文件，继续尝试下一个候选后缀
      const existingRaw = this.readFileSafe(candidatePath)
      const parsed = parseObsidianNote(existingRaw)
      if (parsed.glossaeId === entry.id) {
        const merged = mergeObsidianManagedNote(existingRaw, entry)
        if (!merged.ok) {
          throw new ObsidianSinkError('E_SINK_BLOCKED', merged.message)
        }
        this.writeManagedFileAtomic(candidatePath, merged.content, true)
        return {
          filePath: candidatePath,
          reusedManagedFile: true,
          avoidedUnmanagedCollision,
        }
      }

      avoidedUnmanagedCollision = true
    }

    throw new ObsidianSinkError(
      'E_SINK_BLOCKED',
      `目标文件名及全部候选后缀均已被现有未托管文件占用，已停止写入以保护原文件`,
    )
  }

  private readFileSafe(filePath: string): string {
    try {
      return fs.readFileSync(filePath, 'utf8')
    } catch (err) {
      throw new ObsidianSinkError(
        'E_SINK_WRITE_FAILED',
        `读取 Obsidian 文件失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private writeManagedFileAtomic(filePath: string, content: string, createBackup: boolean): void {
    try {
      atomicWriteFileSync(
        filePath,
        content,
        createBackup ? { backupPath: `${filePath}.bak` } : undefined,
      )
    } catch (err) {
      throw new ObsidianSinkError(
        'E_SINK_WRITE_FAILED',
        `写入 Obsidian 笔记失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}
