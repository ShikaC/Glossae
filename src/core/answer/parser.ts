import { ACTION_REGISTRY, type AnswerKind, type ModelActionId } from '../actions/index'
import type { AnswerPayload, Confidence } from './index'

/**
 * 模型 JSON 输出解析、一次本地修复（剥离 Markdown 围栏与首尾说明）与降级构造纯逻辑。
 * 严格遵循 PROJECT-SPEC.md 6.5 与 9.2 JSON 输出契约。
 */

const VALID_KINDS = new Set<AnswerKind>(['term', 'phrase', 'sentence', 'passage', 'document'])
const VALID_CONFIDENCES = new Set<Confidence>(['high', 'medium', 'low'])
const NULL_LIKE_TAG_RE = /^(null|none|n\/a|nil|undefined|无|暂无)$/i

function normalizeOptionalMetadataTag(raw: unknown): string | null {
  if (Array.isArray(raw)) {
    const parts = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && !NULL_LIKE_TAG_RE.test(item))
    return parts.length > 0 ? parts.join(' / ') : null
  }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || NULL_LIKE_TAG_RE.test(trimmed)) return null
  return trimmed
}

export type ParseAnswerResult =
  | { ok: true; answer: AnswerPayload; repairedLocally: boolean }
  | { ok: false; rawText: string; reason: string }

function normalizeParsedObject(
  value: unknown,
  actionId: ModelActionId,
  fallbackTitle: string,
): AnswerPayload | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }

  const obj = value as Record<string, unknown>
  if (typeof obj.coreMeaning !== 'string' || !obj.coreMeaning.trim()) {
    return null
  }

  const defaultKind = ACTION_REGISTRY[actionId].defaultKind ?? 'term'
  const rawKind =
    typeof obj.kind === 'string' ? (obj.kind.trim().toLowerCase() as AnswerKind) : defaultKind
  const kind: AnswerKind = VALID_KINDS.has(rawKind) ? rawKind : defaultKind

  const rawConfidence =
    typeof obj.confidence === 'string'
      ? (obj.confidence.trim().toLowerCase() as Confidence)
      : 'medium'
  const confidence: Confidence = VALID_CONFIDENCES.has(rawConfidence) ? rawConfidence : 'medium'

  const title =
    typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : fallbackTitle.trim()

  const keyPoints = Array.isArray(obj.keyPoints)
    ? obj.keyPoints.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : []

  const alternatives = Array.isArray(obj.alternatives)
    ? obj.alternatives.filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0,
      )
    : []

  const evidenceSpan = typeof obj.evidenceSpan === 'string' ? obj.evidenceSpan.trim() : ''

  const domain = normalizeOptionalMetadataTag(obj.domain)
  const site = normalizeOptionalMetadataTag(obj.site)

  return {
    title,
    kind,
    coreMeaning: obj.coreMeaning.trim(),
    keyPoints,
    evidenceSpan,
    confidence,
    alternatives,
    domain,
    ...(site !== null ? { site } : {}),
  }
}

/**
 * 按 JSON 字符串转义规则扫描括号配对的 `{ ... }` 对象片段：
 * - 仅在 `depth > 0`（对象内部）才进入 JSON 字符串引号状态机，避免前言中的英寸符号（14"）或中英混排引号翻转状态
 * - 若某个 `{` 直到末尾仍未闭合（如前言出现单个孤立左花括号），从下一个 `{` 重新扫描提取后续合法 JSON 对象
 */
function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = []
  let searchFrom = 0

  while (searchFrom < text.length) {
    const firstOpen = text.indexOf('{', searchFrom)
    if (firstOpen === -1) break

    let depth = 0
    let inString = false
    let escaped = false
    let closedAt = -1

    for (let i = firstOpen; i < text.length; i += 1) {
      const ch = text[i]!
      if (inString) {
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          inString = false
        }
        continue
      }

      if (ch === '"' && depth > 0) {
        inString = true
        continue
      }

      if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          closedAt = i
          break
        }
      }
    }

    if (closedAt !== -1) {
      results.push(text.slice(firstOpen, closedAt + 1).trim())
      searchFrom = closedAt + 1
    } else {
      // 当前起点为孤立未闭合 `{`，跳过它继续扫描后续真正的 JSON 起点
      searchFrom = firstOpen + 1
    }
  }

  return results
}

