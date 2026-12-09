import dns from 'node:dns/promises'
import net from 'node:net'
import os from 'node:os'
import { isBlockedIpAddress, normalizeHostname } from '../platform/page-fetch'

/**
 * 搜索视图双栈 + OS 联合 DNS 安全守卫：
 * - 并行执行 c-ares 双栈查询（resolve4/resolve6）与操作系统解析器（dns.lookup all: true），
 *   消除与 Chromium WebContentsView 的解析器分裂（同步拦截 /etc/hosts 映射至回环/内网的 SSRF 绕过）
 * - 显式区分「正常解析」「明确无记录（ENODATA/ENOTFOUND）」与「超时/网络错误」：
 *   1) 任一解析源命中受限 IP 一律拦截并写入 30 秒缓存；
 *   2) 本机具备非链路本地 IPv6 路由时维持双栈严格 fail-closed，阻断单栈延迟/SERVFAIL 拆分攻击；
 *   3) 本机仅具备 IPv4 路由且 resolve4 与 OS 解析均返回全公网 IP 时，允许对 AAAA 超时/SERVFAIL 降级放行；
 *   4) macOS scutil 分流 VPN 导致 c-ares 双栈均失败时，若 OS 解析器明确返回全公网 IP 则按 OS 结果放行；
 * - 超过并发上限时采用有界 FIFO 队列排队等待，避免重型网页瞬时多域名子资源被误拦截
 */

export interface DualStackDnsResolverLike {
  resolve4(hostname: string): Promise<string[]>
  resolve6(hostname: string): Promise<string[]>
}

export type OsDnsLookupAllLike = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>

export interface SearchDnsHostGuardOptions {
  createResolver?: (timeoutMs: number) => DualStackDnsResolverLike
  lookupAll?: OsDnsLookupAllLike
  hasGlobalIpv6Route?: () => boolean
  now?: () => number
  familyTimeoutMs?: number
  blockedTtlMs?: number
  resolverRefreshMs?: number
  maxConcurrentChecks?: number
  maxQueuedChecks?: number
  maxBlockedCacheSize?: number
}

export interface ResolvedPublicIp {
  address: string
  family: 4 | 6
}

export interface SearchDnsHostGuard {
  isCachedBlocked(hostname: string): boolean
  isHostBlocked(hostname: string): Promise<boolean>
  resolveAllowedIps(hostname: string): Promise<ResolvedPublicIp[] | null>
}

type FamilyResolutionResult =
  { status: 'ok'; ips: string[] } | { status: 'no_record'; ips: [] } | { status: 'error'; ips: [] }

const NO_RECORD_DNS_CODES = new Set(['ENODATA', 'ENOTFOUND', 'NODATA', 'NOTFOUND'])

function isNoRecordDnsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as NodeJS.ErrnoException).code
  return typeof code === 'string' && NO_RECORD_DNS_CODES.has(code.toUpperCase())
}

function isLinkLocalOrLoopbackIpv6(rawAddress: string): boolean {
  const addr = rawAddress.trim().toLowerCase().split('%')[0] ?? ''
  if (!addr || addr === '::1' || addr === '::') return true
  // fe80::/10（fe80–febf）为链路本地地址，不可作为公网/跨网段路由
  return /^fe[89ab][0-9a-f]:/.test(addr)
}

function detectHostIpv6Route(): boolean {
  try {
    const interfaces = os.networkInterfaces()
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue
      for (const entry of entries) {
        if (entry.internal) continue
        if (entry.family === 'IPv6' && !isLinkLocalOrLoopbackIpv6(entry.address)) {
          return true
        }
      }
    }
    return false
  } catch {
    // 探测异常时按具备 IPv6 能力处理，保持严格双栈 fail-closed
    return true
  }
}

