/**
 * 选区、语境快照与预算裁剪纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.3 与 9.1 规范。
 */

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 1200
export const LONG_SELECTION_THRESHOLD = 2000
export const DOCUMENT_ANCHOR_LENGTH = 300
export const SELECTION_PREVIEW_MAX_LENGTH = 200

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface SelectionSnapshot {
  id: string
  text: string
  sourceApp: string
  sourceAppId?: string
  /** Windows 可执行文件名或底层钩子 programName，用于与排除列表做跨平台一致比对 */
  sourceExecutable?: string
  windowTitle?: string
  surface: 'external' | 'search'
  bounds?: Rect
  capturedAt: string
}

export type ContextMode = 'selection' | 'document' | 'capture'
export type ContextOrigin = 'selection' | 'clipboard' | 'link' | 'capture' | 'page'

export interface ContextLayers {
  l1: boolean
  l2: boolean
  l3: boolean
  l4: boolean
}

export interface ContextSnapshot {
  /** 语境快照版本标识；按 selectionId 维护当前版本，按 requestId 冻结。 */
  id: string
  selection: string
  mode: ContextMode
  origin: ContextOrigin
  sourceApp?: string
  sourceAppId?: string
  windowTitle?: string
  surrounding?: string
  pageUrl?: string
  documentText?: string
  captureSessionId?: string
  budgetTokens: number
  layers: ContextLayers
  capturedAt: string
}

export type ResultPreparationState = 'ready' | 'fetching' | 'degraded'
export type ResultPreparationReason = 'pageFetch' | 'linkFetch' | 'contextL2'

export interface ResultContextView {
  mode: ContextMode
  origin: ContextOrigin
  sourceApp?: string
  windowTitle?: string
  pageUrl?: string
  captureSessionId?: string
  hasDocumentText: boolean
  hasOcrText: boolean
  selectionPreview: string
  preparation: ResultPreparationState
  preparationReason?: ResultPreparationReason
  estimatedInputTokens?: number
  segmentCount?: number
  ocrText?: string
  /** M2 截图“基于图片提问”时用户输入的首轮问题（仅展示） */
  promptInstruction?: string
  /** M2 截图原图内存预览 data URL（仅结果面板展示，不落盘，随面板关闭释放） */
  capturePreviewDataUrl?: string
  /** M3 长文/链接/页面正文全文（供结果面板以文档附件卡片形式预览） */
  documentText?: string
}

export type ContextLayerPatch =
  | { layer: 'l0'; text: string }
  | { layer: 'l1'; enabled?: boolean; sourceApp?: string; windowTitle?: string }
  | { layer: 'l2'; enabled?: boolean; surrounding?: string }
  | { layer: 'l3'; enabled?: boolean; pageUrl?: string }
  | { layer: 'l4'; enabled?: boolean; documentText?: string }

export type ContextUpdatePayload = {
  selectionId: string
} & ContextLayerPatch

/**
 * 计算字符串的 Unicode 码点长度（而非 UTF-16 code unit 长度），
 * 用于 2,000 字符长选区阈值与 300 字符锚点截断。
 */
export function codePointLength(text: string): number {
  return Array.from(text).length
}

/**
 * 按 Unicode 码点截取前 maxLen 个字符。
 */
export function sliceByCodePoints(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxLen) return text
  return chars.slice(0, maxLen).join('')
}

/**
 * 按 Unicode 码点截断文本，超出 maxLen 时追加省略号。
 */
export function truncateByCodePoints(text: string, maxLen: number, ellipsis = '…'): string {
  if (maxLen <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxLen) return text
  return `${chars.slice(0, maxLen).join('')}${ellipsis}`
}

/**
 * 从 L2 窗口条带 OCR 文本中按选区定位并截取前后各 radiusChars 字符（M3 6.3）。
 * 无法定位时返回 null（交由调用方跳过 L2）。
 */
