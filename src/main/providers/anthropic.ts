import { createAppError, GlossaeError } from '@contracts/errors'
import type {
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  ProviderTestResult,
} from '@core/ports/index'
import type { ModelProfile } from '@core/routing/index'
import {
  buildClientRoutingHeaders,
  DEFAULT_HTTP_OPTIONS,
  fetchWithRetryAndTimeout,
  mapHttpStatusToGlossaeError,
  MAX_PROVIDER_ERROR_BYTES,
  MAX_PROVIDER_JSON_BYTES,
  readBoundedResponseJson,
  readBoundedResponseText,
  stripTrailingSlashes,
  type ProviderHttpOptions,
} from './http'
import { FirstTokenTimeoutError, parseSseStream } from './sse'
import { assertSafeServiceBaseUrlAsync } from '../platform/page-fetch'
import { sanitizeLogMessage } from '../services/logger'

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

interface AnthropicDeltaEvent {
  type?: string
  error?: {
    type?: string
    message?: string
  }
  message?: {
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_creation_input_tokens?: number
      cache_read_input_tokens?: number
    }
  }
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
  delta?: {
    type?: string
    text?: string
    thinking?: string
    stop_reason?: string | null
  }
}

function normalizeAnthropicBaseUrl(baseUrl: string): string {
  const cleaned = stripTrailingSlashes(baseUrl)
  return cleaned.replace(/\/v1$/i, '')
}

function parseDataUrl(dataUrl: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;]+);base64,([\s\S]+)$/i.exec(dataUrl.trim())
  if (!match || !match[1] || !match[2]) return null
  const normalizedData = match[2].replace(/\s+/g, '')
  if (!normalizedData) return null
  return { mediaType: match[1].trim(), data: normalizedData }
}

function buildAnthropicMessages(request: ProviderRequest): Array<Record<string, unknown>> {
  return request.messages.map((msg, idx) => {
    const isFirstUserWithImage = idx === 0 && msg.role === 'user' && Boolean(request.imageDataUrl)
    if (isFirstUserWithImage && request.imageDataUrl) {
      const parsed = parseDataUrl(request.imageDataUrl)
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
    const apiKey = this.requireApiKey(request.profile)
    const isCustomFetch = Boolean(
      this.httpOptions?.fetchImpl && this.httpOptions.fetchImpl !== globalThis.fetch,
    )
    await assertSafeServiceBaseUrlAsync(request.profile.baseUrl, 'E_MODEL_PROFILE_INVALID', {
      skipDnsLookup: isCustomFetch,
    })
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
          throw mapAnthropicBodyError(json.error)
        }
        let emittedAny = false
        for (const block of json.content ?? []) {
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
            emittedAny = true
            yield { type: 'reasoning', text: block.thinking }
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
            emittedAny = true
            yield { type: 'text', text: block.text }
          }
        }
        if (!emittedAny) {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', 'Anthropic 非流式响应内容为空，请重试', {
            retryable: true,
          })
        }
        const promptTokens =
          (typeof json.usage?.input_tokens === 'number' ? json.usage.input_tokens : 0) +
          (typeof json.usage?.cache_creation_input_tokens === 'number'
            ? json.usage.cache_creation_input_tokens
            : 0) +
          (typeof json.usage?.cache_read_input_tokens === 'number'
            ? json.usage.cache_read_input_tokens
            : 0)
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
            throw mapAnthropicBodyError({ message: sse.data })
          }
          continue
        }

        if (sse.event === 'error' || evt.type === 'error' || evt.error) {
          throw mapAnthropicBodyError(evt.error ?? { message: sse.data })
        }

        if (evt.type === 'message_start' && evt.message?.usage) {
          const u = evt.message.usage
          const totalIn =
            (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
            (typeof u.cache_creation_input_tokens === 'number'
              ? u.cache_creation_input_tokens
              : 0) +
            (typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0)
          if (totalIn > 0) {
            promptTokens = Math.max(promptTokens, totalIn)
          }
          if (typeof u.output_tokens === 'number') {
            completionTokens = Math.max(completionTokens, u.output_tokens)
          }
        }

        if (evt.type === 'message_delta') {
          if (typeof evt.delta?.stop_reason === 'string' && evt.delta.stop_reason) {
            stopReason = evt.delta.stop_reason
          }
          if (evt.usage) {
            if (typeof evt.usage.output_tokens === 'number') {
              completionTokens = evt.usage.output_tokens
            }
            const totalIn =
              (typeof evt.usage.input_tokens === 'number' ? evt.usage.input_tokens : 0) +
              (typeof evt.usage.cache_creation_input_tokens === 'number'
                ? evt.usage.cache_creation_input_tokens
                : 0) +
              (typeof evt.usage.cache_read_input_tokens === 'number'
                ? evt.usage.cache_read_input_tokens
                : 0)
            if (totalIn > 0) {
              promptTokens = Math.max(promptTokens, totalIn)
            }
          }
        }

        if (evt.type === 'message_stop') {
          sawMessageStop = true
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
    const apiKey = apiKeyOverride?.trim() || this.requireApiKey(profile)
    const isCustomFetch = Boolean(
      this.httpOptions?.fetchImpl && this.httpOptions.fetchImpl !== globalThis.fetch,
    )
    await assertSafeServiceBaseUrlAsync(profile.baseUrl, 'E_MODEL_PROFILE_INVALID', {
      skipDnsLookup: isCustomFetch,
    })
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

  async test(profile: ModelProfile): Promise<ProviderTestResult> {
    const startedAt = Date.now()
    try {
      const models = await this.listModels(profile)
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        models,
      }
    } catch (err) {
      const appError =
        err instanceof GlossaeError
          ? err.appError
          : createAppError(
              'E_PROVIDER_TIMEOUT',
              err instanceof Error ? err.message : '连接测试失败',
            )
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: appError,
      }
    }
  }

  private requireApiKey(profile: ModelProfile): string {
    const key = this.getApiKey(profile.id)
    if (!key) {
      throw new GlossaeError('E_PROVIDER_AUTH', '当前模型档案尚未配置 API 密钥')
    }
    return key
  }
}

function mapAnthropicBodyError(rawErr: { type?: string; message?: string }): GlossaeError {
  const msg = sanitizeLogMessage(rawErr.message?.trim() || 'Anthropic 响应返回错误').slice(0, 180)
  const lowerType = (rawErr.type ?? '').toLowerCase()
  const lowerMsg = msg.toLowerCase()
  if (lowerType === 'rate_limit_error' || lowerType === 'overloaded_error') {
    return new GlossaeError('E_PROVIDER_RATE_LIMIT', msg, { retryable: true })
  }
  if (lowerType === 'authentication_error' || lowerType === 'permission_error') {
    return new GlossaeError('E_PROVIDER_AUTH', msg, { retryable: false })
  }
  if (
    lowerMsg.includes('prompt is too long') ||
    lowerMsg.includes('context_length_exceeded') ||
    lowerMsg.includes('too many tokens')
  ) {
    return new GlossaeError('E_CONTEXT_TOO_LARGE', msg, { retryable: false })
  }
  return new GlossaeError('E_PROVIDER_BAD_REQUEST', msg, { retryable: false })
}
