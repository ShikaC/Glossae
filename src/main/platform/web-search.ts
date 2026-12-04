import { GlossaeError } from '@contracts/errors'
import type { WebSourceRef } from '@contracts/types'
import type { WebSearchOptions, WebSearchPort } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'
import { decodeHtmlEntities } from './page-fetch'

/**
 * M3 混合联网搜索适配器（内置 4 种跨模型搜索源）：
 * - duckduckgo：免 API Key，抓取 DuckDuckGo HTML 精简页结果
 * - searxng：连接用户自建 SearXNG JSON API
 * - tavily：商业搜索 API（BYOK 密钥经 safeStorage 加密存储）
 * - brave：Brave Search REST API（BYOK 密钥经 safeStorage 加密存储）
 * 单次检索硬超时 8 秒，支持 AbortSignal，失败时抛错交由调用方平滑降级为本地语境回答（PROJECT-SPEC.md 6.4.4）。
 */

const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 8_000
const MAX_SNIPPET_LENGTH = 320
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024

async function readBoundedResponseText(
  response: Response,
  maxBytes = MAX_SEARCH_RESPONSE_BYTES,
): Promise<string> {
  if (!response.body) {
    const raw = await response.text()
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let total = 0
  let out = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          const allowed = value.byteLength - (total - maxBytes)
          if (allowed > 0) {
            out += decoder.decode(value.subarray(0, allowed), { stream: false })
          }
          await reader.cancel().catch(() => undefined)
          break
        }
        out += decoder.decode(value, { stream: true })
      }
    }
    out += decoder.decode()
    return out
  } finally {
    reader.releaseLock()
  }
}

export interface HybridWebSearchAdapterOptions {
  timeoutMs?: number
  fetchImpl?: typeof fetch
  logger?: StructuredLogger
}

export class HybridWebSearchAdapter implements WebSearchPort {
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly logger?: StructuredLogger

  constructor(options: HybridWebSearchAdapterOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WEB_SEARCH_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.logger = options.logger
  }

