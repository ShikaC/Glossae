import { GlossaeError } from '@contracts/errors'
import type {
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  ProviderTestResult,
} from '@core/ports/index'
import type { ModelProfile } from '@core/routing/index'
import {
  assertSafeProviderUrl,
  buildClientRoutingHeaders,
  DEFAULT_HTTP_OPTIONS,
  fetchWithRetryAndTimeout,
  mapHttpStatusToGlossaeError,
  mapProviderBodyError,
  MAX_PROVIDER_ERROR_BYTES,
  MAX_PROVIDER_JSON_BYTES,
  parseBase64DataUrl,
  readBoundedResponseJson,
  readBoundedResponseText,
  requireProfileApiKey,
  runProviderConnectionTest,
  stripTrailingSlashes,
  type ProviderHttpOptions,
} from './http'
import { FirstTokenTimeoutError, parseSseStream } from './sse'

/**
 * Anthropic Messages 协议适配器：
 * - POST {baseUrl}/v1/messages，stream: true
 * - system 单独传递，max_tokens 必填，忽略 jsonMode 字段
 * - 支持 thinking_delta -> reasoning 与 text_delta -> text
 * 严格遵循 PROJECT-SPEC.md 8.8。
 */

const ANTHROPIC_VERSION = '2023-06-01'

export interface AnthropicProviderConfig {
  getApiKey: (profileId: string) => string | null
  httpOptions?: ProviderHttpOptions
}

interface AnthropicUsagePayload {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
}

interface AnthropicDeltaEvent {
  type?: string
  error?: {
    type?: string
    message?: string
  }
  message?: {
    usage?: AnthropicUsagePayload
  }
  usage?: AnthropicUsagePayload
  delta?: {
    type?: string
    text?: string
    thinking?: string
    stop_reason?: string | null
  }
}

function sumAnthropicInputTokens(u?: AnthropicUsagePayload): number {
  if (!u) return 0
  return (
    (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
    (typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0) +
    (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0)
  )
}

function normalizeAnthropicBaseUrl(baseUrl: string): string {
  const cleaned = stripTrailingSlashes(baseUrl)
  return cleaned.replace(/\/v1$/i, '')
}

function buildAnthropicMessages(request: ProviderRequest): Array<Record<string, unknown>> {
  return request.messages.map((msg, idx) => {
    const isFirstUserWithImage = idx === 0 && msg.role === 'user' && Boolean(request.imageDataUrl)
    if (isFirstUserWithImage && request.imageDataUrl) {
      const parsed = parseBase64DataUrl(request.imageDataUrl)
      if (parsed) {
        return {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: parsed.mediaType,
                data: parsed.data,
              },
            },
            { type: 'text', text: msg.content },
          ],
        }
      }
    }
    return { role: msg.role, content: msg.content }
  })
}

export class AnthropicMessagesProvider implements ProviderPort {
  private readonly getApiKey: (profileId: string) => string | null
  private readonly httpOptions?: ProviderHttpOptions