function pickBestJsonCandidate(slices: readonly string[]): string | null {
  let firstValidObj: string | null = null
  for (const slice of slices) {
    try {
      const parsed = JSON.parse(slice) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        if (typeof (parsed as Record<string, unknown>).coreMeaning === 'string') {
          return slice
        }
        if (!firstValidObj) {
          firstValidObj = slice
        }
      }
    } catch {
      // 尝试下一个候选片段
    }
  }
  return firstValidObj
}

/**
 * 尝试剥离外层 Markdown 围栏与首尾解释文字，提取可解析的最外层 JSON 对象文本。
 */
export function repairRawJsonLocally(rawText: string): string | null {
  let candidate = rawText.trim()
  if (!candidate) return null

  // 1. 优先尝试提取整段或内嵌的 ```json ... ``` 围栏内容作为候选
  const fencedCandidates: string[] = []
  if (/^```(?:json)?\s*(?:\r?\n|$)/i.test(candidate) && /```\s*$/.test(candidate)) {
    candidate = candidate
      .replace(/^```(?:json)?\s*(?:\r?\n)?/i, '')
      .replace(/(?:\r?\n)?\s*```\s*$/, '')
      .trim()
  } else {
    for (const match of candidate.matchAll(/```json\s*\r?\n([\s\S]*?)```/gi)) {
      if (match[1]?.trim()) {
        fencedCandidates.push(match[1].trim())
      }
    }
  }

  if (fencedCandidates.length > 0) {
    const fromFence = pickBestJsonCandidate(fencedCandidates)
    if (fromFence) return fromFence
  }

  const balanced = extractBalancedJsonObjects(candidate)
  if (balanced.length > 0) {
    const best = pickBestJsonCandidate(balanced)
    if (best) return best
    return balanced[0]!
  }

  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null
  }

  return candidate.slice(firstBrace, lastBrace + 1).trim()
}

/**
 * 解析模型输出 JSON：
 * 1. 先直接 JSON.parse；
 * 2. 失败时做一次本地修复（去围栏与首尾非 JSON 说明）后再解析；
 * 3. 仍失败返回 ok: false，交由主进程决定是否发起最多 1 次模型修复重试。
 */
export function parseModelAnswerJson(
  rawText: string,
  actionId: ModelActionId,
  fallbackTitle: string,
): ParseAnswerResult {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return { ok: false, rawText, reason: '模型输出为空' }
  }

  try {
    const direct = JSON.parse(trimmed) as unknown
    const normalized = normalizeParsedObject(direct, actionId, fallbackTitle)
    if (normalized) {
      return { ok: true, answer: normalized, repairedLocally: false }
    }
  } catch {
    // 进入本地修复分支
  }

  const repaired = repairRawJsonLocally(trimmed)
  if (repaired) {
    try {
      const parsed = JSON.parse(repaired) as unknown
      const normalized = normalizeParsedObject(parsed, actionId, fallbackTitle)
      if (normalized) {
        return { ok: true, answer: normalized, repairedLocally: true }
      }
    } catch {
      // 本地修复后仍无法解析
    }
  }

  return { ok: false, rawText, reason: '模型输出不符合 AnswerPayload JSON 契约' }
}

/**
 * 当本地修复与模型修复重试仍无法解析合法 JSON 时，按 9.2 规则降级为原始文本回答。
 */
export function buildSchemaFallbackAnswer(
  rawText: string,
  actionId: ModelActionId,
  fallbackTitle: string,
): AnswerPayload {
  const defaultKind = ACTION_REGISTRY[actionId].defaultKind ?? 'term'
  return {
    title: fallbackTitle.trim(),
    kind: defaultKind,
    coreMeaning: rawText.trim(),
    keyPoints: [],
    evidenceSpan: '',
    confidence: 'low',
    alternatives: [],
    domain: null,
    evidenceUnverified: true,
  }
}
