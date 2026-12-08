import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { nativeImage } from 'electron'
import { GlossaeError } from '@contracts/errors'
import type { OcrPort } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'

/**
 * 基于 @gutenye/ocr-node（PaddleOCR + ONNX Runtime）的纯内存本地 OCR 适配器（M2）：
 * - 通过 Electron nativeImage 解码 PNG data URL 为原始像素并转换 BGRA -> RGBA，全程零磁盘落盘
 * - 显式将 app.asar 内模型路径映射至 app.asar.unpacked，防止打包后 ONNX C++ 文件 I/O 找不到模型
 * - 懒加载并复用单个 OCR 模型实例，避免每次截图重复初始化 ONNX 会话
 */

/**
 * 将 Electron 打包态 app.asar 内的路径映射为 app.asar.unpacked 真实磁盘路径，
 * 供 onnxruntime-node 等原生 C++ 层直接读取模型资产。
 */
export function resolveUnpackedAsarPath(filePath: string): string {
  return filePath.replace(/([/\\]app\.asar)(?=[/\\])/i, '$1.unpacked')
}

export function resolveGutenOcrModelPaths(): {
  detectionPath: string
  recognitionPath: string
  dictionaryPath: string
} | null {
  const candidates: string[] = []
  try {
    const req = createRequire(import.meta.url)
    const ocrNodeEntry = req.resolve('@gutenye/ocr-node')
    // @gutenye/ocr-models 仅通过 exports["./node"] 暴露入口，不能直接 resolve 包根路径
    const ocrModelsEntry = req.resolve('@gutenye/ocr-models/node', {
      paths: [path.dirname(ocrNodeEntry), process.cwd()],
    })
    candidates.push(resolveUnpackedAsarPath(path.join(path.dirname(ocrModelsEntry), 'assets')))
  } catch {
    // 继续尝试 resourcesPath 兜底路径
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(
      path.join(
        resourcesPath,
        'app.asar.unpacked',
        'node_modules',
        '@gutenye',
        'ocr-models',
        'assets',
      ),
    )
  }

  for (const assetsDir of candidates) {
    const detectionPath = path.join(assetsDir, 'ch_PP-OCRv4_det_infer.onnx')
    const recognitionPath = path.join(assetsDir, 'ch_PP-OCRv4_rec_infer.onnx')
    const dictionaryPath = path.join(assetsDir, 'ppocr_keys_v1.txt')
    if (
      fs.existsSync(detectionPath) &&
      fs.existsSync(recognitionPath) &&
      fs.existsSync(dictionaryPath)
    ) {
      return { detectionPath, recognitionPath, dictionaryPath }
    }
  }
  return null
}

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

const MAX_OCR_LONG_EDGE_PX = 1920
const OCR_DETECT_TIMEOUT_MS = 25_000

export function resolveGutenOcrModuleUrl(): string | null {
  try {
    const req = createRequire(import.meta.url)
    const entryPath = req.resolve('@gutenye/ocr-node')
    return pathToFileURL(entryPath).href
  } catch {
    return null
  }
}

export class GutenOcrAdapter implements OcrPort {
  private readonly logger?: StructuredLogger
  private ocrPromise: Promise<GutenOcrInstance> | null = null
  /** 串行队列：同一时间仅允许一次 ONNX Runtime / OpenCV WASM 推理执行，防止多路并发导致内存尖峰或会话争抢 */
  private serialQueue: Promise<void> = Promise.resolve()

  constructor(logger?: StructuredLogger) {
    this.logger = logger
  }

