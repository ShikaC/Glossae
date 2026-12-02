import { clipboard, ClipboardItem, desktopCapturer, nativeImage, screen } from 'electron'
import { GlossaeError } from '@contracts/errors'
import {
  computeCompositeCanvasLayout,
  type CaptureDisplayRect,
  type CaptureSession,
  type DisplayGeometry,
} from '@core/capture/index'
import type { CapturePort } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'

/**
 * 基于 Electron screen + desktopCapturer + nativeImage 的跨屏截图与纯内存合成适配器（M2）：
 * - 统一采用物理像素坐标（DIP bounds × scaleFactor）与 core/capture 协同
 * - 支持跨多显示器框选裁剪并合成为单张 PNG data URL，全程仅在内存中处理，不落盘（PROJECT-SPEC.md 11.3）
 */

export class ElectronCaptureAdapter implements CapturePort {
  private readonly logger?: StructuredLogger

  constructor(logger?: StructuredLogger) {
    this.logger = logger
  }

  getDisplays(): DisplayGeometry[] {
    const primaryId = screen.getPrimaryDisplay().id
    return screen.getAllDisplays().map((d) => {
      const scale = d.scaleFactor > 0 ? d.scaleFactor : 1
      return {
        displayId: d.id,
        scaleFactor: scale,
        isPrimary: d.id === primaryId,
        bounds: {
          x: Math.round(d.bounds.x * scale),
          y: Math.round(d.bounds.y * scale),
          width: Math.round(d.bounds.width * scale),
          height: Math.round(d.bounds.height * scale),
        },
        workArea: {
          x: Math.round(d.workArea.x * scale),
          y: Math.round(d.workArea.y * scale),
          width: Math.round(d.workArea.width * scale),
          height: Math.round(d.workArea.height * scale),
        },
      }
    })
  }

  async captureAndCompose(
    session: CaptureSession,
    displayRects: CaptureDisplayRect[],
  ): Promise<string> {
    const layout = computeCompositeCanvasLayout(displayRects, session.displays)
    if (!layout || layout.placements.length === 0) {
      throw new GlossaeError('E_CAPTURE_FAILED', '截图选区无效或尺寸过小，请重新框选', {
        retryable: true,
      })
    }

    const displayMap = new Map(session.displays.map((d) => [d.displayId, d]))
    let maxPhysWidth = 1
    let maxPhysHeight = 1
    for (const placement of layout.placements) {
      const display = displayMap.get(placement.displayId)
      if (!display) continue
      maxPhysWidth = Math.max(maxPhysWidth, Math.round(display.bounds.width))
      maxPhysHeight = Math.max(maxPhysHeight, Math.round(display.bounds.height))
    }

    let sources: Electron.DesktopCapturerSource[]
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: maxPhysWidth, height: maxPhysHeight },
      })
    } catch (err) {
      this.logger?.warn('capture', {
        code: 'E_CAPTURE_FAILED',
        message: err instanceof Error ? err.message : 'desktopCapturer 获取屏幕源失败',
      })
      throw new GlossaeError('E_CAPTURE_FAILED', '无法捕获屏幕图像，请检查屏幕录制权限后重试', {
        retryable: true,
      })
    }

    if (sources.length === 0) {
      throw new GlossaeError('E_CAPTURE_FAILED', '未检测到可捕获的显示器画面', { retryable: true })
    }

    // 单屏单块选区走快速直接裁剪路径，避免无谓二次像素拷贝
    if (layout.placements.length === 1) {
      const only = layout.placements[0]!
      const display = displayMap.get(only.displayId)
      const source = findSourceForDisplay(sources, only.displayId, session.displays.length)
      if (!display || !source) {
        throw new GlossaeError('E_CAPTURE_FAILED', '未能匹配目标显示器画面', { retryable: true })
      }
      const cropped = cropSourceToPhysicalRect(source.thumbnail, only.sourceRect, display)
      if (cropped.isEmpty()) {
        throw new GlossaeError('E_CAPTURE_FAILED', '裁剪结果为空，请检查屏幕录制权限', {
          retryable: true,
        })
      }
      return cropped.toDataURL()
    }

    // 多屏跨屏合成：按物理坐标分配统一 BGRA 缓冲并逐块贴图
    const canvasWidth = layout.width
    const canvasHeight = layout.height
    const canvas = Buffer.alloc(canvasWidth * canvasHeight * 4)

    for (const placement of layout.placements) {
      const display = displayMap.get(placement.displayId)
      const source = findSourceForDisplay(sources, placement.displayId, session.displays.length)
      if (!display || !source) continue

      const cropped = cropSourceToPhysicalRect(source.thumbnail, placement.sourceRect, display)
      if (cropped.isEmpty()) continue

      const resized =
        cropped.getSize().width === placement.width && cropped.getSize().height === placement.height
          ? cropped
          : cropped.resize({ width: placement.width, height: placement.height, quality: 'best' })

      const srcSize = resized.getSize()
      const srcBitmap = resized.toBitmap()
      const copyWidth = Math.min(srcSize.width, canvasWidth - placement.destX)
      const copyHeight = Math.min(srcSize.height, canvasHeight - placement.destY)
      if (copyWidth <= 0 || copyHeight <= 0) continue

      const rowBytes = copyWidth * 4
      for (let row = 0; row < copyHeight; row += 1) {
        const srcOffset = row * srcSize.width * 4
        const dstOffset = ((placement.destY + row) * canvasWidth + placement.destX) * 4
        srcBitmap.copy(canvas, dstOffset, srcOffset, srcOffset + rowBytes)
      }
    }

    const composed = nativeImage.createFromBitmap(canvas, {
      width: canvasWidth,
      height: canvasHeight,
    })
    if (composed.isEmpty()) {
      throw new GlossaeError('E_CAPTURE_FAILED', '跨屏图像合成失败', { retryable: true })
    }
    return composed.toDataURL()
  }
}

