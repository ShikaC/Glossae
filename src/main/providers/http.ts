import { GlossaeError, toAppError } from '@contracts/errors'
import { truncateByCodePoints } from '@core/context/index'
import type { ProviderTestResult } from '@core/ports/index'
import {
  PROVIDER_FIRST_TOKEN_TIMEOUT_MS,
  PROVIDER_TIMEOUT_MS,
  type ModelProfile,
} from '@core/routing/index'
import {
  assertSafeServiceBaseUrlAsync,
  fetchWithPinnedIps,
  resolveSafeServiceBaseUrlAsync,
} from '../platform/page-fetch'
import { sanitizeLogMessage } from '../services/logger'

/**
 * Provider HTTP 工具：总超时、首 token 超时、429/网络重试（最多 2 次，支持 Retry-After）与错误码映射。
 * 遵循 PROJECT-SPEC.md 6.4.3 与 8.8。
 */

export interface ProviderHttpOptions {
  totalTimeoutMs?: number
  firstTokenTimeoutMs?: number
  maxNetworkRetries?: number
  baseBackoffMs?: number
  fetchImpl?: typeof fetch
}

export const DEFAULT_HTTP_OPTIONS: Required<Omit<ProviderHttpOptions, 'fetchImpl'>> = {
  totalTimeoutMs: PROVIDER_TIMEOUT_MS,
  firstTokenTimeoutMs: PROVIDER_FIRST_TOKEN_TIMEOUT_MS,
  maxNetworkRetries: 2,
  baseBackoffMs: 400,
}

export function stripTrailingSlashes(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

const GLOSSAE_USER_AGENT = 'Glossae/0.1.0'

/**
 * 构造统一的客户端识别与会话路由请求头：
 * - 诚实标识客户端（User-Agent: Glossae/0.1.0）
 * - 面向 OpenCode（opencode.ai）时，按其控制台文档要求附带当前会话稳定的 x-opencode-session 路由头以支持 prompt cache 亲和路由
 */
export function buildClientRoutingHeaders(
  baseUrl: string,
  sessionId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': GLOSSAE_USER_AGENT,
  }
  const cleanSession = sessionId?.trim()
  if (cleanSession) {
    try {
      const host = new URL(baseUrl.trim()).hostname.toLowerCase()
      if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) {
        headers['x-opencode-session'] = cleanSession
      }
    } catch {
      // 地址解析失败时保持基础请求头
    }
  }
  return headers
}

export function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.round(seconds * 1000))
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now()
    return delta > 0 ? Math.min(30_000, delta) : 0
  }
  return null
}

function isContextTooLargeBody(bodyText: string): boolean {
  const lower = bodyText.toLowerCase()
  return (
    lower.includes('context_length_exceeded') ||
    lower.includes('maximum context length') ||
    lower.includes('prompt is too long') ||
    lower.includes('too many tokens') ||
    lower.includes('input is too long')
  )
}

function extractSafeErrorDetail(bodyText: string): string | null {
  const trimmed = bodyText.trim()
  if (!trimmed) return null

  let candidate: string | null = null
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown; detail?: unknown } | string
      message?: unknown
      detail?: unknown
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      candidate = parsed.error
    } else if (parsed.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.message === 'string' && parsed.error.message.trim()) {
        candidate = parsed.error.message
      } else if (typeof parsed.error.detail === 'string' && parsed.error.detail.trim()) {
        candidate = parsed.error.detail
      }
    } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
      candidate = parsed.message
    } else if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
      candidate = parsed.detail
    }
  } catch {
    if (!trimmed.startsWith('<')) {
      candidate = trimmed
    }
  }

  if (!candidate) return null
  const normalized = sanitizeLogMessage(candidate.replace(/\s+/g, ' ').trim())
  if (!normalized) return null
  return truncateByCodePoints(normalized, 180)
}

