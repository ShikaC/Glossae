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
