import http from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelProfile } from '@core/routing/index'
import { AnthropicMessagesProvider } from '@main/providers/anthropic'
import { buildClientRoutingHeaders, fetchWithRetryAndTimeout } from '@main/providers/http'
import { OpenAiCompatibleProvider } from '@main/providers/openai'
import { parseSseStream } from '@main/providers/sse'

/**
 * OpenAI 兼容与 Anthropic Messages 协议 SSE 固定样本契约测试（使用本地 HTTP 服务器，无外部联网）。
 */

const servers: http.Server[] = []

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      handler(req, res, body)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server')
  }
  return `http://127.0.0.1:${address.port}`
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }
})

describe('OpenAI 兼容协议契约测试', () => {
  it('正确解析跨 chunk 半行缓冲、注释行、reasoning_content 与 content 流', async () => {
    const baseUrl = await startLocalServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // 刻意拆分跨 chunk 的半行与 SSE 注释行
      res.write(': keep-alive\n\n')
      res.write('data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"con')
      res.write('tent":"{\\"coreMeaning\\":\\"释义\\"}"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })

    const profile: ModelProfile = {
      id: 'openai-1',
      name: 'Local OpenAI',
      protocol: 'openai',
      baseUrl: `${baseUrl}/v1`,
      model: 'gpt-4o-mini',
      apiKeyRef: 'ref-1',
      contextWindow: 8192,
      maxOutputTokens: 2048,
      vision: false,
      temperature: 0.7,
      jsonMode: true,
    }

    const provider = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-local-test',
    })

    const testRes = await provider.test(profile)
    expect(testRes.ok).toBe(true)
    expect(testRes.models).toEqual(['gpt-4o-mini'])

    const deltas: Array<{ type: string; text?: string }> = []
    for await (const delta of provider.stream(
      {
        profile,
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 256,
        temperature: 0.5,
        jsonMode: true,
      },
      new AbortController().signal,
    )) {
      deltas.push(delta)
    }

    expect(deltas).toEqual([
      { type: 'reasoning', text: '思考中' },
      { type: 'text', text: '{"coreMeaning":"释义"}' },
      { type: 'done' },
    ])
  })

  it('服务端 400 拒绝 response_format 时自动关闭 jsonMode 重试一次；429 遵守 Retry-After 重试', async () => {
    let callCount = 0
    const receivedBodies: Array<Record<string, unknown>> = []

    const baseUrl = await startLocalServer((_req, res, body) => {
      callCount += 1
      receivedBodies.push(JSON.parse(body) as Record<string, unknown>)

      if (callCount === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'response_format json_object unsupported' } }))
        return
      }
      if (callCount === 2) {
        res.writeHead(429, { 'Retry-After': '0' })
        res.end('rate limited')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })

    const profile: ModelProfile = {
      id: 'openai-2',
      name: 'Retry OpenAI',
      protocol: 'openai',
      baseUrl: `${baseUrl}/v1`,
      model: 'custom-model',
      apiKeyRef: 'ref-2',
      contextWindow: 8192,
      maxOutputTokens: 2048,
      vision: false,
      temperature: 0.7,
      jsonMode: true,
    }

    const provider = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-local',
      httpOptions: { baseBackoffMs: 5 },
    })

    let text = ''
    for await (const delta of provider.stream(
      {
        profile,
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 256,
        temperature: 0.5,
        jsonMode: true,
      },
      new AbortController().signal,
    )) {
      if (delta.type === 'text') text += delta.text
    }

    expect(text).toBe('ok')
    expect(callCount).toBe(3)
    expect(receivedBodies[0]?.response_format).toEqual({ type: 'json_object' })
    expect(receivedBodies[1]?.response_format).toBeUndefined()
  })
})

