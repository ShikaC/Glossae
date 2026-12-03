import type { AnswerKind, ModelActionId } from '../actions/index'
import type { Confidence } from '../answer/index'

/**
 * 术语条目模型、归一化、去重键与文件名净化纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.7.2、6.7.4 与 6.7.6。
 */

export interface Occurrence {
  id: string
  evidenceQuote: string
  sourceUrl: string | null
  sourceApp: string | null
  sourceTitle: string | null
  capturedAt: string
  reviewedAt: string
  draftId: string
  model: string
  confidence: Confidence
}

export interface Revision {
  id: string
  revisedAt: string
  previousCoreMeaning: string
  previousKeyPoints: string[]
  newCoreMeaning: string
  newKeyPoints: string[]
  sourceDraftId: string | null
}

export interface GlossaryEntry {
  id: string
  term: string
  normalizedTerm: string
  domain: string | null
  site?: string | null
  action: ModelActionId
  kind: AnswerKind
  coreMeaning: string
  keyPoints: string[]
  evidenceQuote: string
  sourceUrl: string | null
  sourceApp: string | null
  sourceTitle: string | null
  capturedAt: string
  reviewedAt: string
  draftId: string
  model: string
  confidence: Confidence
  alternatives: string[]
  createdAt: string
  updatedAt: string
  occurrences: Occurrence[]
  revisions: Revision[]
}

const FULLWIDTH_TO_HALFWIDTH_MAP: Record<string, string> = {
  '\u3000': ' ',
  '！': '!',
  '＂': '"',
  '＃': '#',
  '＄': '$',
  '％': '%',
  '＆': '&',
  '＇': "'",
  '（': '(',
  '）': ')',
  '＊': '*',
  '＋': '+',
  '，': ',',
  '－': '-',
  '．': '.',
  '／': '/',
  '：': ':',
  '；': ';',
  '＜': '<',
  '＝': '=',
  '＞': '>',
  '？': '?',
  '＠': '@',
  '［': '[',
  '＼': '\\',
  '］': ']',
  '＾': '^',
  '＿': '_',
  '｀': '`',
  '｛': '{',
  '｜': '|',
  '｝': '}',
  '～': '~',
  '。': '.',
  '、': ',',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '【': '[',
  '】': ']',
  '「': '"',
  '」': '"',
  '『': '"',
  '』': '"',
  '《': '<',
  '》': '>',
}

function toHalfwidthPunctuation(input: string): string {
  let out = ''
  for (const ch of input) {
    out += FULLWIDTH_TO_HALFWIDTH_MAP[ch] ?? ch
  }
  return out
}

/**
 * 归一化术语：
 * 1. 全角标点转半角
 * 2. 去除首尾空白并合并连续空白
 * 3. 去除首尾标点
 * 4. 仅将拉丁字母转为小写，中文保持原样
 */
export function normalizeTerm(raw: string): string {
  const halfwidth = toHalfwidthPunctuation(raw)
  const collapsed = halfwidth.trim().replace(/\s+/g, ' ')
  const stripped = collapsed
    .replace(/^[\p{P}\p{S}]+/u, '')
    .replace(/[\p{P}\p{S}]+$/u, '')
    .trim()
  return stripped.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
}

/**
 * 将领域/站点字符串按常见分隔符（逗号、斜杠、顿号、竖线、分号）拆分为去重后的独立标签列表。
 * 例如 "AI 编程 / 社区论坛" -> ["AI 编程", "社区论坛"]，同时完整保留 "linux.do" 等域名。
 */
export function parseDomainTags(raw: string | null | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，/／、|;；]+/)) {
    const cleaned = part.trim()
    if (!cleaned || cleaned.toLowerCase() === 'general') continue
    const key = cleaned.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(cleaned)
    }
  }
  return out
}

/**
 * 从来源 URL 中提取简洁的站点标签（例如 https://www.linux.do/t/123 -> linux.do）。
 */
export function extractSiteTagFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const host = parsed.hostname
      .replace(/^www\./i, '')
      .trim()
      .toLowerCase()
    return host || null
  } catch {
    return null
  }
}

/**
 * 归一化领域/站点标签：拆分合并分隔符并统一以 ", " 连接，空值与保留字 general 映射为 null。
 */
export function normalizeDomain(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const tags = parseDomainTags(raw)
  if (tags.length === 0) {
    return null
  }
  return tags.join(', ')
}

/**
 * 构建术语去重键：normalizedTerm + "::" + (domain ?? "general")。
 */
export function buildDedupeKey(term: string, domain: string | null | undefined): string {
  const normalizedTerm = normalizeTerm(term)
  const normalizedDomain = normalizeDomain(domain)
  return `${normalizedTerm}::${normalizedDomain ?? 'general'}`
}

/**
 * 净化 Obsidian 文件名或领域后缀，过滤跨平台非法文件名字符。
 */
export function sanitizeFileNameSegment(raw: string, fallback = 'untitled'): string {
  const cleaned = raw
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || fallback
}
