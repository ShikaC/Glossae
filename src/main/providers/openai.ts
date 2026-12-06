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
 * OpenAI 兼容协议适配器：
 * - POST {baseUrl}/chat/completions，stream: true
 * - 可选 response_format: { type: "json_object" }；若服务端以 400 拒绝 response_format，自动关闭 jsonMode 重试一次
 * - 支持思考型模型 delta.reasoning_content / delta.reasoning
 * 严格遵循 PROJECT-SPEC.md 8.8。
 */

export interface OpenAiProviderConfig {
  getApiKey: (profileId: string) => string | null
  httpOptions?: ProviderHttpOptions
}

interface OpenAiUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

interface OpenAiChatChunk {
  error?: {
    message?: string
    type?: string
    code?: string | number
  }
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
    }
    finish_reason?: string | null
  }>
  usage?: OpenAiUsage | null
}

function buildOpenAiMessages(request: ProviderRequest): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: 'system', content: request.system }]

  request.messages.forEach((msg, idx) => {
    const isFirstUserWithImage = idx === 0 && msg.role === 'user' && Boolean(request.imageDataUrl)
    if (isFirstUserWithImage && request.imageDataUrl) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: msg.content },
          { type: 'image_url', image_url: { url: request.imageDataUrl } },
        ],
      })
    } else {
      out.push({ role: msg.role, content: msg.content })
    }
  })

  return out
}

function isResponseFormatRejected(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false
  const lower = bodyText.toLowerCase()
  return (
    lower.includes('response_format') ||
    lower.includes('json_object') ||
    lower.includes('json mode') ||
    lower.includes('json_schema')
  )
}

function isStreamOptionsRejected(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false
  const lower = bodyText.toLowerCase()
  return lower.includes('stream_options') || lower.includes('include_usage')
}

function isThinkingParamRejected(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 422) return false
  const lower = bodyText.toLowerCase()
  if (lower.includes('thinking') || lower.includes('reasoning_effort')) {
    return true
  }
  // 避免将明确指向其他字段的报错误判为 thinking 不支持而拉黑 DeepSeek 端点
  if (
    lower.includes('web_search_options') ||
    lower.includes('response_format') ||
    lower.includes('stream_options') ||
    lower.includes('include_usage')
  ) {
    return false
  }
  return (
    lower.includes('unknown field') ||
    lower.includes('unknown parameter') ||
    lower.includes('additional properties') ||
    lower.includes('unrecognized') ||
    lower.includes('extra_forbidden') ||
    lower.includes('extra inputs are not permitted')
  )
}

function isDeepSeekTarget(baseUrl: string, model: string): boolean {
  const lowerUrl = baseUrl.toLowerCase()
  const lowerModel = model.toLowerCase()
  return lowerUrl.includes('deepseek.com') || lowerModel.includes('deepseek')
}

function buildThinkingTargetKey(baseUrl: string, model: string): string {
  return `${stripTrailingSlashes(baseUrl).toLowerCase()}::${model.trim().toLowerCase()}`
}

function extractOpenAiUsageDelta(usage?: OpenAiUsage | null): ProviderDelta | null {
  if (!usage) return null
  const promptTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
  const completionTokens = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
  const totalTokens =
    typeof usage.total_tokens === 'number' ? usage.total_tokens : promptTokens + completionTokens
  if (promptTokens <= 0 && completionTokens <= 0 && totalTokens <= 0) {
    return null
  }
  return {
    type: 'usage',
    promptTokens,
    completionTokens,
    totalTokens,
  }
}

export class OpenAiCompatibleProvider implements ProviderPort {
  private readonly getApiKey: (profileId: string) => string | null
  private readonly httpOptions?: ProviderHttpOptions
  /** 记忆已拒绝 thinking 参数的端点+模型组合，避免后续每次请求重复吃 400/422 往返 */
  private readonly thinkingUnsupportedTargets = new Set<string>()

