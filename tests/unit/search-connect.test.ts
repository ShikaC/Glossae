import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { waitForConnectResponse } from '@main/windows/connect-tunnel'

function withServer(
  respond: (socket: net.Socket) => void,
  run: (port: number) => Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.once('data', () => respond(socket))
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', async () => {
      const addr = server.address()
      if (!addr || typeof addr !== 'object') {
        server.close()
        reject(new Error('no port'))
        return
      }
      try {
        await run(addr.port)
        server.close()
        resolve()
      } catch (err) {
        server.close()
        reject(err)
      }
    })
  })
}

function decide(
  port: number,
  request: string,
): Promise<{ ok: boolean; statusCode: number | null; remainder: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('error', reject)
    waitForConnectResponse(
      socket,
      Buffer.alloc(0),
      (ok, statusCode, remainder) => {
        resolve({ ok, statusCode, remainder: remainder.toString('utf8') })
        socket.destroy()
      },
      () => socket.write(request),
    )
  })
}

describe('搜索代理 CONNECT 握手', () => {
  it('上游返回 200 时才建立隧道，并保留响应头之后的 TLS 字节', async () => {
    await withServer(
      (socket) => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\nTLS-BYTES')
      },
      async (port) => {
        const result = await decide(port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
        expect(result).toEqual({ ok: true, statusCode: 200, remainder: 'TLS-BYTES' })
      },
    )
  })

  it('上游返回 407 时判定失败，不把代理响应透传给客户端', async () => {
    await withServer(
      (socket) => {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      },
      async (port) => {
        const result = await decide(port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
        expect(result.ok).toBe(false)
        expect(result.statusCode).toBe(407)
      },
    )
  })

  it('上游直接断开时判定失败，不会挂起等待', async () => {
    await withServer(
      (socket) => {
        socket.destroy()
      },
      async (port) => {
        const result = await decide(port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
        expect(result.ok).toBe(false)
        expect(result.statusCode).toBeNull()
      },
    )
  })
})