describe('Anthropic Messages 协议契约测试', () => {
  it('按 /v1/messages 传递 system 与 max_tokens，解析 thinking_delta 与 text_delta', async () => {
    let capturedBody: Record<string, unknown> | null = null
    let capturedKey = ''

    const baseUrl = await startLocalServer((req, res, body) => {
      capturedKey = String(req.headers['x-api-key'] ?? '')
      capturedBody = JSON.parse(body) as Record<string, unknown>
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"分析上下文"}}\n\n',
      )
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"coreMeaning\\":\\"含义\\"}"}}\n\n',
      )
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      res.end()
    })

    const profile: ModelProfile = {
      id: 'anth-1',
      name: 'Local Claude',
      protocol: 'anthropic',
      baseUrl,
      model: 'claude-3-7-sonnet',
      apiKeyRef: 'ref-a',
      contextWindow: 16384,
      maxOutputTokens: 2048,
      vision: true,
      temperature: 0.5,
      jsonMode: true,
    }

    const provider = new AnthropicMessagesProvider({
      getApiKey: () => 'sk-ant-local',
    })

    const deltas: Array<{ type: string; text?: string }> = []
    for await (const delta of provider.stream(
      {
        profile,
        system: 'system-prompt',
        messages: [{ role: 'user', content: 'explain muse' }],
        maxOutputTokens: 1024,
        temperature: 0.5,
        jsonMode: true,
      },
      new AbortController().signal,
    )) {
      deltas.push(delta)
    }

    expect(capturedKey).toBe('sk-ant-local')
    expect(capturedBody).not.toBeNull()
    expect(capturedBody!['system']).toBe('system-prompt')
    expect(capturedBody!['max_tokens']).toBe(1024)
    expect(capturedBody!['response_format']).toBeUndefined()
    expect(deltas).toEqual([
      { type: 'reasoning', text: '分析上下文' },
      { type: 'text', text: '{"coreMeaning":"含义"}' },
      { type: 'done' },
    ])
  })

  it('HTTP 400 错误透出脱敏后的服务端错误说明（如模型 ID 不存在）', async () => {
    const baseUrl = await startLocalServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'Invalid model: DeepSeek  V4.1 Flash 1017' }))
    })

    const profile: ModelProfile = {
      id: 'oa-bad-model',
      name: 'Mistral',
      protocol: 'openai',
      baseUrl,
      model: 'DeepSeek  V4.1 Flash 1017',
      apiKeyRef: 'ref-bad',
      contextWindow: 16384,
      maxOutputTokens: 2048,
      vision: false,
      temperature: 0.7,
      jsonMode: true,
    }

    const provider = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test-local',
    })

    await expect(async () => {
      for await (const _delta of provider.stream(
        {
          profile,
          system: 'Return JSON',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 512,
          temperature: 0.7,
          jsonMode: true,
        },
        new AbortController().signal,
      )) {
        void _delta
      }
    }).rejects.toThrow(/Invalid model: DeepSeek V4\.1 Flash 1017/)
  })

  it('关闭流式输出（stream: false）时通过普通 JSON 响应完整返回回答', async () => {
    let receivedStreamFlag: unknown = null
    const baseUrl = await startLocalServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { stream?: unknown }
      receivedStreamFlag = parsed.stream
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning_content: '一次性思考',
                content: '{"coreMeaning":"非流式结果"}',
              },
            },
          ],
        }),
      )
    })

    const profile: ModelProfile = {
      id: 'oa-non-stream',
      name: 'Non-Stream OpenAI',
      protocol: 'openai',
      baseUrl,
      model: 'gpt-4o-mini',
      apiKeyRef: 'ref-ns',
      contextWindow: 16384,
      maxOutputTokens: 1024,
      vision: false,
      temperature: 0.7,
      jsonMode: true,
    }

    const provider = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test-ns',
    })

    const deltas: Array<{ type: string; text?: string }> = []
    for await (const delta of provider.stream(
      {
        profile,
        system: 'Return JSON',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 512,
        temperature: 0.7,
        jsonMode: true,
        stream: false,
      },
      new AbortController().signal,
    )) {
      deltas.push(delta)
    }

    expect(receivedStreamFlag).toBe(false)
    expect(deltas).toEqual([
      { type: 'reasoning', text: '一次性思考' },
      { type: 'text', text: '{"coreMeaning":"非流式结果"}' },
      { type: 'done' },
    ])
  })

  it('仅向 opencode.ai 域名附带稳定会话头 x-opencode-session，并始终发送 Glossae 客户端标识', () => {
    const ocHeaders = buildClientRoutingHeaders('https://opencode.ai/zen/v1', 'conv-123')
    expect(ocHeaders['User-Agent']).toMatch(/^Glossae\//)
    expect(ocHeaders['x-opencode-session']).toBe('conv-123')

    const subOcHeaders = buildClientRoutingHeaders('https://api.opencode.ai/v1', 'conv-456')
    expect(subOcHeaders['x-opencode-session']).toBe('conv-456')

    const otherHeaders = buildClientRoutingHeaders('https://api.openai.com/v1', 'conv-789')
    expect(otherHeaders['User-Agent']).toMatch(/^Glossae\//)
    expect(otherHeaders['x-opencode-session']).toBeUndefined()
  })

  it('关闭深度思考（deepThinking: false）发送 thinking.disabled，且遇 400 拒绝时自动降级重试成功', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    const baseUrl = await startLocalServer((_req, res, body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>
      receivedBodies.push(parsed)
      if ('thinking' in parsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: thinking' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"coreMeaning":"快速直出"}' } }],
        }),
      )
    })

    const profile: ModelProfile = {
      id: 'oa-thinking-fallback',
      name: 'Strict OpenAI',
      protocol: 'openai',
      baseUrl,
      model: 'deepseek-chat',
      apiKeyRef: 'ref-tf',
      contextWindow: 16384,
      maxOutputTokens: 1024,
      vision: false,
      temperature: 0.7,
      jsonMode: true,
    }

    const provider = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test-tf',
    })

    const deltas: Array<{ type: string; text?: string }> = []
    for await (const delta of provider.stream(
      {
        profile,
        system: 'Return JSON',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 512,
        temperature: 0.7,
        jsonMode: true,
        stream: false,
        deepThinking: false,
      },
      new AbortController().signal,
    )) {
      deltas.push(delta)
    }

    expect(receivedBodies).toHaveLength(2)
    expect(receivedBodies[0]?.thinking).toEqual({ type: 'disabled' })
    expect(receivedBodies[1]?.thinking).toBeUndefined()
    expect(deltas).toEqual([{ type: 'text', text: '{"coreMeaning":"快速直出"}' }, { type: 'done' }])
  })

  it('非 DeepSeek 端点不发送 thinking；DeepSeek 遇 HTTP 422 优先移除 thinking 保留 jsonMode 并缓存记忆', async () => {
    const receivedBodies: Array<Record<string, unknown>> = []
    const baseUrl = await startLocalServer((_req, res, body) => {
      const parsed = JSON.parse(body) as Record<string, unknown>
      receivedBodies.push(parsed)
      if ('thinking' in parsed) {
        // 模拟 Pydantic 422 回显完整请求 JSON（同时含 response_format 与 thinking）
        res.writeHead(422, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            detail: [
              {
                type: 'extra_forbidden',
                loc: ['body', 'thinking'],
                msg: 'Extra inputs are not permitted',
                input: parsed,
              },
            ],
          }),
        )
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"coreMeaning":"ok"}' } }],
        }),
      )
    })

    const provider = new OpenAiCompatibleProvider({ getApiKey: () => 'sk-test-422' })

    // 1. 非 DeepSeek 模型在 deepThinking: false 下直接发送标准请求体，不附带 thinking
    const genericProfile: ModelProfile = {
      id: 'oa-generic',
      name: 'Generic OpenAI',
      protocol: 'openai',
      baseUrl,
      model: 'gpt-4o-mini',
      apiKeyRef: 'ref-gen',
      contextWindow: 16384,
      maxOutputTokens: 1024,
      vision: false,
      temperature: 0.7,
      jsonMode: true,
    }
    for await (const _delta of provider.stream(
      {
        profile: genericProfile,
        system: 'Return JSON',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 256,
        temperature: 0.7,
        jsonMode: true,
        stream: false,
        deepThinking: false,
      },
      new AbortController().signal,
    )) {
      void _delta
    }
    expect(receivedBodies).toHaveLength(1)
    expect(receivedBodies[0]?.thinking).toBeUndefined()
    expect(receivedBodies[0]?.response_format).toEqual({ type: 'json_object' })

    // 2. DeepSeek 代理遇到 422 extra_forbidden 时优先移除 thinking 并保留 response_format，且第二次调用直接跳过 thinking
    const dsProfile: ModelProfile = {
      ...genericProfile,
      id: 'oa-ds-422',
      model: 'deepseek-chat',
    }
    for await (const _delta of provider.stream(
      {
        profile: dsProfile,
        system: 'Return JSON',
        messages: [{ role: 'user', content: 'hi 1' }],
        maxOutputTokens: 256,
        temperature: 0.7,
        jsonMode: true,
        stream: false,
        deepThinking: true,
      },
      new AbortController().signal,
    )) {
      void _delta
    }
    expect(receivedBodies).toHaveLength(3)
    expect(receivedBodies[1]?.thinking).toEqual({ type: 'enabled' })
    expect(receivedBodies[2]?.thinking).toBeUndefined()
    expect(receivedBodies[2]?.response_format).toEqual({ type: 'json_object' })

    // 再次调用同一目标，能力缓存命中后仅发 1 次请求（不再吃 422）
    for await (const _delta of provider.stream(
      {
        profile: dsProfile,
        system: 'Return JSON',
        messages: [{ role: 'user', content: 'hi 2' }],
        maxOutputTokens: 256,
        temperature: 0.7,
        jsonMode: true,
        stream: false,
        deepThinking: false,
      },
      new AbortController().signal,
    )) {
      void _delta
    }
    expect(receivedBodies).toHaveLength(4)
    expect(receivedBodies[3]?.thinking).toBeUndefined()
  })

  it('SSE 解析兼容纯 \\r、EOF 尾事件保留与取消时丢弃残缺尾缓冲；HTTP 拦截重定向并尊重 429 总预算', async () => {
    const encoder = new TextEncoder()
    const crStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"a":1}\r\rdata: [DONE]\r\r'))
        controller.close()
      },
    })
    const crEvents: string[] = []
    for await (const evt of parseSseStream(crStream)) {
      crEvents.push(evt.data)
    }
    expect(crEvents).toEqual(['{"a":1}', '[DONE]'])

    const eofStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: error\rdata: {"message":"rate_limit"}'))
        controller.close()
      },
    })
    const eofEvents: Array<{ event?: string; data: string }> = []
    for await (const evt of parseSseStream(eofStream)) {
      eofEvents.push(evt)
    }
    expect(eofEvents).toEqual([{ event: 'error', data: '{"message":"rate_limit"}' }])

    const abortCtrl = new AbortController()
    let pullStep = 0
    const partialStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullStep += 1
        if (pullStep === 1) {
          controller.enqueue(encoder.encode('data: {"partial":true'))
          return
        }
        abortCtrl.abort()
        controller.close()
      },
    })
    const abortedEvents: string[] = []
    for await (const evt of parseSseStream(partialStream, { signal: abortCtrl.signal })) {
      abortedEvents.push(evt.data)
    }
    expect(pullStep).toBeGreaterThanOrEqual(2)
    expect(abortedEvents).toEqual([])

    let redirectCalls = 0
    const redirectFetch = vi.fn(async () => {
      redirectCalls += 1
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
      err.cause = new Error('unexpected redirect')
      throw err
    }) as unknown as typeof fetch
    await expect(
      fetchWithRetryAndTimeout({
        url: 'https://api.example.com/v1/chat/completions',
        init: { method: 'POST' },
        options: { fetchImpl: redirectFetch, maxNetworkRetries: 3, totalTimeoutMs: 5000 },
      }),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_BAD_REQUEST' } })
    expect(redirectCalls).toBe(1)

    let rateLimitCalls = 0
    const rateLimitFetch = vi.fn(async () => {
      rateLimitCalls += 1
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '10' },
      })
    }) as unknown as typeof fetch
    const rlRes = await fetchWithRetryAndTimeout({
      url: 'https://api.example.com/v1/chat/completions',
      init: { method: 'POST' },
      options: { fetchImpl: rateLimitFetch, maxNetworkRetries: 2, totalTimeoutMs: 120 },
    })
    rlRes.clearTotalTimeout()
    expect(rlRes.response.status).toBe(429)
    expect(rateLimitCalls).toBe(1)
  })

  it('OpenAI/Anthropic 空正文或仅思考内容（流式与非流式）抛出可重试错误，422 拒绝 response_format 自动降级', async () => {
    const encoder = new TextEncoder()
    const makeSse = (chunks: string[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
          controller.close()
        },
      })
    const oaProfile: ModelProfile = {
      id: 'p-oa',
      name: 'OpenAI',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKeyRef: 'ref-oa',
      contextWindow: 16000,
      maxOutputTokens: 1024,
      vision: false,
      temperature: 0.2,
      jsonMode: true,
    }
    const anthProfile: ModelProfile = {
      ...oaProfile,
      id: 'p-anth',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
    }

    const drain = async (iter: AsyncIterable<unknown>) => {
      for await (const _d of iter) void _d
    }

    // 1. OpenAI 非流式空 choices & 纯 reasoning 均抛可重试错
    const oaEmpty = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ choices: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      },
    })
    await expect(
      drain(
        oaEmpty.stream(
          {
            profile: oaProfile,
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            maxOutputTokens: 128,
            temperature: 0.2,
            jsonMode: true,
            stream: false,
          },
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })

    const oaStreamReasoningOnly = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(
            makeSse([
              'data: {"choices":[{"delta":{"reasoning_content":"思考过程"},"finish_reason":null}]}\n\n',
              'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
              'data: [DONE]\n\n',
            ]),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )) as typeof fetch,
      },
    })
    await expect(
      drain(
        oaStreamReasoningOnly.stream(
          {
            profile: oaProfile,
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            maxOutputTokens: 128,
            temperature: 0.2,
            jsonMode: true,
            stream: true,
          },
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })

    const oaNonStreamReasoningOnly = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: { role: 'assistant', reasoning_content: '只思考不给正文', content: '' },
                  finish_reason: 'length',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )) as typeof fetch,
      },
    })
    await expect(
      drain(
        oaNonStreamReasoningOnly.stream(
          {
            profile: oaProfile,
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            maxOutputTokens: 128,
            temperature: 0.2,
            jsonMode: true,
            stream: false,
          },
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })

    // 2. OpenAI 422 拒绝 response_format 自动降级重试
    let calls422 = 0
    const oa422 = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test',
      httpOptions: {
        fetchImpl: (async (_url, init) => {
          calls422 += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          if (calls422 === 1) {
            expect(body.response_format).toBeDefined()
            return new Response(
              JSON.stringify({ error: { message: 'response_format json_object not supported' } }),
              { status: 422, headers: { 'Content-Type': 'application/json' } },
            )
          }
          expect(body.response_format).toBeUndefined()
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"coreMeaning":"ok"}' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }) as typeof fetch,
      },
    })
    let out422 = ''
    for await (const d of oa422.stream(
      {
        profile: oaProfile,
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 128,
        temperature: 0.2,
        jsonMode: true,
        stream: false,
      },
      new AbortController().signal,
    )) {
      if (d.type === 'text') out422 += d.text
    }
    expect(calls422).toBe(2)
    expect(out422).toContain('ok')

    // 3. Anthropic 非流式空 content / 纯 thinking 与流式纯 thinking 均抛可重试错
    const anthEmpty = new AnthropicMessagesProvider({
      getApiKey: () => 'sk-ant',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              content: [{ type: 'thinking', thinking: 'only thinking' }],
              stop_reason: 'max_tokens',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )) as typeof fetch,
      },
    })
    await expect(
      drain(
        anthEmpty.stream(
          {
            profile: anthProfile,
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            maxOutputTokens: 128,
            temperature: 0.2,
            jsonMode: false,
            stream: false,
          },
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })

    const anthStreamThinkingOnly = new AnthropicMessagesProvider({
      getApiKey: () => 'sk-ant',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(
            makeSse([
              'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"thinking..."}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":50}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )) as typeof fetch,
      },
    })
    await expect(
      drain(
        anthStreamThinkingOnly.stream(
          {
            profile: anthProfile,
            system: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
            maxOutputTokens: 128,
            temperature: 0.2,
            jsonMode: false,
            stream: true,
          },
          new AbortController().signal,
        ),
      ),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })
  })
})
