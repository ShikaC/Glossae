import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  ArchivedConversationOrigin,
  ArchivedConversationRecord,
  ArchivedConversationSummary,
  ArchivedConversationTurn,
} from '@core/conversations/index'
import { deriveConversationTitle, isGenericPolishTitle } from '@core/conversations/index'
import { stripOcrTextFromAnswer } from '@core/review/transitions'
import { getErrorMessage, GlossaeError } from '@contracts/errors'
import type { ConversationTurn } from '@contracts/types'
import { parseBase64DataUrl } from '../providers/http'
import type { StructuredLogger } from './logger'
import type { SettingsService } from './settings'
import { atomicWriteFileSync, backupCorruptFileSync } from '../storage/jsonl-store'

/**
 * 本地会话留档持久化服务（单一权威）：
 * - 索引与文本对话以原子写落盘至 `<userData>/conversations.json`
 * - 截图原图（在设置 archive.saveCaptureImages = true 时）按独立文件存于 `<userData>/conversation-assets/`
 * - 删除单条会话、自动裁剪超限旧会话或清空全部历史时同步删除对应图片资产，杜绝孤立残留
 */

const CONVERSATIONS_FILE_NAME = 'conversations.json'
const ASSETS_DIR_NAME = 'conversation-assets'
const MAX_ARCHIVED_CONVERSATIONS = 500

interface PersistedConversationsPayload {
  version: 1
  conversations: ArchivedConversationRecord[]
}

export interface ConversationArchiveServiceOptions {
  userDataDir: string
  settingsService: SettingsService
  logger?: StructuredLogger
  onChanged?: (summaries: ArchivedConversationSummary[]) => void
}

function parseImageDataUrl(dataUrl: string): { mime: string; ext: string; buffer: Buffer } | null {
  const parsed = parseBase64DataUrl(dataUrl)
  if (!parsed) return null
  const mime = parsed.mediaType === 'image/jpg' ? 'image/jpeg' : parsed.mediaType
  if (mime !== 'image/jpeg' && mime !== 'image/png' && mime !== 'image/webp') return null
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
  try {
    const buffer = Buffer.from(parsed.data, 'base64')
    if (buffer.length === 0) return null
    return { mime, ext, buffer }
  } catch {
    return null
  }
}

function resolveDisplayTitle(rec: ArchivedConversationRecord): string {
  const primaryAction = rec.turns[0]?.actionId ?? rec.primaryAction
  if (primaryAction === 'polish' && isGenericPolishTitle(rec.title)) {
    const firstTurn = rec.turns[0]
    return deriveConversationTitle({
      actionId: 'polish',
      answerTitle: firstTurn?.answer?.title,
      answerCoreMeaning: firstTurn?.answer?.coreMeaning,
      selectionText: rec.selectionText,
      promptText: firstTurn?.promptText,
      windowTitle: rec.windowTitle,
      fallback: rec.title,
    })
  }
  return rec.title
}

function toSummary(rec: ArchivedConversationRecord): ArchivedConversationSummary {
  const primaryAction = rec.turns[0]?.actionId ?? rec.primaryAction
  return {
    id: rec.id,
    title: resolveDisplayTitle(rec),
    origin: rec.origin,
    ...(primaryAction ? { primaryAction } : {}),
    ...(rec.sourceApp ? { sourceApp: rec.sourceApp } : {}),
    ...(rec.windowTitle ? { windowTitle: rec.windowTitle } : {}),
    ...(rec.pageUrl ? { pageUrl: rec.pageUrl } : {}),
    turnCount: rec.turns.length,
    hasCaptureImage: Boolean(rec.captureImageAsset),
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    ...(rec.archivedAt ? { archivedAt: rec.archivedAt } : {}),
  }
}

export class ConversationArchiveService {
  private readonly filePath: string
  private readonly assetsDir: string
  private readonly settingsService: SettingsService
  private readonly logger?: StructuredLogger
  private readonly onChanged?: (summaries: ArchivedConversationSummary[]) => void
  private records: ArchivedConversationRecord[] = []
  private loadReadOnly = false

