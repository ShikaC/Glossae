import type { Rect } from '../context/index'

/**
 * 截图会话与多显示器几何纯逻辑（不含 Electron 或屏幕设备调用）。
 * 坐标约定：DisplayGeometry 与 CaptureDisplayRect 均使用物理像素。
 */

export type CaptureMode = 'region' | 'fullscreen'

export interface DisplayGeometry {
  displayId: number
  bounds: Rect
  workArea: Rect
  /** 可选原始 DIP 逻辑坐标（用于混合 DPI 多屏拓扑无黑带合成与副屏归属判定） */
  dipBounds?: Rect
  scaleFactor: number
  isPrimary: boolean
}

export interface CaptureSession {
  sessionId: string
  displays: DisplayGeometry[]
  mode: CaptureMode
  sourceApp: string | null
  sourceAppId: string | null
  sourceTitle: string | null
  imageRevision: number
  ocrRevision: number
  createdAt: string
}

export interface CaptureDisplayRect {
  displayId: number
  rect: Rect
  scaleFactor: number
}

export interface CaptureSelection {
  sessionId: string
  displayRects: CaptureDisplayRect[]
  mode: CaptureMode
}

export interface CaptureResult {
  sessionId: string
  pngDataUrl: string
  displayRects: CaptureDisplayRect[]
  mode: CaptureMode
  imageRevision: number
  ocrRevision: number
}

export interface CaptureCompletion {
  selection: CaptureSelection
  imageRevision: number
  ocrRevision: number
}

/**
 * 计算两个矩形的交集；无交集或宽高非正时返回 null。
 */
export function intersectRect(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a.x, b.x)
  const top = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return null
  return { x: left, y: top, width, height }
}

/**
 * 将全局物理像素选区切分为每个显示器的相对裁剪矩形列表。
 */
export function splitSelectionAcrossDisplays(
  globalRect: Rect,
  displays: readonly DisplayGeometry[],
): CaptureDisplayRect[] {
  const results: CaptureDisplayRect[] = []
  for (const display of displays) {
    const intersection = intersectRect(globalRect, display.bounds)
    if (!intersection) continue
    results.push({
      displayId: display.displayId,
      scaleFactor: display.scaleFactor,
      rect: {
        x: Math.round(intersection.x - display.bounds.x),
        y: Math.round(intersection.y - display.bounds.y),
        width: Math.round(intersection.width),
        height: Math.round(intersection.height),
      },
    })
  }
  return results
}

/**
 * 为指定显示器构建整屏模式的裁剪矩形。
 */
export function buildFullscreenDisplayRect(display: DisplayGeometry): CaptureDisplayRect {
  return {
    displayId: display.displayId,
    scaleFactor: display.scaleFactor,
    rect: {
      x: 0,
      y: 0,
      width: Math.round(display.bounds.width),
      height: Math.round(display.bounds.height),
    },
  }
}

export interface CompositePlacement {
  displayId: number
  sourceRect: Rect
  destX: number
  destY: number
  width: number
  height: number
}

export interface CompositeCanvasLayout {
  width: number
  height: number
  placements: CompositePlacement[]
}

/**
 * 将某块显示器上的 DIP 相对选区矩形换算为物理像素 CaptureDisplayRect。
 */
export function buildSingleDisplayRectFromDip(
  dipLocalRect: Rect,
  display: DisplayGeometry,
): CaptureDisplayRect | null {
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
  const physX = Math.max(0, Math.round(dipLocalRect.x * scale))
  const physY = Math.max(0, Math.round(dipLocalRect.y * scale))
  const maxW = Math.max(0, Math.round(display.bounds.width) - physX)
  const maxH = Math.max(0, Math.round(display.bounds.height) - physY)
  const width = Math.min(maxW, Math.round(dipLocalRect.width * scale))
  const height = Math.min(maxH, Math.round(dipLocalRect.height * scale))
  if (width <= 0 || height <= 0) return null
  return {
    displayId: display.displayId,
    scaleFactor: scale,
    rect: { x: physX, y: physY, width, height },
  }
}

/**
 * 根据多屏裁剪矩形与各显示器物理几何信息，计算合成画布总宽高与每块贴图目标偏移（物理像素）。
 */
export function computeCompositeCanvasLayout(
  displayRects: readonly CaptureDisplayRect[],
  displays: readonly DisplayGeometry[],
): CompositeCanvasLayout | null {
  if (displayRects.length === 0) return null
  const displayMap = new Map(displays.map((d) => [d.displayId, d]))

  const globalBoxes: Array<{
    displayId: number
    sourceRect: Rect
    globalX: number
    globalY: number
    width: number
    height: number
  }> = []

  const participatingDisplays = displayRects
    .map((item) => displayMap.get(item.displayId))
    .filter((d): d is DisplayGeometry => Boolean(d))
  const useDipTopology =
    participatingDisplays.length > 1 && participatingDisplays.every((d) => Boolean(d.dipBounds))
  const canvasScale = useDipTopology
    ? Math.max(...participatingDisplays.map((d) => (d.scaleFactor > 0 ? d.scaleFactor : 1)))
    : 1

  for (const item of displayRects) {
    const display = displayMap.get(item.displayId)
    if (!display) continue
    const width = Math.max(0, Math.round(item.rect.width))
    const height = Math.max(0, Math.round(item.rect.height))
    if (width <= 0 || height <= 0) continue
    const sourceRect: Rect = {
      x: Math.max(0, Math.round(item.rect.x)),
      y: Math.max(0, Math.round(item.rect.y)),
      width,
      height,
    }
    if (useDipTopology && display.dipBounds) {
      const dispScale = display.scaleFactor > 0 ? display.scaleFactor : 1
      const ratio = canvasScale / dispScale
      globalBoxes.push({
        displayId: item.displayId,
        sourceRect,
        globalX: Math.round((display.dipBounds.x + sourceRect.x / dispScale) * canvasScale),
        globalY: Math.round((display.dipBounds.y + sourceRect.y / dispScale) * canvasScale),
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
      })
    } else {
      globalBoxes.push({
        displayId: item.displayId,
        sourceRect,
        globalX: Math.round(display.bounds.x + sourceRect.x),
        globalY: Math.round(display.bounds.y + sourceRect.y),
        width,
        height,
      })
    }
  }

  if (globalBoxes.length === 0) return null

  let minX = Infinity
  let minY = Infinity
  let maxRight = -Infinity
  let maxBottom = -Infinity

  for (const box of globalBoxes) {
    minX = Math.min(minX, box.globalX)
    minY = Math.min(minY, box.globalY)
    maxRight = Math.max(maxRight, box.globalX + box.width)
    maxBottom = Math.max(maxBottom, box.globalY + box.height)
  }

  const totalWidth = Math.max(1, Math.round(maxRight - minX))
  const totalHeight = Math.max(1, Math.round(maxBottom - minY))

  return {
    width: totalWidth,
    height: totalHeight,
    placements: globalBoxes.map((box) => ({
      displayId: box.displayId,
      sourceRect: box.sourceRect,
      destX: Math.round(box.globalX - minX),
      destY: Math.round(box.globalY - minY),
      width: box.width,
      height: box.height,
    })),
  }
}
