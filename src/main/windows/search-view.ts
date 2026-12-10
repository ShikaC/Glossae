import { randomUUID } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { app, BrowserWindow, session, WebContentsView, type WebContents } from 'electron'
import type { Rect, SearchState, SelectionSnapshot } from '@contracts/types'
import { isBlockedPrivateHost, normalizeHostname } from '../platform/page-fetch'
import type { StructuredLogger } from '../services/logger'
import { isSafeExternalUrl } from './manager'
import { waitForConnectResponse } from './connect-tunnel'
import {
  createSearchDnsHostGuard,
  type ResolvedPublicIp,
  type SearchDnsHostGuard,
} from './search-dns-guard'

/**
 * 搜索窗口内置 WebContentsView 控制器（M1b）：
 * - 使用独立会话分区 persist:search，与系统浏览器 Cookie/登录态完全隔离，并显式拒绝全部 Web 敏感权限请求
 * - target=_blank / window.open 在同一视图内打开（AC-21）；拦截自动下载，避免页面未经确认唤起系统默认浏览器
 * - 监听加载进度、失败与崩溃，同步推送 SearchState；失败或空白起始页时隐藏视图以露出外壳错误页/起始页
 * - 监听搜索页内鼠标松开选区，构造 surface: 'search' 的 SelectionSnapshot 唤醒划词工具栏（AC-26）
 * - 关闭搜索窗口时释放 WebContentsView 内存，保留 persist:search Cookie；退出时清理临时缓存
 */

export const SEARCH_PARTITION = 'persist:search'
export const SEARCH_TOP_BAR_HEIGHT = 48
const MAX_EXTRACTED_HTML_CHARS = 2 * 1024 * 1024

const SEARCH_ISOLATED_WORLD_ID = 999

export interface SearchViewControllerOptions {
  onStatePatch: (patch: Partial<SearchState>) => void
  onPageSelection: (snapshot: SelectionSnapshot, pageUrl?: string) => void
  isDev?: boolean
  allowLoopbackForTest?: boolean
  logger?: StructuredLogger
}

let downloadHookInstalled = false
let pinnedProxyServer: http.Server | null = null
let pinnedProxyReadyPromise: Promise<void> | null = null
let activePolicyDelegate: {
  isAllowedSubresourceUrl: (rawUrl: string) => boolean
  allowLoopbackForTest: boolean
} | null = null

function parseConnectAuthority(rawAuthority: string): { host: string; port: number } | null {
  const trimmed = rawAuthority.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(`https://${trimmed}`)
    const host = normalizeHostname(parsed.hostname)
    const port = parsed.port ? Number(parsed.port) : 443
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  } catch {
    return null
  }
}

function parseUpstreamHttpProxy(proxySpec: string): { host: string; port: number } | null {
  const first = proxySpec
    .split(';')
    .map((s) => s.trim())
    .find(Boolean)
  if (!first) return null
  const match = /^PROXY\s+(.+)$/i.exec(first)
  if (!match) return null
  return parseConnectAuthority(match[1]!)
}

function dialPinnedIps(
  ips: readonly ResolvedPublicIp[],
  port: number,
  timeoutMs = 10_000,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let idx = 0
    const tryNext = () => {
      if (idx >= ips.length) {
        reject(new Error('All pinned IPs failed'))
        return
      }
      const candidate = ips[idx]!
      idx += 1
      const sock = net.connect({
        host: candidate.address,
        family: candidate.family,
        port,
      })
      const timer = setTimeout(() => {
        sock.destroy(new Error('Connect timeout'))
      }, timeoutMs)
      const onError = (err: Error) => {
        clearTimeout(timer)
        sock.removeListener('connect', onConnect)
        sock.destroy()
        if (idx < ips.length) {
          tryNext()
        } else {
          reject(err)
        }
      }
      const onConnect = () => {
        clearTimeout(timer)
        sock.removeListener('error', onError)
        resolve(sock)
      }
      sock.once('error', onError)
      sock.once('connect', onConnect)
    }
    tryNext()
  })
}

