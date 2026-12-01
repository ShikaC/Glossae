/**
 * 标准 SSE (Server-Sent Events) 流式解析器。
 * - 维护跨 chunk 半行缓冲，避免多字节 UTF-8 或跨包换行被截断
 * - 忽略以冒号开头的 SSE 注释行
 * - 按空行提交事件，合并多行 data 字段
 */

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
  },
): AsyncIterable<SseEvent> {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []
  let receivedFirstChunk = false

  const flushEvent = (): SseEvent | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined
      return null
    }
    const payload: SseEvent = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    }
    currentEvent = undefined
    dataLines = []
    return payload
  }

  try {
    while (true) {
      if (options?.signal?.aborted) {
        break
      }

      const readPromise = reader.read()
      const { value, done } = await waitWithOptionalTimeout(
        readPromise,
        !receivedFirstChunk ? options?.firstChunkTimeoutMs : undefined,
        options?.signal,
      )

      if (done) {
        break
      }

      if (!receivedFirstChunk) {
        receivedFirstChunk = true
        options?.onFirstChunk?.()
      }

      buffer += decoder.decode(value, { stream: true })

      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const rawLine = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine

        if (line === '') {
          const evt = flushEvent()
          if (evt) yield evt
        } else if (line.startsWith(':')) {
          // 忽略 SSE 注释行
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          const val = line.slice(5)
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
        }

        newlineIdx = buffer.indexOf('\n')
      }
    }

    // 处理解码器剩余尾部字节与未以空行结束的最后一行
    const tail = buffer + decoder.decode()
    if (tail.trim()) {
      const line = tail.endsWith('\r') ? tail.slice(0, -1) : tail
      if (line.startsWith('data:')) {
        const val = line.slice(5)
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val)
      }
    }
    const lastEvt = flushEvent()
    if (lastEvt) yield lastEvt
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
  if (!timeoutMs || timeoutMs <= 0) {
    return promise
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new FirstTokenTimeoutError())
        }, timeoutMs)

        if (signal) {
          const onAbort = () => {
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
  }
}
