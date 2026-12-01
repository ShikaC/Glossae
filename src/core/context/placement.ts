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

export function computeFloatingWindowPosition(params: {
  anchorBounds: Rect
  windowSize: WindowSize
  workArea: Rect
  margin?: number
}): Point2D {
  const { anchorBounds, windowSize, workArea, margin = 8 } = params

  // 默认放在选区右下方
  let x = anchorBounds.x + anchorBounds.width + margin
  let y = anchorBounds.y + anchorBounds.height + margin

  // 右侧超出工作区时尝试对齐到选区右侧偏左或翻转至选区左侧
  const maxRight = workArea.x + workArea.width
  if (x + windowSize.width > maxRight) {
    const flippedLeft = anchorBounds.x - windowSize.width - margin
    x = flippedLeft >= workArea.x ? flippedLeft : maxRight - windowSize.width - margin
  }

  // 下方超出工作区时翻转至选区上方
  const maxBottom = workArea.y + workArea.height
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