  async search(rawQuery: string, options: WebSearchOptions): Promise<WebSourceRef[]> {
    const query = rawQuery.trim()
    if (!query) return []

    const limit = Math.max(1, Math.min(8, options.maxResults || 5))
    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    if (options.signal) {
      if (options.signal.aborted) controller.abort()
      else options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      let raw: WebSourceRef[]
      switch (options.provider) {
        case 'duckduckgo':
          raw = await this.searchDuckDuckGo(query, limit, controller.signal)
          break
        case 'searxng':
          raw = await this.searchSearxng(
            query,
            limit,
            options.searxngBaseUrl ?? '',
            controller.signal,
          )
          break
        case 'tavily':
          raw = await this.searchTavily(query, limit, options.apiKey ?? null, controller.signal)
          break
        case 'brave':
          raw = await this.searchBrave(query, limit, options.apiKey ?? null, controller.signal)
          break
      }
      return deduplicateAndSanitizeSources(raw, limit)
    } catch (err) {
      this.logger?.warn('webSearch', {
        message: `provider=${options.provider} failed: ${err instanceof Error ? err.message : String(err)}`,
      })
      if (err instanceof GlossaeError) throw err
      throw new GlossaeError('E_PROVIDER_TIMEOUT', '联网搜索失败或超时', { retryable: true })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  private async searchDuckDuckGo(
    query: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<WebSourceRef[]> {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal,
    })
    if (!response.ok) {
      throw new GlossaeError('E_PROVIDER_TIMEOUT', `DuckDuckGo 检索返回 HTTP ${response.status}`, {
        retryable: true,
      })
    }
    const html = await readBoundedResponseText(response)
    return parseDuckDuckGoHtml(html, limit)
  }

  private async searchSearxng(
    query: string,
    limit: number,
    baseUrl: string,
    signal: AbortSignal,
  ): Promise<WebSourceRef[]> {
    const trimmed = baseUrl.trim().replace(/\/+$/, '')
    if (!trimmed) {
      throw new GlossaeError('E_CONTRACT_INVALID', '请先在设置中填写 SearXNG 实例地址')
    }
    const url = `${trimmed}/search?q=${encodeURIComponent(query)}&format=json`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Glossae/1.0',
      },
      signal,
    })
    if (!response.ok) {
      throw new GlossaeError('E_PROVIDER_TIMEOUT', `SearXNG 检索返回 HTTP ${response.status}`, {
        retryable: true,
      })
    }
    const json = JSON.parse(await readBoundedResponseText(response)) as {
      results?: Array<{ title?: string; url?: string; content?: string }>
    }
    return (json.results ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '').trim(),
      url: String(item.url ?? '').trim(),
      snippet: String(item.content ?? '').trim(),
    }))
  }

  private async searchTavily(
    query: string,
    limit: number,
    apiKey: string | null,
    signal: AbortSignal,
  ): Promise<WebSourceRef[]> {
    if (!apiKey?.trim()) {
      throw new GlossaeError('E_PROVIDER_AUTH', '请先在设置中填写 Tavily API Key')
    }
    const response = await this.fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        api_key: apiKey.trim(),
        query,
        max_results: limit,
        search_depth: 'basic',
        include_answer: false,
      }),
      signal,
    })
    if (response.status === 401 || response.status === 403) {
      throw new GlossaeError('E_PROVIDER_AUTH', 'Tavily API Key 无效或无权限')
    }
    if (!response.ok) {
      throw new GlossaeError('E_PROVIDER_TIMEOUT', `Tavily 检索返回 HTTP ${response.status}`, {
        retryable: true,
      })
    }
    const json = JSON.parse(await readBoundedResponseText(response)) as {
      results?: Array<{ title?: string; url?: string; content?: string }>
    }
    return (json.results ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '').trim(),
      url: String(item.url ?? '').trim(),
      snippet: String(item.content ?? '').trim(),
    }))
  }

  private async searchBrave(
    query: string,
    limit: number,
    apiKey: string | null,
    signal: AbortSignal,
  ): Promise<WebSourceRef[]> {
    if (!apiKey?.trim()) {
      throw new GlossaeError('E_PROVIDER_AUTH', '请先在设置中填写 Brave Search API Key')
    }
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`
    const response = await this.fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': apiKey.trim(),
      },
      signal,
    })
    if (response.status === 401 || response.status === 403) {
      throw new GlossaeError('E_PROVIDER_AUTH', 'Brave Search API Key 无效或无权限')
    }
    if (!response.ok) {
      throw new GlossaeError('E_PROVIDER_TIMEOUT', `Brave Search 返回 HTTP ${response.status}`, {
        retryable: true,
      })
    }
    const json = JSON.parse(await readBoundedResponseText(response)) as {
      web?: {
        results?: Array<{ title?: string; url?: string; description?: string }>
      }
    }
    return (json.web?.results ?? []).slice(0, limit).map((item) => ({
      title: String(item.title ?? '').trim(),
      url: String(item.url ?? '').trim(),
      snippet: String(item.description ?? '').trim(),
    }))
  }
}

export function parseDuckDuckGoHtml(html: string, limit: number): WebSourceRef[] {
  const results: WebSourceRef[] = []
  const linkRe = /<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const snippetRe =
    /<(?:a|div|span)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi

  const links: Array<{ href: string; title: string; index: number }> = []
  for (const m of html.matchAll(linkRe)) {
    const href = decodeHtmlEntities(m[1] ?? '').trim()
    const title = decodeHtmlEntities((m[2] ?? '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
    if (href && title) {
      links.push({ href: unwrapDuckDuckGoUrl(href), title, index: m.index ?? 0 })
    }
  }

  const snippets: Array<{ text: string; index: number }> = []
  for (const m of html.matchAll(snippetRe)) {
    const text = decodeHtmlEntities((m[1] ?? '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
    if (text) {
      snippets.push({ text, index: m.index ?? 0 })
    }
  }

  for (let i = 0; i < links.length; i += 1) {
    const item = links[i]!
    const nextIndex = links[i + 1]?.index ?? Number.MAX_SAFE_INTEGER
    const matchedSnippet = snippets.find((s) => s.index > item.index && s.index < nextIndex)
    results.push({
      title: item.title,
      url: item.href,
      snippet: matchedSnippet?.text ?? '',
    })
  }

  return deduplicateAndSanitizeSources(results, limit)
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  try {
    const normalized = rawHref.startsWith('//') ? `https:${rawHref}` : rawHref
    const parsed = new URL(normalized, 'https://duckduckgo.com')
    const uddg = parsed.searchParams.get('uddg')
    if (uddg) {
      return uddg
    }
    return parsed.toString()
  } catch {
    return rawHref
  }
}

function deduplicateAndSanitizeSources(
  items: readonly WebSourceRef[],
  limit: number,
): WebSourceRef[] {
  const seen = new Set<string>()
  const out: WebSourceRef[] = []

  for (const item of items) {
    if (out.length >= limit) break
    let parsed: URL
    try {
      parsed = new URL(item.url)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    const normalizedUrl = parsed.toString()
    if (seen.has(normalizedUrl)) continue
    seen.add(normalizedUrl)

    const title = item.title.replace(/\s+/g, ' ').trim() || parsed.hostname
    const rawSnippet = item.snippet.replace(/\s+/g, ' ').trim()
    const snippet =
      rawSnippet.length > MAX_SNIPPET_LENGTH
        ? `${rawSnippet.slice(0, MAX_SNIPPET_LENGTH)}…`
        : rawSnippet
    out.push({
      title,
      url: normalizedUrl,
      snippet,
      siteName: item.siteName || parsed.hostname,
    })
  }

  return out
}
