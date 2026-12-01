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
 * 归一化领域：去除首尾空白，空字符串与保留字 general 统一映射为 null。
 */
export function normalizeDomain(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toLowerCase() === 'general') {
    return null
  }
  return trimmed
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