export function mapHttpStatusToGlossaeError(status: number, bodyText: string): GlossaeError {
  const detail = extractSafeErrorDetail(bodyText)
  if (status === 401 || status === 403) {
    return new GlossaeError('E_PROVIDER_AUTH', '模型服务鉴权失败，请检查 API 密钥与权限', {
      details: { status },
    })
  }
  if (status === 429) {
    return new GlossaeError('E_PROVIDER_RATE_LIMIT', '模型服务触发速率限制，请稍后重试', {
      details: { status },
    })
  }
  if (isContextTooLargeBody(bodyText)) {
    return new GlossaeError('E_CONTEXT_TOO_LARGE', '输入内容超出模型上下文上限', {
      details: { status },
    })
  }
  if (status === 408) {
    return new GlossaeError('E_PROVIDER_TIMEOUT', '模型服务请求超时，请稍后重试', {
      retryable: true,
      details: { status },
    })
  }
  if (status >= 400 && status < 500) {
    const message = detail
      ? `模型服务拒绝请求（HTTP ${status}）：${detail}`
      : `模型服务拒绝请求（HTTP ${status}）`
    return new GlossaeError('E_PROVIDER_BAD_REQUEST', message, {
      details: { status },
    })
  }
  const message = detail
    ? `模型服务暂不可用（HTTP ${status}）：${detail}`
    : `模型服务暂不可用（HTTP ${status}）`
  return new GlossaeError('E_PROVIDER_TIMEOUT', message, {
    retryable: true,
    details: { status },
  })
}

export function createAbortError(): Error {
  return new DOMException('Aborted', 'AbortError')
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message === 'Aborted')
}

/**
 * 组合超时与外部 AbortSignal 的统一控制器。
 */
export function createTimeoutAbortController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  controller: AbortController
  isTimedOut: () => boolean
  cleanup: () => void
} {
  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = () => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort()
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  return {
    controller,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    },
  }
}

/**
 * 解析 Base64 data URL（用于多模态图片传递与会话截图落盘）。
 */
export function parseBase64DataUrl(dataUrl: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;]+);base64,([\s\S]+)$/i.exec(dataUrl.trim())
  if (!match || !match[1] || !match[2]) return null
  const normalizedData = match[2].replace(/\s+/g, '')
  if (!normalizedData) return null
  return { mediaType: match[1].trim().toLowerCase(), data: normalizedData }
}

/**
 * 共享 Provider 辅助函数：API Key 校验、Base URL 安全检查、模型连接测试与错误体映射。
 */
export function requireProfileApiKey(
  getApiKey: (profileId: string) => string | null,
  profile: ModelProfile,
): string {
  const key = getApiKey(profile.id)
  if (!key) {
    throw new GlossaeError('E_PROVIDER_AUTH', '当前模型档案尚未配置 API 密钥')
  }
  return key
}

export async function assertSafeProviderUrl(
  baseUrl: string,
  httpOptions?: ProviderHttpOptions,
): Promise<void> {
  const isCustomFetch = Boolean(
    httpOptions?.fetchImpl && httpOptions.fetchImpl !== globalThis.fetch,
  )
  await assertSafeServiceBaseUrlAsync(baseUrl, 'E_MODEL_PROFILE_INVALID', {
    skipDnsLookup: isCustomFetch,
  })
}

export async function runProviderConnectionTest(
  listModels: (profile: ModelProfile) => Promise<string[]>,
  profile: ModelProfile,
): Promise<ProviderTestResult> {
  const startedAt = Date.now()
  try {
    const models = await listModels(profile)
    return { ok: true, latencyMs: Date.now() - startedAt, models }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: toAppError(err, 'E_PROVIDER_TIMEOUT', '连接测试失败'),
    }
  }
}

export function mapProviderBodyError(
  rawErr: { message?: string; type?: string; code?: string | number } | string,
  defaultMessage = '模型响应返回错误',
): GlossaeError {
  if (typeof rawErr === 'string') {
    const msg = sanitizeLogMessage(rawErr.trim() || defaultMessage).slice(0, 180)
    return new GlossaeError('E_PROVIDER_BAD_REQUEST', msg, { retryable: false })
  }
  const msg = sanitizeLogMessage(rawErr.message?.trim() || defaultMessage).slice(0, 180)
  const codeStr = String(rawErr.code ?? '').toLowerCase()
  const typeStr = String(rawErr.type ?? '').toLowerCase()
  if (
    typeStr === 'rate_limit_error' ||
    typeStr === 'overloaded_error' ||
    codeStr === '429' ||
    codeStr === 'rate_limit_exceeded'
  ) {
    return new GlossaeError('E_PROVIDER_RATE_LIMIT', msg, { retryable: true })
  }
  if (
    codeStr === 'context_length_exceeded' ||
    typeStr === 'context_length_exceeded' ||
    isContextTooLargeBody(msg)
  ) {
    return new GlossaeError('E_CONTEXT_TOO_LARGE', msg, { retryable: false })
  }
  if (
    codeStr === '401' ||
    codeStr === '403' ||
    typeStr === 'authentication_error' ||
    typeStr === 'permission_error'
  ) {
    return new GlossaeError('E_PROVIDER_AUTH', msg, { retryable: false })
  }
  return new GlossaeError('E_PROVIDER_BAD_REQUEST', msg, { retryable: false })
}

