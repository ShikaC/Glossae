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
 * 先计算物理左右/上下边界再分别钳位至 [0, dispW] 与 [0, dispH]，
 * 防止指针拖出左/上边缘产生负坐标时将未选中区域向右/向下多截。
 */
export function buildSingleDisplayRectFromDip(
  dipLocalRect: Rect,
  display: DisplayGeometry,
): CaptureDisplayRect | null {
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
  const dispW = Math.max(0, Math.round(display.bounds.width))
  const dispH = Math.max(0, Math.round(display.bounds.height))
  const rawLeft = Math.round(dipLocalRect.x * scale)
  const rawTop = Math.round(dipLocalRect.y * scale)
  const rawRight = Math.round((dipLocalRect.x + dipLocalRect.width) * scale)
  const rawBottom = Math.round((dipLocalRect.y + dipLocalRect.height) * scale)

  const left = Math.max(0, Math.min(dispW, rawLeft))
  const top = Math.max(0, Math.min(dispH, rawTop))
  const right = Math.max(0, Math.min(dispW, rawRight))
  const bottom = Math.max(0, Math.min(dispH, rawBottom))
  const width = right - left
  const height = bottom - top
  if (width <= 0 || height <= 0) return null
  return {
    displayId: display.displayId,
    scaleFactor: scale,
    rect: { x: left, y: top, width, height },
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

  const seenDisplayIds = new Set<number>()
  for (const item of displayRects) {
    // 按 displayId 去重并按对应显示器物理分辨率严格裁剪，防止重复 displayId 或越界坐标构造超大合成画布
    if (seenDisplayIds.has(item.displayId)) continue
    const display = displayMap.get(item.displayId)
    if (!display) continue
    seenDisplayIds.add(item.displayId)
    const dispW = Math.max(0, Math.round(display.bounds.width))
    const dispH = Math.max(0, Math.round(display.bounds.height))
    const left = Math.max(0, Math.min(dispW, Math.round(item.rect.x)))
    const top = Math.max(0, Math.min(dispH, Math.round(item.rect.y)))
    const right = Math.max(left, Math.min(dispW, Math.round(item.rect.x + item.rect.width)))
    const bottom = Math.max(top, Math.min(dispH, Math.round(item.rect.y + item.rect.height)))
    const width = right - left
    const height = bottom - top
    if (width <= 0 || height <= 0) continue
    const sourceRect: Rect = {
      x: left,
      y: top,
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