  private async getOcrInstance(): Promise<GutenOcrInstance> {
    if (!this.ocrPromise) {
      this.ocrPromise = (async () => {
        // 打包态下 Electron ASAR 中裸 import('@gutenye/ocr-node') 在 Windows Node 24 ESM 解析器中
        // 可能无法读取包内 exports["default"] -> ./build/index.js；优先经由 Electron 补丁后的
        // createRequire.resolve 解析精确入口文件 URL，再动态 import
        const moduleUrl = resolveGutenOcrModuleUrl()
        const mod = (await (moduleUrl
          ? import(/* @vite-ignore */ moduleUrl)
          : import('@gutenye/ocr-node'))) as unknown as {
          default: { create: (opts?: Record<string, unknown>) => Promise<GutenOcrInstance> }
        }
        const unpackedModels = resolveGutenOcrModelPaths()
        return unpackedModels
          ? mod.default.create({ models: unpackedModels })
          : mod.default.create()
      })().catch((err) => {
        this.ocrPromise = null
        throw err
      })
    }
    return this.ocrPromise
  }

  /**
   * 串行调度器：task 返回 { resultPromise, donePromise }，
   * 调用方等待含“排队 + 推理”总预算的超时竞速，而串行队列锁在底层 donePromise 真正 settle 后才释放，
   * 既杜绝不可取消 ONNX/WASM 推理与后续任务并发访问同一实例，也避免前序任务挂死时后续排队调用永久卡死且无法触发超时。
   */
  private enqueueSerialWithSettle<T>(
    task: (remainingTimeoutMs: number) => {
      resultPromise: Promise<T>
      donePromise: Promise<unknown>
    },
    totalTimeoutMs: number,
    onAbortBeforeStart?: () => void,
  ): Promise<T> {
    const enqueuedAt = Date.now()
    const prev = this.serialQueue
    let release!: () => void
    this.serialQueue = new Promise<void>((resolve) => {
      release = resolve
    })

    let abortedBeforeStart = false
    let waitTimer: ReturnType<typeof setTimeout> | null = null

    const waitTimeoutPromise = new Promise<never>((_resolve, reject) => {
      waitTimer = setTimeout(() => {
        abortedBeforeStart = true
        onAbortBeforeStart?.()
        this.logger?.warn('ocr', {
          code: 'E_OCR_FAILED',
          message: '本地 OCR 队列等待超时',
        })
        reject(
          new GlossaeError('E_OCR_FAILED', '本地文字识别超时，请重试或重新框选', {
            retryable: true,
          }),
        )
      }, totalTimeoutMs)
    })

    const runPromise = prev.then(() => {
      if (waitTimer) {
        clearTimeout(waitTimer)
        waitTimer = null
      }
      if (abortedBeforeStart) {
        // 等待期间已超时返回给调用方，直接释放锁避免无效推理与悬空 Promise
        release()
        return undefined as unknown as T
      }
      const elapsed = Date.now() - enqueuedAt
      const remainingMs = Math.max(1000, totalTimeoutMs - elapsed)
      let handles: { resultPromise: Promise<T>; donePromise: Promise<unknown> }
      try {
        handles = task(remainingMs)
      } catch (err) {
        release()
        return Promise.reject(err)
      }
      void handles.donePromise.then(
        () => release(),
        () => release(),
      )
      return handles.resultPromise
    })

    // 防止 waitTimeoutPromise 胜出后 runPromise 晚到 reject 引发 UnhandledPromiseRejection
    void runPromise.catch(() => undefined)

    return Promise.race([runPromise, waitTimeoutPromise]).finally(() => {
      if (waitTimer) {
        clearTimeout(waitTimer)
        waitTimer = null
      }
    })
  }

