import type { Rect } from './index'

/**
 * 悬浮工具栏与结果面板多显示器定位纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.1.1 与 7.4：
 * - 默认置于选区右下方
 * - 靠近屏幕边缘时自动翻转到左/上方
 * - 最终夹紧在当前显示器工作区（workArea）内，保证窗口完整可见
 */

export interface WindowSize {
  width: number
  height: number
}

export interface Point2D {
  x: number
  y: number
}

export interface NativeSelectionPointsInput {
  posLevel?: number
  startTop?: Point2D
  endBottom?: Point2D
  mousePosStart?: Point2D
  mousePosEnd?: Point2D
  fallbackCursor: Point2D
}

const INVALID_SELECTION_COORD = -99999

function isValidCoordPoint(pt?: Point2D): pt is Point2D {
  return (
    Boolean(pt) &&
    Number.isFinite(pt!.x) &&
    Number.isFinite(pt!.y) &&
    pt!.x !== INVALID_SELECTION_COORD &&
    pt!.y !== INVALID_SELECTION_COORD
  )
}

function isOriginPoint(pt: Point2D): boolean {
  return pt.x === 0 && pt.y === 0
}

function buildBoundsFromPair(p1?: Point2D, p2?: Point2D): Rect | null {
  if (!isValidCoordPoint(p1) || !isValidCoordPoint(p2)) return null
  // 未填充的原生结构体在 macOS/Windows 上默认为 (0, 0)-(0, 0)，避免误定位到屏幕左上角
  if (isOriginPoint(p1) && isOriginPoint(p2)) return null
  const left = Math.min(p1.x, p2.x)
  const top = Math.min(p1.y, p2.y)
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(12, Math.round(Math.abs(p2.x - p1.x))),
    height: Math.max(18, Math.round(Math.abs(p2.y - p1.y))),
  }
}

/**
 * 依据 selection-hook 上报的 posLevel 与点位解析有效选区矩形（纯规则）：
 * - posLevel >= 3（SEL_FULL / SEL_DETAILED）：优先使用 startTop–endBottom
 * - posLevel === 2（MOUSE_DUAL）：使用 mousePosStart–mousePosEnd
 * - posLevel === 1（MOUSE_SINGLE）或上述点位无效：使用 mousePosEnd
 * - 均不可用时回退至当前鼠标位置 fallbackCursor
 */
export function resolveSelectionBoundsFromPoints(input: NativeSelectionPointsInput): Rect {
  const posLevel = input.posLevel ?? 0

  if (posLevel >= 3) {
    const fullRect = buildBoundsFromPair(input.startTop, input.endBottom)
    if (fullRect) return fullRect
  }

  if (posLevel >= 2) {
    const mouseRect = buildBoundsFromPair(input.mousePosStart, input.mousePosEnd)
    if (mouseRect) return mouseRect
  }

  if (posLevel >= 1 && isValidCoordPoint(input.mousePosEnd) && !isOriginPoint(input.mousePosEnd)) {
    return {
      x: Math.round(input.mousePosEnd.x),
      y: Math.round(input.mousePosEnd.y),
      width: 12,
      height: 18,
    }
  }

  // 当调用方未上报 posLevel 但显式传入有效非零选区或鼠标点位时，按同样安全规则尝试
  if (posLevel === 0) {
    const fullRect = buildBoundsFromPair(input.startTop, input.endBottom)
    if (fullRect) return fullRect
    const mouseRect = buildBoundsFromPair(input.mousePosStart, input.mousePosEnd)
    if (mouseRect) return mouseRect
    if (isValidCoordPoint(input.mousePosEnd) && !isOriginPoint(input.mousePosEnd)) {
      return {
        x: Math.round(input.mousePosEnd.x),
        y: Math.round(input.mousePosEnd.y),
        width: 12,
        height: 18,
      }
    }
  }

  return {
    x: Math.round(input.fallbackCursor.x),
    y: Math.round(input.fallbackCursor.y),
    width: 12,
    height: 18,
  }
}

export function computeFloatingWindowPosition(params: {
  anchorBounds: Rect
  windowSize: WindowSize
  workArea: Rect
  margin?: number
  align?: 'bottomRight' | 'belowCenter'
}): Point2D {
  const { anchorBounds, windowSize, workArea, margin = 8, align = 'bottomRight' } = params
  const maxRight = workArea.x + workArea.width
  const maxBottom = workArea.y + workArea.height

  let x: number
  let y = anchorBounds.y + anchorBounds.height + margin

  if (align === 'belowCenter') {
    // 悬浮工具栏水平居中对齐选区中心，仅在触碰左右边缘时向内夹紧，避免整体甩到左侧远处
    const anchorCenterX = anchorBounds.x + anchorBounds.width / 2
    x = anchorCenterX - windowSize.width / 2
  } else {
    // 结果面板等较大浮窗默认置于选区右下方，右侧不足时尝试翻转至选区左侧
    x = anchorBounds.x + anchorBounds.width + margin
    if (x + windowSize.width > maxRight) {
      const flippedLeft = anchorBounds.x - windowSize.width - margin
      x = flippedLeft >= workArea.x ? flippedLeft : maxRight - windowSize.width - margin
    }
  }

  // 下方超出工作区时翻转至选区上方
  if (y + windowSize.height > maxBottom) {
    const flippedTop = anchorBounds.y - windowSize.height - margin
    y = flippedTop >= workArea.y ? flippedTop : maxBottom - windowSize.height - margin
  }

  // 最终夹紧在 workArea 边界内
  const clampedX = Math.max(workArea.x, Math.min(x, maxRight - windowSize.width))
  const clampedY = Math.max(workArea.y, Math.min(y, maxBottom - windowSize.height))

  return {
    x: Math.round(clampedX),
    y: Math.round(clampedY),
  }
}
