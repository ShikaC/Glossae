import dns from 'node:dns/promises'
import net from 'node:net'
import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { GlossaeError } from '@contracts/errors'
import type { PageFetchPort, WebPageExtractResult } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'

/**
 * M3 安全网页抓取与只读正文提取适配器：
 * - 仅允许 http/https，逐跳手动跟随重定向（redirect: 'manual'，最多 5 跳），每跳复验协议、主机与 DNS 解析 IP
 * - 拦截私网/环回/链路本地/CGNAT/IPv4 映射 IPv6（含 ::ffff:7f00:1）与尾点 FQDN，且不误伤 fdroid.org 等公网域名
 * - 限制单次超时（默认 8s）与最大读取字节数（2MB），使用 linkedom + @mozilla/readability 提纯正文
 */

const DEFAULT_FETCH_TIMEOUT_MS = 8_000
const MAX_HTML_BYTES = 2 * 1024 * 1024
const MAX_REDIRECT_HOPS = 5

export interface SafePageFetchOptions {
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** 仅用于本地单测与 E2E 放行 127.0.0.1 / localhost 模拟服务器，生产环境默认为 false */
  allowLoopbackForTest?: boolean
  logger?: StructuredLogger
}

function isBlockedIpv4(ip: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!match) return false
  const a = Number(match[1])
  const b = Number(match[2])
  const c = Number(match[3])
  const d = Number(match[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function extractIpv4FromMappedIpv6(ipv6: string): string | null {
  const lower = ipv6.toLowerCase()
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower)
  if (dotted?.[1]) return dotted[1]
  // Node.js WHATWG URL 会将 [::ffff:127.0.0.1] 规范化为 ::ffff:7f00:1
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower)
  if (hex?.[1] && hex[2]) {
    const hi = Number.parseInt(hex[1], 16)
    const lo = Number.parseInt(hex[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return null
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
  const ipVersion = net.isIP(ip)
  if (ipVersion === 4) {
    return isBlockedIpv4(ip)
  }
  if (ipVersion === 6) {
    if (ip === '::' || ip === '::1') return true
    const mappedV4 = extractIpv4FromMappedIpv6(ip)
    if (mappedV4) return isBlockedIpv4(mappedV4)
    const firstHextet = ip.split(':')[0] ?? ''
    if (firstHextet) {
      const value = Number.parseInt(firstHextet, 16)
      if (!Number.isNaN(value)) {
        if ((value & 0xfe00) === 0xfc00) return true
        if ((value & 0xffc0) === 0xfe80) return true
        if ((value & 0xff00) === 0xff00) return true
      }
    }
    return false
  }
  return false
}

export function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (!host) return true
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true
  }
  if (net.isIP(host) !== 0) {
    return isBlockedIpAddress(host)
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true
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

  private async assertSafeUrl(rawUrl: string): Promise<URL> {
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
    if (
      !this.allowLoopbackForTest &&
      this.fetchImpl === globalThis.fetch &&
      net.isIP(parsed.hostname.replace(/^\[|\]$/g, '')) === 0
    ) {
      let records: Array<{ address: string }>
      try {
        records = await dns.lookup(parsed.hostname.replace(/\.+$/, ''), { all: true })
      } catch {
        throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页域名解析失败，已中止抓取', {
          retryable: true,
        })
      }
      if (records.length === 0 || records.some((rec) => isBlockedIpAddress(rec.address))) {
        throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '域名解析指向受限内网地址，已中止抓取')
      }
    }
    return parsed
  }

  async fetchUrl(rawUrl: string, externalSignal?: AbortSignal): Promise<WebPageExtractResult> {
    let currentUrl = await this.assertSafeUrl(rawUrl)

    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      let response: Response | null = null
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        response = await this.fetchImpl(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Glossae/1.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          signal: controller.signal,
        })

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          if (!location) break
          if (hop === MAX_REDIRECT_HOPS) {
            throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页重定向次数过多，已中止抓取')
          }
          const nextHref = new URL(location, currentUrl).toString()
          currentUrl = await this.assertSafeUrl(nextHref)
          continue
        }
        break
      }

      if (!response) {
        throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页抓取失败，未收到有效响应', {
          retryable: true,
        })
      }

      if (!response.ok) {
        throw new GlossaeError(
          'E_SEARCH_EXTRACT_FAILED',
          `网页抓取失败（HTTP ${response.status}）`,
          { retryable: response.status >= 500 },
        )
      }

      const finalUrl = response.url || currentUrl.toString()
      const finalParsed = await this.assertSafeUrl(finalUrl)

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const rawText = await readLimitedText(response, MAX_HTML_BYTES)

      if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
        const cleanPlain = rawText.replace(/\r\n/g, '\n').trim()
        if (!cleanPlain) {
          throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '页面正文内容为空')
        }
        return {
          title: finalParsed.hostname,
          url: finalUrl,
          text: cleanPlain,
          siteName: finalParsed.hostname,
        }
      }

      return this.extractFromHtml(rawText, finalUrl, finalParsed.hostname)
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

    const rawTitle = extractHtmlTitle(html) || fallbackTitle || safeUrl
    const rawSiteName = extractMetaContent(html, 'og:site_name') || hostname || undefined
    const metaDesc =
      extractMetaContent(html, 'description') || extractMetaContent(html, 'og:description') || ''

    // 1. 优先使用 linkedom + @mozilla/readability 按文本密度提纯正文，过滤推荐卡片/订阅框/侧栏噪点
    const readabilityResult = extractWithReadability(html, safeUrl)
    if (readabilityResult && readabilityResult.text.length >= 60) {
      const resolvedTitle =
        decodeHtmlEntities(readabilityResult.title || rawTitle)
          .replace(/\s+/g, ' ')
          .trim() || safeUrl
      const resolvedSiteName = decodeHtmlEntities(
        readabilityResult.siteName || rawSiteName || '',
      ).trim()
      return {
        title: resolvedTitle,
        url: safeUrl,
        text: readabilityResult.text,
        ...(resolvedSiteName ? { siteName: resolvedSiteName } : {}),
      }
    }

    // 2. 非文章页（如极简官网首页、搜索结果页）平滑回退至结构标签提取与 meta description
    const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)
    const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)
    const candidateHtml = articleMatch?.[1] ?? mainMatch?.[1] ?? bodyMatch?.[1] ?? html

    let text = htmlToCleanMarkdownText(candidateHtml)
    if (text.length < 60 && candidateHtml !== (bodyMatch?.[1] ?? html)) {
      text = htmlToCleanMarkdownText(bodyMatch?.[1] ?? html)
    }
    if (readabilityResult && readabilityResult.text.length > text.length) {
      text = readabilityResult.text
    }
    if (text.length < 40 && metaDesc) {
      text = [metaDesc, text].filter(Boolean).join('\n\n')
    }

    const normalized = text.trim()
    if (!normalized) {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '未能从页面提取到有效正文')
    }

    return {
      title: decodeHtmlEntities(rawTitle).replace(/\s+/g, ' ').trim() || safeUrl,
      url: safeUrl,
      text: normalized,
      ...(rawSiteName ? { siteName: decodeHtmlEntities(rawSiteName).trim() } : {}),
    }
  }
}