/**
 * 带超时与指数退避重试的 HTTP 请求封装：
 * - 仅对网络异常与 HTTP 429 重试，最多 2 次
 * - 429 优先遵守 Retry-After 头
 * - 4xx（429 除外）直接返回响应供调用方处理（例如 OpenAI response_format 400 降级或图片 400/415 降级）
 */
export const MAX_PROVIDER_ERROR_BYTES = 64 * 1024
export const MAX_PROVIDER_JSON_BYTES = 4 * 1024 * 1024

/**
 * 限长读取响应体文本（支持可选 AbortSignal），避免异常或恶意上游返回超大载荷触发主进程 OOM。
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => undefined)
    throw createAbortError()
  }
  if (!response.body) {
    const text = await response.text()
    return text.length > maxBytes ? text.slice(0, maxBytes) : text
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let totalBytes = 0
  const chunks: string[] = []
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      if (signal?.aborted) throw createAbortError()
      const { value, done } = await reader.read()
      if (signal?.aborted) throw createAbortError()
      if (done) break
      if (!value) continue
      const remaining = maxBytes - totalBytes
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined)
        break
      }
      if (value.byteLength > remaining) {
        chunks.push(decoder.decode(value.subarray(0, remaining), { stream: false }))
        totalBytes += remaining
        await reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(decoder.decode(value, { stream: true }))
      totalBytes += value.byteLength
    }
    chunks.push(decoder.decode())
    return chunks.join('')
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export async function readBoundedResponseJson<T>(
  response: Response,
  maxBytes: number = MAX_PROVIDER_JSON_BYTES,
): Promise<T> {
  const text = await readBoundedResponseText(response, maxBytes)
  return JSON.parse(text) as T
}

function hasEnvProxyConfigured(): boolean {
  return Boolean(
    process.env.HTTP_PROXY?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.ALL_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.all_proxy?.trim(),
  )
}

function normalizeHeadersRecord(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value
    })
    return out
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k] = v
    }
    return out
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) {
      out[k] = String(v)
    }
  }
  return out
}

export async function fetchWithRetryAndTimeout(params: {
  url: string
  init: RequestInit
  signal?: AbortSignal
  options?: ProviderHttpOptions
}): Promise<{
  response: Response
  clearTotalTimeout: () => void
  controller: AbortController
  isTimedOut: () => boolean
}> {
  const fetchFn = params.options?.fetchImpl ?? globalThis.fetch
  const isRealNetworkFetch =
    !params.options?.fetchImpl &&
    fetchFn === globalThis.fetch &&
    !('mock' in (fetchFn as unknown as Record<string, unknown>))
  const totalTimeoutMs = params.options?.totalTimeoutMs ?? DEFAULT_HTTP_OPTIONS.totalTimeoutMs
  const maxRetries = params.options?.maxNetworkRetries ?? DEFAULT_HTTP_OPTIONS.maxNetworkRetries
  const baseBackoffMs = params.options?.baseBackoffMs ?? DEFAULT_HTTP_OPTIONS.baseBackoffMs
  const overallDeadline = Date.now() + totalTimeoutMs

  let attempt = 0
  while (true) {
    const remainingBudgetMs = overallDeadline - Date.now()
    if (remainingBudgetMs <= 0) {
      throw new GlossaeError('E_PROVIDER_TIMEOUT', '模型请求超时', {
        details: { reason: 'totalTimeout', totalTimeoutMs },
      })
    }
    const {
      controller,
      isTimedOut,
      cleanup: clearTotalTimeout,
    } = createTimeoutAbortController(remainingBudgetMs, params.signal)

    try {
      let response: Response
      if (isRealNetworkFetch) {
        // 每次出站（含网络错误/429 重试）均重新执行 DNS 云元数据复检；直连无代理时原子钉扎已校验 IP 防 DNS Rebinding
        const resolved = await resolveSafeServiceBaseUrlAsync(params.url, 'E_MODEL_PROFILE_INVALID')
        const body =
          typeof params.init.body === 'string' || params.init.body instanceof Uint8Array
            ? params.init.body
            : undefined
        if (
          resolved.pinnedIps.length > 0 &&
          !hasEnvProxyConfigured() &&
          (params.init.body === undefined || params.init.body === null || body !== undefined)
        ) {
          response = await fetchWithPinnedIps(
            resolved.url,
            resolved.pinnedIps,
            normalizeHeadersRecord(params.init.headers),
            controller.signal,
            {
              method: params.init.method ?? 'GET',
              ...(body !== undefined ? { body } : {}),
              rejectRedirects: true,
            },
          )
        } else {
          response = await fetchFn(params.url, {
            ...params.init,
            // 禁止带认证头的模型 API 自动跟随重定向，防止跨源泄露 x-api-key 等自定义密钥头
            redirect: 'error',
            signal: controller.signal,
          })
        }
      } else {
        response = await fetchFn(params.url, {
          ...params.init,
          // 禁止带认证头的模型 API 自动跟随重定向，防止跨源泄露 x-api-key 等自定义密钥头
          redirect: 'error',
          signal: controller.signal,
        })
      }

      if (response.status === 429 && attempt < maxRetries) {
        const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
        const desiredWaitMs = retryAfter ?? baseBackoffMs * Math.pow(2, attempt)
        const remainingForRetry = overallDeadline - Date.now()
        // 剩余预算不足以完成退避等待与下一轮请求时直接返回 429，避免突破总超时预算并在睡满后报超时
        if (remainingForRetry <= 0 || desiredWaitMs >= remainingForRetry) {
          return { response, clearTotalTimeout, controller, isTimedOut }
        }
        const waitMs = Math.min(desiredWaitMs, remainingForRetry)
        await response.body?.cancel().catch(() => undefined)
        clearTotalTimeout()
        await sleepWithAbort(waitMs, params.signal)
        attempt += 1
        continue
      }

      return { response, clearTotalTimeout, controller, isTimedOut }
    } catch (fetchErr) {
      clearTotalTimeout()
      if (isTimedOut()) {
        throw new GlossaeError('E_PROVIDER_TIMEOUT', '模型请求超时', {
          details: { reason: 'totalTimeout', totalTimeoutMs },
        })
      }
      if (params.signal?.aborted) {
        throw createAbortError()
      }
      // 命中 redirect: 'error' 属于策略阻断重定向（Node/Undici 将原因放在 fetchErr.cause 中），
      // 立即失败避免向目标重复发送带认证头请求
      if (isRedirectFetchError(fetchErr)) {
        throw new GlossaeError(
          'E_PROVIDER_BAD_REQUEST',
          '模型服务地址返回重定向，出于密钥安全限制已中止请求',
          { retryable: false },
        )
      }
      if (attempt < maxRetries) {
        const waitMs = Math.min(
          baseBackoffMs * Math.pow(2, attempt),
          Math.max(0, overallDeadline - Date.now()),
        )
        if (waitMs > 0) {
          await sleepWithAbort(waitMs, params.signal)
        }
        attempt += 1
        continue
      }
      const errCause = sanitizeLogMessage(
        fetchErr instanceof Error ? `${fetchErr.name}: ${fetchErr.message}` : 'unknown',
      ).slice(0, 120)
      throw new GlossaeError('E_PROVIDER_TIMEOUT', '连接模型服务失败，请检查网络或服务地址', {
        details: { reason: 'networkError', cause: errCause },
      })
    }
  }
}

function isRedirectFetchError(err: unknown): boolean {
  let cursor: unknown = err
  for (let depth = 0; depth < 4 && cursor !== null && cursor !== undefined; depth += 1) {
    if (cursor instanceof Error) {
      if (/redirect/i.test(cursor.message)) return true
      const withMeta = cursor as Error & { code?: unknown; cause?: unknown }
      if (typeof withMeta.code === 'string' && /redirect/i.test(withMeta.code)) return true
      cursor = withMeta.cause
    } else if (typeof cursor === 'object') {
      const rec = cursor as { message?: unknown; code?: unknown; cause?: unknown }
      if (typeof rec.message === 'string' && /redirect/i.test(rec.message)) return true
      if (typeof rec.code === 'string' && /redirect/i.test(rec.code)) return true
      cursor = rec.cause
    } else {
      return /redirect/i.test(String(cursor))
    }
  }
  return false
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
