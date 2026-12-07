import { estimateTokens, sliceByCodePoints } from '../context/index'
import { SEGMENT_OVERLAP_RATIO } from './index'

/**
 * M3 长文分段切块、链接识别与联网检索词提取纯算法（零外部依赖）。
 * 遵循 PROJECT-SPEC.md 6.1.3、6.4.3 与 6.4.4。
 */

export interface DocumentSegment {
  index: number
  total: number
  heading?: string
  text: string
  estimatedTokens: number
}

interface RawBlock {
  heading?: string
  text: string
}

const HEADING_LINE_RE = /^(#{1,6}\s+.+|第[一二三四五六七八九十百千万0-9]+[章节部分篇]\s*.*)$/

/**
 * 判断选区文本本身是否为单个合法 http/https 链接（用于 M3 6.1.3 链接总结与 L3 识别）。
 */
export function extractUrlFromSelection(raw: string): string | null {
  const trimmed = raw
    .trim()
    .replace(/^[([<（【「『"']+/, '')
    .replace(/[)\]>）】」』"',.;!?]+$/, '')
  if (!trimmed || /\s/.test(trimmed)) return null
  if (!/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * 从选区、OCR 文本、提问与窗口标题提取用于联网搜索的精炼查询词以及显式出现的网址/域名。
 * 专门优化“截图看到陌生网站或开源项目并提问这是什么”等场景。
 */
export function extractSearchQueryFromContext(params: {
  selection: string
  instruction?: string
  windowTitle?: string
}): { query: string; directUrls: string[] } {
  const directUrls: string[] = []
  const seenUrl = new Set<string>()
  const combinedSource = [
    params.instruction ?? '',
    params.selection,
    params.windowTitle ?? '',
  ].join('\n')

  // 1. 提取完整 http/https 链接
  const fullUrlRe = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi
  for (const match of combinedSource.matchAll(fullUrlRe)) {
    const cleaned = match[0].replace(/[.,;:!?)'"\]}>]+$/, '')
    try {
      const parsed = new URL(cleaned)
      const normalized = parsed.toString()
      if (!seenUrl.has(normalized)) {
        seenUrl.add(normalized)
        directUrls.push(normalized)
      }
    } catch {
      // 忽略无效片段
    }
  }

  // 2. 提取裸域名（例如 pebrel.com、trendshift.io、linux.do），排除邮箱（@ 后）、代码调用及常见语言命名空间
  const CODE_NAMESPACE_EXCLUSIONS = new Set([
    'system.io',
    'java.io',
    'node.io',
    'file.io',
    'file.do',
    'os.io',
    'sys.io',
    'std.io',
    'tokio.io',
    'model.ai',
    'node.dev',
    'app.dev',
  ])
  const bareDomainRe =
    /(?<![a-z0-9_./\\@-])([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:com|org|net|io|dev|ai|cn|do|gg|xyz|edu|gov|info|tech|cloud|co\.uk|com\.cn|org\.cn))\b(?!\s*\()/gi
  for (const match of combinedSource.matchAll(bareDomainRe)) {
    const domain = match[1]?.toLowerCase()
    if (!domain || CODE_NAMESPACE_EXCLUSIONS.has(domain)) continue
    const candidate = `https://${domain}`
    if (!seenUrl.has(candidate) && directUrls.length < 3) {
      seenUrl.add(candidate)
      directUrls.push(candidate)
    }
  }

  // 3. 构造简洁查询词：优先保留域名/选区首段核心词 + 精简后的提问关键词
  const cleanSelection = params.selection.replace(/\s+/g, ' ').trim()
  const cleanInstruction = (params.instruction ?? '').replace(/\s+/g, ' ').trim()
  const cleanTitle = (params.windowTitle ?? '').replace(/\s+/g, ' ').trim()

  const GENERIC_WEB_VERIFY_RE =
    /^(?:请)?(?:帮我)?(?:联网(?:搜索|查证|核验|查询)|搜一下|查一下|verify\s+on\s+web|web\s+search|search\s+the\s+web)[。！!？?]*$|^请联网搜索并核验上述内容|^please search the web to verify/i

  const parts: string[] = []
  if (cleanSelection) {
    parts.push(sliceByCodePoints(cleanSelection, 90))
  } else if (cleanTitle) {
    parts.push(sliceByCodePoints(cleanTitle, 60))
  }
  if (cleanInstruction && !(parts.length > 0 && GENERIC_WEB_VERIFY_RE.test(cleanInstruction))) {
    // 若提问包含具体实体或问题则一并带上；纯“联网查证/联网搜索”指令不稀释原选区检索词
    const compactQ = sliceByCodePoints(cleanInstruction, 50)
    if (!parts.some((p) => p.includes(compactQ))) {
      parts.push(compactQ)
    }
  }

  const query = sliceByCodePoints(parts.join(' ').trim(), 140)
  return { query, directUrls }
}

/**
 * 将长文按 6.4.3 规则切分为适合并发 map-reduce 的分片：
 * 1. 优先按标题行分节；无标题时按空行段落切块
 * 2. 每块目标不超过 targetTokens，块间保留 10% 尾部重叠上下文
 * 3. 单块若仍超过 maxHardTokens（W - O），继续二分直至全部满足窗口硬上限
 */
export function splitDocumentIntoSegments(
  documentText: string,
  targetTokens: number,
  maxHardTokens: number,
): DocumentSegment[] {
  const normalized = documentText.replace(/\r\n/g, '\n').trim()
  if (!normalized) return []

  const safeTarget = Math.max(128, Math.floor(targetTokens))
  const safeHard = Math.max(safeTarget, Math.floor(maxHardTokens))

  const blocks = splitIntoStructuralBlocks(normalized)
  const rawChunks: Array<{ heading?: string; text: string }> = []

  let currentText = ''
  let currentHeading: string | undefined

  const pushChunk = (text: string, heading?: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    if (estimateTokens(trimmed) <= safeHard) {
      rawChunks.push({ heading, text: trimmed })
      return
    }
    // 单块超出硬上限时继续二分
    const bisected = bisectOversizedText(trimmed, safeHard)
    for (const part of bisected) {
      rawChunks.push({ heading, text: part })
    }
  }

  for (const block of blocks) {
    const blockTokens = estimateTokens(block.text)
    if (blockTokens > safeTarget) {
      if (currentText.trim()) {
        pushChunk(currentText, currentHeading)
        currentText = ''
        currentHeading = undefined
      }
      const subParts = bisectOversizedText(block.text, safeTarget)
      for (const part of subParts) {
        pushChunk(part, block.heading)
      }
      continue
    }

    const candidate = currentText ? `${currentText}\n\n${block.text}` : block.text
    if (currentText && estimateTokens(candidate) > safeTarget) {
      pushChunk(currentText, currentHeading)
      const maxOverlapTokens = Math.min(
        Math.floor(safeTarget * SEGMENT_OVERLAP_RATIO),
        Math.max(0, safeHard - blockTokens - 8),
      )
      const overlap = maxOverlapTokens > 0 ? takeTailByTokens(currentText, maxOverlapTokens) : ''
      currentText = overlap ? `${overlap}\n\n${block.text}` : block.text
      currentHeading = block.heading ?? currentHeading
    } else {
      currentText = candidate
      if (!currentHeading && block.heading) {
        currentHeading = block.heading
      }
    }
  }

  if (currentText.trim()) {
    pushChunk(currentText, currentHeading)
  }

  const total = rawChunks.length
  return rawChunks.map((chunk, i) => ({
    index: i + 1,
    total,
    ...(chunk.heading ? { heading: chunk.heading } : {}),
    text: chunk.text,
    estimatedTokens: estimateTokens(chunk.text),
  }))
}

function splitIntoStructuralBlocks(text: string): RawBlock[] {
  const lines = text.split('\n')
  const hasHeading = lines.some((line) => HEADING_LINE_RE.test(line.trim()))

  if (hasHeading) {
    const sections: RawBlock[] = []
    let activeHeading: string | undefined
    let buffer: string[] = []

    for (const line of lines) {
      const trimmed = line.trim()
      if (HEADING_LINE_RE.test(trimmed)) {
        if (buffer.length > 0) {
          const joined = buffer.join('\n').trim()
          if (joined) sections.push({ heading: activeHeading, text: joined })
          buffer = []
        }
        activeHeading = trimmed.replace(/^#+\s*/, '')
        buffer.push(line)
      } else {
        buffer.push(line)
      }
    }
    if (buffer.length > 0) {
      const joined = buffer.join('\n').trim()
      if (joined) sections.push({ heading: activeHeading, text: joined })
    }
    if (sections.length > 0) return sections
  }

  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ text: p }))
}

function bisectOversizedText(text: string, maxTokens: number): string[] {
  const queue: string[] = [text]
  const out: string[] = []

  while (queue.length > 0) {
    const item = queue.shift()!
    if (estimateTokens(item) <= maxTokens) {
      out.push(item)
      continue
    }
    const chars = Array.from(item)
    if (chars.length <= 2) {
      out.push(item)
      continue
    }
    const mid = Math.floor(chars.length / 2)
    // 优先在中间附近的换行或句号处断开，保持语义完整
    let splitAt = mid
    const windowStart = Math.max(1, mid - Math.min(80, Math.floor(chars.length / 6)))
    const windowEnd = Math.min(chars.length - 1, mid + Math.min(80, Math.floor(chars.length / 6)))
    for (let i = mid; i >= windowStart; i -= 1) {
      const ch = chars[i]
      if (ch === '\n' || ch === '。' || ch === '.' || ch === ' ' || ch === '！' || ch === '？') {
        splitAt = i + 1
        break
      }
    }
    if (splitAt === mid) {
      for (let i = mid; i <= windowEnd; i += 1) {
        const ch = chars[i]
        if (ch === '\n' || ch === '。' || ch === '.' || ch === ' ') {
          splitAt = i + 1
          break
        }
      }
    }
    const left = chars.slice(0, splitAt).join('').trim()
    const right = chars.slice(splitAt).join('').trim()
    if (!left || !right) {
      const hardLeft = chars.slice(0, mid).join('').trim()
      const hardRight = chars.slice(mid).join('').trim()
      if (
        (!hardLeft && !hardRight) ||
        hardLeft.length >= item.length ||
        hardRight.length >= item.length
      ) {
        out.push(item)
        continue
      }
      if (hardRight) queue.unshift(hardRight)
      if (hardLeft) queue.unshift(hardLeft)
    } else {
      queue.unshift(right)
      queue.unshift(left)
    }
  }

  return out
}

function takeTailByTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  const chars = Array.from(text)
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const slice = chars.slice(chars.length - mid).join('')
    if (estimateTokens(slice) <= maxTokens) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return low > 0
    ? chars
        .slice(chars.length - low)
        .join('')
        .trim()
    : ''
}
