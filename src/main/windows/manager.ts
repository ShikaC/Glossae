import path from 'node:path'
import {
  app,
  BrowserWindow,
  nativeTheme,
  screen,
  shell,
  type BrowserWindowConstructorOptions,
} from 'electron'
import { isSendAllowedForSurface, type SendChannel, type WindowSurface } from '@contracts/channels'
import type { IpcSendMap } from '@contracts/ipc'
import type {
  ContextSnapshot,
  Rect,
  ResultOpenPayload,
  RuntimeConfigView,
  SelectionSnapshot,
  SettingsSection,
} from '@contracts/types'
import { computeFloatingWindowPosition } from '@core/context/placement'
import type { IpcSenderContext } from '../ipc/router'
import type { StructuredLogger } from '../services/logger'

/**
 * 7 窗口表面统一生命周期管理器。
 * 遵循 PROJECT-SPEC.md 6.5–6.8、7.4、8.4、8.7 与 8.13：
 * - 所有窗口均启用 contextIsolation: true、nodeIntegration: false、sandbox: true
 * - 生产模式关闭 DevTools，阻断外壳导航，setWindowOpenHandler 仅放行 http/https 至系统浏览器
 * - 单实例窗口（settings / knowledge / review / result / search / toolbar）关闭时隐藏并保留会话状态
 */

const SHELL_CSP_PROD =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'"

interface WindowSizeSpec {
  width: number
  height: number
  minWidth?: number
  minHeight?: number
  frame: boolean
  transparent?: boolean
  alwaysOnTop?: boolean
  resizable: boolean
}

const SURFACE_SPECS: Readonly<Record<WindowSurface, WindowSizeSpec>> = {
  settings: {
    width: 880,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    frame: true,
    resizable: true,
  },
  toolbar: {
    width: 416,
    height: 260,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
  },
  result: {
    width: 560,
    height: 440,
    minWidth: 420,
    minHeight: 320,
    frame: false,
    transparent: true,
    alwaysOnTop: false,
    resizable: true,
  },
  search: {
    width: 720,
    height: 560,
    minWidth: 480,
    minHeight: 360,
    frame: false,
    alwaysOnTop: true,
    resizable: true,
  },
  knowledge: {
    width: 960,
    height: 640,
    minWidth: 720,
    minHeight: 480,
    frame: true,
    resizable: true,
  },
  review: {
    width: 720,
    height: 720,
    minWidth: 560,
    minHeight: 520,
    frame: true,
    resizable: true,
  },
  capture: {
    width: 800,
    height: 600,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
  },
}

interface ManagedWindowEntry {
  surface: WindowSurface
  window: BrowserWindow
  loaded: boolean
  loadCount: number
  pendingSends: Array<{ channel: SendChannel; payload: unknown }>
}

export interface WindowManagerOptions {
  preloadPath: string
  rendererHtmlPath: string
  rendererDevUrl?: string
  isDev: boolean
  logger?: StructuredLogger
  onResultPanelReloaded?: () => void
  onToolbarReloaded?: () => void
}

export class WindowManager {
  private readonly options: WindowManagerOptions
  private readonly singleWindows = new Map<WindowSurface, ManagedWindowEntry>()
  private readonly senderToSurface = new Map<number, WindowSurface>()
  private currentSettingsSection: SettingsSection = 'general'
  private isQuitting = false
  private resultPinned = false
  private onResultPanelReloaded?: () => void
  private onToolbarReloaded?: () => void

  constructor(options: WindowManagerOptions) {
    this.options = options
    this.onResultPanelReloaded = options.onResultPanelReloaded
    this.onToolbarReloaded = options.onToolbarReloaded
    nativeTheme.on('updated', () => {
      const bg = nativeTheme.shouldUseDarkColors ? '#11141a' : '#f7f8fa'
      for (const [surface, entry] of this.singleWindows.entries()) {
        if (!SURFACE_SPECS[surface].transparent && !entry.window.isDestroyed()) {
          entry.window.setBackgroundColor(bg)
        }
      }
    })
  }

  setReloadCallbacks(callbacks: {
    onResultPanelReloaded?: () => void
    onToolbarReloaded?: () => void
  }): void {
    this.onResultPanelReloaded = callbacks.onResultPanelReloaded
    this.onToolbarReloaded = callbacks.onToolbarReloaded
  }

  markQuitting(): void {
    this.isQuitting = true
  }

