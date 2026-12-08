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
  /** 标记是否由“高置信度自动写入术语库”直接收录，便于用户事后区分复核 */
  autoApproved?: boolean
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
  const halfwidth = toHalfwidthPunctuation(raw.normalize('NFKC'))
  const collapsed = halfwidth.trim().replace(/\s+/g, ' ')
  // 剥离首尾标点/符号，同时保留紧跟字母数字的编程语言后缀（如 C++ / C# / F#）
  // 以及与内部左括号配对的尾部闭括号（如 Retrieval-Augmented Generation (RAG) / 检索增强生成（RAG））
  const stripLeading = collapsed.replace(/^[\p{P}\p{S}]+/u, '')
  let stripped = stripLeading
  while (stripped.length > 0) {
    const last = stripped[stripped.length - 1]!
    if (/[\p{L}\p{N}]/u.test(last)) break
    if ((last === '+' || last === '#') && /[\p{L}\p{N}][+#]+$/u.test(stripped)) break
    if (last === ')' && stripped.includes('(')) {
      const openCount = (stripped.match(/\(/g) ?? []).length
      const closeCount = (stripped.match(/\)/g) ?? []).length
      if (closeCount <= openCount) break
    }
    if (last === ']' && stripped.includes('[')) {
      const openCount = (stripped.match(/\[/g) ?? []).length
      const closeCount = (stripped.match(/\]/g) ?? []).length
      if (closeCount <= openCount) break
    }
    stripped = stripped.slice(0, -1).trimEnd()
  }
  return stripped.trim().toLowerCase()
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
    const cleaned = part.normalize('NFKC').replace(/\s+/g, ' ').trim()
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

const KNOWN_SITE_ALIASES: Readonly<Record<string, string>> = {
  'linux do': 'linux.do',
  linuxdo: 'linux.do',
  'linux.do': 'linux.do',
  github: 'github.com',
  'github.com': 'github.com',
  zhihu: 'zhihu.com',
  知乎: 'zhihu.com',
  'zhihu.com': 'zhihu.com',
  arxiv: 'arxiv.org',
  'arxiv.org': 'arxiv.org',
  wikipedia: 'wikipedia.org',
  维基百科: 'wikipedia.org',
  'wikipedia.org': 'wikipedia.org',
  v2ex: 'v2ex.com',
  'v2ex.com': 'v2ex.com',
}

/**
 * 将站点标签字符串拆分为独立标签列表（不按 `/` 切分，保留域名路径且不剔除 general），
 * 并把常见社区/站点别名（如 "LINUX DO"、"GitHub"、"知乎"）规范化为统一的小写域名。
 */
export function parseSiteTags(raw: string | null | undefined): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，、|;；]+/)) {
    const cleaned = part.normalize('NFKC').replace(/\s+/g, ' ').trim()
    if (!cleaned) continue
    let extracted = cleaned
    if (/^https?:\/\//i.test(cleaned)) {
      extracted = extractSiteTagFromUrl(cleaned) ?? cleaned
    } else if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(cleaned)) {
      extracted = cleaned.replace(/^www\./i, '').toLowerCase()
    }
    const canonical = KNOWN_SITE_ALIASES[extracted.toLowerCase()] ?? extracted
    const key = canonical.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(canonical)
    }
  }
  return out
}

/**
 * 归一化站点标签：保留域名/站点标识并去重以 ", " 连接。
 */
export function normalizeSite(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const tags = parseSiteTags(raw)
  if (tags.length === 0) return null
  return tags.join(', ')
}

/**
 * 归一化领域标签：拆分合并分隔符并统一以 ", " 连接，空值与保留字 general 映射为 null。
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
 * 构建术语去重键：normalizedTerm + "::" + 排序且小写化后的规范领域键（避免大小写或标签顺序差异产生重复条目）。
 */
export function buildDedupeKey(term: string, domain: string | null | undefined): string {
  const normalizedTerm = normalizeTerm(term)
  const tags = parseDomainTags(domain)
    .map((t) => t.toLowerCase())
    .sort()
  return `${normalizedTerm}::${tags.length > 0 ? tags.join(', ') : 'general'}`
}

const WINDOWS_RESERVED_BASENAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
])

/**
 * 按 UTF-8 字节数上限安全截断字符串（不切碎多字节字符与 UTF-16 代理对），
 * 防止长中文词条在叠加领域后缀与 .bak.tmp-* 原子写后缀后超出 255 字节触发 ENAMETOOLONG。
 */
function sliceByUtf8Bytes(text: string, maxBytes: number): string {
  let bytes = 0
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (bytes + charBytes > maxBytes) break
    bytes += charBytes
    out += ch
  }
  return out
}

/**
 * 净化 Obsidian 文件名或领域后缀：
 * - 过滤跨平台非法字符、ASCII 控制字符、前导/尾部点号与空白
 * - 按 UTF-8 字节预算截断（默认 ≤96 字节，为 `(${domain}).md` 与 `.bak.tmp-*` 留足 255 字节余量）并二次清理尾点/空白
 * - 按首个 `.` 前基名拦截 Windows 保留设备名（含 CON.test / NUL.1 等带点后缀绕过）
 */