  constructor(options: ConversationArchiveServiceOptions) {
    this.filePath = path.join(options.userDataDir, CONVERSATIONS_FILE_NAME)
    this.assetsDir = path.join(options.userDataDir, ASSETS_DIR_NAME)
    this.settingsService = options.settingsService
    this.logger = options.logger
    this.onChanged = options.onChanged
    this.records = this.loadFromDisk()
  }

  /**
   * 列出本地会话摘要：默认返回未归档的活跃会话；传入 `{ archived: true }` 时返回已归档会话。
   */
  listSummaries(options?: { archived?: boolean }): ArchivedConversationSummary[] {
    const wantArchived = options?.archived === true
    return this.records
      .filter((r) => (wantArchived ? Boolean(r.archivedAt) : !r.archivedAt))
      .sort((a, b) =>
        wantArchived
          ? (b.archivedAt ?? b.updatedAt).localeCompare(a.archivedAt ?? a.updatedAt)
          : b.updatedAt.localeCompare(a.updatedAt),
      )
      .map(toSummary)
  }

  getById(id: string): ArchivedConversationRecord | null {
    const found = this.records.find((r) => r.id === id)
    if (!found) return null
    const captureImageDataUrl = found.captureImageAsset
      ? this.readAssetAsDataUrl(found.captureImageAsset)
      : undefined
    const primaryAction = found.turns[0]?.actionId ?? found.primaryAction
    return {
      ...found,
      title: resolveDisplayTitle(found),
      ...(primaryAction ? { primaryAction } : {}),
      turns: found.turns.map((t) => ({ ...t })),
      ...(captureImageDataUrl ? { captureImageDataUrl } : {}),
    }
  }

  /**
   * 在主窗口点击“新建会话”时创建一条空白自由对话记录。
   */
  createChat(title?: string): ArchivedConversationRecord {
    const now = new Date().toISOString()
    const record: ArchivedConversationRecord = {
      id: randomUUID(),
      title: title?.trim() || '新会话',
      origin: 'chat',
      turnCount: 0,
      hasCaptureImage: false,
      createdAt: now,
      updatedAt: now,
      turns: [],
    }
    const previousRecords = [...this.records]
    this.records.unshift(record)
    const overflowAssets = this.pruneOverflow(record.id)
    if (!this.persistAtomic()) {
      this.records = previousRecords
      throw new GlossaeError('E_STORE_CORRUPT', '创建会话写入本地留档失败，请检查磁盘空间与权限')
    }
    for (const asset of overflowAssets) {
      this.removeAsset(asset)
    }
    this.emitChanged()
    return { ...record, turns: [] }
  }

