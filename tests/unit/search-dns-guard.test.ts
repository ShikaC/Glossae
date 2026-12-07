import { describe, expect, it } from 'vitest'
import {
  createSearchDnsHostGuard,
  type DualStackDnsResolverLike,
  type OsDnsLookupAllLike,
} from '@main/windows/search-dns-guard'

function makeDnsError(code: string): NodeJS.ErrnoException {
  const err = new Error(`DNS ${code}`) as NodeJS.ErrnoException
  err.code = code
  return err
}

const publicLookup: OsDnsLookupAllLike = async () => [{ address: '93.184.216.34', family: 4 }]

describe('搜索视图双栈 + OS 联合 DNS 守卫（fail-closed）', () => {
  it('放行公网单/双栈站点，拦截单栈超时、SERVFAIL 拆分攻击以及 /etc/hosts 内网映射绕过', async () => {
    const nowMs = 1_000_000
    let resolverCreationCount = 0

    const normalGuard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 40,
      hasGlobalIpv6Route: () => true,
      lookupAll: publicLookup,
      createResolver: (): DualStackDnsResolverLike => {
        resolverCreationCount += 1
        return {
          resolve4: async () => ['93.184.216.34'],
          resolve6: async (host) => {
            if (host === 'ipv4-only.example') throw makeDnsError('ENODATA')
            return ['2606:2800:220:1:248:1893:25c8:1946']
          },
        }
      },
    })
    expect(await normalGuard.isHostBlocked('ipv4-only.example')).toBe(false)
    expect(await normalGuard.isHostBlocked('dual-stack.example')).toBe(false)
    expect(normalGuard.isCachedBlocked('ipv4-only.example')).toBe(false)
    expect(resolverCreationCount).toBe(1)

    // 攻击路径 1：c-ares 返回公网 IP，但 OS 解析（/etc/hosts）映射至 127.0.0.1 → 必须拦截并缓存
    const hostsBypassGuard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 40,
      blockedTtlMs: 30_000,
      hasGlobalIpv6Route: () => false,
      lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => ['93.184.216.34'],
        resolve6: async () => {
          throw makeDnsError('ENODATA')
        },
      }),
    })
    expect(await hostsBypassGuard.isHostBlocked('api.company.example')).toBe(true)
    expect(hostsBypassGuard.isCachedBlocked('api.company.example')).toBe(true)

    // 攻击路径 2：单栈延迟/SERVFAIL 拆分攻击（具备 IPv6 路由时严格 fail-closed）
    const delayV4Guard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 30,
      hasGlobalIpv6Route: () => true,
      lookupAll: publicLookup,
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: () => new Promise((resolve) => setTimeout(() => resolve(['127.0.0.1']), 80)),
        resolve6: async () => ['2606:2800:220:1:248:1893:25c8:1946'],
      }),
    })
    expect(await delayV4Guard.isHostBlocked('split-delay-v4.attacker')).toBe(true)

    const servfailGuard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 40,
      hasGlobalIpv6Route: () => true,
      lookupAll: publicLookup,
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => {
          throw makeDnsError('ESERVFAIL')
        },
        resolve6: async () => ['2606:2800:220:1:248:1893:25c8:1946'],
      }),
    })
    expect(await servfailGuard.isHostBlocked('split-servfail.attacker')).toBe(true)

    const delayV6Guard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 30,
      hasGlobalIpv6Route: () => true,
      lookupAll: publicLookup,
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => ['93.184.216.34'],
        resolve6: () => new Promise((resolve) => setTimeout(() => resolve(['::1']), 80)),
      }),
    })
    expect(await delayV6Guard.isHostBlocked('split-delay-v6.attacker')).toBe(true)
  })

  it('纯 IPv4 宿主允许 AAAA 超时/SERVFAIL 降级放行，macOS scutil 分流 VPN 遵循 OS 解析结果，高并发有界排队不误拦', async () => {
    // 1. 无全局 IPv6 路由且 v4 + OS 均返回公网 IPv4，路由器丢弃或 SERVFAIL AAAA 时正常放行
    const ipv4OnlyRouterGuard = createSearchDnsHostGuard({
      familyTimeoutMs: 30,
      hasGlobalIpv6Route: () => false,
      lookupAll: publicLookup,
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => ['93.184.216.34'],
        resolve6: async () => {
          throw makeDnsError('ESERVFAIL')
        },
      }),
    })
    expect(await ipv4OnlyRouterGuard.isHostBlocked('ipv4-router.example')).toBe(false)

    // 2. macOS scutil 分流 VPN：c-ares 双栈报 ECONNREFUSED，OS 解析器返回公网放行、返回内网拦截
    const scutilPublicGuard = createSearchDnsHostGuard({
      familyTimeoutMs: 40,
      hasGlobalIpv6Route: () => false,
      lookupAll: async (host) =>
        host === 'intranet.corp'
          ? [{ address: '10.0.0.8', family: 4 }]
          : [{ address: '93.184.216.34', family: 4 }],
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => {
          throw makeDnsError('ECONNREFUSED')
        },
        resolve6: async () => {
          throw makeDnsError('ECONNREFUSED')
        },
      }),
    })
    expect(await scutilPublicGuard.isHostBlocked('docs.example.com')).toBe(false)
    expect(await scutilPublicGuard.isHostBlocked('intranet.corp')).toBe(true)

    // 3. 并发超过 maxConcurrentChecks 时排队等待而不误拦；超出 maxQueuedChecks 时 fail-closed
    const queuedGuard = createSearchDnsHostGuard({
      familyTimeoutMs: 200,
      maxConcurrentChecks: 4,
      maxQueuedChecks: 16,
      hasGlobalIpv6Route: () => false,
      lookupAll: async () => {
        await new Promise((r) => setTimeout(r, 10))
        return [{ address: '93.184.216.34', family: 4 }]
      },
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => ['93.184.216.34'],
        resolve6: async () => {
          throw makeDnsError('ENODATA')
        },
      }),
    })
    const batchResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => queuedGuard.isHostBlocked(`cdn-${idx}.example.com`)),
    )
    expect(batchResults.every((blocked) => blocked === false)).toBe(true)

    const overflowGuard = createSearchDnsHostGuard({
      familyTimeoutMs: 50,
      maxConcurrentChecks: 1,
      maxQueuedChecks: 1,
      hasGlobalIpv6Route: () => false,
      lookupAll: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 30),
        ),
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: () => new Promise((resolve) => setTimeout(() => resolve(['93.184.216.34']), 30)),
        resolve6: async () => {
          throw makeDnsError('ENODATA')
        },
      }),
    })
    const [r1, r2, r3] = await Promise.all([
      overflowGuard.isHostBlocked('h1.example.com'),
      overflowGuard.isHostBlocked('h2.example.com'),
      overflowGuard.isHostBlocked('h3.example.com'),
    ])
    expect([r1, r2]).toEqual([false, false])
    expect(r3).toBe(true)
  })

  it('受限内网 IP 命中 30 秒缓存；断网 ECONNREFUSED/ETIMEOUT 与构造异常均不污染缓存并自动重建恢复', async () => {
    let nowMs = 1_000_000
    let evilQueries = 0
    const blockedCacheGuard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 40,
      blockedTtlMs: 30_000,
      hasGlobalIpv6Route: () => true,
      lookupAll: async () => [{ address: '127.0.0.1', family: 4 }],
      createResolver: (): DualStackDnsResolverLike => ({
        resolve4: async () => {
          evilQueries += 1
          return ['127.0.0.1']
        },
        resolve6: async () => {
          throw makeDnsError('ENODATA')
        },
      }),
    })
    expect(await blockedCacheGuard.isHostBlocked('evil-local.attacker')).toBe(true)
    expect(blockedCacheGuard.isCachedBlocked('evil-local.attacker')).toBe(true)
    expect(await blockedCacheGuard.isHostBlocked('evil-local.attacker')).toBe(true)
    expect(evilQueries).toBe(1)

    let createdResolvers = 0
    let networkRecovered = false
    let failMode: 'ECONNREFUSED' | 'ETIMEOUT' = 'ECONNREFUSED'
    const vpnGuard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 40,
      blockedTtlMs: 30_000,
      resolverRefreshMs: 30_000,
      hasGlobalIpv6Route: () => true,
      lookupAll: async () => {
        if (!networkRecovered) throw makeDnsError(failMode)
        return [{ address: '93.184.216.34', family: 4 }]
      },
      createResolver: (): DualStackDnsResolverLike => {
        createdResolvers += 1
        const healthyAtCreation = networkRecovered
        return {
          resolve4: async () => {
            if (!healthyAtCreation) throw makeDnsError(failMode)
            return ['93.184.216.34']
          },
          resolve6: async () => {
            if (!healthyAtCreation) throw makeDnsError(failMode)
            throw makeDnsError('ENODATA')
          },
        }
      },
    })

    expect(await vpnGuard.isHostBlocked('www.google.com')).toBe(true)
    expect(vpnGuard.isCachedBlocked('www.google.com')).toBe(false)
    expect(createdResolvers).toBe(1)

    nowMs += 1_000
    failMode = 'ETIMEOUT'
    expect(await vpnGuard.isHostBlocked('www.google.com')).toBe(true)
    expect(vpnGuard.isCachedBlocked('www.google.com')).toBe(false)
    expect(createdResolvers).toBe(2)

    nowMs += 1_000
    networkRecovered = true
    expect(await vpnGuard.isHostBlocked('www.google.com')).toBe(false)
    expect(createdResolvers).toBe(3)

    let syncThrow = true
    const syncThrowGuard = createSearchDnsHostGuard({
      now: () => nowMs,
      familyTimeoutMs: 40,
      hasGlobalIpv6Route: () => true,
      lookupAll: publicLookup,
      createResolver: (): DualStackDnsResolverLike => {
        if (syncThrow) throw new Error('c-ares init failed')
        return {
          resolve4: async () => ['93.184.216.34'],
          resolve6: async () => {
            throw makeDnsError('ENODATA')
          },
        }
      },
    })
    expect(await syncThrowGuard.isHostBlocked('recover-after-init-throw.example')).toBe(true)
    expect(syncThrowGuard.isCachedBlocked('recover-after-init-throw.example')).toBe(false)
    syncThrow = false
    expect(await syncThrowGuard.isHostBlocked('recover-after-init-throw.example')).toBe(false)
  })
})
