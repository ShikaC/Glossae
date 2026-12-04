import { normalizeTerm, sanitizeFileNameSegment, type GlossaryEntry } from './index'

/**
 * Obsidian 笔记 Frontmatter、托管块（<!-- glossae:begin/end -->）渲染、合并与文件名解析纯逻辑。
 * 零第三方依赖，严格遵守 src/core 纯净边界，便于单测与审核窗口实时预览复用（PROJECT-SPEC.md 6.7.6、AC-08、AC-38）。
 */

export const GLOSSAE_BLOCK_BEGIN = '<!-- glossae:begin -->'
export const GLOSSAE_BLOCK_END = '<!-- glossae:end -->'

export interface ParsedObsidianNote {
  hasFrontmatter: boolean
  frontmatterValid: boolean
  frontmatter: Record<string, unknown>
  glossaeId: string | null
  body: string
  hasManagedMarkers: boolean
}

export interface ObsidianMergeOutcome {
  ok: true
  content: string
}

export interface ObsidianMergeBlocked {
  ok: false
  reason: 'invalidYaml' | 'missingMarkers'
  message: string
}

/**
 * 轻量纯逻辑 YAML Frontmatter 解析器：
 * 支持常见标量（字符串/数字/布尔/null）、单双引号转义、行内数组与缩进块列表，
 * 对未闭合括号/引号或非法顶层行返回 null，确保损坏 YAML 安全进入 blocked。
 */
function parseYamlScalar(raw: string): { ok: true; value: unknown } | { ok: false } {
  const s = raw.trim()
  if (s === '' || s === 'null' || s === '~') return { ok: true, value: null }
  if (s === 'true') return { ok: true, value: true }
  if (s === 'false') return { ok: true, value: false }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return { ok: true, value: Number(s) }

  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) return { ok: false }
    try {
      return { ok: true, value: JSON.parse(s) }
    } catch {
      return { ok: false }
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) return { ok: false }
    return { ok: true, value: s.slice(1, -1).replace(/''/g, "'") }
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) return { ok: false }
    const inner = s.slice(1, -1).trim()
    if (!inner) return { ok: true, value: [] }
    // 支持带逗号的引号数组元素（例如 ["a, b", "c"]）
    const parts: string[] = []
    let cur = ''
    let quote: '"' | "'" | null = null
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!
      if (quote) {
        cur += ch
        if (ch === quote && inner[i - 1] !== '\\') {
          quote = null
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch
        cur += ch
      } else if (ch === ',') {
        parts.push(cur)
        cur = ''
      } else {
        cur += ch
      }
    }
    if (quote) return { ok: false }
    parts.push(cur)
    const items = parts.map((part) => parseYamlScalar(part))
    if (items.some((item) => !item.ok)) return { ok: false }
    return { ok: true, value: items.map((item) => (item as { ok: true; value: unknown }).value) }
  }
  if (s.startsWith('{') && !s.endsWith('}')) {
    return { ok: false }
  }
  return { ok: true, value: s }
}

function parseSimpleYamlMap(yamlText: string): Record<string, unknown> | null {
  const result = Object.create(null) as Record<string, unknown>
  const lines = yamlText.split('\n')
  let activeListKey: string | null = null

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) {
      continue
    }

    const listMatch = /^\s+-\s*(.*)$/.exec(rawLine)
    if (listMatch) {
      if (!activeListKey) return null
      const parsedItem = parseYamlScalar(listMatch[1] ?? '')
      if (!parsedItem.ok) return null
      const arr = result[activeListKey]
      if (!Array.isArray(arr)) return null
      arr.push(parsedItem.value)
      continue
    }

    const keyMatch = /^([^\s:#[\]{},][^:]*?)\s*:(.*)$/.exec(rawLine)
    if (!keyMatch) {
      return null
    }

    const key = keyMatch[1]!
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return null
    }
    const rest = (keyMatch[2] ?? '').trim()
    if (rest === '') {
      // 可能是多行列表的起始键，若后续没有列表项则视作 null
      result[key] = []
      activeListKey = key
      continue
    }

    activeListKey = null
    const parsedVal = parseYamlScalar(rest)
    if (!parsedVal.ok) return null
    result[key] = parsedVal.value
  }

  for (const [k, v] of Object.entries(result)) {
    if (Array.isArray(v) && v.length === 0 && !yamlText.includes(`${k}: []`)) {
      result[k] = null
    }
  }
  return result
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  const str = String(value)
  if (
    str === '' ||
    str === 'null' ||
    str === 'true' ||
    str === 'false' ||
    /^\s|\s$/.test(str) ||
    /[:#[\]{},&*?|>!%@`'"\n\r]/.test(str)
  ) {
    return JSON.stringify(str)
  }
  return str
}