  /**
   * 自动留档单轮问答（既支持悬浮结果面板的划词/截图/链接/页面会话，也支持主窗自由对话）。
   * 若 archive.enabled 关闭且 origin !== 'chat'，则跳过持久化。
   */
  upsertTurn(params: {
    conversationId: string
    origin: ArchivedConversationOrigin
    titleHint?: string
    sourceApp?: string
    windowTitle?: string
    pageUrl?: string
    selectionText?: string
    documentText?: string
    ocrText?: string | null
    captureImageDataUrl?: string | null
    turn: ArchivedConversationTurn
  }): ArchivedConversationRecord | null {
    const archiveCfg = this.settingsService.getSettingsView().archive
    let existing = this.records.find((r) => r.id === params.conversationId)
    // 关闭自动留档仅拦截自动新建的非 chat 留档；已在留档中的既有会话允许用户在工作台主动续聊落盘
    if (!archiveCfg.enabled && params.origin !== 'chat' && !existing) {
      return null
    }

    const now = params.turn.createdAt || new Date().toISOString()
    const allowCapturePersistence = archiveCfg.saveCaptureImages
    const safeOcrText = allowCapturePersistence ? params.ocrText : undefined
    const safeTurn: ArchivedConversationTurn =
      !allowCapturePersistence && params.turn.answer
        ? { ...params.turn, answer: stripOcrTextFromAnswer(params.turn.answer) }
        : params.turn
    const previousSnapshot = this.records.map((rec) => ({
      ...rec,
      turns: rec.turns.map((t) => ({ ...t })),
    }))
    let newlyWrittenAsset: string | undefined

    if (!existing) {
      const assetName =
        allowCapturePersistence && params.captureImageDataUrl
          ? this.writeAssetFromDataUrl(params.conversationId, params.captureImageDataUrl)
          : undefined
      newlyWrittenAsset = assetName

      const title = deriveConversationTitle({
        actionId: safeTurn.actionId,
        answerTitle: safeTurn.answer?.title,
        answerCoreMeaning: safeTurn.answer?.coreMeaning,
        promptText: safeTurn.promptText,
        selectionText: params.selectionText,
        windowTitle: params.windowTitle,
        fallback: params.titleHint,
      })

      existing = {
        id: params.conversationId,
        title,
        origin: params.origin,
        primaryAction: safeTurn.actionId,
        ...(params.sourceApp ? { sourceApp: params.sourceApp } : {}),
        ...(params.windowTitle ? { windowTitle: params.windowTitle } : {}),
        ...(params.pageUrl ? { pageUrl: params.pageUrl } : {}),
        ...(params.selectionText ? { selectionText: params.selectionText } : {}),
        ...(params.documentText ? { documentText: params.documentText } : {}),
        ...(safeOcrText ? { ocrText: safeOcrText } : {}),
        ...(assetName ? { captureImageAsset: assetName } : {}),
        turnCount: 1,
        hasCaptureImage: Boolean(assetName),
        createdAt: now,
        updatedAt: now,
        turns: [safeTurn],
      }
      this.records.unshift(existing)
    } else {
      const existingTurnIndex = existing.turns.findIndex((t) => t.requestId === safeTurn.requestId)
      if (existingTurnIndex >= 0) {
        existing.turns[existingTurnIndex] = safeTurn
      } else {
        existing.turns.push(safeTurn)
      }

      // 若是空白自由对话收到首条消息，用首轮标题更新会话名称
      if (
        (existing.title === '新会话' || existing.title === 'New Conversation') &&
        existing.turns.length === 1
      ) {
        existing.title = deriveConversationTitle({
          answerTitle: safeTurn.answer?.title,
          promptText: safeTurn.promptText,
          selectionText: params.selectionText,
          windowTitle: params.windowTitle,
          fallback: params.titleHint,
        })
      }

      if (!existing.captureImageAsset && allowCapturePersistence && params.captureImageDataUrl) {
        const assetName = this.writeAssetFromDataUrl(existing.id, params.captureImageDataUrl)
        if (assetName) {
          existing.captureImageAsset = assetName
          existing.hasCaptureImage = true
          newlyWrittenAsset = assetName
        }
      }
      if (!existing.ocrText && safeOcrText) {
        existing.ocrText = safeOcrText
      }
      if (!existing.documentText && params.documentText) {
        existing.documentText = params.documentText
      }
      existing.turnCount = existing.turns.length
      existing.updatedAt = now
      // 已归档会话收到新一轮追问时自动恢复到活跃会话列表
      if (existing.archivedAt) {
        delete existing.archivedAt
      }
    }

    const overflowAssets = this.pruneOverflow(existing.id)
    const persisted = this.persistAtomic()
    if (!persisted) {
      // 索引写盘失败时回滚内存快照并回收本次新写入的截图文件，消除孤儿文件与内存分叉
      this.records = previousSnapshot
      if (newlyWrittenAsset) {
        this.removeAsset(newlyWrittenAsset)
      }
      return null
    }
    for (const asset of overflowAssets) {
      this.removeAsset(asset)
    }
    this.emitChanged()
    return this.getById(existing.id)
  }

  /**
   * 将会话移入归档箱（保留完整轮次与截图资产，不再展示在左侧活跃列表，可在设置页恢复或永久删除）。
   */
  archiveConversation(id: string): boolean {
    const target = this.records.find((r) => r.id === id)
    if (!target || target.archivedAt) return false
    target.archivedAt = new Date().toISOString()
    if (!this.persistAtomic()) {
      delete target.archivedAt
      throw new GlossaeError('E_STORE_CORRUPT', '保存会话归档状态失败，请检查本地存储空间与权限')
    }
    this.emitChanged()
    return true
  }

  /**
   * 将已归档会话恢复至左侧活跃会话列表。
   */
  restoreConversation(id: string): boolean {
    const target = this.records.find((r) => r.id === id)
    if (!target || !target.archivedAt) return false
    const prevArchivedAt = target.archivedAt
    delete target.archivedAt
    if (!this.persistAtomic()) {
      target.archivedAt = prevArchivedAt
      throw new GlossaeError('E_STORE_CORRUPT', '恢复已归档会话失败，请检查本地存储空间与权限')
    }
    this.emitChanged()
    return true
  }