  async recognize(imageDataUrl: string, _languages: readonly string[]): Promise<string> {
    void _languages
    // 使用可变容器持有大图 dataUrl，队列等待超时或解码完成后立即释放引用，防止上游阻塞时闭包堆积多 MB 截图内存
    const imageRef: { value: string | null } = { value: imageDataUrl }
    return this.enqueueSerialWithSettle(
      (remainingTimeoutMs) => {
        const payload = imageRef.value
        imageRef.value = null
        if (!payload) {
          const err = new GlossaeError('E_OCR_FAILED', '截图识别已超时取消', {
            retryable: true,
          })
          return { resultPromise: Promise.reject(err), donePromise: Promise.resolve() }
        }
        // 延迟至实际获得串行锁后再解码与转换 RGBA，防止排队任务堆积巨型像素缓冲
        const rawImg = nativeImage.createFromDataURL(payload)
        if (rawImg.isEmpty()) {
          const err = new GlossaeError('E_OCR_FAILED', '截图图像为空，无法执行文字识别', {
            retryable: true,
          })
          return { resultPromise: Promise.reject(err), donePromise: Promise.resolve() }
        }

        const rawSize = rawImg.getSize()
        if (rawSize.width <= 0 || rawSize.height <= 0) {
          const err = new GlossaeError('E_OCR_FAILED', '截图尺寸无效，无法执行文字识别', {
            retryable: true,
          })
          return { resultPromise: Promise.reject(err), donePromise: Promise.resolve() }
        }

        // 对 4K/5K 超高分整屏图按最长边安全下采样至 1920px，防止 Det 模型与 BGRA/RGBA 缓冲触发原生内存尖峰
        const longestEdge = Math.max(rawSize.width, rawSize.height)
        const img =
          longestEdge > MAX_OCR_LONG_EDGE_PX
            ? rawImg.resize({
                width: Math.max(
                  1,
                  Math.round((rawSize.width * MAX_OCR_LONG_EDGE_PX) / longestEdge),
                ),
                height: Math.max(
                  1,
                  Math.round((rawSize.height * MAX_OCR_LONG_EDGE_PX) / longestEdge),
                ),
                quality: 'good',
              })
            : rawImg
        const size = img.getSize()
        if (img.isEmpty() || size.width <= 0 || size.height <= 0) {
          const err = new GlossaeError('E_OCR_FAILED', '截图下采样后图像无效，无法执行文字识别', {
            retryable: true,
          })
          return { resultPromise: Promise.reject(err), donePromise: Promise.resolve() }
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

        let timer: ReturnType<typeof setTimeout> | null = null
        let timedOut = false
        const detectPromise = (async () => {
          const ocr = await this.getOcrInstance()
          return ocr.detect({
            data: rgba,
            width: size.width,
            height: size.height,
          })
        })()

        // 为底层推理挂接静默捕获与状态自愈，防止超时后底层 reject 引发 UnhandledPromiseRejection 或永久缓存坏实例
        const settledDetectPromise = detectPromise.then(
          (res) => {
            if (timedOut) {
              this.ocrPromise = null
            }
            return res
          },
          (err) => {
            this.ocrPromise = null
            throw err
          },
        )
        void settledDetectPromise.catch(() => undefined)

        const resultPromise = (async () => {
          try {
            const rawResult = await Promise.race([
              settledDetectPromise,
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                  timedOut = true
                  reject(new Error('本地 OCR 推理超时'))
                }, remainingTimeoutMs)
              }),
            ])

            const lines = Array.isArray(rawResult) ? rawResult : (rawResult?.texts ?? [])
            const sorted = [...lines].sort((a, b) => {
              const ay = a.box?.[0]?.[1] ?? 0
              const by = b.box?.[0]?.[1] ?? 0
              if (Math.abs(ay - by) > 10) return ay - by
              const ax = a.box?.[0]?.[0] ?? 0
              const bx = b.box?.[0]?.[0] ?? 0
              return ax - bx
            })

            return sorted
              .map((item) => (item.text ?? '').trim())
              .filter((line) => line.length > 0)
              .join('\n')
              .trim()
          } catch (err) {
            this.logger?.warn('ocr', {
              code: 'E_OCR_FAILED',
              message: err instanceof Error ? err.message : '本地 OCR 识别异常',
            })
            throw new GlossaeError('E_OCR_FAILED', '本地文字识别失败，请重试或重新框选', {
              retryable: true,
            })
          } finally {
            if (timer) clearTimeout(timer)
          }
        })()

        return { resultPromise, donePromise: settledDetectPromise }
      },
      OCR_DETECT_TIMEOUT_MS,
      () => {
        imageRef.value = null
      },
    )
  }
}