export function extractSurroundingFromOcr(
  ocrText: string,
  selection: string,
  radiusChars = 300,
): string | null {
  const cleanOcr = ocrText.trim()
  const cleanSel = selection.trim()
  if (!cleanOcr || !cleanSel) return null

  const ocrCodePoints = Array.from(cleanOcr)
  const selCodePoints = Array.from(cleanSel)

  // 基于码点序列与归一化映射表定位匹配范围，彻底避免 UTF-16 代理对切碎与 toLowerCase 变长字符（如 İ）索引偏移
  const findRangeInCodePoints = (
    needle: string,
    collapseWs: boolean,
  ): { startCp: number; endCp: number } | null => {
    const normChars: string[] = []
    const normToOrigStart: number[] = []
    const normToOrigEnd: number[] = []
    let prevWasSpace = false
    for (let i = 0; i < ocrCodePoints.length; i += 1) {
      const cp = ocrCodePoints[i]!
      if (collapseWs && /\s/.test(cp)) {
        if (prevWasSpace) {
          if (normToOrigEnd.length > 0) {
            normToOrigEnd[normToOrigEnd.length - 1] = i + 1
          }
          continue
        }
        prevWasSpace = true
        normChars.push(' ')
        normToOrigStart.push(i)
        normToOrigEnd.push(i + 1)
        continue
      }
      prevWasSpace = false
      const lowered = cp.toLowerCase()
      // 按 UTF-16 码元对齐压入映射，确保 haystack.indexOf(normalizedNeedle) 的 UTF-16 下标在含 Emoji/增补区代理对时精确反查原码点区间
      for (let u = 0; u < lowered.length; u += 1) {
        normChars.push(lowered[u]!)
        normToOrigStart.push(i)
        normToOrigEnd.push(i + 1)
      }
    }
    const haystack = normChars.join('')
    const normalizedNeedle = (collapseWs ? needle.replace(/\s+/g, ' ') : needle).toLowerCase()
    if (!normalizedNeedle) return null
    const pos = haystack.indexOf(normalizedNeedle)
    if (pos < 0) return null
    const endPos = pos + normalizedNeedle.length - 1
    const startCp = normToOrigStart[pos]
    const endCp = normToOrigEnd[endPos]
    if (startCp === undefined || endCp === undefined) return null
    return { startCp, endCp }
  }

  let range: { startCp: number; endCp: number } | null = null
  const exactIdx = cleanOcr.indexOf(cleanSel)
  if (exactIdx >= 0) {
    const startCp = Array.from(cleanOcr.slice(0, exactIdx)).length
    range = { startCp, endCp: startCp + selCodePoints.length }
  }
  if (!range) {
    range = findRangeInCodePoints(cleanSel, false)
  }
  if (!range) {
    // 尝试按压缩空白后的 24 码点短锚点匹配，同时在 OCR 文本上同步压缩空白
    const compactSel = sliceByCodePoints(cleanSel.replace(/\s+/g, ' '), 24)
    if (Array.from(compactSel).length >= 2) {
      range = findRangeInCodePoints(compactSel, true)
    }
  }
  if (!range) return null

  const leftStart = Math.max(0, range.startCp - radiusChars)
  const rightEnd = Math.min(ocrCodePoints.length, range.endCp + radiusChars)
  const combined = ocrCodePoints.slice(leftStart, rightEnd).join('').trim()
  return combined.length > cleanSel.length ? combined : null
}

/**
 * 估算文本 token 数，严格遵循 PROJECT-SPEC.md 6.3 公式（误差允许在 ±20% 内）。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const latin = text.replace(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
  const words = latin.split(/\s+/).filter(Boolean).length
  const nonCjkChars = latin.replace(/\s+/g, '').length
  // 叠加字符密度下界，防止无空格长 JSON / Base64 / 压缩脚本被严重低估
  const nonCjkTokens = Math.max(words * 1.3, nonCjkChars / 4)
  return Math.ceil(cjk * 0.9 + nonCjkTokens)
}

/**
 * 当单层文本超出剩余 token 预算时，按 70% 头段与 30% 尾段截断并拼接省略标记。
 */
export function truncateTextHeadTail(text: string, budgetTokens: number): string {
  if (budgetTokens <= 0 || !text) return ''
  if (estimateTokens(text) <= budgetTokens) return text

  const chars = Array.from(text)
  const totalTokens = estimateTokens(text)
  const ratio = Math.max(0.05, Math.min(1, budgetTokens / totalTokens))
  let targetChars = Math.max(2, Math.floor(chars.length * ratio))

  // 逐步收缩直到估算 token 数不超过目标预算
  while (targetChars >= 2) {
    const headCount = Math.max(1, Math.floor(targetChars * 0.7))
    const tailCount = Math.max(0, targetChars - headCount)
    const head = chars.slice(0, headCount).join('')
    const tail = tailCount > 0 ? chars.slice(chars.length - tailCount).join('') : ''
    const candidate = tail ? `${head}…${tail}` : head
    if (estimateTokens(candidate) <= budgetTokens) {
      return candidate
    }
    targetChars = Math.floor(targetChars * 0.85)
  }

  return chars[0] ?? ''
}