  constructor(config: OpenAiProviderConfig) {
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
    const url = `${stripTrailingSlashes(request.profile.baseUrl)}/chat/completions`
    const firstTokenTimeoutMs =
      this.httpOptions?.firstTokenTimeoutMs ?? DEFAULT_HTTP_OPTIONS.firstTokenTimeoutMs

    const useStream = request.stream ?? true
    let useJsonMode = request.jsonMode
    let retriedWithoutJsonMode = false
    let useStreamOptions = useStream
    let retriedWithoutStreamOptions = false
    const thinkingTargetKey = buildThinkingTargetKey(request.profile.baseUrl, request.profile.model)
    const supportsThinking =
      isDeepSeekTarget(request.profile.baseUrl, request.profile.model) &&
      !this.thinkingUnsupportedTargets.has(thinkingTargetKey)
    let thinkingMode: 'enabled' | 'disabled' | null =
      supportsThinking && request.deepThinking === false
        ? 'disabled'
        : supportsThinking && request.deepThinking === true
          ? 'enabled'
          : null
    let retriedWithoutThinking = false

    while (true) {
      const body: Record<string, unknown> = {
        model: request.profile.model,
        stream: useStream,
        temperature: request.temperature,
        max_tokens: request.maxOutputTokens,
        messages: buildOpenAiMessages(request),
      }
      if (useStreamOptions) {
        body.stream_options = { include_usage: true }
      }
      if (useJsonMode) {
        body.response_format = { type: 'json_object' }
      }
      if (thinkingMode !== null) {
        body.thinking = { type: thinkingMode }
      }
      if (request.enableNativeWebSearch) {
        body.web_search_options = { search_context_size: 'medium' }
      }

      const { response, clearTotalTimeout, controller, isTimedOut } =
        await fetchWithRetryAndTimeout({
          url,
          init: {
            method: 'POST',
            headers: {
              ...buildClientRoutingHeaders(request.profile.baseUrl, request.sessionId),
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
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

        // 优先检测非标准 thinking 字段拒绝（含 400 / 422），避免错误体回显整段请求 JSON 时误关 jsonMode 或 stream_options
        if (
          thinkingMode !== null &&
          !retriedWithoutThinking &&
          isThinkingParamRejected(response.status, errText)
        ) {
          if (this.thinkingUnsupportedTargets.size >= 64) {
            const oldest = this.thinkingUnsupportedTargets.values().next().value
            if (oldest) this.thinkingUnsupportedTargets.delete(oldest)
          }
          this.thinkingUnsupportedTargets.add(thinkingTargetKey)
          thinkingMode = null
          retriedWithoutThinking = true
          continue
        }

        // 8.8 规则：服务端以 400 拒绝 response_format 时，关闭 jsonMode 自动重试一次（不计入网络重试）
        if (
          useJsonMode &&
          !retriedWithoutJsonMode &&
          isResponseFormatRejected(response.status, errText)
        ) {
          useJsonMode = false
          retriedWithoutJsonMode = true
          continue
        }

        // 部分第三方 OpenAI 兼容网关不支持 stream_options，收到 400 时自动关闭重试一次
        if (
          useStreamOptions &&
          !retriedWithoutStreamOptions &&
          isStreamOptionsRejected(response.status, errText)
        ) {
          useStreamOptions = false
          retriedWithoutStreamOptions = true
          continue
        }

        throw mapHttpStatusToGlossaeError(response.status, errText)
      }

      if (!useStream) {
        try {
          const json = await readBoundedResponseJson<{
            error?: { message?: string; type?: string; code?: string | number } | string
            choices?: Array<{
              message?: {
                content?: string | null
                reasoning_content?: string | null
                reasoning?: string | null
              }
              finish_reason?: string | null
            }>
            usage?: OpenAiUsage | null
          }>(response, MAX_PROVIDER_JSON_BYTES)
          if (json.error) {
            throw mapOpenAiBodyError(json.error)
          }
          const firstChoice = json.choices?.[0]
          const msg = firstChoice?.message
          const reasoning = msg?.reasoning_content ?? msg?.reasoning
          let emittedAny = false
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            emittedAny = true
            yield { type: 'reasoning', text: reasoning }
          }
          if (typeof msg?.content === 'string' && msg.content.length > 0) {
            emittedAny = true
            yield { type: 'text', text: msg.content }
          }
          if (!emittedAny) {
            throw new GlossaeError('E_PROVIDER_TIMEOUT', '模型非流式响应内容为空，请重试', {
              retryable: true,
            })
          }
          const usageDelta = extractOpenAiUsageDelta(json.usage)
          if (usageDelta) {
            yield usageDelta
          }
          yield { type: 'done' }
          return
        } catch (err) {
          if (isTimedOut()) {
            throw new GlossaeError('E_PROVIDER_TIMEOUT', '模型非流式响应超时', {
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
                err instanceof Error ? `解析模型响应失败: ${err.message}` : '解析模型响应失败',
              )
        } finally {
          clearTotalTimeout()
        }
      }

      if (!response.body) {
        clearTotalTimeout()
        throw new GlossaeError('E_PROVIDER_BAD_REQUEST', '模型服务未返回流式响应体')
      }

      let emittedText = false
      let sawDoneMarker = false
      let lastFinishReason: string | null = null
      try {
        for await (const sse of parseSseStream(response.body, {
          signal: controller.signal,
          firstChunkTimeoutMs: firstTokenTimeoutMs,
          isMeaningfulEvent: (evt) => {
            if (evt.event === 'error' || evt.data === '[DONE]') return true
            try {
              const parsed = JSON.parse(evt.data) as OpenAiChatChunk
              if (parsed.error) return true
              const d = parsed.choices?.[0]?.delta
              return Boolean(
                (typeof d?.content === 'string' && d.content.length > 0) ||
                (typeof d?.reasoning_content === 'string' && d.reasoning_content.length > 0) ||
                (typeof d?.reasoning === 'string' && d.reasoning.length > 0),
              )
            } catch {
              return false
            }
          },
        })) {
          if (signal.aborted) {
            return
          }
          if (sse.data === '[DONE]') {
            sawDoneMarker = true
            yield { type: 'done' }
            return
          }
          let chunk: OpenAiChatChunk & { message?: string; type?: string; code?: string | number }
          try {
            chunk = JSON.parse(sse.data) as OpenAiChatChunk & {
              message?: string
              type?: string
              code?: string | number
            }
          } catch {
            if (sse.event === 'error') {
              throw mapOpenAiBodyError(sse.data)
            }
            continue
          }
          if (chunk.error) {
            throw mapOpenAiBodyError(chunk.error)
          }
          if (sse.event === 'error') {
            throw mapOpenAiBodyError({
              message: chunk.message ?? sse.data,
              type: chunk.type,
              code: chunk.code,
            })
          }
          const usageDelta = extractOpenAiUsageDelta(chunk.usage)
          if (usageDelta) {
            yield usageDelta
          }
          const choice = chunk.choices?.[0]
          if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
            lastFinishReason = choice.finish_reason
          }
          const delta = choice?.delta
          if (!delta) continue

          const reasoning = delta.reasoning_content ?? delta.reasoning
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            yield { type: 'reasoning', text: reasoning }
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            emittedText = true
            yield { type: 'text', text: delta.content }
          }
        }

        if (signal.aborted) {
          return
        }
        if (isTimedOut()) {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', '模型流式生成总耗时超时', {
            retryable: true,
          })
        }
        if (!sawDoneMarker && !lastFinishReason) {
          throw new GlossaeError(
            'E_PROVIDER_TIMEOUT',
            emittedText
              ? '模型流式连接中途断开，输出不完整'
              : '模型流式连接提前断开，未收到有效内容',
            { retryable: true },
          )
        }
        yield { type: 'done' }
        return
      } catch (err) {
        if (err instanceof FirstTokenTimeoutError) {
          controller.abort()
          throw new GlossaeError('E_PROVIDER_TIMEOUT', '等待模型首 token 超时', {
            retryable: true,
          })
        }
        if (isTimedOut()) {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', '模型流式生成总耗时超时', {
            retryable: true,
          })
        }
        throw err
      } finally {
        clearTotalTimeout()
      }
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
    const url = `${stripTrailingSlashes(profile.baseUrl)}/models`
    const { response, clearTotalTimeout, isTimedOut } = await fetchWithRetryAndTimeout({
      url,
      init: {
        method: 'GET',
        headers: {
          ...buildClientRoutingHeaders(profile.baseUrl),
          Authorization: `Bearer ${apiKey}`,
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
      const json = await readBoundedResponseJson<
        { data?: unknown[]; models?: unknown[] } | unknown[]
      >(response, MAX_PROVIDER_JSON_BYTES)
      const rawList: unknown[] = Array.isArray(json)
        ? json
        : Array.isArray(json.data)
          ? json.data
          : Array.isArray(json.models)
            ? json.models
            : []
      const seen = new Set<string>()
      const ids: string[] = []
      for (const item of rawList) {
        if (typeof item === 'string') {
          const trimmed = item.trim()
          if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed)
            ids.push(trimmed)
          }
          continue
        }
        if (!item || typeof item !== 'object') continue
        const obj = item as { id?: unknown; name?: unknown }
        const candidate =
          typeof obj.id === 'string'
            ? obj.id.trim()
            : typeof obj.name === 'string'
              ? obj.name.trim()
              : ''
        if (candidate && !seen.has(candidate)) {
          seen.add(candidate)
          ids.push(candidate)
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

function mapOpenAiBodyError(
  rawErr: { message?: string; type?: string; code?: string | number } | string,
): GlossaeError {
  if (typeof rawErr === 'string') {
    const msg = sanitizeLogMessage(rawErr.trim() || '模型响应返回错误').slice(0, 180)
    return new GlossaeError('E_PROVIDER_BAD_REQUEST', msg, { retryable: false })
  }
  const msg = sanitizeLogMessage(rawErr.message?.trim() || '模型响应返回错误').slice(0, 180)
  const codeStr = String(rawErr.code ?? '').toLowerCase()
  const typeStr = String(rawErr.type ?? '').toLowerCase()
  if (typeStr === 'rate_limit_error' || codeStr === '429' || codeStr === 'rate_limit_exceeded') {
    return new GlossaeError('E_PROVIDER_RATE_LIMIT', msg, { retryable: true })
  }
  if (codeStr === 'context_length_exceeded' || typeStr === 'context_length_exceeded') {
    return new GlossaeError('E_CONTEXT_TOO_LARGE', msg, { retryable: false })
  }
  if (codeStr === '401' || codeStr === '403' || typeStr === 'authentication_error') {
    return new GlossaeError('E_PROVIDER_AUTH', msg, { retryable: false })
  }
  return new GlossaeError('E_PROVIDER_BAD_REQUEST', msg, { retryable: false })
}
