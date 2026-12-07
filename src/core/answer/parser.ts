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

function scanBalancedJsonObjectsFrom(
  text: string,
  startOffset: number,
): {
  ranges: Array<{ start: number; end: number }>
  firstUnclosedOpen: number | null
  sawQuoteInsideOpen: boolean
} {
  const openStack: number[] = []
  const closedRanges: Array<{ start: number; end: number }> = []
  let inString = false
  let escaped = false
  let sawQuoteInsideOpen = false

  for (let i = startOffset; i < text.length; i += 1) {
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

    if (ch === '"' && openStack.length > 0) {
      inString = true
      sawQuoteInsideOpen = true
      continue
    }

    if (ch === '{') {
      openStack.push(i)
    } else if (ch === '}' && openStack.length > 0) {
      const start = openStack.pop()!
      // 保留最外层完整闭合区间：剔除被当前更大区间严格包含的内层子对象区间
      while (closedRanges.length > 0 && closedRanges[closedRanges.length - 1]!.start > start) {
        closedRanges.pop()
      }
      closedRanges.push({ start, end: i })
    }
  }

  return {
    ranges: closedRanges,
    firstUnclosedOpen: openStack.length > 0 ? openStack[0]! : null,
    sawQuoteInsideOpen,
  }
}

/**
 * 单遍 O(N) 栈扫描提取括号配对的 `{ ... }` JSON 对象片段：
 * - 仅在 `openStack.length > 0`（对象内部）才进入 JSON 字符串引号状态机，避免前言中的英寸符号（14"）翻转状态
 * - 若前言出现孤立 `{` 且后续出现任何 `"`（无论奇偶，均可能吞掉中间合法 JSON），执行最多 8 次跳过首个未闭合 `{` 的有界重扫，兼顾恢复能力与 O(N) 线性上限
 */
function extractBalancedJsonObjects(text: string): string[] {
  const collected: string[] = []
  const seen = new Set<string>()
  let offset = 0
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const res = scanBalancedJsonObjectsFrom(text, offset)
    const slices = res.ranges.map(({ start, end }) => text.slice(start, end + 1).trim())
    for (const s of slices) {
      if (!seen.has(s)) {
        seen.add(s)
        collected.push(s)
      }
    }
    // 仅当本趟已捕获到含非空 coreMeaning 的有效回答对象时提前返回，避免前言示例对象（如 `{"demo": 1}`）叠加未闭合 `{` 遮蔽后文真实回答
    if (slices.length > 0 && pickBestJsonCandidate(slices, true) !== null) {
      return collected
    }
    if (!res.sawQuoteInsideOpen || res.firstUnclosedOpen === null) {
      return collected
    }
    const nextOpen = text.indexOf('{', res.firstUnclosedOpen + 1)
    if (nextOpen < 0) return collected
    offset = nextOpen
  }
  return collected
}

function pickBestJsonCandidate(
  slices: readonly string[],
  requireNonEmptyCoreMeaning = false,
): string | null {
  let firstValidObj: string | null = null
  for (const slice of slices) {
    try {
      const parsed = JSON.parse(slice) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const cm = (parsed as Record<string, unknown>).coreMeaning
        if (typeof cm === 'string' && cm.trim().length > 0) {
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
  return requireNonEmptyCoreMeaning ? null : firstValidObj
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

  // 非整段围栏仅当命中含非空 coreMeaning 的契约回答对象时提前返回，防止前言示例 JSON 遮蔽后文真实回答
  if (fencedCandidates.length > 0) {
    const exactFromFence = pickBestJsonCandidate(fencedCandidates, true)
    if (exactFromFence) return exactFromFence
  }

  const balanced = extractBalancedJsonObjects(candidate)
  if (balanced.length > 0) {
    const best = pickBestJsonCandidate(balanced, true)
    if (best) return best
    const fallbackObj = pickBestJsonCandidate([...fencedCandidates, ...balanced], false)
    if (fallbackObj) return fallbackObj
  }

  if (fencedCandidates.length > 0) {
    const fallbackFence = pickBestJsonCandidate(fencedCandidates, false)
    if (fallbackFence) return fallbackFence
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
