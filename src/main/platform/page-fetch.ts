import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Readable } from 'node:stream'
import { Readability } from '@mozilla/readability'
import { parseHTML } from 'linkedom'
import { getErrorMessage, GlossaeError } from '@contracts/errors'
import type { PageFetchPort, WebPageExtractResult } from '@core/ports/index'
import {
  createAbortError,
  createTimeoutAbortController,
  readBoundedResponseText,
} from '../providers/http'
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

export function normalizeHostname(rawHostname: string): string {
  return rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
}

function normalizeIpLiteral(rawIp: string): string {
  return rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

/**
 * 提取 IPv6 中常见内嵌 IPv4 形式（IPv4-compatible / IPv4-mapped / RFC 2765 / NAT64 well-known / 6to4）。
 */
function extractEmbeddedIpv4FromIpv6(h: readonly number[]): string | null {
  const zero4 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0
  if (
    zero4 &&
    ((h[4] === 0 && h[5] === 0) ||
      (h[4] === 0 && h[5] === 0xffff) ||
      (h[4] === 0xffff && h[5] === 0))
  ) {
    return hextetsToIpv4(h[6]!, h[7]!)
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return hextetsToIpv4(h[6]!, h[7]!)
  }
  if (h[0] === 0x2002) {
    return hextetsToIpv4(h[1]!, h[2]!)
  }
  return null
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = normalizeIpLiteral(rawIp)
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
    // Teredo 2001:0000::/32 与 NAT64 local-use 64:ff9b:1::/48
    if (h[0] === 0x2001 && h[1] === 0x0000) return true
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 1) return true
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(h)
    if (embeddedV4) return isBlockedIpv4(embeddedV4)
    // ULA fc00::/7、链路本地 fe80::/10、已废弃站点本地 fec0::/10、多播 ff00::/8
    const first = h[0]!
    if ((first & 0xfe00) === 0xfc00) return true
    if ((first & 0xffc0) === 0xfe80) return true
    if ((first & 0xffc0) === 0xfec0) return true
    if ((first & 0xff00) === 0xff00) return true
    return false
  }
  // 非有效 IP 字面量按 fail-closed 拦截
  return true
}

export function isBlockedPrivateHost(hostname: string): boolean {
  const host = normalizeHostname(hostname)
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
  const ip = normalizeIpLiteral(rawIp)
  const version = net.isIP(ip)
  if (version === 4) {
    // 169.254.0.0/16（AWS/Azure/GCP 链路本地元数据）、100.100.100.200（阿里云元数据）与 192.0.0.192（Oracle Cloud 元数据）
    return ip.startsWith('169.254.') || ip === '100.100.100.200' || ip === '192.0.0.192'
  }
  if (version === 6) {
    const h = expandIpv6ToHextets(ip)
    if (!h) return true
    // 链路本地 fe80::/10、Teredo 2001:0000::/32、NAT64 local-use 64:ff9b:1::/48
    if ((h[0]! & 0xffc0) === 0xfe80) return true
    if (h[0] === 0x2001 && h[1] === 0x0000) return true
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 1) return true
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
    const embeddedV4 = extractEmbeddedIpv4FromIpv6(h)
    if (embeddedV4) return isCloudMetadataOrLinkLocalIp(embeddedV4)
    return false
  }
  // 非有效 IP 字面量按 fail-closed 拦截
  return true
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
    /^(?:0x[0-9a-f]+|\d+)$/i.test(hostNormalized) ||
    (net.isIP(hostNormalized.split('%')[0]!) !== 0 && isCloudMetadataOrLinkLocalIp(hostNormalized))
  ) {
    throw new GlossaeError(errorCode, '禁止指向云元数据或链路本地地址')
  }
  return parsed
}

export interface PinnedIpCandidate {
  address: string
  family: 4 | 6
}

/**
 * 出站前对服务域名执行异步 DNS 复检，拦截通过外部域名解析指向云元数据/链路本地的地址，
 * 并返回已校验的 IP 候选列表供调用方在直连场景原子钉扎 IP（阻断 DNS Rebinding TOCTOU）。
 */