function findSourceForDisplay(
  sources: readonly Electron.DesktopCapturerSource[],
  displayId: number,
  displayCount: number,
): Electron.DesktopCapturerSource | null {
  const idStr = String(displayId)
  const exact = sources.find((s) => s.display_id === idStr)
  if (exact) return exact
  if (displayCount === 1 && sources[0]) return sources[0]
  return null
}

function cropSourceToPhysicalRect(
  thumbnail: Electron.NativeImage,
  physRect: { x: number; y: number; width: number; height: number },
  display: DisplayGeometry,
): Electron.NativeImage {
  const thumbSize = thumbnail.getSize()
  if (thumbSize.width <= 0 || thumbSize.height <= 0) {
    return nativeImage.createEmpty()
  }

  const ratioX = thumbSize.width / Math.max(1, display.bounds.width)
  const ratioY = thumbSize.height / Math.max(1, display.bounds.height)

  const x = Math.max(0, Math.min(thumbSize.width - 1, Math.round(physRect.x * ratioX)))
  const y = Math.max(0, Math.min(thumbSize.height - 1, Math.round(physRect.y * ratioY)))
  const width = Math.max(1, Math.min(thumbSize.width - x, Math.round(physRect.width * ratioX)))
  const height = Math.max(1, Math.min(thumbSize.height - y, Math.round(physRect.height * ratioY)))

  return thumbnail.crop({ x, y, width, height })
}

export function writeImageDataUrlToClipboard(dataUrl: string): void {
  const img = nativeImage.createFromDataURL(dataUrl)
  if (img.isEmpty()) {
    throw new GlossaeError('E_CAPTURE_FAILED', '图片数据无效，无法写入剪贴板', { retryable: false })
  }
  const pngBuffer = img.toPNG()
  const item = new ClipboardItem({
    'image/png': new Blob([new Uint8Array(pngBuffer)], { type: 'image/png' }),
  })
  void clipboard.write([item]).catch(() => undefined)
}