export function sanitizeFileNameSegment(raw: string, fallback = 'untitled', maxBytes = 96): string {
  let cleaned = ''
  for (const ch of raw) {
    const code = ch.charCodeAt(0)
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += ch
    }
  }
  cleaned = cleaned
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
  if (!cleaned) return fallback

  const baseBeforeDot = (cleaned.split('.')[0] ?? '').trim().toLowerCase()
  if (WINDOWS_RESERVED_BASENAMES.has(baseBeforeDot)) {
    cleaned = `_${cleaned}`
  }

  const truncated = sliceByUtf8Bytes(cleaned, maxBytes)
    .replace(/[.\s]+$/g, '')
    .trim()
  return truncated || fallback
}

export interface GlossaryTagFilter {
  mode: 'domain' | 'site' | 'any'
  value: string
  lower: string
}

/**
 * 解析知识库检索筛选条件（支持 `domain:xxx`、`site:xxx` 前缀或无前缀匹配任意领域/站点）。
 */
export function parseGlossaryTagFilter(rawFilter?: string | null): GlossaryTagFilter | null {
  const trimmed = rawFilter?.trim()
  if (!trimmed) return null
  const prefixMatch = /^(domain|site):(.*)$/i.exec(trimmed)
  const mode = prefixMatch ? (prefixMatch[1]!.toLowerCase() as 'domain' | 'site') : 'any'
  const value = (prefixMatch ? prefixMatch[2]! : trimmed).trim()
  return value ? { mode, value, lower: value.toLowerCase() } : null
}

/**
 * 判断词条是否命中给定的领域/站点标签筛选条件。
 */
export function matchesGlossaryTagFilter(
  entry: Pick<GlossaryEntry, 'domain' | 'site'>,
  filter: GlossaryTagFilter,
): boolean {
  const rawDomain = entry.domain?.trim() ?? ''
  const rawSite = entry.site?.trim() ?? ''
  const matchDomain =
    rawDomain.toLowerCase() === filter.lower ||
    parseDomainTags(rawDomain).some((tag) => tag.toLowerCase() === filter.lower)
  const matchSite =
    rawSite.toLowerCase() === filter.lower ||
    parseSiteTags(rawSite).some((tag) => tag.toLowerCase() === filter.lower)
  if (filter.mode === 'domain') return matchDomain
  if (filter.mode === 'site') return matchSite
  return matchDomain || matchSite
}

/**
 * 解析搜索框中的内联 #领域 与 @站点 筛选词元（例如 "#人工智能 @duckduckgo RAG"）：
 * - 以 # 开头且长度 > 1 的词元解析为领域筛选（mode: 'domain'）
 * - 以 @ 开头且长度 > 1 的词元解析为站点筛选（mode: 'site'）
 * - 其余普通词元保留为全文检索关键词（textQuery）
 */
export function parseGlossarySearchQuery(rawQuery?: string | null): {
  textQuery: string
  inlineTags: GlossaryTagFilter[]
} {
  const trimmed = rawQuery?.trim() ?? ''
  if (!trimmed) return { textQuery: '', inlineTags: [] }

  const inlineTags: GlossaryTagFilter[] = []
  const textTokens: string[] = []

  for (const token of trimmed.split(/\s+/)) {
    if (!token) continue
    if (token.startsWith('#') && token.length > 1) {
      const value = token.slice(1).trim()
      if (value) {
        inlineTags.push({ mode: 'domain', value, lower: value.toLowerCase() })
        continue
      }
    }
    if (token.startsWith('@') && token.length > 1) {
      const value = token.slice(1).trim()
      if (value) {
        inlineTags.push({ mode: 'site', value, lower: value.toLowerCase() })
        continue
      }
    }
    textTokens.push(token)
  }

  return {
    textQuery: textTokens.join(' '),
    inlineTags,
  }
}

/**
 * 判断词条是否命中内联 #领域 / @站点 检索词元（支持精确或子串匹配，如 @duckduckgo 命中 duckduckgo.com）。
 */
export function matchesInlineGlossaryTag(
  entry: Pick<GlossaryEntry, 'domain' | 'site'>,
  filter: GlossaryTagFilter,
): boolean {
  if (filter.mode === 'domain') {
    const rawDomain = entry.domain?.trim().toLowerCase() ?? ''
    if (!rawDomain) return false
    return (
      rawDomain.includes(filter.lower) ||
      parseDomainTags(entry.domain).some((tag) => tag.toLowerCase().includes(filter.lower))
    )
  }
  if (filter.mode === 'site') {
    const rawSite = entry.site?.trim().toLowerCase() ?? ''
    if (!rawSite) return false
    return (
      rawSite.includes(filter.lower) ||
      parseSiteTags(entry.site).some((tag) => tag.toLowerCase().includes(filter.lower))
    )
  }
  return matchesGlossaryTagFilter(entry, filter)
}