function stringifySimpleYamlMap(map: Record<string, unknown>): string {
  const lines: string[] = []
  for (const [key, value] of Object.entries(map)) {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`)
      } else {
        lines.push(`${key}:`)
        for (const item of value) {
          lines.push(`  - ${formatYamlScalar(item)}`)
        }
      }
    } else {
      lines.push(`${key}: ${formatYamlScalar(value)}`)
    }
  }
  return lines.join('\n')
}

/**
 * 解析 Markdown 文本开头的 YAML frontmatter 与正文，并检查托管块标记是否完整成对。
 */
export function parseObsidianNote(raw: string): ParsedObsidianNote {
  const normalized = raw.replace(/\r\n/g, '\n')
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)

  let hasFrontmatter = false
  let frontmatterValid = true
  let frontmatter: Record<string, unknown> = {}
  let body = normalized

  if (fmMatch) {
    hasFrontmatter = true
    const yamlText = fmMatch[1] ?? ''
    body = normalized.slice(fmMatch[0].length)
    const parsed = parseSimpleYamlMap(yamlText)
    if (parsed === null) {
      frontmatterValid = false
    } else {
      frontmatter = parsed
    }
  } else if (normalized.startsWith('---\n')) {
    hasFrontmatter = true
    frontmatterValid = false
  }

  const rawId = frontmatter.glossae_id
  const glossaeId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null

  const beginIdx = body.indexOf(GLOSSAE_BLOCK_BEGIN)
  const endIdx = body.indexOf(GLOSSAE_BLOCK_END)
  const hasManagedMarkers = beginIdx >= 0 && endIdx > beginIdx

  return {
    hasFrontmatter,
    frontmatterValid,
    frontmatter,
    glossaeId,
    body,
    hasManagedMarkers,
  }
}

const MANAGED_FRONTMATTER_KEYS = new Set([
  'glossae_id',
  'term',
  'domain',
  'site',
  'kind',
  'confidence',
  'source_url',
  'created',
  'updated',
])

/**
 * 生成固定受管 frontmatter 字段，合并保留用户自定义键。
 * site 属于受管键：存在值时写入，清空时从合并结果中移除旧值。
 */
export function buildManagedFrontmatter(
  entry: GlossaryEntry,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const fixed: Record<string, unknown> = {
    glossae_id: entry.id,
    term: entry.term,
    domain: entry.domain,
    ...(entry.site ? { site: entry.site } : {}),
    kind: entry.kind,
    confidence: entry.confidence,
    source_url: entry.sourceUrl,
    created: entry.createdAt,
    updated: entry.updatedAt,
  }

  if (!existing) {
    return fixed
  }

  const merged: Record<string, unknown> = { ...fixed }
  for (const [key, value] of Object.entries(existing)) {
    if (!MANAGED_FRONTMATTER_KEYS.has(key)) {
      merged[key] = value
    }
  }
  return merged
}

function escapeManagedBlockMarkers(text: string): string {
  return text
    .replace(/<!--\s*glossae:begin\s*-->/gi, '&lt;!-- glossae:begin --&gt;')
    .replace(/<!--\s*glossae:end\s*-->/gi, '&lt;!-- glossae:end --&gt;')
}

function formatIsoDateDay(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso)
  if (match?.[1]) return match[1]
  return iso.slice(0, 10)
}

/**
 * 渲染 <!-- glossae:begin --> 与 <!-- glossae:end --> 之间的托管块正文（6.7.6）。
 */
export function renderManagedBlockContent(entry: GlossaryEntry): string {
  const sections: string[] = []

  sections.push(`## 核心含义\n\n${escapeManagedBlockMarkers(entry.coreMeaning.trim())}`)

  if (entry.keyPoints.length > 0) {
    const bulletLines = entry.keyPoints
      .map((pt) => `- ${escapeManagedBlockMarkers(pt.trim())}`)
      .join('\n')
    sections.push(`## 要点\n\n${bulletLines}`)
  }

  const occLines = entry.occurrences.map((occ) => {
    const day = formatIsoDateDay(occ.capturedAt || occ.reviewedAt)
    const contextTag = entry.domain || occ.sourceApp || 'general'
    const quote = escapeManagedBlockMarkers(occ.evidenceQuote.trim().replace(/\s+/g, ' '))
    return quote ? `- ${day} · ${contextTag} · 「${quote}」` : `- ${day} · ${contextTag}`
  })
  if (occLines.length > 0) {
    sections.push(`## 出现记录\n\n${occLines.join('\n')}`)
  }

  return `${GLOSSAE_BLOCK_BEGIN}\n\n${sections.join('\n\n')}\n\n${GLOSSAE_BLOCK_END}`
}

/**
 * 渲染全新 Obsidian 术语笔记的完整 Markdown（同时用于审核窗口预览）。
 */
export function renderNewObsidianNote(entry: GlossaryEntry): string {
  const fm = buildManagedFrontmatter(entry)
  const fmYaml = stringifySimpleYamlMap(fm)
  const managedBlock = renderManagedBlockContent(entry)
  const safeHeading = entry.term.replace(/[\r\n]+/g, ' ').trim()
  return `---\n${fmYaml}\n---\n\n# ${safeHeading}\n\n${managedBlock}\n`
}

/**
 * 将最新条目快照合并到已有托管 Obsidian 文件中：
 * - 仅更新 8 个固定 frontmatter 键，保留用户自定义键
 * - 仅替换 <!-- glossae:begin --> 到 <!-- glossae:end --> 区间，保留托管块之外的全部用户正文
 * - YAML 无法解析或托管块标记缺失时返回 blocked，绝不破坏用户文件（AC-38）
 */
export function mergeObsidianManagedNote(
  existingContent: string,
  entry: GlossaryEntry,
): ObsidianMergeOutcome | ObsidianMergeBlocked {
  const parsed = parseObsidianNote(existingContent)
  if (!parsed.frontmatterValid) {
    return {
      ok: false,
      reason: 'invalidYaml',
      message: 'Obsidian 笔记的 YAML frontmatter 无法解析，已停止写入以保护原文件',
    }
  }
  if (!parsed.hasManagedMarkers) {
    return {
      ok: false,
      reason: 'missingMarkers',
      message:
        'Obsidian 笔记缺少 <!-- glossae:begin --> 或 <!-- glossae:end --> 托管标记，已停止写入',
    }
  }

  const mergedFm = buildManagedFrontmatter(entry, parsed.frontmatter)
  const fmYaml = stringifySimpleYamlMap(mergedFm)

  const beginIdx = parsed.body.indexOf(GLOSSAE_BLOCK_BEGIN)
  const endIdx = parsed.body.indexOf(GLOSSAE_BLOCK_END)
  const before = parsed.body.slice(0, beginIdx)
  const after = parsed.body.slice(endIdx + GLOSSAE_BLOCK_END.length)
  const nextBlock = renderManagedBlockContent(entry)
  const nextBody = `${before}${nextBlock}${after}`

  return {
    ok: true,
    content: `---\n${fmYaml}\n---\n${nextBody.startsWith('\n') ? nextBody : `\n${nextBody}`}`,
  }
}

/**
 * 展开 Obsidian 相对子目录模板（支持 {{domain}}，空领域使用 general）。
 */
export function renderObsidianSubfolder(folderTemplate: string, domain: string | null): string {
  const safeDomain = sanitizeFileNameSegment(domain ?? 'general', 'general')
  const replaced = folderTemplate.replace(/\{\{\s*domain\s*\}\}/g, safeDomain)
  const segments = replaced
    .split(/[/\\]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeFileNameSegment(seg, 'Glossae'))
  return segments.join('/') || 'Glossae'
}

/**
 * 依据文件名模板与条目生成基础文件名及冲突回退候选序列（6.7.6、AC-08）：
 * 1. 基础文件名（{{term}} 使用归一化术语净化结果，{{domain}} 空值用 general）
 * 2. 若基础名未包含领域，优先尝试 "<stem> (<domain>).md"
 * 3. 仍冲突时尝试 "<stem>-2.md" .. "<stem>-20.md"
 */
export function buildObsidianCandidateFileNames(params: {
  template: string
  term: string
  domain: string | null
  maxSuffixAttempts?: number
}): string[] {
  const normalized = normalizeTerm(params.term) || params.term.trim()
  const safeTerm = sanitizeFileNameSegment(normalized, 'term')
  const safeDomain = sanitizeFileNameSegment(params.domain ?? 'general', 'general')

  const templateIncludesDomain = /\{\{\s*domain\s*\}\}/.test(params.template)
  const rendered = params.template
    .replace(/\{\{\s*term\s*\}\}/g, safeTerm)
    .replace(/\{\{\s*domain\s*\}\}/g, safeDomain)

  const withoutExt = rendered.endsWith('.md') ? rendered.slice(0, -3) : rendered
  const baseStem = sanitizeFileNameSegment(withoutExt, safeTerm)

  const candidates: string[] = [`${baseStem}.md`]
  const seen = new Set<string>([`${baseStem}.md`.toLowerCase()])

  const pushUnique = (name: string) => {
    const key = name.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      candidates.push(name)
    }
  }

  if (!templateIncludesDomain) {
    pushUnique(`${baseStem} (${safeDomain}).md`)
  }

  const maxAttempts = params.maxSuffixAttempts ?? 20
  for (let i = 2; i <= maxAttempts; i += 1) {
    pushUnique(`${baseStem}-${i}.md`)
  }

  return candidates
}
