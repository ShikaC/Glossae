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

/**
 * 将窗口定位到当前显示器工作区的右侧垂直居中位置（紧贴右侧留白 margin，并夹紧在工作区内）。
 * 当另一辅助窗口（如搜索窗与回复窗同时可见）已在场时，自动向左并排错开防重叠。
 */
export function computeRightMiddlePlacement(params: {
  windowSize: WindowSize
  workArea: Rect
  margin?: number
  gap?: number
  siblingRect?: Rect | null
}): Point2D {
  const { windowSize, workArea, margin = 20, gap = 12, siblingRect } = params
  const maxRight = workArea.x + workArea.width
  const maxBottom = workArea.y + workArea.height

  const centeredY = workArea.y + (workArea.height - windowSize.height) / 2
  const clampedY = Math.max(workArea.y, Math.min(centeredY, maxBottom - windowSize.height))

  let desiredX = maxRight - windowSize.width - margin
  if (siblingRect) {
    const leftOfSiblingX = siblingRect.x - windowSize.width - gap
    if (leftOfSiblingX >= workArea.x) {
      desiredX = leftOfSiblingX
    } else {
      // 屏幕较窄时尝试放在邻接窗口右侧，若仍不足则回退到左边缘
      const rightOfSiblingX = siblingRect.x + siblingRect.width + gap
      desiredX =
        rightOfSiblingX + windowSize.width <= maxRight ? rightOfSiblingX : workArea.x + margin
    }
  }

  const clampedX = Math.max(workArea.x, Math.min(desiredX, maxRight - windowSize.width))
  return {
    x: Math.round(clampedX),
    y: Math.round(clampedY),
  }
}

/**
 * 搜索窗口与结果面板协同定位纯逻辑（AC-28 / PROJECT-SPEC.md 6.2 & 7.4）：
 * - 单独显示搜索窗口时贴近选区或鼠标，超出工作区时自动翻转或回退居中
 * - 与结果面板同时显示时，结果面板贴近选区，搜索窗口置于结果面板外侧且不重叠；
 *   空间不足时先翻转结果面板，仍不足再翻转搜索窗口，始终优先保证搜索窗口完整可见。
 */
export function computeSearchAndResultPlacement(params: {
  anchorBounds: Rect
  searchSize: WindowSize
  workArea: Rect
  resultRect?: Rect | null
  margin?: number
}): {
  searchPos: Point2D
  resultPos?: Point2D
} {
  const { anchorBounds, searchSize, workArea, resultRect, margin = 8 } = params
  const maxRight = workArea.x + workArea.width
  const maxBottom = workArea.y + workArea.height

  const clampSearchY = (rawY: number): number =>
    Math.round(Math.max(workArea.y, Math.min(rawY, maxBottom - searchSize.height)))

  // 1. 仅搜索窗口可见：贴近选区，超出则翻转，极端情况下居中
  if (!resultRect) {
    const candidate = computeFloatingWindowPosition({
      anchorBounds,
      windowSize: searchSize,
      workArea,
      margin,
      align: 'bottomRight',
    })
    const fitsCompletely =
      candidate.x >= workArea.x &&
      candidate.y >= workArea.y &&
      candidate.x + searchSize.width <= maxRight &&
      candidate.y + searchSize.height <= maxBottom
    if (fitsCompletely) {
      return { searchPos: candidate }
    }
    return {
      searchPos: {
        x: Math.round(workArea.x + Math.max(0, (workArea.width - searchSize.width) / 2)),
        y: Math.round(workArea.y + Math.max(0, (workArea.height - searchSize.height) / 2)),
      },
    }
  }

  // 2. 结果面板与搜索窗口同时可见：优先保证搜索窗口完整可见，结果面板位于选区与搜索窗口之间
  const resultSize: WindowSize = { width: resultRect.width, height: resultRect.height }
  const anchorCenterX = anchorBounds.x + anchorBounds.width / 2
  const resultCenterX = resultRect.x + resultSize.width / 2
  const resultIsOnRight = resultCenterX >= anchorCenterX

  // 优先尝试放在结果面板外侧（远离选区的一侧）
  const outerRightX = resultRect.x + resultSize.width + margin
  const outerLeftX = resultRect.x - searchSize.width - margin

  if (resultIsOnRight && outerRightX + searchSize.width <= maxRight) {
    return {
      searchPos: { x: Math.round(outerRightX), y: clampSearchY(resultRect.y) },
      resultPos: { x: Math.round(resultRect.x), y: Math.round(resultRect.y) },
    }
  }

  if (!resultIsOnRight && outerLeftX >= workArea.x) {
    return {
      searchPos: { x: Math.round(outerLeftX), y: clampSearchY(resultRect.y) },
      resultPos: { x: Math.round(resultRect.x), y: Math.round(resultRect.y) },
    }
  }

  // 外侧空间不足：先尝试翻转结果面板到选区另一侧，再把搜索窗口放到翻转后结果面板的外侧
  const flippedResultX = resultIsOnRight
    ? anchorBounds.x - resultSize.width - margin
    : anchorBounds.x + anchorBounds.width + margin

  if (flippedResultX >= workArea.x && flippedResultX + resultSize.width <= maxRight) {
    const searchAfterFlipX = resultIsOnRight
      ? flippedResultX - searchSize.width - margin
      : flippedResultX + resultSize.width + margin
    if (searchAfterFlipX >= workArea.x && searchAfterFlipX + searchSize.width <= maxRight) {
      return {
        searchPos: { x: Math.round(searchAfterFlipX), y: clampSearchY(resultRect.y) },
        resultPos: { x: Math.round(flippedResultX), y: Math.round(resultRect.y) },
      }
    }
  }

  // 仍不足：翻转搜索窗口至工作区剩余空间更大的一侧，并紧贴不重叠（或纵向避让）
  if (outerLeftX >= workArea.x) {
    return {
      searchPos: { x: Math.round(outerLeftX), y: clampSearchY(resultRect.y) },
      resultPos: { x: Math.round(resultRect.x), y: Math.round(resultRect.y) },
    }
  }
  if (outerRightX + searchSize.width <= maxRight) {
    return {
      searchPos: { x: Math.round(outerRightX), y: clampSearchY(resultRect.y) },
      resultPos: { x: Math.round(resultRect.x), y: Math.round(resultRect.y) },
    }
  }

  // 窄屏兜底：优先保证搜索窗口完整可见并停靠右侧，结果面板靠左紧邻
  const clampedSearchX = Math.max(workArea.x, maxRight - searchSize.width - margin)
  const adjustedResultX = Math.max(
    workArea.x,
    Math.min(resultRect.x, clampedSearchX - resultSize.width - margin),
  )
  return {
    searchPos: { x: Math.round(clampedSearchX), y: clampSearchY(resultRect.y) },
    resultPos: { x: Math.round(adjustedResultX), y: Math.round(resultRect.y) },
  }
}