  deleteConversation(id: string): boolean {
    const idx = this.records.findIndex((r) => r.id === id)
    if (idx < 0) return false
    const previousRecords = [...this.records]
    const [removed] = this.records.splice(idx, 1)
    // 先原子落盘索引，确认落盘成功后再物理删除截图资产，避免写盘失败留下失联资产引用
    if (!this.persistAtomic()) {
      this.records = previousRecords
      throw new GlossaeError('E_STORE_CORRUPT', '删除会话失败，请检查本地存储空间与权限')
    }
    if (removed?.captureImageAsset) {
      this.removeAsset(removed.captureImageAsset)
    }
    this.emitChanged()
    return true
  }

  /**
   * 按范围清空历史会话并同步清理对应截图资产：
   * - active：仅清空活跃历史会话，完整保留已归档会话及其截图资产
   * - archived：仅清空已归档会话，完整保留活跃历史会话及其截图资产
   * - all：清空全部会话并清扫孤立截图资产
   */
  clearAll(scope: 'active' | 'archived' | 'all' = 'active'): void {
    const shouldRemove = (rec: ArchivedConversationRecord): boolean => {
      if (scope === 'all') return true
      if (scope === 'archived') return Boolean(rec.archivedAt)
      return !rec.archivedAt
    }

    const previousRecords = this.records
    const kept: ArchivedConversationRecord[] = []
    const assetsToRemove: string[] = []
    for (const rec of previousRecords) {
      if (shouldRemove(rec)) {
        if (rec.captureImageAsset) {
          assetsToRemove.push(rec.captureImageAsset)
        }
      } else {
        kept.push(rec)
      }
    }

    // 先原子落盘最新索引，确认落盘成功后再物理删除截图资产，避免写盘失败导致孤儿记录
    this.records = kept
    const persisted = this.persistAtomic()
    if (!persisted) {
      this.records = previousRecords
      throw new GlossaeError('E_STORE_CORRUPT', '清空历史会话失败，请检查本地存储空间与权限')
    }

    for (const asset of assetsToRemove) {
      this.removeAsset(asset)
    }

    // 当全部会话均已清空时，顺带清扫目录内可能残留的孤立截图资产文件
    if (this.records.length === 0) {
      try {
        if (fs.existsSync(this.assetsDir)) {
          for (const name of fs.readdirSync(this.assetsDir)) {
            this.removeAsset(name)
          }
        }
      } catch {
        // ignore sweep error
      }
    }
    this.emitChanged()
  }

  /**
   * 构造最近 20 轮对话历史，支持用户在主窗口对任意历史会话继续追问。
   */
  getHistoryTurnsForModel(id: string): ConversationTurn[] {
    const rec = this.records.find((r) => r.id === id)
    if (!rec) return []
    const turns: ConversationTurn[] = []
    for (const item of rec.turns) {
      if (!item.answer) continue
      if (item.promptText.trim()) {
        turns.push({ role: 'user', content: item.promptText.trim() })
      }
      const assistantSummary = item.answer.evidenceSpan
        ? `${item.answer.coreMeaning}\n证据：${item.answer.evidenceSpan}`
        : item.answer.coreMeaning
      turns.push({ role: 'assistant', content: assistantSummary })
    }
    return turns.slice(-40)
  }

  private emitChanged(): void {
    this.onChanged?.(this.listSummaries())
  }

  private pruneOverflow(protectedId?: string): string[] {
    if (this.records.length <= MAX_ARCHIVED_CONVERSATIONS) return []
    // 容量淘汰始终保护当前刚创建或写入的会话；其余记录优先保留已归档会话并淘汰最旧记录，
    // 防止归档箱满 500 条时当场裁掉刚新建/留档的活跃会话
    this.records.sort((a, b) => {
      if (protectedId) {
        const aProtected = a.id === protectedId ? 1 : 0
        const bProtected = b.id === protectedId ? 1 : 0
        if (aProtected !== bProtected) return bProtected - aProtected
      }
      const aArchived = a.archivedAt ? 1 : 0
      const bArchived = b.archivedAt ? 1 : 0
      if (aArchived !== bArchived) return bArchived - aArchived
      return b.updatedAt.localeCompare(a.updatedAt)
    })
    const dropped = this.records.splice(MAX_ARCHIVED_CONVERSATIONS)
    const assetsToRemove: string[] = []
    for (const item of dropped) {
      if (item.captureImageAsset) {
        assetsToRemove.push(item.captureImageAsset)
      }
    }
    return assetsToRemove
  }

