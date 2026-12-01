import { ACTION_REGISTRY, type AnswerKind, type ModelActionId } from '../actions/index'
import type { ContextSnapshot, ResultContextView } from '../context/index'
import type { AppError } from '../errors'

/**
 * 请求、对话会话、结构化回答与流式 JSON 增量解析纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.5 与 9.2。
 */

export type Confidence = 'high' | 'medium' | 'low'
export type RequestKind = 'first' | 'followUp'
export type DegradationReason = 'visionFallback' | 'contextTimeout' | 'pageFetchFailed'

export interface ConversationTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface ActionRequest {
  type: 'action'
  requestId: string
  actionId: ModelActionId
  selectionId: string | null
  context: ContextSnapshot
  instruction?: string
  history?: ConversationTurn[]
}

export interface FollowUpRequest {
  type: 'followUp'
  requestId: string
  actionId: ModelActionId
  baseRequestId: string
  instruction?: string
  history?: ConversationTurn[]
  includeDocumentText?: boolean
  includeImage?: boolean
}

export interface FollowUpInput {
  baseRequestId: string
  instruction?: string
  includeDocumentText?: boolean
  includeImage?: boolean
}

export interface AnswerPayload {
  title: string
  kind: AnswerKind
  coreMeaning: string
  keyPoints: string[]
  evidenceSpan: string
  confidence: Confidence
  alternatives: string[]
  domain: string | null
  degraded?: boolean
  degradedReasons?: DegradationReason[]
  evidenceUnverified?: boolean
  interrupted?: boolean
  ocrText?: string
}

export interface ConversationSession {
  baseRequestId: string
  requestIds: string[]
  contextSnapshot: ContextSnapshot
  answers: Record<string, AnswerPayload>
  captureSessionId: string | null
  createdAt: string
  updatedAt: string
}

export interface ResultOpenPayload {
  requestId: string
  requestKind: RequestKind
  actionId: ModelActionId
  selectionId: string | null
  view: ResultContextView
}

export interface AiStartedPayload {
  requestId: string
  actionId: ModelActionId
  estimatedInputTokens: number
  segmentCount?: number
  degradedReasons: DegradationReason[]
}

export type AiDeltaPayload =
  | {
      requestId: string
      type: 'text' | 'reasoning'
      text: string
    }
  | {
      requestId: string
      type: 'progress'
      completed: number
      total: number
    }

export interface AiDonePayload {
  requestId: string
  answer: AnswerPayload
}

export interface AiErrorPayload {
  requestId: string
  error: AppError
}

/**
 * 在流式输出阶段从不完整 JSON 文本中增量提取 coreMeaning 字段值，
 * 未解析出 coreMeaning 前返回 null（界面显示“生成中”）。
 */
export function extractStreamingCoreMeaning(rawBuffer: string): string | null {
  const keyMatch = /"coreMeaning"\s*:\s*"/.exec(rawBuffer)
  if (!keyMatch || keyMatch.index === undefined) return null

  const start = keyMatch.index + keyMatch[0].length
  let out = ''
  let escaped = false

  for (let i = start; i < rawBuffer.length; i += 1) {
    const ch = rawBuffer[i]
    if (ch === undefined) break

    if (escaped) {
      if (ch === 'n') out += '\n'
      else if (ch === 'r') out += '\r'
      else if (ch === 't') out += '\t'
      else if (ch === '"' || ch === '\\' || ch === '/') out += ch
      else if (ch === 'u') {
        const hex = rawBuffer.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 4
        } else {
          // Unicode 转义尚未完整到达，先停在已完整解析的位置
          break
        }
      } else {
        out += ch
      }
      escaped = false
      continue
    }

    if (ch === '\\') {
      escaped = true
      continue
    }

    if (ch === '"') {
      return out
    }

    out += ch
  }

  return out
}

/**
 * 当请求在 ContextBuilding/Requesting/Streaming 阶段被中断时，
 * 构造统一的 interrupted = true 回答对象。
 */
export function buildInterruptedAnswerPlaceholder(params: {
  actionId: ModelActionId
  title: string
  partialCoreMeaning?: string
  degradedReasons?: DegradationReason[]
  ocrText?: string
}): AnswerPayload {
  const defaultKind = ACTION_REGISTRY[params.actionId].defaultKind ?? 'term'
  const degradedReasons = params.degradedReasons ?? []
  return {
    title: params.title,
    kind: defaultKind,
    coreMeaning: params.partialCoreMeaning ?? '',
    keyPoints: [],
    evidenceSpan: '',
    confidence: 'low',
    alternatives: [],
    domain: null,
    ...(degradedReasons.length > 0 ? { degraded: true, degradedReasons } : {}),
    interrupted: true,
    ...(params.ocrText !== undefined ? { ocrText: params.ocrText } : {}),
  }
}
