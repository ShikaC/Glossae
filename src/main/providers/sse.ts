/**
 * 标准 SSE (Server-Sent Events) 流式解析器。
 * - 维护跨 chunk 半行缓冲，避免多字节 UTF-8 或跨包换行被截断
 * - 忽略以冒号开头的 SSE 注释行（注释心跳不提前解除首 token 超时）
 * - 按空行提交事件，合并多行 data 字段，并限制单事件与缓冲最大体积防止 OOM
 */

import { GlossaeError } from '@contracts/errors'

const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024

export interface SseEvent {
  event?: string
  data: string
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  options?: {
    signal?: AbortSignal
    firstChunkTimeoutMs?: number
    onFirstChunk?: () => void
    /** 可选判断函数：返回 true 时才解除首 token 超时（用于忽略 ping/message_start/空 role 帧） */
    isMeaningfulEvent?: (event: SseEvent) => boolean
  },
): AsyncIterable<SseEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []
  let dataChars = 0
  let receivedFirstEvent = false
  const firstDeadline =
    options?.firstChunkTimeoutMs && options.firstChunkTimeoutMs > 0
      ? Date.now() + options.firstChunkTimeoutMs
      : null

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined
      dataChars = 0
      return null
    }
    const payload: SseEvent = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    }
    currentEvent = undefined
    dataLines = []
    dataChars = 0
    return payload
  }

  try {
    while (true) {
      if (options?.signal?.aborted) {
        break
      }

      let remainingFirstMs: number | undefined
      if (!receivedFirstEvent && firstDeadline !== null) {
        remainingFirstMs = firstDeadline - Date.now()
        if (remainingFirstMs <= 0) {
          throw new FirstTokenTimeoutError()
        }
      }

      const readPromise = reader.read()
      const { value, done } = await waitWithOptionalTimeout(
        readPromise,
        remainingFirstMs,
        options?.signal,
      )

      if (done) {
        break
      }

      buffer += decoder.decode(value, { stream: true })
      // 兼容 WHATWG SSE §9.2.6：先归一化 \r\n -> \n，并将非末尾的孤立 \r 转为 \n（保留末尾单个 \r 待跨包确认）
      if (buffer.includes('\r')) {
        const endsWithCr = buffer.endsWith('\r')
        const bodyPart = endsWithCr ? buffer.slice(0, -1) : buffer
        buffer = `${bodyPart.replace(/\r\n/g, '\n').replace(/\r/g, '\n')}${endsWithCr ? '\r' : ''}`
      }
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'SSE 响应单行缓冲超出安全上限', {
          retryable: false,
        })
      }

      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)

        if (line === '') {
          const evt = flushEvent()
          if (evt) {
            if (
              !receivedFirstEvent &&
              (!options?.isMeaningfulEvent || options.isMeaningfulEvent(evt))
            ) {
              receivedFirstEvent = true
              options?.onFirstChunk?.()
            }
            yield evt
          }
        } else if (line.startsWith(':')) {
          // 忽略 SSE 注释行（心跳不视为有效首事件）
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          const val = line.slice(5)
          const normalizedVal = val.startsWith(' ') ? val.slice(1) : val
          dataChars += normalizedVal.length
          if (dataChars > MAX_SSE_BUFFER_BYTES) {
            throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'SSE 单事件数据体积超出安全上限', {
              retryable: false,
            })
          }
          dataLines.push(normalizedVal)
        }

        newlineIdx = buffer.indexOf('\n')
      }
    }

    // 中止退出时立即返回，禁止刷出未收全的残缺尾事件
    if (options?.signal?.aborted) {
      return
    }

    // 处理解码器剩余尾部字节与未以空行结束的最后一行（同步解析 event: 与 data: 并受体积上限约束）
    const tail = (buffer + decoder.decode()).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    if (tail.trim()) {
      for (const rawLine of tail.split('\n')) {
        if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice(6).trim()
        } else if (rawLine.startsWith('data:')) {
          const val = rawLine.slice(5)
          const normalizedVal = val.startsWith(' ') ? val.slice(1) : val
          dataChars += normalizedVal.length
          if (dataChars > MAX_SSE_BUFFER_BYTES) {
            throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'SSE 单事件数据体积超出安全上限', {
              retryable: false,
            })
          }
          dataLines.push(normalizedVal)
        }
      }
    }
    const lastEvt = flushEvent()
    if (lastEvt) {
      if (
        !receivedFirstEvent &&
        (!options?.isMeaningfulEvent || options.isMeaningfulEvent(lastEvt))
      ) {
        receivedFirstEvent = true
        options?.onFirstChunk?.()
      }
      yield lastEvt
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // 忽略关闭流时的次生异常
    }
    reader.releaseLock()
  }
}

export class FirstTokenTimeoutError extends Error {
  constructor() {
    super('模型首 token 响应超时')
    this.name = 'FirstTokenTimeoutError'
  }
}

async function waitWithOptionalTimeout<T>(
  promise: Promise<T>,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<T> {
  const hasTimeout = Boolean(timeoutMs && timeoutMs > 0)
  if (!hasTimeout && !signal) {
    return promise
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        if (hasTimeout && timeoutMs) {
          timer = setTimeout(() => {
            reject(new FirstTokenTimeoutError())
          }, timeoutMs)
        }

        if (signal) {
          onAbort = () => {
            if (timer) clearTimeout(timer)
            reject(new DOMException('Aborted', 'AbortError'))
          }
          if (signal.aborted) {
            onAbort()
          } else {
            signal.addEventListener('abort', onAbort, { once: true })
          }
        }
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
