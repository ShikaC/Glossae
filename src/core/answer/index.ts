import { ACTION_REGISTRY, type AnswerKind, type ModelActionId } from '../actions/index'
import type { ContextSnapshot, ResultContextView } from '../context/index'
import type { AppError } from '../errors'

/**
 * 请求、对话会话、结构化回答与流式 JSON 增量解析纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.5 与 9.2。
 */

export type Confidence = 'high' | 'medium' | 'low'
export type RequestKind = 'first' | 'followUp'
export type DegradationReason =
  'visionFallback' | 'contextTimeout' | 'pageFetchFailed' | 'webSearchFailed'

export interface WebSourceRef {
  title: string
  url: string
  snippet: string
  siteName?: string
}

export interface ConversationTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface FollowUpInput {
  baseRequestId: string
  instruction?: string
  includeDocumentText?: boolean
  includeImage?: boolean
  enableWebSearch?: boolean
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
  site?: string | null
  degraded?: boolean
  degradedReasons?: DegradationReason[]
  evidenceUnverified?: boolean
  interrupted?: boolean
  ocrText?: string
  webSources?: WebSourceRef[]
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
  baseRequestId?: string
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
  /** 链接抓取或页面解释完成后回传完整正文，供结果面板展示文档附件卡片与全文预览 */
  documentText?: string
  documentTitle?: string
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
  /** 本次模型请求总耗时（毫秒） */
  durationMs?: number
  /** 思考型模型推理阶段耗时（毫秒，仅输出 reasoning 时记录） */
  reasoningDurationMs?: number
}

export interface AiErrorPayload {
  requestId: string
  error: AppError
}

export interface StreamingAnswerPreview {
  coreMeaning: string | null
  coreMeaningDone: boolean
  keyPoints: string[]
  keyPointsDone: boolean
  evidenceSpan: string | null
  evidenceSpanDone: boolean
}

function scanJsonStringLiteral(
  rawBuffer: string,
  contentStart: number,
): { value: string; closed: boolean; endIndex: number } {
  let out = ''
  let escaped = false

  for (let i = contentStart; i < rawBuffer.length; i += 1) {
    const ch = rawBuffer[i]
    if (ch === undefined) break

    if (escaped) {
      if (ch === 'n') out += '\n'
      else if (ch === 'r') out += '\r'
      else if (ch === 't') out += '\t'
      else if (ch === 'b') out += '\b'
      else if (ch === 'f') out += '\f'
      else if (ch === '"' || ch === '\\' || ch === '/') out += ch
      else if (ch === 'u') {
        const remaining = rawBuffer.length - (i + 1)
        const hex = rawBuffer.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          const codeUnit = parseInt(hex, 16)
          // 检测 UTF-16 高代理（0xD800–0xDBFF），等待后续 \uYYYY 低代理完整到达后再输出，杜绝跨 chunk 产出孤立高代理
          if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            const afterHigh = rawBuffer.slice(i + 5, i + 11)
            const lowMatch = /^\\u([0-9a-fA-F]{4})$/.exec(afterHigh)
            if (lowMatch) {
              const lowUnit = parseInt(lowMatch[1]!, 16)
              if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
                out += String.fromCharCode(codeUnit, lowUnit)
                i += 10
              } else {
                out += String.fromCharCode(codeUnit)
                i += 4
              }
            } else if (
              afterHigh.length < 6 &&
              (afterHigh === '' || afterHigh === '\\' || /^\\u[0-9a-fA-F]{0,3}$/.test(afterHigh))
            ) {
              return { value: out, closed: false, endIndex: i - 1 }
            } else {
              out += String.fromCharCode(codeUnit)
              i += 4
            }
          } else {
            out += String.fromCharCode(codeUnit)
            i += 4
          }
        } else if (remaining < 4 && /^[0-9a-fA-F]*$/.test(hex)) {
          // 仅在剩余字符不足 4 位且当前均为合法十六进制前缀时等待后续 chunk
          return { value: out, closed: false, endIndex: i - 1 }
        } else {
          // 模型输出非法 \u 转义时按字面保留，避免后续整个流式预览永久冻结
          out += '\\u'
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
      return { value: out, closed: true, endIndex: i + 1 }
    }

    out += ch
  }

  return { value: out, closed: false, endIndex: rawBuffer.length }
}

function extractStreamingJsonStringField(
  rawBuffer: string,
  fieldName: string,
): { value: string | null; closed: boolean } {
  const regex = new RegExp(`"${fieldName}"\\s*:\\s*"`)
  const keyMatch = regex.exec(rawBuffer)
  if (!keyMatch || keyMatch.index === undefined) {
    return { value: null, closed: false }
  }
  const scanned = scanJsonStringLiteral(rawBuffer, keyMatch.index + keyMatch[0].length)
  return { value: scanned.value, closed: scanned.closed }
}

