import type { ModelActionId } from '../actions/index'
import type { AnswerPayload } from '../answer/index'
import type { AppError } from '../errors'

/**
 * 本地会话留档纯核心领域模型（零外部依赖）：
 * - 统一承载划词解释、截图解释/提问、链接总结、搜索页解释与主窗自由对话五种来源
 * - 持久化索引文件仅存元数据与文本轮次；截图图片按独立资产文件名引用，读取时按需装配 data URL
 */

export type ArchivedConversationOrigin = 'selection' | 'capture' | 'link' | 'page' | 'chat'

export type WorkspaceView = 'conversations' | 'knowledge' | 'review' | 'settings'

export interface ArchivedConversationTurn {
  requestId: string
  requestKind: 'first' | 'followUp'
  actionId: ModelActionId
  promptText: string
  answer?: AnswerPayload
  error?: AppError
  enableWebSearch?: boolean
  /** 本轮模型请求总耗时（毫秒） */
  durationMs?: number
  /** 思考型模型推理阶段耗时（毫秒） */
  reasoningDurationMs?: number
  createdAt: string
}

export interface ArchivedConversationSummary {
  id: string
  title: string
  origin: ArchivedConversationOrigin
  sourceApp?: string
  windowTitle?: string
  pageUrl?: string
  turnCount: number
  hasCaptureImage: boolean
  createdAt: string
  updatedAt: string
  /** 存在时表示该会话已移入归档箱，仅在设置页中展示并支持恢复或永久删除 */
  archivedAt?: string
}

export interface ArchivedConversationRecord extends ArchivedConversationSummary {
  selectionText?: string
  documentText?: string
  ocrText?: string
  captureImageAsset?: string
  /** 仅返回给渲染层展示时按需填充，绝不写入 conversations.json */
  captureImageDataUrl?: string
  turns: ArchivedConversationTurn[]
}

const MAX_TITLE_CHARS = 48

function clipTitle(raw: string): string {
  const single = raw.replace(/\s+/g, ' ').trim()
  if (!single) return ''
  const chars = Array.from(single)
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS).join('')}…` : single
}

/**
 * 为留档会话生成稳定且具辨识度的简短标题。
 */
export function deriveConversationTitle(params: {
  answerTitle?: string
  promptText?: string
  selectionText?: string
  windowTitle?: string
  fallback?: string
}): string {
  const candidates = [
    params.answerTitle,
    params.promptText,
    params.selectionText,
    params.windowTitle,
  ]
  for (const item of candidates) {
    if (!item) continue
    const cleaned = clipTitle(item)
    if (cleaned) return cleaned
  }
  return params.fallback?.trim() || '新会话'
}