export interface AllocatedContextLayers {
  selection: string
  sourceApp?: string
  windowTitle?: string
  pageUrl?: string
  surrounding?: string
  documentExcerpt?: string
  usedTokens: number
  truncatedLayers: Array<'l1' | 'l2' | 'l3' | 'l4'>
}

/**
 * 贪心预算分配：L0（不截断）→ L1（sourceApp + windowTitle）→ L3（pageUrl）→ L2（surrounding）→ L4（documentExcerpt）。
 * 某层超出剩余预算时按 70/30 截断，且后续层不再分配。
 */
export function allocateContextBudget(snapshot: ContextSnapshot): AllocatedContextLayers {
  const truncatedLayers: Array<'l1' | 'l2' | 'l3' | 'l4'> = []
  let usedTokens = estimateTokens(snapshot.selection)
  let remaining = snapshot.budgetTokens - usedTokens

  const result: AllocatedContextLayers = {
    selection: snapshot.selection,
    usedTokens,
    truncatedLayers,
  }

  let budgetExhausted = remaining <= 0

  // L1: 来源应用 + 窗口标题
  if (!budgetExhausted && snapshot.layers.l1) {
    const appText = snapshot.sourceApp ?? ''
    const titleText = snapshot.windowTitle ?? ''
    const appTokens = estimateTokens(appText)
    const titleTokens = estimateTokens(titleText)
    const combinedTokens = appTokens + titleTokens

    if (combinedTokens > 0) {
      if (combinedTokens <= remaining) {
        if (appText) result.sourceApp = appText
        if (titleText) result.windowTitle = titleText
        usedTokens += combinedTokens
        remaining -= combinedTokens
      } else {
        if (appText && appTokens <= remaining) {
          result.sourceApp = appText
          remaining -= appTokens
          usedTokens += appTokens
          if (titleText && remaining > 0) {
            const clippedTitle = truncateTextHeadTail(titleText, remaining)
            if (clippedTitle) {
              result.windowTitle = clippedTitle
              usedTokens += estimateTokens(clippedTitle)
            }
          }
        } else if (appText) {
          const clippedApp = truncateTextHeadTail(appText, remaining)
          if (clippedApp) {
            result.sourceApp = clippedApp
            usedTokens += estimateTokens(clippedApp)
          }
        } else if (titleText) {
          const clippedTitle = truncateTextHeadTail(titleText, remaining)
          if (clippedTitle) {
            result.windowTitle = clippedTitle
            usedTokens += estimateTokens(clippedTitle)
          }
        }
        truncatedLayers.push('l1')
        remaining = 0
        budgetExhausted = true
      }
    }
  }

  // L3: 页面链接（优先级高于 L2）
  if (!budgetExhausted && snapshot.layers.l3 && snapshot.pageUrl) {
    const urlTokens = estimateTokens(snapshot.pageUrl)
    if (urlTokens <= remaining) {
      result.pageUrl = snapshot.pageUrl
      usedTokens += urlTokens
      remaining -= urlTokens
    } else {
      const clipped = truncateTextHeadTail(snapshot.pageUrl, remaining)
      if (clipped) {
        result.pageUrl = clipped
        usedTokens += estimateTokens(clipped)
      }
      truncatedLayers.push('l3')
      remaining = 0
      budgetExhausted = true
    }
  }

  // L2: 选区前后文
  if (!budgetExhausted && snapshot.layers.l2 && snapshot.surrounding) {
    const surTokens = estimateTokens(snapshot.surrounding)
    if (surTokens <= remaining) {
      result.surrounding = snapshot.surrounding
      usedTokens += surTokens
      remaining -= surTokens
    } else {
      const clipped = truncateTextHeadTail(snapshot.surrounding, remaining)
      if (clipped) {
        result.surrounding = clipped
        usedTokens += estimateTokens(clipped)
      }
      truncatedLayers.push('l2')
      remaining = 0
      budgetExhausted = true
    }
  }

  // L4: 正文摘录
  if (!budgetExhausted && snapshot.layers.l4 && snapshot.documentText) {
    const docTokens = estimateTokens(snapshot.documentText)
    if (docTokens <= remaining) {
      result.documentExcerpt = snapshot.documentText
      usedTokens += docTokens
    } else {
      const clipped = truncateTextHeadTail(snapshot.documentText, remaining)
      if (clipped) {
        result.documentExcerpt = clipped
        usedTokens += estimateTokens(clipped)
      }
      truncatedLayers.push('l4')
    }
  }

  result.usedTokens = usedTokens
  return result
}