export function createSearchDnsHostGuard(options?: SearchDnsHostGuardOptions): SearchDnsHostGuard {
  const familyTimeoutMs = options?.familyTimeoutMs ?? 1_500
  const blockedTtlMs = options?.blockedTtlMs ?? 30_000
  const resolverRefreshMs = options?.resolverRefreshMs ?? 30_000
  const maxConcurrentChecks = options?.maxConcurrentChecks ?? 32
  const maxQueuedChecks = options?.maxQueuedChecks ?? 128
  const maxBlockedCacheSize = options?.maxBlockedCacheSize ?? 512
  const now = options?.now ?? (() => Date.now())
  const createResolver =
    options?.createResolver ?? ((timeout: number) => new dns.Resolver({ timeout, tries: 1 }))
  const lookupAll: OsDnsLookupAllLike =
    options?.lookupAll ?? ((hostname: string) => dns.lookup(hostname, { all: true }))
  const hasGlobalIpv6Route = options?.hasGlobalIpv6Route ?? detectHostIpv6Route

  const blockedDnsCache = new Map<string, number>()
  const inFlightDnsChecks = new Map<string, Promise<ResolvedPublicIp[] | null>>()
  let activeChecks = 0
  const waitQueue: Array<() => void> = []
  let resolver: DualStackDnsResolverLike | null = null
  let resolverCreatedAt = 0
  let resolverNeedsRefresh = true

  const getFreshResolver = (): DualStackDnsResolverLike => {
    const current = now()
    if (!resolver || resolverNeedsRefresh || current - resolverCreatedAt >= resolverRefreshMs) {
      resolver = createResolver(familyTimeoutMs)
      resolverCreatedAt = current
      resolverNeedsRefresh = false
    }
    return resolver
  }

  const acquireSlot = (): Promise<boolean> => {
    if (activeChecks < maxConcurrentChecks) {
      activeChecks += 1
      return Promise.resolve(true)
    }
    if (waitQueue.length >= maxQueuedChecks) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      let finished = false
      const grant = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        activeChecks += 1
        resolve(true)
      }
      const timer = setTimeout(() => {
        if (finished) return
        finished = true
        const idx = waitQueue.indexOf(grant)
        if (idx >= 0) waitQueue.splice(idx, 1)
        resolve(false)
      }, familyTimeoutMs * 2)
      waitQueue.push(grant)
    })
  }

  const releaseSlot = (): void => {
    activeChecks = Math.max(0, activeChecks - 1)
    while (activeChecks < maxConcurrentChecks && waitQueue.length > 0) {
      const next = waitQueue.shift()
      next?.()
    }
  }

  const resolveFamilyWithTimeout = (
    queryFactory: () => Promise<string[]>,
  ): Promise<FamilyResolutionResult> => {
    let query: Promise<string[]>
    try {
      query = queryFactory()
    } catch (err) {
      return Promise.resolve(
        isNoRecordDnsError(err) ? { status: 'no_record', ips: [] } : { status: 'error', ips: [] },
      )
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    return Promise.race<FamilyResolutionResult>([
      query
        .then((ips): FamilyResolutionResult => {
          const list = Array.isArray(ips) ? ips : []
          return list.length > 0 ? { status: 'ok', ips: list } : { status: 'no_record', ips: [] }
        })
        .catch((err): FamilyResolutionResult =>
          isNoRecordDnsError(err) ? { status: 'no_record', ips: [] } : { status: 'error', ips: [] },
        ),
      new Promise<FamilyResolutionResult>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'error', ips: [] }), familyTimeoutMs)
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
  }

  const isCachedBlocked = (rawHostname: string): boolean => {
    const hostname = normalizeHostname(rawHostname)
    if (!hostname) return true
    const blockedUntil = blockedDnsCache.get(hostname)
    if (blockedUntil === undefined) return false
    if (blockedUntil > now()) return true
    blockedDnsCache.delete(hostname)
    return false
  }

  const resolveAllowedIps = (rawHostname: string): Promise<ResolvedPublicIp[] | null> => {
    const hostname = normalizeHostname(rawHostname)
    if (!hostname) return Promise.resolve(null)
    if (net.isIP(hostname) !== 0) {
      if (isBlockedIpAddress(hostname)) return Promise.resolve(null)
      return Promise.resolve([{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }])
    }
    if (isCachedBlocked(hostname)) return Promise.resolve(null)

    const existing = inFlightDnsChecks.get(hostname)
    if (existing) return existing

    let settled = false
    const task = (async (): Promise<ResolvedPublicIp[] | null> => {
      let acquired = false
      try {
        acquired = await acquireSlot()
        if (!acquired) return null

        const activeResolver = getFreshResolver()
        const [v4, v6, osLookup] = await Promise.all([
          resolveFamilyWithTimeout(() => activeResolver.resolve4(hostname)),
          resolveFamilyWithTimeout(() => activeResolver.resolve6(hostname)),
          resolveFamilyWithTimeout(async () => {
            const records = await lookupAll(hostname)
            return records.map((rec) => rec.address)
          }),
        ])
        const ips = [...v4.ips, ...v6.ips, ...osLookup.ips]
        const hasBlockedIp = ips.some((ip) => isBlockedIpAddress(ip))
        const v4Error = v4.status === 'error'
        const v6Error = v6.status === 'error'

        if (v4Error || v6Error) {
          // 任一协议栈超时或出现网络层失败时立即标记重建 Resolver，跟随切网/VPN 变更
          resolverNeedsRefresh = true
        }

        let blocked: boolean
        if (hasBlockedIp || ips.length === 0 || osLookup.status === 'error') {
          // 命中受限 IP、所有解析源均无记录、或 OS 解析器异常时一律 fail-closed 拦截
          blocked = true
        } else if (v4Error && v6Error) {
          // macOS scutil 分流 VPN 场景下 c-ares 可能双栈报错，若 OS 解析器明确返回全公网 IP 则放行
          blocked = osLookup.status !== 'ok'
        } else if (v4Error) {
          // 仅 IPv4 失败（如单栈延迟/SERVFAIL 拆分攻击）严格 fail-closed
          blocked = true
        } else if (v6Error) {
          // 仅 IPv6 失败：本机具备 IPv6 路由时严格 fail-closed；纯 IPv4 宿主在 v4 与 OS 解析均返回公网 IP 时降级放行
          blocked = hasGlobalIpv6Route() || v4.status !== 'ok' || osLookup.status !== 'ok'
        } else {
          blocked = false
        }

        if (hasBlockedIp) {
          // 仅对明确解析到私网/回环/云元数据地址的域名缓存拦截，避免瞬时切网断连误封正常站点 30 秒
          if (blockedDnsCache.size >= maxBlockedCacheSize) blockedDnsCache.clear()
          blockedDnsCache.set(hostname, now() + blockedTtlMs)
        } else if (!blocked) {
          blockedDnsCache.delete(hostname)
        }

        if (blocked) {
          return null
        }

        const seen = new Set<string>()
        const resolved: ResolvedPublicIp[] = []
        // 优先保留 OS 解析顺序，补充 c-ares 公网地址作为双栈回退
        for (const ip of [...osLookup.ips, ...v4.ips, ...v6.ips]) {
          const clean = ip.trim()
          if (!clean || seen.has(clean) || isBlockedIpAddress(clean)) continue
          const ipVer = net.isIP(clean)
          if (ipVer !== 4 && ipVer !== 6) continue
          seen.add(clean)
          resolved.push({ address: clean, family: ipVer })
        }
        return resolved.length > 0 ? resolved : null
      } catch {
        resolverNeedsRefresh = true
        return null
      } finally {
        if (acquired) releaseSlot()
        settled = true
        inFlightDnsChecks.delete(hostname)
      }
    })()

    // 若前置步骤同步抛错，finally 已先执行，避免向 inFlightDnsChecks 写入永久残留条目
    if (!settled) {
      inFlightDnsChecks.set(hostname, task)
    }
    return task
  }

  const isHostBlocked = async (rawHostname: string): Promise<boolean> => {
    const allowed = await resolveAllowedIps(rawHostname)
    return allowed === null
  }

  return {
    isCachedBlocked,
    isHostBlocked,
    resolveAllowedIps,
  }
}
