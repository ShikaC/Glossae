import { nativeImage } from 'electron'
import { GlossaeError } from '@contracts/errors'
import type { OcrPort } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'

/**
 * 基于 @gutenye/ocr-node（PaddleOCR + ONNX Runtime）的纯内存本地 OCR 适配器（M2）：
 * - 通过 Electron nativeImage 解码 PNG data URL 为原始像素并转换 BGRA -> RGBA，全程零磁盘落盘
 * - 懒加载并复用单个 OCR 模型实例，避免每次截图重复初始化 ONNX 会话
 */

interface GutenOcrLine {
  text?: string
  mean?: number
  box?: number[][]
}

interface GutenOcrInstance {
  detect: (
    image: { data: Buffer; width: number; height: number },
    options?: Record<string, unknown>,
  ) => Promise<{ texts?: GutenOcrLine[] } | GutenOcrLine[]>
}

export class GutenOcrAdapter implements OcrPort {
  private readonly logger?: StructuredLogger
  private ocrPromise: Promise<GutenOcrInstance> | null = null

  constructor(logger?: StructuredLogger) {
    this.logger = logger
  }

  private async getOcrInstance(): Promise<GutenOcrInstance> {
    if (!this.ocrPromise) {
      this.ocrPromise = (async () => {
        const mod = (await import('@gutenye/ocr-node')) as unknown as {
          default: { create: (opts?: Record<string, unknown>) => Promise<GutenOcrInstance> }
        }
        return mod.default.create()
      })().catch((err) => {
        this.ocrPromise = null
        throw err
      })
    }
    return this.ocrPromise
  }

  async recognize(imageDataUrl: string, _languages: readonly string[]): Promise<string> {
    void _languages
    const img = nativeImage.createFromDataURL(imageDataUrl)
    if (img.isEmpty()) {
      throw new GlossaeError('E_OCR_FAILED', '截图图像为空，无法执行文字识别', { retryable: true })
    }

    const size = img.getSize()
    if (size.width <= 0 || size.height <= 0) {
      throw new GlossaeError('E_OCR_FAILED', '截图尺寸无效，无法执行文字识别', { retryable: true })
    }

    // Electron nativeImage.toBitmap() 在小端平台返回 BGRA，转换为 RGBA 供 Guten OCR 消费
    const bgra = img.toBitmap()
    const rgba = Buffer.allocUnsafe(bgra.length)
    for (let i = 0; i + 3 < bgra.length; i += 4) {
      rgba[i] = bgra[i + 2]!
      rgba[i + 1] = bgra[i + 1]!
      rgba[i + 2] = bgra[i]!
      rgba[i + 3] = bgra[i + 3]!
    }

    try {
      const ocr = await this.getOcrInstance()
      const rawResult = await ocr.detect({
        data: rgba,
        width: size.width,
        height: size.height,
      })

      const lines = Array.isArray(rawResult) ? rawResult : (rawResult?.texts ?? [])
      const sorted = [...lines].sort((a, b) => {
        const ay = a.box?.[0]?.[1] ?? 0
        const by = b.box?.[0]?.[1] ?? 0
        if (Math.abs(ay - by) > 10) return ay - by
        const ax = a.box?.[0]?.[0] ?? 0
        const bx = b.box?.[0]?.[0] ?? 0
        return ax - bx
      })

      const text = sorted
        .map((item) => (item.text ?? '').trim())
        .filter((line) => line.length > 0)
        .join('\n')
        .trim()

      return text
    } catch (err) {
      this.logger?.warn('ocr', {
        code: 'E_OCR_FAILED',
        message: err instanceof Error ? err.message : '本地 OCR 识别异常',
      })
      throw new GlossaeError('E_OCR_FAILED', '本地文字识别失败，请重试或重新框选', {
        retryable: true,
      })
    }
  }
}
