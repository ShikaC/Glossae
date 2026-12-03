import { GlossaeError } from '@contracts/errors'
import type { PageFetchPort, WebPageExtractResult } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'

/**
 * M3 安全网页抓取与只读正文提取适配器：
 * - 仅允许 http/https；默认拦截环回、内网与链路本地地址，防止 SSRF
 * - 限制单次超时（默认 8s）与最大读取字节数（2MB）
 * - 纯内存 HTML 清洗提取：保留标题层级（转为 Markdown `#`）与段落边界，供长文分片与联网简介复用
 */

const DEFAULT_FETCH_TIMEOUT_MS = 8_000
const MAX_HTML_BYTES = 2 * 1024 * 1024

export interface SafePageFetchOptions {
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** 仅用于本地单测与 E2E 放行 127.0.0.1 / localhost 模拟服务器，生产环境默认为 false */
  allowLoopbackForTest?: boolean
  logger?: StructuredLogger
}

export function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true
  }
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4Match) {
    const a = Number(ipv4Match[1])
    const b = Number(ipv4Match[2])
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
  }
  return false
}

export class SafePageFetchAdapter implements PageFetchPort {
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly allowLoopbackForTest: boolean
  private readonly logger?: StructuredLogger

  constructor(options: SafePageFetchOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.allowLoopbackForTest = options.allowLoopbackForTest ?? false
    this.logger = options.logger
  }

  async fetchUrl(rawUrl: string, externalSignal?: AbortSignal): Promise<WebPageExtractResult> {
    let parsed: URL
    try {
      parsed = new URL(rawUrl.trim())
    } catch {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '无效的网页链接地址')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '只支持抓取 http 或 https 网页')
    }
    if (!this.allowLoopbackForTest && isBlockedPrivateHost(parsed.hostname)) {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '出于安全限制，不抓取内网或本机地址')
    }

    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const response = await this.fetchImpl(parsed.toString(), {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Glossae/1.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new GlossaeError(
          'E_SEARCH_EXTRACT_FAILED',
          `网页抓取失败（HTTP ${response.status}）`,
          { retryable: response.status >= 500 },
        )
      }

      const finalUrl = response.url || parsed.toString()
      try {
        const finalParsed = new URL(finalUrl)
        if (!this.allowLoopbackForTest && isBlockedPrivateHost(finalParsed.hostname)) {
          throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '重定向目标为受限内网地址，已中止抓取')
        }
      } catch (e) {
        if (e instanceof GlossaeError) throw e
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const rawText = await readLimitedText(response, MAX_HTML_BYTES)

      if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
        const cleanPlain = rawText.replace(/\r\n/g, '\n').trim()
        if (!cleanPlain) {
          throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '页面正文内容为空')
        }
        return {
          title: parsed.hostname,
          url: finalUrl,
          text: cleanPlain,
          siteName: parsed.hostname,
        }
      }

      return this.extractFromHtml(rawText, finalUrl, parsed.hostname)
    } catch (err) {
      if (err instanceof GlossaeError) throw err
      this.logger?.warn('pageFetch', {
        code: 'E_SEARCH_EXTRACT_FAILED',
        message: err instanceof Error ? err.message : '网页抓取异常',
      })
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页抓取失败或超时，可复制全文后总结', {
        retryable: true,
      })
    } finally {
      clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  extractFromHtml(html: string, url: string, fallbackTitle?: string): WebPageExtractResult {
    const safeUrl = url.trim()
    let hostname = fallbackTitle ?? ''
    try {
      hostname = new URL(safeUrl).hostname || hostname
    } catch {
      // 保留 fallbackTitle
    }

    const title = extractHtmlTitle(html) || fallbackTitle || safeUrl
    const siteName = extractMetaContent(html, 'og:site_name') || hostname || undefined
    const metaDesc =
      extractMetaContent(html, 'description') || extractMetaContent(html, 'og:description') || ''

    // 优先截取 <article> 或 <main> 主体区域，回退至 <body>
    const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)
    const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)
    const candidateHtml = articleMatch?.[1] ?? mainMatch?.[1] ?? bodyMatch?.[1] ?? html

    let text = htmlToCleanMarkdownText(candidateHtml)
    if (text.length < 60 && candidateHtml !== (bodyMatch?.[1] ?? html)) {
      text = htmlToCleanMarkdownText(bodyMatch?.[1] ?? html)
    }
    if (text.length < 40 && metaDesc) {
      text = [metaDesc, text].filter(Boolean).join('\n\n')
    }

    const normalized = text.trim()
    if (!normalized) {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '未能从页面提取到有效正文')
    }

    return {
      title: decodeHtmlEntities(title).replace(/\s+/g, ' ').trim() || safeUrl,
      url: safeUrl,
      text: normalized,
      ...(siteName ? { siteName: decodeHtmlEntities(siteName).trim() } : {}),
    }
  }
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        const remaining = maxBytes - received
        if (remaining <= 0) break
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          received += remaining
          break
        }
        chunks.push(value)
        received += value.byteLength
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const merged = Buffer.concat(chunks)
  return merged.toString('utf8')
}

function extractHtmlTitle(html: string): string {
  const ogTitle = extractMetaContent(html, 'og:title')
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? ''
  return titleTag || ogTitle || ''
}

function extractMetaContent(html: string, nameOrProp: string): string {
  const escaped = nameOrProp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re1 = new RegExp(
    `<meta\\b[^>]*(?:name|property)=["']${escaped}["'][^>]*content=["']([^"']+)["'][^>]*>`,
    'i',
  )
  const re2 = new RegExp(
    `<meta\\b[^>]*content=["']([^"']+)["'][^>]*(?:name|property)=["']${escaped}["'][^>]*>`,
    'i',
  )
  return (re1.exec(html)?.[1] ?? re2.exec(html)?.[1] ?? '').trim()
}

export function htmlToCleanMarkdownText(fragment: string): string {
  let s = fragment
  // 移除注释与非正文噪音标签
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(
    /<(script|style|noscript|svg|template|iframe|canvas|nav|footer|aside|form|button)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ' ',
  )
  // 将 h1–h6 转换为 Markdown 标题行，便于长文分片按章节切块
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
    const headingText = stripTags(inner).replace(/\s+/g, ' ').trim()
    if (!headingText) return '\n'
    return `\n\n${'#'.repeat(Number(level))} ${headingText}\n\n`
  })
  // 块级标签转为换行
  s = s.replace(/<(?:br|hr)\s*\/?>/gi, '\n')
  s = s.replace(/<li\b[^>]*>/gi, '\n- ')
  s = s.replace(/<\/(?:p|div|section|li|tr|blockquote|pre|dt|dd|header|article|main)>/gi, '\n\n')
  s = stripTags(s)
  s = decodeHtmlEntities(s)

  const lines = s
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())

  const compact: string[] = []
  let blankStreak = 0
  for (const line of lines) {
    if (!line) {
      blankStreak += 1
      if (blankStreak <= 1 && compact.length > 0) {
        compact.push('')
      }
    } else {
      blankStreak = 0
      compact.push(line)
    }
  }
  return compact.join('\n').trim()
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ')
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ''
    })
}