  private writeAssetFromDataUrl(conversationId: string, dataUrl: string): string | undefined {
    const parsed = parseImageDataUrl(dataUrl)
    if (!parsed) return undefined
    try {
      const safeId = conversationId.replace(/[^a-zA-Z0-9_-]/g, '')
      const fileName = `${safeId}.${parsed.ext}`
      atomicWriteFileSync(path.join(this.assetsDir, fileName), parsed.buffer)
      return fileName
    } catch (err) {
      this.logger?.warn('conversations', {
        message: `保存会话截图资产失败: ${getErrorMessage(err)}`,
      })
      return undefined
    }
  }

  private readAssetAsDataUrl(fileName: string): string | undefined {
    const base = path.basename(fileName)
    const full = path.join(this.assetsDir, base)
    try {
      if (!fs.existsSync(full)) return undefined
      const buf = fs.readFileSync(full)
      const ext = path.extname(base).toLowerCase()
      const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
      return `data:${mime};base64,${buf.toString('base64')}`
    } catch {
      return undefined
    }
  }

  private removeAsset(fileName: string): void {
    const base = path.basename(fileName)
    const full = path.join(this.assetsDir, base)
    try {
      if (fs.existsSync(full)) {
        fs.unlinkSync(full)
      }
    } catch {
      // 忽略资产文件已不存在或占用错误
    }
  }

  private loadFromDisk(): ArchivedConversationRecord[] {
    if (!fs.existsSync(this.filePath)) return []
    let raw: string
    try {
      raw = fs.readFileSync(this.filePath, 'utf8')
    } catch (err) {
      this.loadReadOnly = true
      this.logger?.warn('conversations', {
        message: `读取 conversations.json 遭遇文件系统异常，已启用只读保护防止覆写历史会话: ${getErrorMessage(err)}`,
      })
      return []
    }
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedConversationsPayload>
      if (!parsed || !Array.isArray(parsed.conversations)) return []
      return parsed.conversations
        .filter((item): item is ArchivedConversationRecord =>
          Boolean(item && typeof item.id === 'string' && Array.isArray(item.turns)),
        )
        .map((item) => {
          // 清理可能意外残留的内联 dataUrl，仅保留文件名引用
          const { captureImageDataUrl: _inline, ...rest } = item
          void _inline
          return {
            ...rest,
            turnCount: item.turns.length,
            hasCaptureImage: Boolean(item.captureImageAsset),
          }
        })
    } catch (err) {
      // 损坏时先备份原文件再初始化为空列表；若备份失败则启用只读保护防止后续写入无备份覆盖历史会话
      const backedUp = backupCorruptFileSync(this.filePath, 'conversations')
      if (!backedUp) {
        this.loadReadOnly = true
      }
      this.logger?.warn('conversations', {
        message: backedUp
          ? `解析 conversations.json 失败，已备份原文件并初始化为空列表: ${getErrorMessage(err)}`
          : `解析 conversations.json 失败且备份受阻，已启用只读保护并保留原文件: ${getErrorMessage(err)}`,
      })
      return []
    }
  }

  private persistAtomic(): boolean {
    if (this.loadReadOnly) {
      return false
    }
    try {
      const sanitized: PersistedConversationsPayload = {
        version: 1,
        conversations: this.records.map((rec) => {
          const { captureImageDataUrl: _inline, ...rest } = rec
          void _inline
          return {
            ...rest,
            turnCount: rec.turns.length,
            hasCaptureImage: Boolean(rec.captureImageAsset),
          }
        }),
      }
      atomicWriteFileSync(this.filePath, `${JSON.stringify(sanitized, null, 2)}\n`)
      return true
    } catch (err) {
      this.logger?.warn('conversations', {
        message: `写入 conversations.json 失败: ${getErrorMessage(err)}`,
      })
      return false
    }
  }
}