/**
 * 为搜索视图 persist:search 会话启动本机回环 DNS 钉扎正向代理：
 * - 直连时经双栈 + OS 守卫一次性解析公网 IP 后直接按 IP 建连，彻底消除 onBeforeRequest 与 Chromium 二次 DNS 之间的 DNS Rebinding（TOCTOU）窗口；
 * - 若系统已配置 HTTP 代理（如 Clash/企业代理），先拦截私网/云元数据目标再透明转发至上级代理，不破坏用户联网环境。
 */
function ensurePinnedSearchProxy(
  searchSession: Electron.Session,
  dnsGuard: SearchDnsHostGuard,
): Promise<void> {
  if (pinnedProxyReadyPromise) return pinnedProxyReadyPromise
  pinnedProxyReadyPromise = (async () => {
    const server = http.createServer((clientReq, clientRes) => {
      void (async () => {
        const delegate = activePolicyDelegate
        if (!clientReq.url || !delegate) {
          clientRes.writeHead(403)
          clientRes.end()
          return
        }
        let targetUrl: URL
        try {
          targetUrl = new URL(clientReq.url)
        } catch {
          clientRes.writeHead(400)
          clientRes.end()
          return
        }
        if (targetUrl.protocol !== 'http:') {
          clientRes.writeHead(403)
          clientRes.end()
          return
        }
        const host = normalizeHostname(targetUrl.hostname)
        const port = targetUrl.port ? Number(targetUrl.port) : 80
        if (!delegate.allowLoopbackForTest && isBlockedPrivateHost(host)) {
          clientRes.writeHead(403)
          clientRes.end()
          return
        }

        const upstreamSpec = await session.defaultSession
          .resolveProxy(targetUrl.toString())
          .catch(() => 'DIRECT')
        const upstreamProxy = parseUpstreamHttpProxy(upstreamSpec)

        if (upstreamProxy && !delegate.allowLoopbackForTest) {
          const blocked = await dnsGuard.isHostBlocked(host)
          if (blocked) {
            clientRes.writeHead(403)
            clientRes.end()
            return
          }
          const proxyReq = http.request(
            {
              host: upstreamProxy.host,
              port: upstreamProxy.port,
              method: clientReq.method,
              path: targetUrl.toString(),
              headers: clientReq.headers,
            },
            (proxyRes) => {
              clientRes.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
              proxyRes.pipe(clientRes)
            },
          )
          proxyReq.on('error', () => {
            if (!clientRes.headersSent) clientRes.writeHead(502)
            clientRes.end()
          })
          clientReq.pipe(proxyReq)
          return
        }

        const allowedIps = delegate.allowLoopbackForTest
          ? null
          : await dnsGuard.resolveAllowedIps(host)
        if (!delegate.allowLoopbackForTest && (!allowedIps || allowedIps.length === 0)) {
          clientRes.writeHead(403)
          clientRes.end()
          return
        }
        const pinned = allowedIps?.[0]
        const fwdHeaders = { ...clientReq.headers }
        delete fwdHeaders['proxy-connection']
        delete fwdHeaders['proxy-authorization']
        const fwdReq = http.request(
          {
            hostname: targetUrl.hostname,
            port,
            method: clientReq.method,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: fwdHeaders,
            agent: false,
            ...(pinned
              ? {
                  lookup: (
                    _h: string,
                    opts: unknown,
                    cb?: (
                      err: NodeJS.ErrnoException | null,
                      addr: string | Array<{ address: string; family: number }>,
                      fam?: number,
                    ) => void,
                  ) => {
                    if (typeof opts === 'function') {
                      ;(opts as (e: null, a: string, f: number) => void)(
                        null,
                        pinned.address,
                        pinned.family,
                      )
                      return
                    }
                    if (!cb) return
                    if (opts && typeof opts === 'object' && 'all' in opts && opts.all) {
                      cb(null, [{ address: pinned.address, family: pinned.family }])
                      return
                    }
                    cb(null, pinned.address, pinned.family)
                  },
                }
              : {}),
          } as http.RequestOptions,
          (fwdRes) => {
            clientRes.writeHead(fwdRes.statusCode ?? 502, fwdRes.headers)
            fwdRes.pipe(clientRes)
          },
        )
        fwdReq.on('error', () => {
          if (!clientRes.headersSent) clientRes.writeHead(502)
          clientRes.end()
        })
        clientReq.pipe(fwdReq)
      })().catch(() => {
        if (!clientRes.headersSent) clientRes.writeHead(502)
        clientRes.end()
      })
    })

    server.on('connect', (req, clientSocket, head) => {
      void (async () => {
        const delegate = activePolicyDelegate
        const target = parseConnectAuthority(req.url ?? '')
        if (!delegate || !target) {
          clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
          clientSocket.destroy()
          return
        }
        if (!delegate.allowLoopbackForTest && isBlockedPrivateHost(target.host)) {
          clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
          clientSocket.destroy()
          return
        }

        const upstreamSpec = await session.defaultSession
          .resolveProxy(`https://${target.host}:${target.port}/`)
          .catch(() => 'DIRECT')
        const upstreamProxy = parseUpstreamHttpProxy(upstreamSpec)

        if (upstreamProxy && !delegate.allowLoopbackForTest) {
          const blocked = await dnsGuard.isHostBlocked(target.host)
          if (blocked) {
            clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
            clientSocket.destroy()
            return
          }
          const proxySock = net.connect({ host: upstreamProxy.host, port: upstreamProxy.port })
          proxySock.once('connect', () => {
            const authHost = target.host.includes(':')
              ? `[${target.host}]:${target.port}`
              : `${target.host}:${target.port}`
            waitForConnectResponse(
              proxySock,
              Buffer.alloc(0),
              (ok, statusCode, remainder) => {
                if (!ok) {
                  const responseCode = statusCode === 407 ? 407 : statusCode === 403 ? 403 : 502
                  try {
                    clientSocket.write(
                      `HTTP/1.1 ${responseCode} ${
                        responseCode === 407
                          ? 'Proxy Authentication Required'
                          : responseCode === 403
                            ? 'Forbidden'
                            : 'Bad Gateway'
                      }\r\n\r\n`,
                    )
                  } catch {
                    // ignore write after close
                  }
                  clientSocket.destroy()
                  proxySock.destroy()
                  return
                }
                clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
                if (head && head.length > 0) {
                  proxySock.write(head)
                }
                if (remainder.length > 0) {
                  clientSocket.write(remainder)
                }
                proxySock.pipe(clientSocket)
                clientSocket.pipe(proxySock)
              },
              () => {
                proxySock.write(`CONNECT ${authHost} HTTP/1.1\r\nHost: ${authHost}\r\n\r\n`)
              },
            )
          })
          proxySock.on('error', () => {
            clientSocket.destroy()
          })
          proxySock.once('close', () => {
            clientSocket.destroy()
          })
          clientSocket.on('error', () => {
            proxySock.destroy()
          })
          clientSocket.once('close', () => {
            proxySock.destroy()
          })
          return
        }

        let upstreamSocket: net.Socket
        if (delegate.allowLoopbackForTest) {
          upstreamSocket = net.connect({ host: target.host, port: target.port })
          await new Promise<void>((resolve, reject) => {
            upstreamSocket.once('connect', () => resolve())
            upstreamSocket.once('error', (err) => reject(err))
          })
        } else {
          const allowedIps = await dnsGuard.resolveAllowedIps(target.host)
          if (!allowedIps || allowedIps.length === 0) {
            clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
            clientSocket.destroy()
            return
          }
          upstreamSocket = await dialPinnedIps(allowedIps, target.port)
        }

        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head && head.length > 0) {
          upstreamSocket.write(head)
        }
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        upstreamSocket.on('error', () => clientSocket.destroy())
        clientSocket.on('error', () => upstreamSocket.destroy())
      })().catch(() => {
        try {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        } catch {
          // ignore write after close
        }
        clientSocket.destroy()
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    pinnedProxyServer = server
    const addr = server.address()
    if (addr && typeof addr === 'object' && addr.port > 0) {
      const proxyRules = `http=127.0.0.1:${addr.port};https=127.0.0.1:${addr.port}`
      await searchSession.setProxy({
        proxyRules,
        proxyBypassRules: '<-loopback>',
      })
    }
    app.once('will-quit', () => {
      pinnedProxyServer?.close()
      pinnedProxyServer = null
    })
  })().catch(() => {
    pinnedProxyServer?.close()
    pinnedProxyServer = null
    pinnedProxyReadyPromise = null
  })
  return pinnedProxyReadyPromise
}

export class SearchViewController {
  private readonly onStatePatch: (patch: Partial<SearchState>) => void
  private readonly onPageSelection: (snapshot: SelectionSnapshot, pageUrl?: string) => void
  private readonly isDev: boolean
  private readonly allowLoopbackForTest: boolean
  private readonly logger?: StructuredLogger
  private view: WebContentsView | null = null
  private attachedWindow: BrowserWindow | null = null
  private overlayMode = true
  private bottomInset = 0
  private lastAttemptedUrl: string | null = null
  private selectionTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: SearchViewControllerOptions) {
    this.onStatePatch = options.onStatePatch
    this.onPageSelection = options.onPageSelection
    this.isDev = Boolean(options.isDev)
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest)
    this.logger = options.logger
  }

  private isAllowedHost(parsed: URL): boolean {
    const host = normalizeHostname(parsed.hostname)
    if (
      this.allowLoopbackForTest &&
      (host === '127.0.0.1' || host === 'localhost' || host === '::1')
    ) {
      return true
    }
    return !isBlockedPrivateHost(host)
  }

  private isAllowedNavigationUrl(rawUrl: string): boolean {
    if (!isSafeExternalUrl(rawUrl)) return false
    try {
      return this.isAllowedHost(new URL(rawUrl))
    } catch {
      return false
    }
  }

  private isAllowedSubresourceUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl)
      if (
        parsed.protocol === 'data:' ||
        parsed.protocol === 'blob:' ||
        parsed.protocol === 'about:'
      ) {
        return true
      }
      if (
        parsed.protocol !== 'http:' &&
        parsed.protocol !== 'https:' &&
        parsed.protocol !== 'ws:' &&
        parsed.protocol !== 'wss:'
      ) {
        return false
      }
      return this.isAllowedHost(parsed)
    } catch {
      return false
    }
  }

  private ensureDownloadPolicy(): void {
    // 始终将共享 partition 的网络策略委托指向当前最新实例，避免多实例/测试重建后旧闭包生效
    activePolicyDelegate = {
      isAllowedSubresourceUrl: (rawUrl: string) => this.isAllowedSubresourceUrl(rawUrl),
      allowLoopbackForTest: this.allowLoopbackForTest,
    }
    if (downloadHookInstalled) return
    downloadHookInstalled = true
    const searchSession = session.fromPartition(SEARCH_PARTITION)
    // 严格拒绝搜索页内的剪贴板/摄像头/麦克风/录屏/定位/通知等全部 Web 权限请求
    searchSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false)
    })
    searchSession.setPermissionCheckHandler(() => false)
    // 阻断搜索视图内任意公网网页发起的本机/内网/云元数据子资源（fetch/XHR/WebSocket/img/script）与 DNS 解析绕过
    // 使用双栈三态 c-ares Resolver 守卫，并配合本机回环 DNS 钉扎正向代理彻底消除 TOCTOU 重绑定窗口
    const dnsGuard = createSearchDnsHostGuard()
    if (!this.allowLoopbackForTest) {
      void ensurePinnedSearchProxy(searchSession, dnsGuard)
    }

    searchSession.webRequest.onBeforeRequest((details, callback) => {
      const delegate = activePolicyDelegate
      if (!delegate || !delegate.isAllowedSubresourceUrl(details.url)) {
        callback({ cancel: true })
        return
      }
      if (delegate.allowLoopbackForTest) {
        callback({ cancel: false })
        return
      }
      let hostname: string
      try {
        const parsed = new URL(details.url)
        if (
          parsed.protocol !== 'http:' &&
          parsed.protocol !== 'https:' &&
          parsed.protocol !== 'ws:' &&
          parsed.protocol !== 'wss:'
        ) {
          callback({ cancel: false })
          return
        }
        hostname = normalizeHostname(parsed.hostname)
      } catch {
        callback({ cancel: true })
        return
      }
      if (!hostname || net.isIP(hostname) !== 0) {
        callback({ cancel: false })
        return
      }
      if (dnsGuard.isCachedBlocked(hostname)) {
        callback({ cancel: true })
        return
      }
      void dnsGuard
        .isHostBlocked(hostname)
        .then((blocked) => {
          callback({ cancel: blocked })
        })
        .catch(() => {
          callback({ cancel: true })
        })
    })
    // 禁止第三方网页通过自动下载事件未经确认唤起系统默认浏览器
    searchSession.on('will-download', (event) => {
      event.preventDefault()
    })
  }

  attachToWindow(win: BrowserWindow): WebContentsView {
    this.ensureDownloadPolicy()

    if (this.view && this.attachedWindow === win && !win.isDestroyed()) {
      this.syncBounds()
      return this.view
    }

    if (this.view) {
      this.detachAndDestroy()
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: SEARCH_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: this.isDev,
        webviewTag: false,
        navigateOnDragDrop: false,
      },
    })

    const wc = view.webContents
    // 禁止第三方搜索网页经由 WebRTC 探测本机/局域网接口 IP
    if (typeof wc.setWebRTCIPHandlingPolicy === 'function') {
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    }
    this.view = view
    this.attachedWindow = win
    win.contentView.addChildView(view)

    this.bindWebContentsEvents(win, wc)
    this.syncBounds()
    return view
  }

  async loadUrl(win: BrowserWindow, url: string): Promise<void> {
    if (!this.isAllowedNavigationUrl(url)) {
      this.overlayMode = true
      this.bottomInset = 0
      this.syncBounds()
      // 拒绝受限或非法地址时保留上一次合法 lastUrl，避免污染外部打开或重试目标
      this.onStatePatch({ loading: false, failed: true, reason: 'load' })
      return
    }
    const view = this.attachToWindow(win)
    if (!this.allowLoopbackForTest && pinnedProxyReadyPromise) {
      await pinnedProxyReadyPromise.catch(() => undefined)
    }
    this.lastAttemptedUrl = url
    this.overlayMode = false
    this.bottomInset = 0
    this.syncBounds()

    try {
      await view.webContents.loadURL(url)
    } catch (err) {
      if (this.view !== view) return
      const code = (err as { code?: string; errno?: number })?.errno
      // ERR_ABORTED (-3) 属于用户点击停止或发起新导航的正常中止，不视为错误
      if (code === -3) return
      this.overlayMode = true
      this.syncBounds()
      this.onStatePatch({
        loading: false,
        failed: true,
        reason: 'load',
      })
    }
  }

  showBlankOverlay(): void {
    this.overlayMode = true
    this.syncBounds()
  }

  navigate(action: 'back' | 'forward' | 'reload' | 'stop'): void {
    const wc = this.view?.webContents
    if (!wc || wc.isDestroyed()) return

    switch (action) {
      case 'back':
        if (wc.navigationHistory.canGoBack()) {
          this.overlayMode = false
          this.bottomInset = 0
          this.syncBounds()
          wc.navigationHistory.goBack()
        }
        break
      case 'forward':
        if (wc.navigationHistory.canGoForward()) {
          this.overlayMode = false
          this.bottomInset = 0
          this.syncBounds()
          wc.navigationHistory.goForward()
        }
        break
      case 'reload': {
        this.overlayMode = false
        this.bottomInset = 0
        this.syncBounds()
        const currentUrl = wc.getURL()
        if (!isSafeExternalUrl(currentUrl) && this.lastAttemptedUrl && this.attachedWindow) {
          void this.loadUrl(this.attachedWindow, this.lastAttemptedUrl)
        } else {
          wc.reload()
        }
        break
      }
      case 'stop':
        wc.stop()
        this.onStatePatch({ loading: false })
        break
    }
  }

  setBottomInset(px: number): void {
    this.bottomInset = Math.max(0, Math.round(px))
    this.syncBounds()
  }

  syncBounds(): void {
    if (!this.view || !this.attachedWindow || this.attachedWindow.isDestroyed()) return
    if (this.overlayMode) {
      this.view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
      return
    }
    const [width, height] = this.attachedWindow.getContentSize()
    const available = Math.max(0, (height ?? 0) - SEARCH_TOP_BAR_HEIGHT)
    const effectiveInset = Math.min(this.bottomInset, Math.max(0, available - 120))
    this.view.setBounds({
      x: 0,
      y: SEARCH_TOP_BAR_HEIGHT,
      width: Math.max(0, width ?? 0),
      height: Math.max(0, available - effectiveInset),
    })
  }

  detachAndDestroy(): void {
    if (this.selectionTimer) {
      clearTimeout(this.selectionTimer)
      this.selectionTimer = null
    }
    if (this.view && this.attachedWindow && !this.attachedWindow.isDestroyed()) {
      try {
        this.attachedWindow.contentView.removeChildView(this.view)
      } catch {
        // 忽略已移除的视图
      }
    }
    if (this.view) {
      try {
        const wc = this.view.webContents as WebContents & { close?: () => void }
        if (!wc.isDestroyed()) {
          wc.stop()
          wc.close?.()
        }
      } catch {
        // 忽略销毁阶段异常
      }
    }
    this.view = null
    this.attachedWindow = null
    this.overlayMode = true
    this.bottomInset = 0
  }

  async clearSessionData(): Promise<void> {
    this.detachAndDestroy()
    const searchSession = session.fromPartition(SEARCH_PARTITION)
    await searchSession.clearStorageData()
    await searchSession.clearCache()
  }

  async clearCacheOnQuit(): Promise<void> {
    try {
      await session.fromPartition(SEARCH_PARTITION).clearCache()
    } catch {
      // 退出清理缓存失败不阻断退出
    }
  }

  private bindWebContentsEvents(win: BrowserWindow, wc: WebContents): void {
    // target=_blank 与 window.open 在同一视图内打开（AC-21），且拦截内网与非法协议地址
    wc.setWindowOpenHandler(({ url }) => {
      if (this.isAllowedNavigationUrl(url) && !wc.isDestroyed() && !win.isDestroyed()) {
        void this.loadUrl(win, url).catch(() => undefined)
      }
      return { action: 'deny' }
    })

    // 仅允许公网 http/https 导航、重定向与子帧导航（测试模式放行本机回环）
    wc.on('will-navigate', (event, targetUrl) => {
      if (!this.isAllowedNavigationUrl(targetUrl)) {
        event.preventDefault()
      }
    })
    wc.on('will-redirect', (event, targetUrl) => {
      if (!this.isAllowedNavigationUrl(targetUrl)) {
        event.preventDefault()
      }
    })
    wc.on('will-frame-navigate', (event) => {
      if (event.url && event.url !== 'about:blank' && !this.isAllowedNavigationUrl(event.url)) {
        event.preventDefault()
      }
    })
    wc.on('will-attach-webview', (event) => {
      event.preventDefault()
    })

    const syncNavigationMeta = () => {
      if (wc.isDestroyed()) return
      const currentUrl = wc.getURL()
      const safeUrl = isSafeExternalUrl(currentUrl) ? currentUrl : undefined
      this.onStatePatch({
        ...(safeUrl ? { url: safeUrl, lastUrl: safeUrl } : {}),
        ...(safeUrl ? { title: wc.getTitle() } : {}),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      })
    }

    wc.on('did-start-loading', () => {
      this.onStatePatch({ loading: true, failed: false, reason: undefined })
    })

    wc.on('did-stop-loading', () => {
      this.onStatePatch({ loading: false })
      syncNavigationMeta()
    })

    wc.on('did-navigate', () => {
      if (this.bottomInset !== 0) {
        this.bottomInset = 0
        this.syncBounds()
      }
      syncNavigationMeta()
    })

    wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame && this.bottomInset !== 0) {
        this.bottomInset = 0
        this.syncBounds()
      }
      syncNavigationMeta()
    })

    wc.on('page-title-updated', (_event, title) => {
      this.onStatePatch({ title })
    })

    wc.on('did-fail-load', (_event, errorCode, _errorDesc, validatedUrl, isMainFrame) => {
      if (this.view?.webContents !== wc || !isMainFrame || errorCode === -3) return
      this.overlayMode = true
      this.bottomInset = 0
      this.syncBounds()
      const safeFailedUrl =
        validatedUrl && this.isAllowedNavigationUrl(validatedUrl) ? validatedUrl : ''
      this.onStatePatch({
        loading: false,
        failed: true,
        reason: 'load',
        ...(safeFailedUrl ? { url: safeFailedUrl, lastUrl: safeFailedUrl } : {}),
      })
      this.logger?.warn('search', {
        code: 'E_NETWORK_UNAVAILABLE',
        message: `search page load failed code=${String(errorCode)}`,
      })
    })

    wc.on('render-process-gone', () => {
      if (this.view?.webContents !== wc) return
      this.overlayMode = true
      this.bottomInset = 0
      this.syncBounds()
      this.onStatePatch({
        loading: false,
        failed: true,
        reason: 'crash',
      })
      this.logger?.warn('search', {
        code: 'E_RENDERER_TIMEOUT',
        message: 'search WebContentsView render-process-gone',
      })
    })

    // AC-26：搜索页内选中文字后唤醒划词工具栏
    wc.on('input-event', (_event, inputEvent) => {
      if (inputEvent.type === 'mouseUp') {
        if (this.selectionTimer) clearTimeout(this.selectionTimer)
        this.selectionTimer = setTimeout(() => {
          void this.inspectSearchViewSelection(win, wc)
        }, 45)
      }
    })
  }

  /**
   * 从搜索页 WebContentsView 读取当前选区文本与屏幕坐标，唤醒划词工具栏（AC-26）。
   */
  async inspectSearchViewSelection(win: BrowserWindow, wc?: WebContents): Promise<boolean> {
    const targetWc = wc ?? this.view?.webContents
    if (!targetWc || targetWc.isDestroyed() || win.isDestroyed() || !win.isVisible()) {
      return false
    }

    try {
      const result = (await targetWc.executeJavaScriptInIsolatedWorld(
        SEARCH_ISOLATED_WORLD_ID,
        [
          {
            code: `(() => {
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed) return null;
          const rawText = sel.toString().trim();
          if (!rawText) return null;
          // 隔离世界内截断超长选区与标题，防止恶意外部页面制造千万级字符引发主进程内存尖峰
          const text = rawText.length > 100000 ? rawText.slice(0, 100000) : rawText;
          const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
          const rect = range ? range.getBoundingClientRect() : null;
          const rawTitle = document.title || '';
          return {
            text,
            rect: rect ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : null,
            title: rawTitle.length > 512 ? rawTitle.slice(0, 512) : rawTitle,
            url: location.href || '',
          };
        })()`,
          },
        ],
        false,
      )) as {
        text: string
        rect: Rect | null
        title: string
        url: string
      } | null

      if (!result || !result.text.trim() || win.isDestroyed() || !win.isVisible()) {
        return false
      }
      if (
        result.rect &&
        (!Number.isFinite(result.rect.x) ||
          !Number.isFinite(result.rect.y) ||
          !Number.isFinite(result.rect.width) ||
          !Number.isFinite(result.rect.height))
      ) {
        result.rect = null
      }

      const contentBounds = win.getContentBounds()
      const bounds: Rect = result.rect
        ? {
            x: Math.round(contentBounds.x + result.rect.x),
            y: Math.round(contentBounds.y + SEARCH_TOP_BAR_HEIGHT + result.rect.y),
            width: Math.max(12, Math.round(result.rect.width)),
            height: Math.max(18, Math.round(result.rect.height)),
          }
        : {
            x: Math.round(contentBounds.x + contentBounds.width / 2),
            y: Math.round(contentBounds.y + SEARCH_TOP_BAR_HEIGHT + 80),
            width: 12,
            height: 18,
          }

      const snapshot: SelectionSnapshot = {
        id: randomUUID(),
        text: result.text,
        sourceApp: 'Glossae Search',
        sourceAppId: 'com.glossae.search',
        ...(result.title ? { windowTitle: result.title } : {}),
        surface: 'search',
        bounds,
        capturedAt: new Date().toISOString(),
      }

      this.onPageSelection(snapshot, result.url || undefined)
      return true
    } catch {
      return false
    }
  }

  /**
   * M3：只读获取当前搜索页清洗后的渲染 DOM HTML、URL 与标题（克隆节点并在副本上剔除隐藏元素与脚本，绝不修改原页面）。
   */
  async extractCurrentHtml(): Promise<{ html: string; url: string; title: string }> {
    const wc = this.view?.webContents
    if (!wc || wc.isDestroyed()) {
      throw new Error('搜索页面视图尚未就绪')
    }
    const payload = (await wc.executeJavaScriptInIsolatedWorld(
      SEARCH_ISOLATED_WORLD_ID,
      [
        {
          code: `(() => {
        const root = document.documentElement;
        if (!root) return { html: '', url: location.href || '', title: document.title || '' };
        const clone = root.cloneNode(true);
        const liveEls = root.querySelectorAll('*');
        const cloneEls = clone.querySelectorAll('*');
        const toRemove = [];
        const len = Math.min(liveEls.length, cloneEls.length);
        for (let i = 0; i < len; i++) {
          const live = liveEls[i];
          const c = cloneEls[i];
          const tag = live.tagName;
          if (
            tag === 'SCRIPT' ||
            tag === 'STYLE' ||
            tag === 'NOSCRIPT' ||
            tag === 'TEMPLATE' ||
            tag === 'SVG' ||
            tag === 'IFRAME'
          ) {
            toRemove.push(c);
            continue;
          }
          if (live.hasAttribute('hidden') || live.getAttribute('aria-hidden') === 'true') {
            toRemove.push(c);
            continue;
          }
          try {
            const st = window.getComputedStyle(live);
            if (st && (st.display === 'none' || st.visibility === 'hidden')) {
              toRemove.push(c);
            }
          } catch {}
        }
        for (const node of toRemove) node.remove();
        const rawHtml = clone.outerHTML || '';
        return {
          html: rawHtml.length > ${MAX_EXTRACTED_HTML_CHARS} ? rawHtml.slice(0, ${MAX_EXTRACTED_HTML_CHARS}) : rawHtml,
          url: location.href || '',
          title: document.title || '',
        };
      })()`,
        },
      ],
      false,
    )) as { html: string; url: string; title: string }
    return payload
  }
}