function extractStreamingJsonStringArrayField(
  rawBuffer: string,
  fieldName: string,
): { items: string[]; closed: boolean } {
  const regex = new RegExp(`"${fieldName}"\\s*:\\s*\\[`)
  const keyMatch = regex.exec(rawBuffer)
  if (!keyMatch || keyMatch.index === undefined) {
    return { items: [], closed: false }
  }

  const items: string[] = []
  let cursor = keyMatch.index + keyMatch[0].length

  while (cursor < rawBuffer.length) {
    // 跳过空白与逗号分隔符
    while (cursor < rawBuffer.length) {
      const ch = rawBuffer[cursor]
      if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === ',') {
        cursor += 1
      } else {
        break
      }
    }

    if (cursor >= rawBuffer.length) {
      return { items, closed: false }
    }

    const ch = rawBuffer[cursor]
    if (ch === ']') {
      return { items, closed: true }
    }

    if (ch === '"') {
      const scanned = scanJsonStringLiteral(rawBuffer, cursor + 1)
      if (scanned.value.length > 0 || !scanned.closed) {
        items.push(scanned.value)
      }
      cursor = scanned.endIndex
      if (!scanned.closed) {
        return { items, closed: false }
      }
      continue
    }

    // 遇到非字符串异常 token，结束扫描
    break
  }

  return { items, closed: false }
}

/**
 * 在流式输出阶段从不完整 JSON 文本中逐字增量提取 coreMeaning、keyPoints 与 evidenceSpan，
 * 避免 coreMeaning 结束后在 keyPoints/evidenceSpan 生成期间界面停顿，直到结束才一次性弹出。
 */
export function extractStreamingAnswerPreview(rawBuffer: string): StreamingAnswerPreview {
  const core = extractStreamingJsonStringField(rawBuffer, 'coreMeaning')
  const points = extractStreamingJsonStringArrayField(rawBuffer, 'keyPoints')
  const evidence = extractStreamingJsonStringField(rawBuffer, 'evidenceSpan')

  // 若模型未按 JSON 开头直接输出纯文本，超过少量前缀后直接回退流式展示纯文本（排除含围栏或 JSON 对象开头的混排前言）
  if (core.value === null) {
    const trimmed = rawBuffer.trimStart()
    if (
      trimmed.length >= 16 &&
      !trimmed.startsWith('{') &&
      !trimmed.startsWith('```') &&
      !trimmed.includes('```') &&
      !trimmed.includes('{"')
    ) {
      return {
        coreMeaning: trimmed,
        coreMeaningDone: false,
        keyPoints: [],
        keyPointsDone: false,
        evidenceSpan: null,
        evidenceSpanDone: false,
      }
    }
  }

  return {
    coreMeaning: core.value,
    coreMeaningDone: core.closed,
    keyPoints: points.items,
    keyPointsDone: points.closed,
    evidenceSpan: evidence.value,
    evidenceSpanDone: evidence.closed,
  }
}

/**
 * 在流式输出阶段从不完整 JSON 文本中增量提取 coreMeaning 字段值，
 * 未解析出 coreMeaning 前返回 null（界面显示“生成中”）。
 */
export function extractStreamingCoreMeaning(rawBuffer: string): string | null {
  return extractStreamingAnswerPreview(rawBuffer).coreMeaning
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

/**
 * 提升回答正文可读性：当单段中出现内联分点列举（①②③、1. 2. 3.、1、2、3、（1）（2））时，
 * 自动在各分点前插入换行符，避免长段挤作一团，同时严防误拆版本号（v1.2.3）或小数（3.14）。
 */
export function formatReadableAnswerText(raw: string): string {
  if (!raw) return raw
  const lines = raw.replace(/\r\n/g, '\n').split('\n')

  const formattedLines = lines.map((line) => {
    let out = line

    // 1. 圆圈序号 ① ② ③ ...
    const circledMatches = out.match(/[①②③④⑤⑥⑦⑧⑨⑩]/g)
    if (circledMatches && circledMatches.length >= 2) {
      out = out.replace(/([：:；;。])\s*(?=[①②③④⑤⑥⑦⑧⑨⑩])/g, '$1\n')
      out = out.replace(/([^\n\s])\s+(?=[①②③④⑤⑥⑦⑧⑨⑩])/g, '$1\n')
    }

    // 2. 括号序号 （1）（2） 或 (1)(2)
    if (/[（(]1[）)]/.test(out) && /[（(]2[）)]/.test(out)) {
      out = out.replace(/([：:；;。])\s*(?=[（(]\d{1,2}[）)])/g, '$1\n')
      out = out.replace(/([^\n\s])\s+(?=[（(]\d{1,2}[）)])/g, '$1\n')
    }

    // 3. 阿拉伯数字分点 1. / 2. 或 1、 / 2、（仅在后续非数字且非版本号/小数时拆分）
    const hasDotList =
      /(?:^|[\s：:；;。])1\.(?!\d)/.test(out) && /(?:^|[\s：:；;。])2\.(?!\d)/.test(out)
    const hasDunList =
      /(?:^|[\s：:；;。])1、(?!\d)/.test(out) && /(?:^|[\s：:；;。])2、(?!\d)/.test(out)
    if (hasDotList || hasDunList) {
      out = out.replace(/([：:；;。])\s*(?=\d{1,2}[.、](?!\d))/g, '$1\n')
      out = out.replace(/([^\n\s0-9.vV])\s+(?=\d{1,2}[.、](?!\d))/g, '$1\n')
    }

    return out
  })

  return formattedLines.join('\n')
}