const BOILERPLATE_ATTR_RE =
  /(?:^|[-_\s])(related[-_]?posts?|you[-_]?might[-_]?also[-_]?like|recommended|newsletter|subscribe|signup|cookie[-_]?(?:banner|consent|notice)|share[-_]?(?:bar|buttons?|links?)|social[-_]?share|comments?[-_]?(?:section|list|wrap)|breadcrumb|sidebar|widget|promo|cta[-_]?box|advertisement|ad[-_]?slot)(?:$|[-_\s])/i

const NOISE_SECTION_HEADING_RE =
  /^(?:you\s+might\s+also\s+like|related\s+(?:posts?|articles?|reading|stories|content)|recommended\s+(?:for\s+you|reading|posts?)|more\s+from|read\s+next|popular\s+posts?|相关推荐|相关阅读|延伸阅读|猜你喜欢|热门推荐|订阅我们|加入社区)[：:!\s]*$/i

interface DomElementLike {
  parentNode: unknown
  tagName?: string
  textContent: string | null
  remove(): void
  getAttribute(name: string): string | null
  querySelector(selector: string): DomElementLike | null
  querySelectorAll(selector: string): Iterable<DomElementLike>
}

interface DomDocumentLike {
  querySelectorAll(selector: string): Iterable<DomElementLike>
}