  constructor(config: AnthropicProviderConfig) {
    this.getApiKey = config.getApiKey
    this.httpOptions = config.httpOptions
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderDelta> {
    const apiKey = requireProfileApiKey(this.getApiKey, request.profile)
    await assertSafeProviderUrl(request.profile.baseUrl, this.httpOptions)
    const url = `${normalizeAnthropicBaseUrl(request.profile.baseUrl)}/v1/messages`
    const firstTokenTimeoutMs =
      this.httpOptions?.firstTokenTimeoutMs ?? DEFAULT_HTTP_OPTIONS.firstTokenTimeoutMs

    const useStream = request.stream ?? true
    const body: Record<string, unknown> = {
      model: request.profile.model,
      stream: useStream,
      system: request.system,
      max_tokens: request.maxOutputTokens,
      // Anthropic Messages API 要求 temperature 在 [0, 1]，钳位避免 profile 允许 (1, 2] 时触发 400
      temperature: Math.min(1, Math.max(0, request.temperature)),
      messages: buildAnthropicMessages(request),
    }
    if (request.enableNativeWebSearch) {
      body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]
    }

    const { response, clearTotalTimeout, controller, isTimedOut } = await fetchWithRetryAndTimeout({
      url,
      init: {
        method: 'POST',
        headers: {
          ...buildClientRoutingHeaders(request.profile.baseUrl, request.sessionId),
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(body),
      },
      signal,
      options: this.httpOptions,
    })

    if (!response.ok) {
      const errText = await readBoundedResponseText(response, MAX_PROVIDER_ERROR_BYTES).catch(
        () => '',
      )
      clearTotalTimeout()
      if (signal.aborted) {
        return
      }
      if (isTimedOut()) {
        throw new GlossaeError('E_PROVIDER_TIMEOUT', 'Anthropic 错误响应读取总耗时超时', {
          retryable: true,
        })
      }
      throw mapHttpStatusToGlossaeError(response.status, errText)
    }

    if (!useStream) {
      try {
        const json = await readBoundedResponseJson<{
          error?: { type?: string; message?: string }
          content?: Array<{ type?: string; text?: string; thinking?: string }>
          usage?: {
            input_tokens?: number
            output_tokens?: number
            cache_creation_input_tokens?: number
            cache_read_input_tokens?: number
          }
        }>(response, MAX_PROVIDER_JSON_BYTES)
        if (json.error) {
          throw mapProviderBodyError(json.error, 'Anthropic 响应返回错误')
        }
        let emittedText = false
        for (const block of json.content ?? []) {
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            yield { type: 'reasoning', text: block.thinking }
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
            emittedText = true
            yield { type: 'text', text: block.text }
          }
        }
        if (!emittedText) {
          throw new GlossaeError(
            'E_PROVIDER_TIMEOUT',
            'Anthropic 非流式响应正文为空（或仅输出思考过程），请重试',
            { retryable: true },
          )
        }
        const promptTokens = sumAnthropicInputTokens(json.usage)
        const completionTokens =
          typeof json.usage?.output_tokens === 'number' ? json.usage.output_tokens : 0
        if (promptTokens > 0 || completionTokens > 0) {
          yield {
            type: 'usage',
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          }
        }
        yield { type: 'done' }
        return
      } catch (err) {
        if (isTimedOut()) {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', 'Anthropic 非流式响应超时', {
            retryable: true,
          })
        }
        if (signal.aborted) {
          throw err
        }
        throw err instanceof GlossaeError
          ? err
          : new GlossaeError(
              'E_PROVIDER_BAD_REQUEST',
              err instanceof Error ? `解析 Anthropic 响应失败: ${err.message}` : '解析响应失败',
            )
      } finally {
        clearTotalTimeout()
      }
    }

    if (!response.body) {
      clearTotalTimeout()
      throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'Anthropic 服务未返回流式响应体')
    }

    let promptTokens = 0
    let completionTokens = 0
    let emittedText = false
    let sawMessageStop = false
    let stopReason: string | null = null

    try {
      for await (const sse of parseSseStream(response.body, {
        signal: controller.signal,
        firstChunkTimeoutMs: firstTokenTimeoutMs,
        isMeaningfulEvent: (evt) => {
          if (evt.event === 'error') return true
          if (!evt.data || evt.data === '[DONE]') return false
          try {
            const parsed = JSON.parse(evt.data) as AnthropicDeltaEvent & {
              content_block?: { type?: string }
            }
            if (parsed.type === 'error' || parsed.error || parsed.type === 'message_stop')
              return true
            // 原生联网搜索会先下发 server_tool_use / web_search_tool_result 与 input_json_delta，应解除首 token 超时避免 15s 误杀
            if (
              parsed.type === 'content_block_start' &&
              (parsed.content_block?.type === 'server_tool_use' ||
                parsed.content_block?.type === 'web_search_tool_result')
            ) {
              return true
            }
            if (parsed.type === 'content_block_delta' && parsed.delta) {
              return Boolean(
                parsed.delta.type === 'input_json_delta' ||
                (parsed.delta.type === 'text_delta' &&
                  typeof parsed.delta.text === 'string' &&
                  parsed.delta.text.length > 0) ||
                (parsed.delta.type === 'thinking_delta' &&
                  typeof parsed.delta.thinking === 'string' &&
                  parsed.delta.thinking.length > 0),
              )
            }
            return false
          } catch {
            return false
          }
        },
      })) {
        if (signal.aborted) return
        if (!sse.data || sse.data === '[DONE]') continue
        let evt: AnthropicDeltaEvent
        try {
          evt = JSON.parse(sse.data) as AnthropicDeltaEvent
        } catch {
          if (sse.event === 'error') {
            throw mapProviderBodyError({ message: sse.data }, 'Anthropic 响应返回错误')
          }
          continue
        }

        if (sse.event === 'error' || evt.type === 'error' || evt.error) {
          throw mapProviderBodyError(evt.error ?? { message: sse.data }, 'Anthropic 响应返回错误')
        }

        if (evt.type === 'message_start' && evt.message?.usage) {
          const totalIn = sumAnthropicInputTokens(evt.message.usage)
          if (totalIn > 0) {
            promptTokens = Math.max(promptTokens, totalIn)
          }
          if (typeof evt.message.usage.output_tokens === 'number') {
            completionTokens = Math.max(completionTokens, evt.message.usage.output_tokens)
          }
        }

        if (evt.type === 'message_delta') {
          if (typeof evt.delta?.stop_reason === 'string' && evt.delta.stop_reason) {
            stopReason = evt.delta.stop_reason
          }
          if (evt.usage) {
            if (typeof evt.usage.output_tokens === 'number') {
              completionTokens = Math.max(completionTokens, evt.usage.output_tokens)
            }
            const totalIn = sumAnthropicInputTokens(evt.usage)
            if (totalIn > 0) {
              promptTokens = Math.max(promptTokens, totalIn)
            }
          }
        }

        if (evt.type === 'message_stop') {
          sawMessageStop = true
          if (!emittedText) {
            throw new GlossaeError(
              'E_PROVIDER_TIMEOUT',
              stopReason === 'max_tokens'
                ? 'Anthropic 思考或输出已达上限，未返回正文内容，请重试'
                : 'Anthropic 流式响应未返回有效正文内容，请重试',
              { retryable: true },
            )
          }
          if (promptTokens > 0 || completionTokens > 0) {
            yield {
              type: 'usage',
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
            }
          }
          yield { type: 'done' }
          return
        }

        if (evt.type === 'content_block_delta' && evt.delta) {
          if (
            evt.delta.type === 'thinking_delta' &&
            typeof evt.delta.thinking === 'string' &&
            evt.delta.thinking.length > 0
          ) {
            yield { type: 'reasoning', text: evt.delta.thinking }
          } else if (
            evt.delta.type === 'text_delta' &&
            typeof evt.delta.text === 'string' &&
            evt.delta.text.length > 0
          ) {
            emittedText = true
            yield { type: 'text', text: evt.delta.text }
          }
        }
      }

      if (signal.aborted) {
        return
      }
      if (isTimedOut()) {
        throw new GlossaeError('E_PROVIDER_TIMEOUT', 'Anthropic 流式生成总耗时超时', {
          retryable: true,
        })
      }
      if (!sawMessageStop && !stopReason) {
        throw new GlossaeError(
          'E_PROVIDER_TIMEOUT',
          emittedText
            ? 'Anthropic 流式连接中途断开，输出不完整'
            : 'Anthropic 流式连接提前断开，未收到有效内容',
          { retryable: true },
        )
      }
      if (!emittedText) {
        throw new GlossaeError(
          'E_PROVIDER_TIMEOUT',
          stopReason === 'max_tokens'
            ? 'Anthropic 思考或输出已达上限，未返回正文内容，请重试'
            : 'Anthropic 流式响应未返回有效正文内容，请重试',
          { retryable: true },
        )
      }
      if (promptTokens > 0 || completionTokens > 0) {
        yield {
          type: 'usage',
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        }
      }
      yield { type: 'done' }
    } catch (err) {
      if (err instanceof FirstTokenTimeoutError) {
        controller.abort()
        throw new GlossaeError('E_PROVIDER_TIMEOUT', '等待模型首 token 超时', {
          retryable: true,
        })
      }
      if (isTimedOut()) {
        throw new GlossaeError('E_PROVIDER_TIMEOUT', 'Anthropic 流式生成总耗时超时', {
          retryable: true,
        })
      }
      throw err
    } finally {
      clearTotalTimeout()
    }
  }

  async listModels(profile: ModelProfile, apiKeyOverride?: string): Promise<string[]> {
    const apiKey = apiKeyOverride?.trim() || requireProfileApiKey(this.getApiKey, profile)
    await assertSafeProviderUrl(profile.baseUrl, this.httpOptions)
    const url = `${normalizeAnthropicBaseUrl(profile.baseUrl)}/v1/models`
    const { response, clearTotalTimeout, isTimedOut } = await fetchWithRetryAndTimeout({
      url,
      init: {
        method: 'GET',
        headers: {
          ...buildClientRoutingHeaders(profile.baseUrl),
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
      },
      options: this.httpOptions,
    })

    try {
      if (!response.ok) {
        const text = await readBoundedResponseText(response, MAX_PROVIDER_ERROR_BYTES).catch(
          () => '',
        )
        throw mapHttpStatusToGlossaeError(response.status, text)
      }
      const json = await readBoundedResponseJson<{ data?: Array<{ id?: string }> }>(
        response,
        MAX_PROVIDER_JSON_BYTES,
      )
      const seen = new Set<string>()
      const ids: string[] = []
      for (const item of json.data ?? []) {
        const id = typeof item?.id === 'string' ? item.id.trim() : ''
        if (id && !seen.has(id)) {
          seen.add(id)
          ids.push(id)
        }
      }
      return ids.sort((a, b) => a.localeCompare(b))
    } catch (err) {
      if (isTimedOut()) {
        throw new GlossaeError('E_PROVIDER_TIMEOUT', '拉取模型列表超时', { retryable: true })
      }
      throw err
    } finally {
      clearTotalTimeout()
    }
  }

  test(profile: ModelProfile): Promise<ProviderTestResult> {
    return runProviderConnectionTest((p) => this.listModels(p), profile)
  }
}