export async function resolveSafeServiceBaseUrlAsync(
  rawUrl: string,
  errorCode: 'E_MODEL_PROFILE_INVALID' | 'E_CONTRACT_INVALID' = 'E_MODEL_PROFILE_INVALID',
  options?: {
    skipDnsLookup?: boolean
    dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>
  },
): Promise<{ url: URL; pinnedIps: PinnedIpCandidate[] }> {
  const parsed = assertSafeServiceBaseUrl(rawUrl, errorCode)
  if (options?.skipDnsLookup) {
    return { url: parsed, pinnedIps: [] }
  }
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  const pinnedIps: PinnedIpCandidate[] = []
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
    const seen = new Set<string>()
    for (const rec of records) {
      const fam = rec.family === 6 || net.isIPv6(rec.address) ? 6 : 4
      if (!seen.has(rec.address)) {
        seen.add(rec.address)
        pinnedIps.push({ address: rec.address, family: fam })
      }
    }
  }
  return { url: parsed, pinnedIps }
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
  const { url } = await resolveSafeServiceBaseUrlAsync(rawUrl, errorCode, options)
  return url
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

    const { controller, cleanup } = createTimeoutAbortController(this.timeoutMs, externalSignal)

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
      const rawText = await readBoundedResponseText(response, MAX_HTML_BYTES, controller.signal)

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
        message: getErrorMessage(err, '网页抓取异常'),
      })
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '网页抓取失败或超时，可复制全文后总结', {
        retryable: true,
      })
    } finally {
      cleanup()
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

    // 单次 parseHTML 复用同一 DOM 提取标题、meta、结构节点与 Readability，彻底消除重复全量解析与二次方正则回溯（ReDoS）
    let parsedDoc: ReturnType<typeof parseHTML>['document'] | null = null
    try {
      const wrappedHtml = /<html\b/i.test(html)
        ? html
        : `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>`
      parsedDoc = parseHTML(wrappedHtml).document
    } catch {
      // 解析失败保持 null 回退纯文本清洗
    }

    const rawTitle =
      (parsedDoc ? extractHtmlTitleFromDoc(parsedDoc) : '') || fallbackTitle || safeUrl
    const rawSiteName =
      (parsedDoc ? extractMetaFromDoc(parsedDoc, 'og:site_name') : '') || hostname || undefined
    const metaDesc = parsedDoc
      ? extractMetaFromDoc(parsedDoc, 'description') ||
        extractMetaFromDoc(parsedDoc, 'og:description') ||
        ''
      : ''

    // 单遍轻量复杂度探测：同时限制最大深度（>64）、元素总数（>15,000）与深度×元素乘积（>200,000），
    // 阻断深树与宽深混合树绕过深度阈值触发 pruneBoilerplateDom 与 Readability 的 O(D*N) 同步冻结
    const domTooComplex = parsedDoc
      ? exceedsReadabilityComplexityBudget(
          (parsedDoc.documentElement ?? parsedDoc) as unknown as DomWalkNodeLike,
        )
      : false

    // 在 Readability 变更 DOM 前直接通过迭代 DFS 提取结构容器回退文本，零二次解析与零正则回溯
    let fallbackCandidateText = ''
    let fallbackBodyText = ''
    if (parsedDoc) {
      if (!domTooComplex) {
        pruneBoilerplateDom(parsedDoc as unknown as DomDocumentLike)
      }
      const articleEl = parsedDoc.querySelector('article')
      const mainEl = parsedDoc.querySelector('main')
      const candidateNode = articleEl ?? mainEl ?? parsedDoc.body
      if (candidateNode) {
        fallbackCandidateText = domNodeToCleanMarkdownText(
          candidateNode as unknown as DomWalkNodeLike,
        )
      }
      if (fallbackCandidateText.length < 60 && candidateNode !== parsedDoc.body && parsedDoc.body) {
        fallbackBodyText = domNodeToCleanMarkdownText(parsedDoc.body as unknown as DomWalkNodeLike)
      } else {
        fallbackBodyText = fallbackCandidateText
      }
    }

    // 1. 优先使用 linkedom + @mozilla/readability 按文本密度提纯正文；当整棵 HTML 树超出复杂度预算时直接跳过 Readability，回退线性迭代 DFS 提取
    const readabilityResult =
      parsedDoc && !domTooComplex ? extractWithReadabilityFromDoc(parsedDoc, safeUrl) : null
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

    // 2. 非文章页（如极简官网首页、搜索结果页）平滑回退至 DOM 结构节点与 meta description
    let text = parsedDoc
      ? fallbackCandidateText.length >= 60
        ? fallbackCandidateText
        : fallbackBodyText || fallbackCandidateText
      : htmlToCleanMarkdownText(html)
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
  parentNode: DomElementLike | null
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

const MAX_NOISE_HEADING_SCANS = 32

function pruneBoilerplateDom(doc: DomDocumentLike): void {
  const staticNoise = doc.querySelectorAll(
    'script, style, noscript, template, svg, iframe, canvas, nav, footer, aside, form, [hidden], [aria-hidden="true"], [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"]',
  )
  for (const el of Array.from(staticNoise)) {
    el.remove()
  }

  // 自底向上预标记包含 <article>/<main> 的全部祖先节点，避免对每个外层容器重复整树 querySelector('article, main')
  const protectedAncestors = new Set<DomElementLike>()
  for (const landmark of Array.from(doc.querySelectorAll('article, main'))) {
    let cur: DomElementLike | null = landmark
    while (cur && !protectedAncestors.has(cur)) {
      protectedAncestors.add(cur)
      cur = cur.parentNode ?? null
    }
  }

  const removedNodes = new Set<DomElementLike>()
  const isDetached = (el: DomElementLike): boolean => {
    if (!el.parentNode) return true
    let cur: DomElementLike | null = el
    while (cur) {
      if (removedNodes.has(cur)) return true
      cur = cur.parentNode ?? null
    }
    return false
  }

  // 清除常见的订阅框、相关推荐卡片、分享栏、评论区容器（保护包含 <article>/<main> 的祖先与大段正文容器）
  const candidates = doc.querySelectorAll('div, section, ul')
  for (const el of Array.from(candidates)) {
    if (isDetached(el) || protectedAncestors.has(el)) continue
    const tag = el.tagName?.toUpperCase()
    if (tag === 'HTML' || tag === 'BODY' || tag === 'MAIN' || tag === 'ARTICLE') continue

    const attrSignal = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`
    if (attrSignal.trim() && BOILERPLATE_ATTR_RE.test(attrSignal)) {
      const textLen = (el.textContent ?? '').replace(/\s+/g, ' ').trim().length
      if (textLen < 1800) {
        el.remove()
        removedNodes.add(el)
      }
    }
  }

  // 仅从命中“You might also like / 相关推荐”的标题节点向上追溯候选容器，消除无噪声标题页面在每个 div 上的重复子树扫描
  let scannedNoiseHeadings = 0
  for (const heading of Array.from(doc.querySelectorAll('h2, h3, h4'))) {
    if (scannedNoiseHeadings >= MAX_NOISE_HEADING_SCANS) break
    if (isDetached(heading)) continue
    const headingText = (heading.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!NOISE_SECTION_HEADING_RE.test(headingText)) continue
    scannedNoiseHeadings += 1

    const ancestorContainers: DomElementLike[] = []
    let cur = heading.parentNode ?? null
    while (cur) {
      const tag = cur.tagName?.toUpperCase()
      if (!tag || tag === 'HTML' || tag === 'BODY' || tag === 'MAIN' || tag === 'ARTICLE') break
      if (protectedAncestors.has(cur) || removedNodes.has(cur)) break
      if (tag === 'DIV' || tag === 'SECTION' || tag === 'UL') {
        ancestorContainers.push(cur)
      }
      cur = cur.parentNode ?? null
    }

    // 自外向内按文档顺序评估，仅当该标题为容器首个 h2/h3/h4 且体积受控或链接密度高时移除
    for (let i = ancestorContainers.length - 1; i >= 0; i -= 1) {
      const container = ancestorContainers[i]!
      if (isDetached(container)) break
      if (container.querySelector('h2, h3, h4') !== heading) continue
      const totalText = (container.textContent ?? '').replace(/\s+/g, ' ').trim().length
      const linkText = Array.from(container.querySelectorAll('a')).reduce<number>(
        (sum, a) => sum + (a.textContent ?? '').trim().length,
        0,
      )
      if (totalText < 1500 || (totalText > 0 && linkText / totalText > 0.35)) {
        container.remove()
        removedNodes.add(container)
        break
      }
    }
  }
}

function extractWithReadabilityFromDoc(
  doc: ReturnType<typeof parseHTML>['document'],
  url: string,
): { title?: string; siteName?: string; text: string } | null {
  try {
    // 注入 <base href> 供 Readability 补全相对链接
    if (url && /^https?:\/\//i.test(url) && doc.head && !doc.head.querySelector('base')) {
      const base = doc.createElement('base')
      base.setAttribute('href', url)
      doc.head.appendChild(base)
    }

    const reader = new Readability(doc as unknown as ConstructorParameters<typeof Readability>[0], {
      charThreshold: 120,
      keepClasses: false,
      maxElemsToParse: MAX_READABILITY_ELEMENTS,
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

function extractHtmlTitleFromDoc(doc: ReturnType<typeof parseHTML>['document']): string {
  try {
    const titleEl = doc.querySelector('title')
    const titleText = (titleEl?.textContent ?? '').trim()
    if (titleText) return titleText
  } catch {
    // 回退 og:title
  }
  return extractMetaFromDoc(doc, 'og:title')
}

/**
 * 复用已解析的 linkedom DOM 提取 meta 内容，消除重复解析与二次方正则回溯（ReDoS）。
 */
function extractMetaFromDoc(
  doc: ReturnType<typeof parseHTML>['document'],
  nameOrProp: string,
): string {
  const target = nameOrProp.toLowerCase()
  try {
    const metas = Array.from(doc.querySelectorAll('meta')) as Array<{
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

interface DomWalkNodeLike {
  nodeType: number
  nodeValue?: string | null
  tagName?: string
  lastChild?: DomWalkNodeLike | null
  previousSibling?: DomWalkNodeLike | null
}

const MARKDOWN_NOISE_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'TEMPLATE',
  'IFRAME',
  'CANVAS',
  'NAV',
  'FOOTER',
  'ASIDE',
  'FORM',
  'BUTTON',
])

const MARKDOWN_BLOCK_EXIT_TAGS = new Set([
  'P',
  'DIV',
  'SECTION',
  'LI',
  'TR',
  'BLOCKQUOTE',
  'PRE',
  'DT',
  'DD',
  'HEADER',
  'ARTICLE',
  'MAIN',
])

const MARKDOWN_HEADING_LEVELS: Readonly<Record<string, number>> = {
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  H5: 5,
  H6: 6,
}

const MARKDOWN_BLOCK_ENTER_TAGS = new Set([...MARKDOWN_BLOCK_EXIT_TAGS, 'UL', 'OL', 'TABLE'])

const MAX_READABILITY_DOM_DEPTH = 64
const MAX_READABILITY_ELEMENTS = 15_000
const MAX_READABILITY_DEPTH_ELEMENT_PRODUCT = 200_000

/**
 * 全树单遍迭代复杂度探测：同时监控最大深度、总元素数与深度×元素乘积；
 * 任一指标越界立即短路返回 true，保护 pruneBoilerplateDom 与 Readability 免受深树或宽深混合树同步冻结。
 */
function exceedsReadabilityComplexityBudget(
  root: DomWalkNodeLike,
  limits: {
    maxDepth?: number
    maxElements?: number
    maxDepthElementProduct?: number
  } = {},
): boolean {
  const maxDepthLimit = limits.maxDepth ?? MAX_READABILITY_DOM_DEPTH
  const maxElementsLimit = limits.maxElements ?? MAX_READABILITY_ELEMENTS
  const maxProductLimit = limits.maxDepthElementProduct ?? MAX_READABILITY_DEPTH_ELEMENT_PRODUCT
  const stack: Array<{ node: DomWalkNodeLike; depth: number }> = [{ node: root, depth: 0 }]
  let maxDepth = 0
  let elementCount = 0

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!
    if (depth > maxDepth) {
      maxDepth = depth
      if (maxDepth > maxDepthLimit) {
        return true
      }
    }
    if (node.nodeType === 1) {
      elementCount += 1
      if (elementCount > maxElementsLimit || maxDepth * elementCount > maxProductLimit) {
        return true
      }
    }
    const nextDepth = depth + 1
    for (let child = node.lastChild ?? null; child; child = child.previousSibling ?? null) {
      if (child.nodeType === 1 || child.nodeType === 9 || child.nodeType === 11) {
        stack.push({ node: child, depth: nextDepth })
      }
    }
  }
  return false
}

type DomWalkFrame =
  | { kind: 'node'; node: DomWalkNodeLike; depth: number }
  | { kind: 'exitHeading'; level: number }
  | { kind: 'exitBlock' }
  | { kind: 'exitCell' }

/**
 * 单遍显式栈迭代 DFS 将 DOM 子树序列化为简洁 Markdown 文本：
 * - O(N) 线性时间，无递归栈溢出，嵌套 <h1> 不产生二次方字符串放大
 * - 直接跳过 script/style/nav/aside 等噪音子树，零 DOM 变更
 */
function domNodeToCleanMarkdownText(root: DomWalkNodeLike): string {
  const out: string[] = []
  let headingParts: string[] | null = null
  const stack: DomWalkFrame[] = [{ kind: 'node', node: root, depth: 0 }]

  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'exitHeading') {
      const headingText = (headingParts ? headingParts.join('') : '')
        .replace(/[\s\u00A0]+/g, ' ')
        .trim()
      headingParts = null
      out.push(headingText ? `\n\n${'#'.repeat(frame.level)} ${headingText}\n\n` : '\n')
      continue
    }
    if (frame.kind === 'exitBlock') {
      if (!headingParts) out.push('\n\n')
      continue
    }
    if (frame.kind === 'exitCell') {
      if (headingParts) headingParts.push(' ')
      else out.push(' ')
      continue
    }

    const node = frame.node
    if (node.nodeType === 3) {
      const val = node.nodeValue
      if (val) {
        if (headingParts) headingParts.push(val)
        else out.push(val)
      }
      continue
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) {
      continue
    }

    const tag = node.nodeType === 1 ? (node.tagName ?? '').toUpperCase() : ''
    if (tag && MARKDOWN_NOISE_TAGS.has(tag)) {
      continue
    }
    if (tag === 'BR' || tag === 'HR') {
      if (headingParts) headingParts.push(' ')
      else out.push('\n')
      continue
    }
    if (tag === 'LI' && !headingParts) {
      out.push('\n- ')
    } else if (tag && MARKDOWN_BLOCK_ENTER_TAGS.has(tag)) {
      // 进入块级元素时插入换行/空格，避免父容器内文本或内联标签与子块级元素词元粘连
      if (headingParts) headingParts.push(' ')
      else out.push('\n')
    }

    const headingLevel = tag ? MARKDOWN_HEADING_LEVELS[tag] : undefined
    if (headingLevel !== undefined && !headingParts) {
      headingParts = []
      stack.push({ kind: 'exitHeading', level: headingLevel })
    } else if (tag === 'TD' || tag === 'TH') {
      stack.push({ kind: 'exitCell' })
    } else if (tag && MARKDOWN_BLOCK_EXIT_TAGS.has(tag) && !headingParts) {
      stack.push({ kind: 'exitBlock' })
    }

    const nextDepth = frame.depth + 1
    for (let child = node.lastChild ?? null; child; child = child.previousSibling ?? null) {
      stack.push({ kind: 'node', node: child, depth: nextDepth })
    }
  }

  return normalizeMarkdownLines(out.join(''))
}

function normalizeMarkdownLines(raw: string): string {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v\u00A0]+/g, ' ').trim())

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

export function htmlToCleanMarkdownText(fragment: string): string {
  // 通过 linkedom + 迭代 DFS 单遍完成噪音跳过与标题转换，彻底消除回溯正则与深层嵌套二次方开销
  try {
    const wrapped = /<html\b/i.test(fragment)
      ? fragment
      : `<!doctype html><html><body>${fragment}</body></html>`
    const { document } = parseHTML(wrapped)
    const root = (document.body ?? document) as unknown as DomWalkNodeLike
    return domNodeToCleanMarkdownText(root)
  } catch {
    let s = fragment
    s = s.replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    s = s.replace(/<li\b[^>]*>/gi, '\n- ')
    s = s.replace(/<\/(?:p|div|section|li|tr|blockquote|pre|dt|dd|header|article|main)>/gi, '\n\n')
    s = stripTags(s)
    s = decodeHtmlEntities(s)
    return normalizeMarkdownLines(s)
  }
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ')
}

export interface PinnedFetchOptions {
  method?: string
  body?: string | Uint8Array | Buffer
  rejectRedirects?: boolean
}

/**
 * 使用 Node 原生 http/https 并钉扎已校验的公网 IP（自定义 lookup + 保留 Host 与 TLS SNI），
 * 使 DNS 解析校验与 TCP 建连原子绑定，彻底阻断 DNS Rebinding（TOCTOU）攻击。
 */
export async function fetchWithPinnedIps(
  url: URL,
  pinnedIps: ReadonlyArray<{ address: string; family: 4 | 6 }>,
  headers: Record<string, string>,
  signal: AbortSignal,
  options?: PinnedFetchOptions,
): Promise<Response> {
  let lastErr: unknown
  for (let i = 0; i < pinnedIps.length; i += 1) {
    if (signal.aborted) {
      throw createAbortError()
    }
    try {
      return await fetchWithPinnedIp(url, pinnedIps[i]!, headers, signal, options)
    } catch (err) {
      lastErr = err
      if (
        signal.aborted ||
        (err instanceof Error &&
          (err.name === 'AbortError' || err.message === 'Redirect is not allowed'))
      ) {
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
  options?: PinnedFetchOptions,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError())
      return
    }
    const isHttps = url.protocol === 'https:'
    const transport = isHttps ? https : http
    // 剥离方括号与 FQDN 尾点（遵守 RFC 6066 SNI 规范）
    const sniHost = normalizeHostname(url.hostname)
    const method = (options?.method ?? 'GET').toUpperCase()
    const bodyBuf =
      options?.body !== undefined
        ? typeof options.body === 'string'
          ? Buffer.from(options.body, 'utf8')
          : Buffer.from(options.body)
        : undefined
    const reqHeaders: Record<string, string> = {
      'Accept-Encoding': 'identity',
      ...headers,
      Host: url.host,
    }
    if (
      bodyBuf !== undefined &&
      !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')
    ) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength)
    }
    const pinnedLookup = (
      _hostname: string,
      lookupOptions: unknown,
      callback?: (
        err: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void,
    ) => {
      if (typeof lookupOptions === 'function') {
        ;(lookupOptions as (err: null, address: string, family: number) => void)(
          null,
          pinnedIp.address,
          pinnedIp.family,
        )
        return
      }
      if (!callback) return
      if (
        lookupOptions &&
        typeof lookupOptions === 'object' &&
        'all' in lookupOptions &&
        lookupOptions.all
      ) {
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
        method,
        // 使用独立一次性连接，避免共享 globalAgent 按 host:port 跨 IP 复用旧 socket
        agent: false,
        headers: reqHeaders,
        lookup: pinnedLookup,
        ...(isHttps ? { servername: sniHost } : {}),
        autoSelectFamily: false,
      } as https.RequestOptions,
      (res) => {
        try {
          const rawStatus = res.statusCode ?? 500
          if (
            options?.rejectRedirects &&
            rawStatus >= 300 &&
            rawStatus < 400 &&
            res.headers.location
          ) {
            signal.removeEventListener('abort', onAbort)
            res.destroy()
            req.destroy()
            reject(new TypeError('Redirect is not allowed'))
            return
          }
          const resHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item)
            } else {
              resHeaders.set(k, v)
            }
          }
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
              const abortErr = createAbortError()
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
      reject(createAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })

    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    if (bodyBuf !== undefined) {
      req.end(bodyBuf)
    } else {
      req.end()
    }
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
      const numericRaw = dec ?? hex
      if (numericRaw !== undefined) {
        const code = Number.parseInt(numericRaw, dec !== undefined ? 10 : 16)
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
