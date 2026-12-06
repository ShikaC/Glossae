import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Readable } from 'node:stream'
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
  /** 仅用于单测注入可控 DNS 解析器，允许本地直测 fetchWithPinnedIp 与双栈回退路径 */
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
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

/**
 * 将任意合法 IPv6 字符串（含 :: 压缩与嵌入式 IPv4 尾部）完整展开为 8 个 16-bit hextet。
 */
function expandIpv6ToHextets(rawIpv6: string): number[] | null {
  let ip = rawIpv6.toLowerCase()
  const lastColon = ip.lastIndexOf(':')
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1)
    const octets = v4Part.split('.').map((p) => Number.parseInt(p, 10))
    if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return null
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16)
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16)
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`
  }

  const sides = ip.split('::')
  if (sides.length > 2) return null
  const leftParts = sides[0] ? sides[0].split(':').filter(Boolean) : []
  const rightParts = sides[1] ? sides[1].split(':').filter(Boolean) : []
  if (sides.length === 1 && leftParts.length !== 8) return null
  const missing = 8 - (leftParts.length + rightParts.length)
  if (missing < 0) return null

  const allParts = [...leftParts, ...Array.from({ length: missing }, () => '0'), ...rightParts]
  if (allParts.length !== 8) return null
  const nums = allParts.map((h) => Number.parseInt(h, 16))
  if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null
  return nums
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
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
    const h = expandIpv6ToHextets(ip)
    if (!h) return true
    const allZeroPrefix6 =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0
    // :: 与 ::1（含 0:0:0:0:0:0:0:1 未压缩形式）
    if (allZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true
    // IPv4-compatible ::0.0.0.0/96（例如 ::127.0.0.1）
    if (allZeroPrefix6) {
      return isBlockedIpv4(hextetsToIpv4(h[6]!, h[7]!))
    }
    // IPv4-mapped ::ffff:0:0/96
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return isBlockedIpv4(hextetsToIpv4(h[6]!, h[7]!))
    }
    // RFC 2765 IPv4-translated ::ffff:0:0:0/96（例如 ::ffff:0:127.0.0.1）
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return isBlockedIpv4(hextetsToIpv4(h[6]!, h[7]!))
    }
    // Teredo 2001:0000::/32（内嵌 IPv4 与隧道穿透地址）
    if (h[0] === 0x2001 && h[1] === 0x0000) {
      return true
    }
    // NAT64 well-known 64:ff9b::/96 与 local-use 64:ff9b:1::/48
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 1) return true
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
        return isBlockedIpv4(hextetsToIpv4(h[6]!, h[7]!))
      }
    }
    // 6to4 2002::/16（内嵌 IPv4 位于 h[1], h[2]）
    if (h[0] === 0x2002) {
      return isBlockedIpv4(hextetsToIpv4(h[1]!, h[2]!))
    }
    // ULA fc00::/7、链路本地 fe80::/10、已废弃站点本地 fec0::/10、多播 ff00::/8
    const first = h[0]!
    if ((first & 0xfe00) === 0xfc00) return true
    if ((first & 0xffc0) === 0xfe80) return true
    if ((first & 0xffc0) === 0xfec0) return true
    if ((first & 0xff00) === 0xff00) return true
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
    host.endsWith('.internal') ||
    host === 'metadata.goog'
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

/**
 * 判断 IP 是否属于云元数据端点或链路本地地址（允许本地 Ollama/局域网推理服务，但严格阻断云元数据与链路本地）。
 */
export function isCloudMetadataOrLinkLocalIp(rawIp: string): boolean {
  const ip = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
  const version = net.isIP(ip)
  if (version === 4) {
    // 169.254.0.0/16（AWS/Azure/GCP 链路本地元数据）与 100.100.100.200（阿里云元数据）
    if (ip.startsWith('169.254.')) return true
    if (ip === '100.100.100.200') return true
    return false
  }
  if (version === 6) {
    const h = expandIpv6ToHextets(ip)
    if (!h) return true
    // 链路本地 fe80::/10
    if ((h[0]! & 0xffc0) === 0xfe80) return true
    // AWS IPv6 IMDS fd00:ec2::254
    if (
      h[0] === 0xfd00 &&
      h[1] === 0x0ec2 &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0 &&
      h[6] === 0 &&
      h[7] === 0x0254
    ) {
      return true
    }
    // 展开所有内嵌 IPv4 形式并递归检查
    if (
      (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) ||
      (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) ||
      (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0)
    ) {
      return isCloudMetadataOrLinkLocalIp(hextetsToIpv4(h[6]!, h[7]!))
    }
    if (
      h[0] === 0x0064 &&
      h[1] === 0xff9b &&
      h[2] === 0 &&
      h[3] === 0 &&
      h[4] === 0 &&
      h[5] === 0
    ) {
      return isCloudMetadataOrLinkLocalIp(hextetsToIpv4(h[6]!, h[7]!))
    }
    if (h[0] === 0x2002) {
      return isCloudMetadataOrLinkLocalIp(hextetsToIpv4(h[1]!, h[2]!))
    }
    return false
  }
  return false
}

/**
 * 统一校验自定义模型 baseUrl 与 SearXNG baseUrl（覆盖设置保存、模型列举、测试、推理与检索）：
 * - 仅允许 http/https，禁止 userinfo、query（?）与 fragment（#），杜绝路径拼接截断 SSRF
 * - 阻断云元数据域名（含尾点 FQDN）及链路本地 / 元数据 IP（含 IPv4 映射 IPv6 与 AWS IPv6 IMDS）
 */
export function assertSafeServiceBaseUrl(
  rawUrl: string,
  errorCode: 'E_MODEL_PROFILE_INVALID' | 'E_CONTRACT_INVALID' = 'E_MODEL_PROFILE_INVALID',
): URL {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new GlossaeError(errorCode, '服务地址格式无效，请填写完整的 http/https URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new GlossaeError(errorCode, '服务地址仅支持 http 或 https 协议')
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new GlossaeError(errorCode, '服务基础地址禁止包含凭据、查询参数（?）或锚点（#）')
  }
  const hostNormalized = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
  if (
    !hostNormalized ||
    hostNormalized === 'metadata.google.internal' ||
    hostNormalized.endsWith('.metadata.google.internal') ||
    hostNormalized === 'metadata.goog' ||
    hostNormalized === 'instance-data' ||
    isCloudMetadataOrLinkLocalIp(hostNormalized)
  ) {
    throw new GlossaeError(errorCode, '禁止指向云元数据或链路本地地址')
  }
  return parsed
}

/**
 * 出站前对服务域名执行异步 DNS 复检，拦截通过外部域名解析指向云元数据/链路本地的地址。
 */
export async function assertSafeServiceBaseUrlAsync(
  rawUrl: string,
  errorCode: 'E_MODEL_PROFILE_INVALID' | 'E_CONTRACT_INVALID' = 'E_MODEL_PROFILE_INVALID',
  options?: {
    skipDnsLookup?: boolean
    dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
  },
): Promise<URL> {
  const parsed = assertSafeServiceBaseUrl(rawUrl, errorCode)
  if (options?.skipDnsLookup) {
    return parsed
  }
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (net.isIP(cleanHost) === 0 && cleanHost.toLowerCase() !== 'localhost') {
    let records: Array<{ address: string; family: number }>
    try {
      records = options?.dnsLookup
        ? await options.dnsLookup(cleanHost)
        : await dns.lookup(cleanHost, { all: true })
    } catch (err) {
      if (err instanceof GlossaeError) throw err
      // DNS 查询异常采取 fail-closed，避免攻击者通过首次 SERVFAIL/超时绕过云元数据拦截
      throw new GlossaeError('E_PROVIDER_TIMEOUT', '服务域名解析失败，请检查网络或服务地址', {
        retryable: true,
      })
    }
    if (records.length === 0 || records.some((rec) => isCloudMetadataOrLinkLocalIp(rec.address))) {
      throw new GlossaeError(errorCode, '服务域名解析无效或指向受限云元数据/链路本地地址')
    }
  }
  return parsed
}

export class SafePageFetchAdapter implements PageFetchPort {
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly allowLoopbackForTest: boolean
  private readonly dnsLookup?: (
    hostname: string,
  ) => Promise<Array<{ address: string; family: number }>>
  private readonly logger?: StructuredLogger

  constructor(options: SafePageFetchOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.allowLoopbackForTest = options.allowLoopbackForTest ?? false
    this.dnsLookup = options.dnsLookup
    this.logger = options.logger
  }

  private async assertSafeUrl(rawUrl: string): Promise<{
    url: URL
    pinnedIps?: Array<{ address: string; family: 4 | 6 }>
  }> {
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
    let pinnedIps: Array<{ address: string; family: 4 | 6 }> | undefined
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '')
    if (
      this.fetchImpl === globalThis.fetch &&
      net.isIP(rawHost) === 0 &&
      (!this.allowLoopbackForTest || Boolean(this.dnsLookup))
    ) {
      let records: Array<{ address: string; family: number }>
      try {
        const cleanHost = rawHost.replace(/\.+$/, '')
        records = this.dnsLookup
          ? await this.dnsLookup(cleanHost)
          : await dns.lookup(cleanHost, { all: true })
      } catch {
        throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页域名解析失败，已中止抓取', {
          retryable: true,
        })
      }
      if (
        records.length === 0 ||
        (!this.allowLoopbackForTest && records.some((rec) => isBlockedIpAddress(rec.address)))
      ) {
        throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '域名解析指向受限内网地址，已中止抓取')
      }
      // 保留全部已校验 IP（IPv4/IPv6 双栈顺序回退，防止仅 IPv4 网络命中首个不可达 AAAA 直接失败）
      const seen = new Set<string>()
      const normalized: Array<{ address: string; family: 4 | 6 }> = []
      for (const rec of records) {
        const family: 4 | 6 = rec.family === 6 || net.isIP(rec.address) === 6 ? 6 : 4
        const key = `${family}:${rec.address}`
        if (seen.has(key)) continue
        seen.add(key)
        normalized.push({ address: rec.address, family })
      }
      pinnedIps = normalized
    }
    return { url: parsed, ...(pinnedIps && pinnedIps.length > 0 ? { pinnedIps } : {}) }
  }

  async fetchUrl(rawUrl: string, externalSignal?: AbortSignal): Promise<WebPageExtractResult> {
    if (externalSignal?.aborted) {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页抓取已取消', { retryable: false })
    }

    let safeTarget = await this.assertSafeUrl(rawUrl)
    let currentUrl = safeTarget.url

    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      let response: Response | null = null
      const headers = {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Glossae/1.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Accept-Encoding': 'identity',
      }
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        if (controller.signal.aborted) {
          throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页抓取已取消', { retryable: false })
        }
        response =
          this.fetchImpl === globalThis.fetch &&
          safeTarget.pinnedIps &&
          safeTarget.pinnedIps.length > 0
            ? await fetchWithPinnedIps(currentUrl, safeTarget.pinnedIps, headers, controller.signal)
            : await this.fetchImpl(currentUrl.toString(), {
                method: 'GET',
                redirect: 'manual',
                headers,
                signal: controller.signal,
              })

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          // 显式取消中间重定向响应体，避免底层 TCP socket 滞留连接池
          await response.body?.cancel().catch(() => undefined)
          if (!location) break
          if (hop === MAX_REDIRECT_HOPS) {
            throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页重定向次数过多，已中止抓取')
          }
          const nextHref = new URL(location, currentUrl).toString()
          safeTarget = await this.assertSafeUrl(nextHref)
          currentUrl = safeTarget.url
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
        await response.body?.cancel().catch(() => undefined)
        throw new GlossaeError(
          'E_SEARCH_EXTRACT_FAILED',
          `网页抓取失败（HTTP ${response.status}）`,
          { retryable: response.status >= 500 },
        )
      }

      const finalUrl = response.url || currentUrl.toString()
      const finalParsed =
        finalUrl === currentUrl.toString() ? currentUrl : (await this.assertSafeUrl(finalUrl)).url

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const rawText = await readLimitedText(response, MAX_HTML_BYTES, controller.signal)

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
        (readabilityResult.title || rawTitle).replace(/\s+/g, ' ').trim() || safeUrl
      const resolvedSiteName = (readabilityResult.siteName || rawSiteName || '').trim()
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
      title: rawTitle.replace(/\s+/g, ' ').trim() || safeUrl,
      url: safeUrl,
      text: normalized,
      ...(rawSiteName ? { siteName: rawSiteName.trim() } : {}),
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

async function readLimitedText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => undefined)
    const abortErr = new Error('Aborted')
    abortErr.name = 'AbortError'
    throw abortErr
  }
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      if (signal?.aborted) {
        const abortErr = new Error('Aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      const { done, value } = await reader.read()
      if (signal?.aborted) {
        const abortErr = new Error('Aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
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
    signal?.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => undefined)
  }
  const merged = Buffer.concat(chunks)
  return merged.toString('utf8')
}

function extractHtmlTitle(html: string): string {
  try {
    const { document } = parseHTML(html)
    const titleEl = document.querySelector('title')
    const titleText = (titleEl?.textContent ?? '').trim()
    if (titleText) return titleText
  } catch {
    // 解析失败时回退 og:title
  }
  return extractMetaContent(html, 'og:title')
}

/**
 * 使用 linkedom DOM 查询提取 meta 内容，消除大体积外部 HTML 下的二次方正则回溯（ReDoS）。
 */
function extractMetaContent(html: string, nameOrProp: string): string {
  const target = nameOrProp.toLowerCase()
  try {
    const { document } = parseHTML(html)
    const metas = Array.from(document.querySelectorAll('meta')) as Array<{
      getAttribute(name: string): string | null
    }>
    for (const meta of metas) {
      const name = (meta.getAttribute('name') ?? '').trim().toLowerCase()
      const prop = (meta.getAttribute('property') ?? '').trim().toLowerCase()
      if (name === target || prop === target) {
        const content = (meta.getAttribute('content') ?? '').trim()
        if (content) return content
      }
    }
  } catch {
    // 忽略异常 HTML 解析错误
  }
  return ''
}

export function htmlToCleanMarkdownText(fragment: string): string {
  // 优先使用 linkedom DOM 剔除噪音标签与注释，避免大文本下回溯正则冻结主进程事件循环
  let s: string
  try {
    const wrapped = /<html\b/i.test(fragment)
      ? fragment
      : `<!doctype html><html><body>${fragment}</body></html>`
    const { document } = parseHTML(wrapped)
    const noiseEls = Array.from(
      document.querySelectorAll(
        'script, style, noscript, svg, template, iframe, canvas, nav, footer, aside, form, button',
      ),
    ) as Array<{ remove(): void }>
    for (const el of noiseEls) {
      el.remove()
    }
    s = document.body?.innerHTML ?? fragment
  } catch {
    s = fragment
  }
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

/**
 * 使用 Node 原生 http/https 并钉扎已校验的公网 IP（自定义 lookup + 保留 Host 与 TLS SNI），
 * 使 DNS 解析校验与 TCP 建连原子绑定，彻底阻断 DNS Rebinding（TOCTOU）攻击。
 */
async function fetchWithPinnedIps(
  url: URL,
  pinnedIps: ReadonlyArray<{ address: string; family: 4 | 6 }>,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  let lastErr: unknown
  for (let i = 0; i < pinnedIps.length; i += 1) {
    if (signal.aborted) {
      const abortErr = new Error('Aborted')
      abortErr.name = 'AbortError'
      throw abortErr
    }
    try {
      return await fetchWithPinnedIp(url, pinnedIps[i]!, headers, signal)
    } catch (err) {
      lastErr = err
      if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw err
      }
      // 仅在存在更多已校验双栈 IP 候选时回退尝试下一地址
      if (i + 1 < pinnedIps.length) {
        continue
      }
    }
  }
  throw lastErr
}

export function fetchWithPinnedIp(
  url: URL,
  pinnedIp: { address: string; family: 4 | 6 },
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error('Aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
      return
    }
    const isHttps = url.protocol === 'https:'
    const transport = isHttps ? https : http
    // 剥离方括号与 FQDN 尾点（遵守 RFC 6066 SNI 规范）
    const sniHost = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
    const pinnedLookup = (
      _hostname: string,
      options: unknown,
      callback?: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => {
      if (typeof options === 'function') {
        ;(options as (err: null, address: string, family: number) => void)(
          null,
          pinnedIp.address,
          pinnedIp.family,
        )
        return
      }
      if (!callback) return
      if (options && typeof options === 'object' && 'all' in options && options.all) {
        callback(null, [{ address: pinnedIp.address, family: pinnedIp.family }])
        return
      }
      callback(null, pinnedIp.address, pinnedIp.family)
    }

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        // 使用独立一次性连接，避免共享 globalAgent 按 host:port 跨 IP 复用旧 socket
        agent: false,
        headers: {
          'Accept-Encoding': 'identity',
          ...headers,
          Host: url.host,
        },
        lookup: pinnedLookup,
        ...(isHttps ? { servername: sniHost } : {}),
        autoSelectFamily: false,
      } as https.RequestOptions,
      (res) => {
        try {
          const resHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item)
            } else {
              resHeaders.set(k, v)
            }
          }
          const rawStatus = res.statusCode ?? 500
          const status = rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502
          const nullBodyStatus = status === 204 || status === 205 || status === 304
          const webStream = nullBodyStatus ? null : (Readable.toWeb(res) as ReadableStream)
          if (nullBodyStatus) {
            // 显式排空无响应体状态码底层流，避免套接字泄漏
            res.resume()
          }
          const response = new Response(webStream, {
            status,
            statusText: res.statusMessage ?? '',
            headers: resHeaders,
          })
          // 响应头抵达后改由流中止监听器持续守护响应体读取，防止慢速/挂起响应绕过 8 秒超时或取消信号
          signal.removeEventListener('abort', onAbort)
          if (!nullBodyStatus) {
            const onBodyAbort = () => {
              const abortErr = new Error('Aborted')
              abortErr.name = 'AbortError'
              res.destroy(abortErr)
              req.destroy(abortErr)
            }
            const cleanupBodyAbort = () => {
              signal.removeEventListener('abort', onBodyAbort)
            }
            if (signal.aborted) {
              onBodyAbort()
            } else {
              signal.addEventListener('abort', onBodyAbort, { once: true })
              res.once('end', cleanupBodyAbort)
              res.once('close', cleanupBodyAbort)
              res.once('error', cleanupBodyAbort)
            }
          }
          resolve(response)
        } catch (err) {
          signal.removeEventListener('abort', onAbort)
          res.destroy()
          req.destroy()
          reject(err)
        }
      },
    )

    const onAbort = () => {
      req.destroy()
      const abortErr = new Error('Aborted')
      abortErr.name = 'AbortError'
      reject(abortErr)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    req.end()
  })
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/**
 * 单次扫描解码常见命名与数字 HTML 实体：
 * - 消除先解 &amp; 导致的二次解码问题
 * - 校验码点范围 (0, 0x10FFFF] 且排除 UTF-16 代理区，防止畸形实体抛出 RangeError
 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(nbsp|amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/gi,
    (match, name: string, dec?: string, hex?: string) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10)
        if (
          !Number.isFinite(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return ''
        }
        return String.fromCodePoint(code)
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16)
        if (
          !Number.isFinite(code) ||
          code <= 0 ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        ) {
          return ''
        }
        return String.fromCodePoint(code)
      }
      return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match
    },
  )
}
