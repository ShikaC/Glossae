import type { ContextSnapshot } from '../context/index'

/**
 * 证据片段校验纯逻辑，严格遵循 PROJECT-SPEC.md 6.5 与 9.1：
 * - 仅在 L0 与已启用的语境层（L1 窗口标题、L2 前后文、L4 正文）中匹配
 * - 先做空白归一化子串匹配，失败后做一次标点与空白归一化本地重匹配
 * - 证据为空时跳过文本匹配并标记 evidenceUnverified = true，不触发模型重试
 */

export type EvidenceVerificationResult =
  | {
      status: 'matched'
      verified: true
      matchMode: 'whitespace' | 'punctuationLocal'
      needsModelRetry: false
      evidenceUnverified: false
    }
  | {
      status: 'empty'
      verified: false
      needsModelRetry: false
      evidenceUnverified: true
    }
  | {
      status: 'mismatch'
      verified: false
      needsModelRetry: true
      evidenceUnverified: true
    }

function normalizeWhitespace(input: string): string {
  return input.trim().replace(/\s+/g, ' ').toLowerCase()
}

function normalizePunctuationAndWhitespace(input: string): string {
  return input
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/**
 * 收集允许参与证据校验的已启用语境文本池。
 * 禁用层的数据虽保留在快照中，严禁参与匹配。
 */
export function collectEnabledEvidenceCorpus(
  snapshot: ContextSnapshot,
  options?: { includeDocumentText?: boolean },
): string[] {
  const includeDoc = options?.includeDocumentText ?? true
  const sources: string[] = []
  if (snapshot.selection.trim()) {
    sources.push(snapshot.selection)
  }
  if (snapshot.layers.l1 && snapshot.windowTitle?.trim()) {
    sources.push(snapshot.windowTitle)
  }
  if (snapshot.layers.l2 && snapshot.surrounding?.trim()) {
    sources.push(snapshot.surrounding)
  }
  if (snapshot.layers.l3 && snapshot.pageUrl?.trim()) {
    sources.push(snapshot.pageUrl)
  }
  if (includeDoc && snapshot.layers.l4 && snapshot.documentText?.trim()) {
    sources.push(snapshot.documentText)
  }
  return sources
}

export function verifyEvidenceAgainstContext(
  evidenceSpan: string,
  snapshot: ContextSnapshot,
  options?: { includeDocumentText?: boolean },
): EvidenceVerificationResult {
  const trimmed = evidenceSpan.trim()
  if (!trimmed) {
    return {
      status: 'empty',
      verified: false,
      needsModelRetry: false,
      evidenceUnverified: true,
    }
  }

  // 拦截纯标点或极短无意义碎片（如 "."、"-"、"/"）借由 URL 或任意文本通过核验；
  // 若选区 L0 本身即为单字符（如单个汉字/字母）且与证据完全一致时予以放行
  const meaningfulChars = Array.from(trimmed.replace(/[\s\p{P}\p{S}]+/gu, ''))
  const exactSelectionMatch =
    snapshot.selection.trim().length > 0 &&
    normalizeWhitespace(snapshot.selection) === normalizeWhitespace(trimmed)
  if (!exactSelectionMatch && meaningfulChars.length < 2) {
    return {
      status: 'mismatch',
      verified: false,
      needsModelRetry: true,
      evidenceUnverified: true,
    }
  }

  const corpus = collectEnabledEvidenceCorpus(snapshot, options)
  if (corpus.length === 0) {
    return {
      status: 'mismatch',
      verified: false,
      needsModelRetry: true,
      evidenceUnverified: true,
    }
  }

  // 第一步：空白归一化精确子串匹配
  const normEvidenceWs = normalizeWhitespace(trimmed)
  if (normEvidenceWs) {
    for (const source of corpus) {
      if (normalizeWhitespace(source).includes(normEvidenceWs)) {
        return {
          status: 'matched',
          verified: true,
          matchMode: 'whitespace',
          needsModelRetry: false,
          evidenceUnverified: false,
        }
      }
    }
  }

  // 第二步：标点与空白归一化本地重匹配
  const normEvidencePunct = normalizePunctuationAndWhitespace(trimmed)
  if (normEvidencePunct) {
    for (const source of corpus) {
      if (normalizePunctuationAndWhitespace(source).includes(normEvidencePunct)) {
        return {
          status: 'matched',
          verified: true,
          matchMode: 'punctuationLocal',
          needsModelRetry: false,
          evidenceUnverified: false,
        }
      }
    }
  }

  return {
    status: 'mismatch',
    verified: false,
    needsModelRetry: true,
    evidenceUnverified: true,
  }
}