function pruneBoilerplateDom(doc: DomDocumentLike): void {
  const staticNoise = doc.querySelectorAll(
    'script, style, noscript, template, svg, iframe, canvas, nav, footer, aside, form, [hidden], [aria-hidden="true"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]',
  )
  for (const el of Array.from(staticNoise)) {
    el.remove()
  }

  // 清除常见的订阅框、相关推荐卡片、分享栏、评论区容器（绝不误删包含 <article>/<main> 的祖先或大段正文容器）
  const candidates = doc.querySelectorAll('div, section, ul')
  for (const el of Array.from(candidates)) {
    if (!el.parentNode) continue
    const tag = el.tagName?.toUpperCase()
    if (tag === 'HTML' || tag === 'BODY' || tag === 'MAIN' || tag === 'ARTICLE') continue
    if (el.querySelector('article, main')) continue

    const attrSignal = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`
    if (attrSignal.trim() && BOILERPLATE_ATTR_RE.test(attrSignal)) {
      const textLen = (el.textContent ?? '').replace(/\s+/g, ' ').trim().length
      if (textLen < 1800) {
        el.remove()
        continue
      }
    }

    // 识别“You might also like / 相关推荐”标题包裹的推荐卡片区块
    const firstHeading = el.querySelector('h2, h3, h4')
    if (firstHeading) {
      const headingText = (firstHeading.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (NOISE_SECTION_HEADING_RE.test(headingText)) {
        const totalText = (el.textContent ?? '').replace(/\s+/g, ' ').trim().length
        const linkText = Array.from(el.querySelectorAll('a')).reduce<number>(
          (sum, a) => sum + (a.textContent ?? '').trim().length,
          0,
        )
        // 仅当该区块位于非正文大容器且链接密度较高或体积较小时移除
        if (totalText < 1500 || (totalText > 0 && linkText / totalText > 0.35)) {
          el.remove()
        }
      }
    }
  }
}

function extractWithReadability(
  html: string,
  url: string,
): { title?: string; siteName?: string; text: string } | null {
  try {
    const wrappedHtml = /<html\b/i.test(html)
      ? html
      : `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`
    const { document: doc } = parseHTML(wrappedHtml)

    // 注入 <base href> 供 Readability 补全相对链接
    if (url && /^https?:\/\//i.test(url) && doc.head && !doc.head.querySelector('base')) {
      const base = doc.createElement('base')
      base.setAttribute('href', url)
      doc.head.appendChild(base)
    }

    pruneBoilerplateDom(doc as unknown as DomDocumentLike)

    const reader = new Readability(doc as unknown as ConstructorParameters<typeof Readability>[0], {
      charThreshold: 120,
      keepClasses: false,
    })
    const article = reader.parse()
    if (!article) return null

    const rawBody = article.content
      ? htmlToCleanMarkdownText(article.content)
      : (article.textContent ?? '').replace(/\r\n/g, '\n').trim()
    const cleaned = rawBody.trim()
    if (!cleaned) return null

    const cleanTitle = (article.title ?? '').replace(/\s+/g, ' ').trim()
    const firstLine =
      cleaned
        .split('\n')[0]
        ?.replace(/^#+\s*/, '')
        .trim() ?? ''
    const withHeading =
      cleanTitle &&
      firstLine &&
      !firstLine.toLowerCase().includes(cleanTitle.toLowerCase()) &&
      !cleanTitle.toLowerCase().includes(firstLine.toLowerCase())
        ? `# ${cleanTitle}\n\n${cleaned}`
        : cleaned

    return {
      title: cleanTitle || undefined,
      siteName: (article.siteName ?? '').trim() || undefined,
      text: withHeading,
    }
  } catch {
    return null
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