  /**
   * 依据 IPC event.sender.id 解析发送方上下文（供 IpcRouter 执行白名单校验）。
   */
  resolveSenderContext(senderId: number): IpcSenderContext | null {
    const surface = this.senderToSurface.get(senderId)
    if (!surface) return null
    return {
      senderId,
      surface,
      ...(surface === 'capture' ? { isActiveCaptureOwner: true } : {}),
    }
  }

  /**
   * 打开并聚焦设置窗口；窗口尚未加载完成时将 settings:navigate 排队至 did-finish-load。
   */
  openSettings(section: SettingsSection = 'general'): BrowserWindow {
    this.currentSettingsSection = section
    const entry = this.ensureSingleWindow('settings', { show: true })
    if (entry.window.isMinimized()) {
      entry.window.restore()
    }
    if (process.platform === 'darwin') {
      app.focus({ steal: true })
    }
    entry.window.show()
    entry.window.focus()
    this.sendToEntry(entry, 'settings:navigate', { section })
    return entry.window
  }

  /**
   * 获取或创建指定表面的窗口骨架（用于 M0 验证与后续里程碑复用）。
   */
  openSurfaceSkeleton(surface: Exclude<WindowSurface, 'capture'>): BrowserWindow {
    const entry = this.ensureSingleWindow(surface, { show: true })
    if (entry.window.isMinimized()) {
      entry.window.restore()
    }
    if (surface === 'toolbar' || surface === 'result' || surface === 'search') {
      entry.window.showInactive()
    } else {
      entry.window.show()
      entry.window.focus()
    }
    return entry.window
  }

  /**
   * 静默预热工具栏与结果面板窗口（不显示），确保首次划词时 20ms 内弹出且无冷加载闪烁。
   */
  prewarmFloatingWindows(): void {
    this.ensureSingleWindow('toolbar', { show: false })
    this.ensureSingleWindow('result', { show: false })
  }

  /**
   * 在选区附近以 showInactive() 显示悬浮工具栏（不抢焦点），并推送选区与语境快照。
   */
  showToolbarAt(selection: SelectionSnapshot, context: ContextSnapshot): BrowserWindow {
    this.hideUnfocusedSettingsOnMac()
    const entry = this.ensureSingleWindow('toolbar', { show: false })
    this.positionNearAnchor(entry.window, selection.bounds, 'belowCenter')
    if (process.platform === 'darwin') {
      entry.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      entry.window.setAlwaysOnTop(true, 'pop-up-menu')
    } else {
      entry.window.setAlwaysOnTop(true, 'floating')
    }
    this.sendToEntry(entry, 'selection:changed', selection)
    this.sendToEntry(entry, 'context:changed', context)
    entry.window.showInactive()
    return entry.window
  }

  /**
   * 隐藏悬浮工具栏并向工具栏发送 toolbar:hide。
   */
  hideToolbar(selectionId: string): void {
    const entry = this.singleWindows.get('toolbar')
    if (!entry || entry.window.isDestroyed()) return
    this.sendToEntry(entry, 'toolbar:hide', { selectionId })
    entry.window.hide()
  }

  isToolbarVisible(): boolean {
    const entry = this.singleWindows.get('toolbar')
    return Boolean(entry && !entry.window.isDestroyed() && entry.window.isVisible())
  }

  isToolbarFocused(): boolean {
    const entry = this.singleWindows.get('toolbar')
    return Boolean(entry && !entry.window.isDestroyed() && entry.window.isFocused())
  }

  isPointInsideToolbar(pt: { x: number; y: number }): boolean {
    const entry = this.singleWindows.get('toolbar')
    if (!entry || entry.window.isDestroyed() || !entry.window.isVisible()) return false
    const b = entry.window.getBounds()
    return pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height
  }

  /**
   * 以 showInactive() 打开结果面板（首次出现不抢焦点，AC-11），贴近选区定位并推送 result:open。
   * 默认采用普通窗口层级（不常驻置顶），切到其他应用时自然退至后台保留会话；
   * 用户可通过标题栏图钉按钮按需开启/关闭置顶。
   */
  openResultPanel(payload: ResultOpenPayload, anchorBounds?: Rect): BrowserWindow {
    this.hideUnfocusedSettingsOnMac()
    const entry = this.ensureSingleWindow('result', { show: false })
    if (!entry.window.isVisible() || payload.requestKind === 'first') {
      this.positionNearAnchor(entry.window, anchorBounds, 'bottomRight')
    }
    this.applyResultPinnedState(entry.window)
    this.sendToEntry(entry, 'result:open', payload)
    entry.window.showInactive()
    // 普通窗口层级下短暂前置到当前阅读窗口之上，随后立即恢复普通层级，确保切走时自然退至后台
    if (!this.resultPinned && !entry.window.isDestroyed()) {
      entry.window.setAlwaysOnTop(true, 'normal')
      entry.window.setAlwaysOnTop(false)
    }
    return entry.window
  }

