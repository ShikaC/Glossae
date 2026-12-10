import type { Socket } from 'node:net'

const MAX_CONNECT_RESPONSE_BYTES = 16 * 1024

/**
 * 等待上游代理的 CONNECT 响应头，仅在 2xx 时判定成功。
 * 非 2xx（如 407/403/502）必须由调用方回写错误，不能把代理响应当作 TLS 字节透传。
 *
 * writeRequest 会在监听器注册后调用，避免响应早于订阅到达而丢失。
 */
export function waitForConnectResponse(
  socket: Socket,
  head: Buffer,
  onDecision: (ok: boolean, statusCode: number | null, remainder: Buffer) => void,
  writeRequest: () => void = () => undefined,
): void {
  let buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0)
  let settled = false

  const finish = (ok: boolean, statusCode: number | null, remainder: Buffer) => {
    if (settled) return
    settled = true
    socket.removeListener('data', onData)
    socket.removeListener('error', onError)
    socket.removeListener('close', onClose)
    onDecision(ok, statusCode, remainder)
  }

  const parse = (): boolean => {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd === -1) {
      if (buffer.length > MAX_CONNECT_RESPONSE_BYTES) {
        finish(false, null, Buffer.alloc(0))
        return true
      }
      return false
    }
    const header = buffer.subarray(0, headerEnd).toString('latin1')
    const statusLine = header.split('\r\n', 1)[0] ?? ''
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(statusLine)
    const statusCode = match ? Number.parseInt(match[1]!, 10) : null
    const remainder = buffer.subarray(headerEnd + 4)
    const ok = statusCode !== null && statusCode >= 200 && statusCode < 300
    finish(ok, statusCode, ok ? Buffer.from(remainder) : Buffer.alloc(0))
    return true
  }

  function onData(chunk: Buffer) {
    buffer = Buffer.concat([buffer, chunk])
    parse()
  }
  function onError() {
    finish(false, null, Buffer.alloc(0))
  }
  function onClose() {
    finish(false, null, Buffer.alloc(0))
  }

  if (parse()) return
  socket.on('data', onData)
  socket.once('error', onError)
  socket.once('close', onClose)
  writeRequest()
}