  setResultPinned(pinned: boolean): boolean {
    this.resultPinned = pinned
    const entry = this.singleWindows.get('result')
    if (entry && !entry.window.isDestroyed()) {
      this.applyResultPinnedState(entry.window)
    }
    return this.resultPinned
  }

  private applyResultPinnedState(win: BrowserWindow): void {
    if (this.resultPinned) {
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
        win.setAlwaysOnTop(true, 'floating')
      } else {
        win.setAlwaysOnTop(true, 'floating')
      }
    } else {
      win.setAlwaysOnTop(false)
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(false)
      }
    }
  }

  hideResultPanel(): void {
    const entry = this.singleWindows.get('result')
    if (!entry || entry.window.isDestroyed()) return
    entry.window.hide()
  }

  /**
   * macOS 上当用户已在其他应用中工作、设置窗口仅停留在后台（未聚焦）时，
   * 呼出浮层或点击结果面板前先静默隐藏该后台设置窗口，防止系统激活进程时把设置窗口拉到前台。
   */
  private hideUnfocusedSettingsOnMac(): void {
    if (process.platform !== 'darwin' || process.env.GLOSSAE_E2E_HOOKS === '1') return
    const settingsEntry = this.singleWindows.get('settings')
    if (
      settingsEntry &&
      !settingsEntry.window.isDestroyed() &&
      settingsEntry.window.isVisible() &&
      !settingsEntry.window.isFocused()
    ) {
      settingsEntry.window.hide()
    }
  }

  private positionNearAnchor(
    win: BrowserWindow,
    anchorBounds?: Rect,
    align: 'bottomRight' | 'belowCenter' = 'bottomRight',
  ): void {
    const cursor = screen.getCursorScreenPoint()
    const anchor: Rect = anchorBounds ?? { x: cursor.x, y: cursor.y, width: 12, height: 18 }
    const display = screen.getDisplayNearestPoint({ x: anchor.x, y: anchor.y })
    const [width, height] = win.getSize()
    const pos = computeFloatingWindowPosition({
      anchorBounds: anchor,
      windowSize: { width: width ?? 416, height: height ?? 320 },
      workArea: display.workArea,
      align,
    })
    win.setPosition(pos.x, pos.y, false)
  }

  getWindow(surface: WindowSurface): BrowserWindow | null {
    const entry = this.singleWindows.get(surface)
    if (!entry || entry.window.isDestroyed()) return null
    return entry.window
  }

  /**
   * 按 8.5 规则向除 settings 外的所有已打开窗口广播 RuntimeConfigView。
   */
  broadcastRuntimeConfig(config: RuntimeConfigView): void {
    for (const [surface, entry] of this.singleWindows.entries()) {
      if (surface === 'settings') continue
      if (entry.window.isDestroyed()) continue
      this.sendToEntry(entry, 'app:runtimeConfigChanged', config)
    }
  }

  sendToSurface<C extends SendChannel>(
    surface: WindowSurface,
    channel: C,
    payload: IpcSendMap[C],
  ): boolean {
    const entry = this.singleWindows.get(surface)
    if (!entry || entry.window.isDestroyed()) return false
    return this.sendToEntry(entry, channel, payload)
  }

  destroyAll(): void {
    this.isQuitting = true
    for (const entry of this.singleWindows.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.destroy()
      }
    }
    this.singleWindows.clear()
    this.senderToSurface.clear()
  }

  private ensureSingleWindow(surface: WindowSurface, opts: { show: boolean }): ManagedWindowEntry {
    const existing = this.singleWindows.get(surface)
    if (existing && !existing.window.isDestroyed()) {
      return existing
    }

    const spec = SURFACE_SPECS[surface]
    const constructorOptions: BrowserWindowConstructorOptions = {
      width: spec.width,
      height: spec.height,
      minWidth: spec.minWidth,
      minHeight: spec.minHeight,
      frame: spec.frame,
      transparent: spec.transparent ?? false,
      // 透明无边框浮层关闭系统原生窗口阴影，避免 macOS 窗口服务器绘制偏移的椭圆灰线残影
      hasShadow: !(spec.transparent ?? false),
      ...(spec.transparent
        ? {}
        : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#11141a' : '#f7f8fa' }),
      alwaysOnTop: spec.alwaysOnTop ?? false,
      resizable: spec.resizable,
      show: false,
      title: `Glossae - ${surface}`,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        devTools: this.options.isDev,
      },
    }

    if (process.platform === 'darwin' && surface === 'toolbar') {
      // 工具栏作为非激活浮层：点击解释/翻译/润色/复制时不激活应用，避免拉起后台设置窗口
      constructorOptions.type = 'panel'
      constructorOptions.hiddenInMissionControl = true
      constructorOptions.focusable = false
    }

    const win = new BrowserWindow(constructorOptions)
    const senderId = win.webContents.id
    this.senderToSurface.set(senderId, surface)

    const entry: ManagedWindowEntry = {
      surface,
      window: win,
      loaded: false,
      loadCount: 0,
      pendingSends: [],
    }
    this.singleWindows.set(surface, entry)

    // 生产模式下强制施加外壳 CSP
    if (!this.options.isDev) {
      win.webContents.session.webRequest.onHeadersReceived((details, callback) => {
        if (details.webContentsId !== senderId) {
          callback({ responseHeaders: details.responseHeaders })
          return
        }
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [SHELL_CSP_PROD],
          },
        })
      })
    }

    // 外壳窗口严格阻断任意导航，外部 http/https 链接交由默认浏览器打开
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (
        this.options.isDev &&
        this.options.rendererDevUrl &&
        targetUrl.startsWith(this.options.rendererDevUrl)
      ) {
        return
      }
      event.preventDefault()
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    win.webContents.on('did-finish-load', () => {
      entry.loaded = true
      entry.loadCount += 1
      const isReload = entry.loadCount > 1

      const queue = entry.pendingSends.splice(0, entry.pendingSends.length)
      for (const msg of queue) {
        if (!win.isDestroyed()) {
          win.webContents.send(msg.channel, msg.payload)
        }
      }
      if (surface === 'settings' && queue.every((m) => m.channel !== 'settings:navigate')) {
        win.webContents.send('settings:navigate', { section: this.currentSettingsSection })
      }
      if (isReload && surface === 'result') {
        this.onResultPanelReloaded?.()
      }
      if (isReload && surface === 'toolbar') {
        this.onToolbarReloaded?.()
      }
    })

    // 单实例窗口关闭时隐藏而非销毁，退出应用时放行销毁
    win.on('close', (event) => {
      if (!this.isQuitting && surface !== 'capture') {
        event.preventDefault()
        win.hide()
      }
    })

    win.on('closed', () => {
      this.senderToSurface.delete(senderId)
      if (this.singleWindows.get(surface) === entry) {
        this.singleWindows.delete(surface)
      }
    })

    if (opts.show) {
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return
        if (surface === 'toolbar' || surface === 'result' || surface === 'search') {
          win.showInactive()
        } else {
          win.show()
        }
      })
    }

    void this.loadSurfaceUrl(win, surface)
    this.options.logger?.info('window', { message: `created surface=${surface}` })
    return entry
  }

  private sendToEntry<C extends SendChannel>(
    entry: ManagedWindowEntry,
    channel: C,
    payload: IpcSendMap[C],
  ): boolean {
    if (!isSendAllowedForSurface(entry.surface, channel)) {
      this.options.logger?.warn('window', {
        code: 'E_CONTRACT_INVALID',
        message: `blocked disallowed send ${channel} -> ${entry.surface}`,
      })
      return false
    }
    if (entry.window.isDestroyed()) return false

    if (!entry.loaded) {
      entry.pendingSends.push({ channel, payload })
      return true
    }

    entry.window.webContents.send(channel, payload)
    return true
  }

  private async loadSurfaceUrl(win: BrowserWindow, surface: WindowSurface): Promise<void> {
    if (this.options.isDev && this.options.rendererDevUrl) {
      const url = new URL(this.options.rendererDevUrl)
      url.searchParams.set('surface', surface)
      await win.loadURL(url.toString())
      return
    }
    await win.loadFile(this.options.rendererHtmlPath, {
      query: { surface },
    })
  }
}

export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function resolvePreloadPath(mainDir: string): string {
  return path.join(mainDir, '../preload/index.js')
}

export function resolveRendererHtmlPath(mainDir: string): string {
  return path.join(mainDir, '../renderer/index.html')
}
