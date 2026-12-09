import path from 'node:path'
import {
  app,
  BrowserWindow,
  nativeTheme,
  screen,
  session,
  shell,
  type BrowserWindowConstructorOptions,
} from 'electron'
import { isSendAllowedForSurface, type SendChannel, type WindowSurface } from '@contracts/channels'
import type { IpcSendMap } from '@contracts/ipc'
import type {
  CaptureSession,
  ContextSnapshot,
  KnowledgeOpenState,
  Rect,
  ResultOpenPayload,
  RuntimeConfigView,
  SelectionSnapshot,
  SettingsSection,
  WorkspaceView,
} from '@contracts/types'
import { computeFloatingWindowPosition, computeRightMiddlePlacement } from '@core/context/placement'
import type { IpcSenderContext } from '../ipc/router'
import { applyWin32WindowCaptionTheme } from '../platform/win32-native'
import type { StructuredLogger } from '../services/logger'

/**
 * 7 窗口表面统一生命周期管理器。
 * 遵循 PROJECT-SPEC.md 6.5–6.8、7.4、8.4、8.7 与 8.13：
 * - 所有窗口均启用 contextIsolation: true、nodeIntegration: false、sandbox: true
 * - 生产模式关闭 DevTools，阻断外壳导航，setWindowOpenHandler 仅放行 http/https 至系统浏览器
 * - 单实例窗口（settings / knowledge / review / result / search / toolbar）关闭时隐藏并保留会话状态
 */

const SHELL_CSP_PROD =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'"

/** 允许通过 window.open 触发外部浏览器打开的窗口表面（与 SURFACE_ALLOWED_INVOKES 的 shell:openExternal 对齐） */
const EXTERNAL_OPEN_ALLOWED_SURFACES = new Set<WindowSurface>(['result', 'settings'])

function isE2eHooksRuntime(): boolean {
  return !app.isPackaged && process.env.GLOSSAE_E2E_HOOKS === '1'
}

/** macOS 上在显示期间需要同步呈现程序坞图标的内容窗口表面（不含短暂悬浮工具栏与截图覆盖层） */
const MAC_DOCK_VISIBLE_SURFACES = new Set<WindowSurface>([
  'settings',
  'result',
  'search',
  'knowledge',
  'review',
])

/** Electron macOS 已知约束：连续调用 dock.hide() 需间隔 ≥ 1100ms 才能稳定生效 */
const MAC_DOCK_HIDE_COOLDOWN_MS = 1150
const MAC_DOCK_HIDE_SETTLE_MS = 150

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
    width: 1040,
    height: 720,
    minWidth: 820,
    minHeight: 540,
    frame: true,
    resizable: true,
  },
  toolbar: {
    width: 456,
    height: 300,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
  },
  result: {
    width: 600,
    height: 740,
    minWidth: 440,
    minHeight: 420,
    frame: false,
    transparent: true,
    alwaysOnTop: false,
    resizable: true,
  },
  search: {
    width: 680,
    height: 780,
    minWidth: 540,
    minHeight: 460,
    frame: false,
    alwaysOnTop: false,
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
  /** 期望可见态标记，防止窗口在 ready-to-show 触发前已被隐藏/关闭时被延迟回调意外重新弹出 */
  visibleIntent: boolean
  pendingSends: Array<{ channel: SendChannel; payload: unknown }>
}

const MAX_PENDING_SENDS = 64
const COALESCIBLE_PENDING_CHANNELS = new Set<SendChannel>([
  'selection:changed',
  'context:changed',
  'result:open',
  'settings:navigate',
  'workspace:navigate',
  'knowledge:init',
  'draft:init',
  'app:runtimeConfigChanged',
  'capture:activate',
])

interface ManagedCaptureOverlay {
  displayId: number
  senderId: number
  window: BrowserWindow
  loaded: boolean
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
  private readonly captureOverlays = new Map<number, ManagedCaptureOverlay>()
  private readonly senderToSurface = new Map<number, WindowSurface>()
  private activeCaptureOwnerSenderId: number | null = null
  private closingCaptureOverlays = false
  private captureOverlaysVisible = true
  private captureCursorWatchTimer: ReturnType<typeof setInterval> | null = null
  private readonly syncWindowCaptionTheme = (win: BrowserWindow, framed: boolean): void => {
    if (process.platform !== 'win32' || !framed || win.isDestroyed()) return
    if (typeof win.getNativeWindowHandle !== 'function') return
    const dark = nativeTheme.shouldUseDarkColors
    applyWin32WindowCaptionTheme(win.getNativeWindowHandle(), {
      dark,
      captionColorHex: dark ? '#11141a' : '#f7f8fa',
      textColorHex: dark ? '#f1f5f9' : '#141821',
    })
  }

  private readonly onNativeThemeUpdated = (): void => {
    const bg = nativeTheme.shouldUseDarkColors ? '#11141a' : '#f7f8fa'
    for (const [surface, entry] of this.singleWindows.entries()) {
      if (!SURFACE_SPECS[surface].transparent && !entry.window.isDestroyed()) {
        entry.window.setBackgroundColor(bg)
        this.syncWindowCaptionTheme(entry.window, SURFACE_SPECS[surface].frame)
      }
    }
  }
  private lastCursorDisplayId: number | null = null
  private currentSettingsSection: SettingsSection = 'general'
  private currentKnowledgeState: KnowledgeOpenState = { view: 'entries' }
  private currentReviewDraftId: string | null = null
  private reviewHandshakeTimer: ReturnType<typeof setTimeout> | null = null
  private reviewDraftFetched = false
  private isQuitting = false
  private resultPinned = false
  private searchPinned = false
  private dockLastTransitionAt = 0
  private dockHideTimer: ReturnType<typeof setTimeout> | null = null
  private readonly searchBoundsByDisplay = new Map<number, Rect>()
  private onResultPanelReloaded?: () => void
  private onResultWindowClosedByUser?: () => void
  private onToolbarReloaded?: () => void
  private onSearchWindowLoaded?: () => void
  private onSearchWindowResize?: () => void
  private onSearchWindowClosedByUser?: () => void
  private onCaptureCursorDisplayChanged?: (displayId: number) => void
  private onCaptureOverlayDestroyed?: (senderId: number, forceReleaseAll?: boolean) => void

  constructor(options: WindowManagerOptions) {
    this.options = options
    this.onResultPanelReloaded = options.onResultPanelReloaded
    this.onToolbarReloaded = options.onToolbarReloaded

    // 外壳窗口默认拒绝所有敏感 Web 权限请求，避免渲染层绕过主进程权限网关
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false)
    })
    session.defaultSession.setPermissionCheckHandler(() => false)

    // 生产模式下在共享 defaultSession 上集中注册唯一一次 CSP 拦截器，
    // 覆盖全部托管外壳窗口，避免每个窗口重复注册相互覆盖导致其余窗口失去 CSP。
    if (!this.options.isDev) {
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        if (
          typeof details.webContentsId !== 'number' ||
          !this.senderToSurface.has(details.webContentsId)
        ) {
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

    nativeTheme.on('updated', this.onNativeThemeUpdated)
  }

  setReloadCallbacks(callbacks: {
    onResultPanelReloaded?: () => void
    onResultWindowClosedByUser?: () => void
    onToolbarReloaded?: () => void
    onSearchWindowLoaded?: () => void
    onSearchWindowResize?: () => void
    onSearchWindowClosedByUser?: () => void
    onCaptureCursorDisplayChanged?: (displayId: number) => void
    onCaptureOverlayDestroyed?: (senderId: number, forceReleaseAll?: boolean) => void
  }): void {
    this.onResultPanelReloaded = callbacks.onResultPanelReloaded
    this.onResultWindowClosedByUser = callbacks.onResultWindowClosedByUser
    this.onToolbarReloaded = callbacks.onToolbarReloaded
    this.onSearchWindowLoaded = callbacks.onSearchWindowLoaded
    this.onSearchWindowResize = callbacks.onSearchWindowResize
    this.onSearchWindowClosedByUser = callbacks.onSearchWindowClosedByUser
    this.onCaptureCursorDisplayChanged = callbacks.onCaptureCursorDisplayChanged
    this.onCaptureOverlayDestroyed = callbacks.onCaptureOverlayDestroyed
  }

  markQuitting(): void {
    this.isQuitting = true
    this.clearReviewHandshakeTimer()
    if (this.dockHideTimer) {
      clearTimeout(this.dockHideTimer)
      this.dockHideTimer = null
    }
    if (this.captureCursorWatchTimer) {
      clearInterval(this.captureCursorWatchTimer)
      this.captureCursorWatchTimer = null
    }
  }

  /**
   * macOS 程序坞图标按内容窗口动态显隐（单一权威）：
   * - 存在可见的设置/结果/搜索/知识库/审核窗口时，正常显示程序坞图标（带运行圆点，不跳动）
   * - 所有内容窗口均关闭/隐藏（仅剩顶部状态栏后台常驻或短暂悬浮工具栏）时，隐藏程序坞图标
   * - 遵守 Electron macOS dock.hide() 1100ms 冷却期并用 150ms 稳定防抖避免窗口切换闪烁
   */
  syncMacDockVisibility(options?: { immediate?: boolean }): void {
    if (process.platform !== 'darwin' || this.isQuitting || !app.dock) return
    if (isE2eHooksRuntime()) return

    const hasVisibleContentWindow = this.hasVisibleDockSurface()
    if (hasVisibleContentWindow) {
      if (this.dockHideTimer) {
        clearTimeout(this.dockHideTimer)
        this.dockHideTimer = null
      }
      if (!app.dock.isVisible()) {
        this.dockLastTransitionAt = Date.now()
        // 追踪异步 app.dock.show() 完成后的真实可见窗口状态，防止唯一窗口在切换期间关闭导致 Dock 残留
        void Promise.resolve(app.dock.show())
          .then(() => {
            if (!this.isQuitting && !this.hasVisibleDockSurface()) {
              this.syncMacDockVisibility()
            }
          })
          .catch(() => undefined)
      }
      return
    }

    if (!app.dock.isVisible()) return

    if (options?.immediate && this.dockLastTransitionAt === 0) {
      this.dockLastTransitionAt = Date.now()
      app.dock.hide()
      return
    }

    if (this.dockHideTimer) {
      clearTimeout(this.dockHideTimer)
    }
    const elapsed = Date.now() - this.dockLastTransitionAt
    const delayMs = Math.max(MAC_DOCK_HIDE_SETTLE_MS, MAC_DOCK_HIDE_COOLDOWN_MS - elapsed)
    this.dockHideTimer = setTimeout(() => {
      this.dockHideTimer = null
      if (this.isQuitting || !app.dock) return
      if (!this.hasVisibleDockSurface() && app.dock.isVisible()) {
        this.dockLastTransitionAt = Date.now()
        app.dock.hide()
      }
    }, delayMs)
  }

  private hasVisibleDockSurface(): boolean {
    for (const [surface, entry] of this.singleWindows.entries()) {
      if (!MAC_DOCK_VISIBLE_SURFACES.has(surface)) continue
      if (!entry.window.isDestroyed() && entry.window.isVisible()) {
        return true
      }
    }
    return false
  }

  /**
   * 依据 IPC event.sender.id 解析发送方上下文（供 IpcRouter 执行白名单校验）。
   * 截图覆盖层仅允许当前 active owner 调用工具栏动作（AC-71）。
   */
  resolveSenderContext(senderId: number): IpcSenderContext | null {
    const surface = this.senderToSurface.get(senderId)
    if (!surface) return null
    return {
      senderId,
      surface,
      ...(surface === 'capture'
        ? { isActiveCaptureOwner: senderId === this.activeCaptureOwnerSenderId }
        : {}),
    }
  }

  /**
   * 打开并聚焦主应用窗口（会话工作台 / 知识库 / 待审核 / 设置）。
   */
  private showAndFocusEntry(entry: ManagedWindowEntry): void {
    entry.visibleIntent = true
    if (entry.window.isMinimized()) {
      entry.window.restore()
    }
    if (process.platform === 'darwin') {
      app.focus({ steal: true })
    }
    entry.window.show()
    entry.window.focus()
  }

  private getSameDisplaySiblingRect(surface: 'search' | 'result', displayId: number): Rect | null {
    const entry = this.singleWindows.get(surface)
    if (!entry || entry.window.isDestroyed() || !entry.window.isVisible()) return null
    const bounds = entry.window.getBounds()
    return screen.getDisplayMatching(bounds).id === displayId ? bounds : null
  }

  private applyFloatingPinBase(win: BrowserWindow, pinned: boolean): void {
    if (pinned) {
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        })
      }
      win.setAlwaysOnTop(true, 'floating')
    } else {
      win.setAlwaysOnTop(false)
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true })
      }
    }
  }

  openWorkspace(target?: {
    view?: WorkspaceView
    conversationId?: string
    section?: SettingsSection
  }): BrowserWindow {
    const view: WorkspaceView = target?.view ?? 'conversations'
    if (target?.section) {
      this.currentSettingsSection = target.section
    }
    const entry = this.ensureSingleWindow('settings', { show: true })
    this.showAndFocusEntry(entry)
    this.sendToEntry(entry, 'workspace:navigate', {
      view,
      ...(target?.conversationId ? { conversationId: target.conversationId } : {}),
      ...(target?.section ? { section: target.section } : {}),
    })
    return entry.window
  }

  /**
   * 打开并聚焦设置视图；窗口尚未加载完成时将导航指令排队至 did-finish-load。
   */
  openSettings(section: SettingsSection = 'general'): BrowserWindow {
    this.currentSettingsSection = section
    const entry = this.ensureSingleWindow('settings', { show: true })
    this.showAndFocusEntry(entry)
    this.sendToEntry(entry, 'settings:navigate', { section })
    this.sendToEntry(entry, 'workspace:navigate', { view: 'settings', section })
    return entry.window
  }

  /**
   * 打开并聚焦独立术语库窗口（960 × 640 单实例，PROJECT-SPEC.md 6.7.8 / AC-16）。
   */
  openKnowledgeWindow(state?: KnowledgeOpenState): BrowserWindow {
    if (state) {
      this.currentKnowledgeState = {
        ...this.currentKnowledgeState,
        ...state,
      }
    }
    const entry = this.ensureSingleWindow('knowledge', { show: true })
    this.showAndFocusEntry(entry)
    this.sendToEntry(entry, 'knowledge:init', this.currentKnowledgeState)
    return entry.window
  }

  /**
   * 打开并聚焦独立审核窗口（720 × 720 单实例，AC-57）：
   * - 推送 draft:init { draftId }，并启动 2 秒 draft:get 握手超时保护
   * - 再次调用时替换当前绑定并重置超时计时器
   */
  openReviewWindow(draftId: string): BrowserWindow {
    this.clearReviewHandshakeTimer()
    this.currentReviewDraftId = draftId
    this.reviewDraftFetched = false

    const entry = this.ensureSingleWindow('review', { show: true })
    this.showAndFocusEntry(entry)
    // 8.7：审核窗口聚焦时短促前置到结果面板之上
    if (this.resultPinned && !entry.window.isDestroyed()) {
      entry.window.setAlwaysOnTop(true, 'floating')
      entry.window.setAlwaysOnTop(false)
    }

    this.sendToEntry(entry, 'draft:init', { draftId })
    if (entry.loaded) {
      this.armReviewHandshakeTimer(draftId)
    }
    return entry.window
  }

  /**
   * 隐藏独立审核窗口（保留单实例窗口状态，避免渲染进程直接调用 window.close 触发页面卸载）。
   */
  hideReviewWindow(): void {
    this.clearReviewHandshakeTimer()
    this.currentReviewDraftId = null
    this.reviewDraftFetched = false
    const entry = this.singleWindows.get('review')
    if (entry && !entry.window.isDestroyed()) {
      entry.visibleIntent = false
      entry.pendingSends = entry.pendingSends.filter((msg) => msg.channel !== 'draft:init')
      entry.window.hide()
    }
  }

  /**
   * 审核窗口调用 draft:get 时调用，完成握手并取消 2 秒超时。
   */
  markReviewDraftFetched(draftId: string): void {
    if (this.currentReviewDraftId === draftId) {
      this.reviewDraftFetched = true
      this.clearReviewHandshakeTimer()
    }
  }

  /**
   * 若审核窗口当前正绑定该草稿（如 draft:createRevision 复用草稿），重新推送 draft:init。
   */
  rebindReviewIfMatching(draftId: string): void {
    if (this.currentReviewDraftId !== draftId) return
    const entry = this.singleWindows.get('review')
    if (!entry || entry.window.isDestroyed() || !entry.window.isVisible()) return
    this.reviewDraftFetched = false
    this.sendToEntry(entry, 'draft:init', { draftId })
    if (entry.loaded) {
      this.armReviewHandshakeTimer(draftId)
    }
  }

  /**
   * 向所有订阅了指定知识库事件的已打开表面广播（遵守白名单）。
   */
  broadcastKnowledgeEvent<C extends 'knowledge:sinkStatus' | 'knowledge:indexStatus'>(
    channel: C,
    payload: IpcSendMap[C],
  ): void {
    for (const [surface, entry] of this.singleWindows.entries()) {
      if (!isSendAllowedForSurface(surface, channel)) continue
      if (entry.window.isDestroyed()) continue
      this.sendToEntry(entry, channel, payload)
    }
  }

  private armReviewHandshakeTimer(draftId: string): void {
    this.clearReviewHandshakeTimer()
    this.reviewHandshakeTimer = setTimeout(() => {
      this.reviewHandshakeTimer = null
      if (this.currentReviewDraftId !== draftId || this.reviewDraftFetched) return
      const entry = this.singleWindows.get('review')
      if (entry && !entry.window.isDestroyed()) {
        entry.visibleIntent = false
        this.options.logger?.warn('window', {
          code: 'E_RENDERER_TIMEOUT',
          message: `审核窗口未在 2 秒内调用 draft:get（draftId=${draftId}），已隐藏窗口并保留草稿`,
        })
        entry.window.hide()
      }
    }, 2000)
  }

  private clearReviewHandshakeTimer(): void {
    if (this.reviewHandshakeTimer) {
      clearTimeout(this.reviewHandshakeTimer)
      this.reviewHandshakeTimer = null
    }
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
      // 必须传入 skipTransformProcessType: true，防止 Electron 内部切换 Foreground/UIElement 导致 Dock 图标每次划词弹出跳动
      entry.window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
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
    entry.visibleIntent = false
    entry.pendingSends = entry.pendingSends.filter(
      (msg) => msg.channel !== 'selection:changed' && msg.channel !== 'context:changed',
    )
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

  isAnyNonToolbarWindowFocused(): boolean {
    for (const [surface, entry] of this.singleWindows.entries()) {
      if (surface === 'toolbar') continue
      if (!entry.window.isDestroyed() && entry.window.isFocused()) {
        return true
      }
    }
    return false
  }

  isPointInsideToolbar(pt: { x: number; y: number }): boolean {
    const entry = this.singleWindows.get('toolbar')
    if (!entry || entry.window.isDestroyed() || !entry.window.isVisible()) return false
    const b = entry.window.getBounds()
    const inPt = pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height
    if (inPt) return true
    const cursor = screen.getCursorScreenPoint()
    return (
      cursor.x >= b.x && cursor.x <= b.x + b.width && cursor.y >= b.y && cursor.y <= b.y + b.height
    )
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
      const cursor = screen.getCursorScreenPoint()
      const refPoint = anchorBounds
        ? { x: Math.round(anchorBounds.x), y: Math.round(anchorBounds.y) }
        : cursor
      const display = screen.getDisplayNearestPoint(refPoint)
      const [rawW, rawH] = entry.window.getSize()
      const safeW = Math.min(rawW ?? 600, Math.max(440, display.workArea.width - 32))
      const safeH = Math.min(rawH ?? 740, Math.max(420, display.workArea.height - 32))
      if (safeW !== rawW || safeH !== rawH) {
        entry.window.setSize(safeW, safeH, false)
      }
      // 仅当兄弟搜索窗位于同一显示器上时才参与防重叠计算，防止跨屏坐标将结果面板错推至主屏左边缘
      const sameDisplaySearchRect = this.getSameDisplaySiblingRect('search', display.id)
      const pos = computeRightMiddlePlacement({
        windowSize: { width: safeW, height: safeH },
        workArea: display.workArea,
        siblingRect: sameDisplaySearchRect,
      })
      entry.window.setBounds({ x: pos.x, y: pos.y, width: safeW, height: safeH }, false)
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
    this.applyFloatingPinBase(win, this.resultPinned)
  }

  hideResultPanel(): void {
    const entry = this.singleWindows.get('result')
    if (!entry || entry.window.isDestroyed()) return
    entry.visibleIntent = false
    // 清空尚未送达的旧会话结果与流式事件，防止窗口首次加载完成时重放已关闭会话
    entry.pendingSends = entry.pendingSends.filter(
      (msg) =>
        msg.channel !== 'result:open' &&
        msg.channel !== 'ai:started' &&
        msg.channel !== 'ai:delta' &&
        msg.channel !== 'ai:done' &&
        msg.channel !== 'ai:error' &&
        msg.channel !== 'draft:create',
    )
    entry.window.hide()
  }

  /**
   * 以 showInactive() 打开或显示搜索窗口（AC-15 / AC-28 / AC-48）：
   * - 与结果面板同显时通过 computeSearchAndResultPlacement 协同防重叠定位
   * - 单独显示时优先复用同显示器会话内记忆位置，否则贴近选区/鼠标
   * - 默认普通窗口层级，标题栏支持按需置顶切换（同时置顶时低于结果面板）
   */
  openSearchWindow(anchorBounds?: Rect): BrowserWindow {
    this.hideUnfocusedSettingsOnMac()
    const entry = this.ensureSingleWindow('search', { show: false })
    const win = entry.window

    const cursor = screen.getCursorScreenPoint()
    const anchor: Rect = anchorBounds ?? { x: cursor.x, y: cursor.y, width: 12, height: 18 }
    const display = screen.getDisplayNearestPoint({
      x: Math.round(anchor.x),
      y: Math.round(anchor.y),
    })
    const sameDisplayResultRect = this.getSameDisplaySiblingRect('result', display.id)

    if (!win.isVisible()) {
      const remembered = !sameDisplayResultRect
        ? this.searchBoundsByDisplay.get(display.id)
        : undefined
      if (remembered) {
        // 恢复记忆坐标前按最新 workArea 裁剪宽高并夹紧位置，防止分辨率或任务栏变化后卡在屏外
        const wa = display.workArea
        const clampedW = Math.min(remembered.width, Math.max(540, wa.width - 16))
        const clampedH = Math.min(remembered.height, Math.max(460, wa.height - 16))
        const clampedX = Math.max(wa.x, Math.min(wa.x + wa.width - clampedW, remembered.x))
        const clampedY = Math.max(wa.y, Math.min(wa.y + wa.height - clampedH, remembered.y))
        win.setBounds({ x: clampedX, y: clampedY, width: clampedW, height: clampedH }, false)
      } else {
        const [rawW, rawH] = win.getSize()
        const safeW = Math.min(rawW ?? 680, Math.max(540, display.workArea.width - 32))
        const safeH = Math.min(rawH ?? 780, Math.max(460, display.workArea.height - 32))
        const pos = computeRightMiddlePlacement({
          windowSize: { width: safeW, height: safeH },
          workArea: display.workArea,
          siblingRect: sameDisplayResultRect,
        })
        win.setBounds({ x: pos.x, y: pos.y, width: safeW, height: safeH }, false)
      }
    }

    this.applySearchPinnedState(win)
    win.showInactive()
    if (!this.searchPinned && !win.isDestroyed()) {
      win.setAlwaysOnTop(true, 'normal')
      win.setAlwaysOnTop(false)
    }
    this.onSearchWindowResize?.()
    return win
  }

  hideSearchWindow(): void {
    const entry = this.singleWindows.get('search')
    if (!entry || entry.window.isDestroyed()) return
    entry.visibleIntent = false
    entry.window.hide()
  }

  setSearchPinned(pinned: boolean): boolean {
    this.searchPinned = pinned
    const entry = this.singleWindows.get('search')
    if (entry && !entry.window.isDestroyed()) {
      this.applySearchPinnedState(entry.window)
    }
    return this.searchPinned
  }

  private applySearchPinnedState(win: BrowserWindow): void {
    this.applyFloatingPinBase(win, this.searchPinned)
    const resultEntry = this.singleWindows.get('result')
    if (this.resultPinned && resultEntry && !resultEntry.window.isDestroyed()) {
      if (this.searchPinned) {
        // 两者同时置顶时保证结果面板高于搜索窗口
        resultEntry.window.setAlwaysOnTop(true, 'pop-up-menu')
      } else {
        // 取消搜索窗置顶后，将先前抬升至 pop-up-menu 的结果面板恢复至常规 floating 层级
        this.applyResultPinnedState(resultEntry.window)
      }
    }
  }

  /**
   * macOS 上当用户已在其他应用中工作、设置窗口仅停留在后台（未聚焦）时，
   * 呼出浮层或点击结果面板前先静默隐藏该后台设置窗口，防止系统激活进程时把设置窗口拉到前台。
   */
  private hideUnfocusedSettingsOnMac(): void {
    if (process.platform !== 'darwin' || isE2eHooksRuntime()) return
    const settingsEntry = this.singleWindows.get('settings')
    if (settingsEntry && !settingsEntry.window.isDestroyed() && !settingsEntry.window.isFocused()) {
      settingsEntry.visibleIntent = false
      if (settingsEntry.window.isVisible()) {
        settingsEntry.window.hide()
      }
    }
  }

  private positionNearAnchor(
    win: BrowserWindow,
    anchorBounds?: Rect,
    align: 'bottomRight' | 'belowCenter' = 'bottomRight',
  ): void {
    const cursor = screen.getCursorScreenPoint()
    const anchor: Rect = anchorBounds ?? { x: cursor.x, y: cursor.y, width: 12, height: 18 }
    const display = screen.getDisplayNearestPoint({
      x: Math.round(anchor.x),
      y: Math.round(anchor.y),
    })
    const [width, height] = win.getSize()
    const targetW = width ?? 416
    const targetH = height ?? 320
    const pos = computeFloatingWindowPosition({
      anchorBounds: anchor,
      windowSize: { width: targetW, height: targetH },
      workArea: display.workArea,
      align,
    })
    win.setBounds({ x: pos.x, y: pos.y, width: targetW, height: targetH }, false)
  }

  getWindow(surface: WindowSurface): BrowserWindow | null {
    const entry = this.singleWindows.get(surface)
    if (!entry || entry.window.isDestroyed()) return null
    return entry.window
  }

  getCaptureOverlays(): BrowserWindow[] {
    const windows: BrowserWindow[] = []
    for (const overlay of this.captureOverlays.values()) {
      if (!overlay.window.isDestroyed()) {
        windows.push(overlay.window)
      }
    }
    return windows
  }

  getCursorDisplayId(): number | null {
    try {
      const point = screen.getCursorScreenPoint()
      return screen.getDisplayNearestPoint(point).id
    } catch {
      return null
    }
  }

  /**
   * M2：为全部显示器打开透明全屏截图覆盖层，并指定初始承载工具栏的 owner（AC-31 / AC-71）。
   */
  openCaptureOverlays(session: CaptureSession, activeDisplayId: number): number | null {
    this.hideUnfocusedSettingsOnMac()
    this.closeCaptureOverlays()

    let ownerSenderId: number | null = null
    for (const display of session.displays) {
      const overlay = this.createCaptureOverlayWindow(
        display,
        display.displayId === activeDisplayId,
      )
      this.captureOverlays.set(display.displayId, overlay)
      if (display.displayId === activeDisplayId) {
        ownerSenderId = overlay.senderId
      }
    }

    if (ownerSenderId === null) {
      const first = this.captureOverlays.values().next().value as ManagedCaptureOverlay | undefined
      if (first) {
        ownerSenderId = first.senderId
        activeDisplayId = first.displayId
      }
    }

    this.activeCaptureOwnerSenderId = ownerSenderId
    this.lastCursorDisplayId = activeDisplayId

    for (const overlay of this.captureOverlays.values()) {
      this.sendToCaptureOverlay(overlay, 'capture:start', { session })
      this.sendToCaptureOverlay(overlay, 'capture:activate', {
        sessionId: session.sessionId,
        displayId: activeDisplayId,
      })
    }

    if (!isE2eHooksRuntime() && this.captureOverlays.size > 1) {
      this.captureCursorWatchTimer = setInterval(() => {
        const cursorDisplayId = this.getCursorDisplayId()
        if (cursorDisplayId !== null && cursorDisplayId !== this.lastCursorDisplayId) {
          this.lastCursorDisplayId = cursorDisplayId
          this.onCaptureCursorDisplayChanged?.(cursorDisplayId)
        }
      }, 150)
    }

    this.options.logger?.info('window', {
      message: `opened capture overlays count=${this.captureOverlays.size} activeDisplay=${activeDisplayId}`,
    })
    return ownerSenderId
  }

  /**
   * 切换承载截图工具栏的目标显示器，向全部覆盖层广播 capture:activate（AC-71）。
   */
  activateCaptureDisplay(sessionId: string, displayId: number): number | null {
    const target = this.captureOverlays.get(displayId)
    if (!target || target.window.isDestroyed()) return null
    this.activeCaptureOwnerSenderId = target.senderId
    this.lastCursorDisplayId = displayId
    for (const overlay of this.captureOverlays.values()) {
      this.sendToCaptureOverlay(overlay, 'capture:activate', { sessionId, displayId })
    }
    return target.senderId
  }

  /**
   * 截图抓取前临时隐藏全部覆盖层，抓取完成后恢复可见，保证画面无遮罩污染。
   */
  async setCaptureOverlaysVisible(visible: boolean): Promise<void> {
    this.captureOverlaysVisible = visible
    for (const overlay of this.captureOverlays.values()) {
      if (overlay.window.isDestroyed()) continue
      if (visible) {
        overlay.window.setOpacity(1)
        if (overlay.senderId === this.activeCaptureOwnerSenderId) {
          overlay.window.show()
          overlay.window.focus()
        } else {
          overlay.window.showInactive()
        }
      } else {
        overlay.window.setOpacity(0)
        overlay.window.hide()
      }
    }
  }

  /**
   * 仅向当前抓取 owner 发送 capture:completed / capture:ocrResult（AC-71）。
   * 若在另一显示器上完成框选并触发 capture:completed，同步锁定该显示器为唯一 owner。
   */
  sendToCaptureOwner<C extends 'capture:completed' | 'capture:ocrResult'>(
    ownerSenderId: number,
    channel: C,
    payload: IpcSendMap[C],
  ): boolean {
    let targetOverlay: ManagedCaptureOverlay | null = null
    for (const overlay of this.captureOverlays.values()) {
      if (overlay.senderId === ownerSenderId) {
        targetOverlay = overlay
        break
      }
    }
    if (!targetOverlay) return false

    if (channel === 'capture:completed' && this.activeCaptureOwnerSenderId !== ownerSenderId) {
      const completed = payload as IpcSendMap['capture:completed']
      this.activeCaptureOwnerSenderId = ownerSenderId
      this.lastCursorDisplayId = targetOverlay.displayId
      for (const overlay of this.captureOverlays.values()) {
        this.sendToCaptureOverlay(overlay, 'capture:activate', {
          sessionId: completed.selection.sessionId,
          displayId: targetOverlay.displayId,
        })
      }
    }

    return this.sendToCaptureOverlay(targetOverlay, channel, payload)
  }

  /**
   * 销毁全部截图覆盖层窗口并清理映射与定时器。
   */
  closeCaptureOverlays(): void {
    this.captureOverlaysVisible = true
    if (this.captureCursorWatchTimer) {
      clearInterval(this.captureCursorWatchTimer)
      this.captureCursorWatchTimer = null
    }
    this.activeCaptureOwnerSenderId = null
    this.lastCursorDisplayId = null

    this.closingCaptureOverlays = true
    try {
      for (const overlay of this.captureOverlays.values()) {
        overlay.pendingSends.length = 0
        this.senderToSurface.delete(overlay.senderId)
        if (!overlay.window.isDestroyed()) {
          overlay.window.destroy()
        }
      }
      this.captureOverlays.clear()
    } finally {
      this.closingCaptureOverlays = false
    }
  }

  /**
   * 按 8.5 规则向所有已打开窗口广播 RuntimeConfigView（含 settings 表面以同步外部窗口修改的默认搜索引擎）。
   */
  broadcastRuntimeConfig(config: RuntimeConfigView): void {
    for (const entry of this.singleWindows.values()) {
      if (entry.window.isDestroyed()) continue
      this.sendToEntry(entry, 'app:runtimeConfigChanged', config)
    }
    for (const overlay of this.captureOverlays.values()) {
      if (overlay.window.isDestroyed()) continue
      this.sendToCaptureOverlay(overlay, 'app:runtimeConfigChanged', config)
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
    this.markQuitting()
    nativeTheme.off('updated', this.onNativeThemeUpdated)
    this.closeCaptureOverlays()
    for (const entry of this.singleWindows.values()) {
      entry.pendingSends.length = 0
      if (!entry.window.isDestroyed()) {
        entry.window.destroy()
      }
    }
    this.singleWindows.clear()
    this.senderToSurface.clear()
  }

  private createCaptureOverlayWindow(
    display: CaptureSession['displays'][number],
    isInitialActive: boolean,
  ): ManagedCaptureOverlay {
    // CaptureSession.displays 采用物理像素，Electron BrowserWindow 需使用 DIP 逻辑坐标
    const nativeDisplay = screen.getAllDisplays().find((d) => d.id === display.displayId)
    const scale = display.scaleFactor > 0 ? display.scaleFactor : 1
    const dipBounds = nativeDisplay?.bounds ?? {
      x: Math.round(display.bounds.x / scale),
      y: Math.round(display.bounds.y / scale),
      width: Math.round(display.bounds.width / scale),
      height: Math.round(display.bounds.height / scale),
    }

    const win = new BrowserWindow({
      x: Math.round(dipBounds.x),
      y: Math.round(dipBounds.y),
      width: Math.max(100, Math.round(dipBounds.width)),
      height: Math.max(100, Math.round(dipBounds.height)),
      frame: false,
      transparent: true,
      hasShadow: false,
      alwaysOnTop: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      enableLargerThanScreen: true,
      show: false,
      title: `Glossae - capture-${display.displayId}`,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        navigateOnDragDrop: false,
        devTools: this.options.isDev,
      },
    })

    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
      win.setAlwaysOnTop(true, 'screen-saver')
    } else {
      win.setAlwaysOnTop(true, 'screen-saver')
    }
    // 切换至 screen-saver 顶层后重新锁定目标 DIP 边界，抵消 macOS 构造期菜单栏下推与 Windows 跨 DPI 缩放偏移
    const targetOverlayBounds = {
      x: Math.round(dipBounds.x),
      y: Math.round(dipBounds.y),
      width: Math.max(100, Math.round(dipBounds.width)),
      height: Math.max(100, Math.round(dipBounds.height)),
    }
    win.setBounds(targetOverlayBounds, false)
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.setBounds(targetOverlayBounds, false)
      }
    })

    const senderId = win.webContents.id
    this.senderToSurface.set(senderId, 'capture')

    const overlay: ManagedCaptureOverlay = {
      displayId: display.displayId,
      senderId,
      window: win,
      loaded: false,
      pendingSends: [],
    }

    this.hardenShellWebContents(win, 'capture')

    win.webContents.on('did-start-loading', () => {
      overlay.loaded = false
    })

    let loadTimeoutTimer: NodeJS.Timeout | null = setTimeout(() => {
      loadTimeoutTimer = null
      if (win.isDestroyed() || overlay.loaded || !this.captureOverlaysVisible) return
      this.options.logger?.warn('window', {
        code: 'E_CAPTURE_FAILED',
        message: `capture 覆盖层加载握手超时（displayId=${display.displayId}），立即释放全屏覆盖层`,
      })
      this.closeCaptureOverlays()
      this.onCaptureOverlayDestroyed?.(senderId, true)
    }, 4000)

    const clearLoadTimeout = () => {
      if (loadTimeoutTimer) {
        clearTimeout(loadTimeoutTimer)
        loadTimeoutTimer = null
      }
    }

    win.webContents.on('did-finish-load', () => {
      clearLoadTimeout()
      overlay.loaded = true
      const queue = overlay.pendingSends.splice(0, overlay.pendingSends.length)
      for (const msg of queue) {
        if (!win.isDestroyed()) {
          win.webContents.send(msg.channel, msg.payload)
        }
      }
    })

    win.once('ready-to-show', () => {
      if (win.isDestroyed() || !this.captureOverlaysVisible) return
      if (isInitialActive) {
        win.show()
        win.focus()
      } else {
        win.showInactive()
      }
    })

    win.webContents.on('render-process-gone', (_event, details) => {
      clearLoadTimeout()
      this.options.logger?.warn('window', {
        code: 'E_RENDERER_CRASHED',
        message: `capture 覆盖层渲染进程异常退出（displayId=${display.displayId}, reason=${details.reason}），立即释放覆盖层`,
      })
      this.closeCaptureOverlays()
      this.onCaptureOverlayDestroyed?.(senderId, true)
    })

    win.on('closed', () => {
      clearLoadTimeout()
      overlay.pendingSends.length = 0
      this.senderToSurface.delete(senderId)
      if (this.captureOverlays.get(display.displayId) === overlay) {
        this.captureOverlays.delete(display.displayId)
      }
      if (this.captureOverlays.size === 0 && this.captureCursorWatchTimer) {
        clearInterval(this.captureCursorWatchTimer)
        this.captureCursorWatchTimer = null
      }
      if (!this.closingCaptureOverlays) {
        this.onCaptureOverlayDestroyed?.(senderId, false)
      }
    })

    void this.loadSurfaceUrl(win, 'capture', { displayId: String(display.displayId) }).catch(
      (err) => {
        clearLoadTimeout()
        if (win.isDestroyed()) return
        this.options.logger?.warn('window', {
          code: 'E_CAPTURE_FAILED',
          message: `capture 覆盖层加载失败，立即释放覆盖层: ${err instanceof Error ? err.message : String(err)}`,
        })
        this.closeCaptureOverlays()
        this.onCaptureOverlayDestroyed?.(senderId, true)
      },
    )
    return overlay
  }

  private sendToCaptureOverlay<C extends SendChannel>(
    overlay: ManagedCaptureOverlay,
    channel: C,
    payload: IpcSendMap[C],
  ): boolean {
    if (!isSendAllowedForSurface('capture', channel)) {
      this.options.logger?.warn('window', {
        code: 'E_CONTRACT_INVALID',
        message: `blocked disallowed send ${channel} -> capture`,
      })
      return false
    }
    if (overlay.window.isDestroyed()) return false
    if (!overlay.loaded) {
      this.enqueuePendingSend(overlay.pendingSends, channel, payload)
      return true
    }
    overlay.window.webContents.send(channel, payload)
    return true
  }

  private ensureSingleWindow(surface: WindowSurface, opts: { show: boolean }): ManagedWindowEntry {
    const existing = this.singleWindows.get(surface)
    if (existing && !existing.window.isDestroyed()) {
      return existing
    }

    const spec = SURFACE_SPECS[surface]
    const primaryWorkArea = screen.getPrimaryDisplay().workArea
    const initialWidth =
      surface === 'result' || surface === 'search'
        ? Math.min(spec.width, Math.max(spec.minWidth ?? 440, primaryWorkArea.width - 32))
        : spec.width
    const initialHeight =
      surface === 'result' || surface === 'search'
        ? Math.min(spec.height, Math.max(spec.minHeight ?? 420, primaryWorkArea.height - 32))
        : spec.height
    const useTransparent =
      surface === 'result' && process.platform === 'win32' ? false : (spec.transparent ?? false)
    const constructorOptions: BrowserWindowConstructorOptions = {
      width: initialWidth,
      height: initialHeight,
      minWidth: spec.minWidth,
      minHeight: spec.minHeight,
      frame: spec.frame,
      ...(process.platform !== 'darwin' ? { autoHideMenuBar: true } : {}),
      transparent: useTransparent,
      // 无边框浮层关闭系统原生窗口阴影，避免 macOS 窗口服务器绘制偏移灰线残影
      hasShadow: spec.frame,
      ...(useTransparent
        ? {}
        : { backgroundColor: nativeTheme.shouldUseDarkColors ? '#11141a' : '#f7f8fa' }),
      alwaysOnTop: spec.alwaysOnTop ?? false,
      resizable: spec.resizable,
      show: false,
      ...(surface === 'toolbar' || surface === 'result' || surface === 'search'
        ? { acceptsFirstMouse: true }
        : {}),
      title: `Glossae - ${surface}`,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        navigateOnDragDrop: false,
        devTools: this.options.isDev,
        ...(surface === 'result' ? { backgroundThrottling: false } : {}),
      },
    }

    if (surface === 'toolbar') {
      // 工具栏作为非激活浮层：不进入任务栏 / Alt-Tab，点击动作按钮时不抢占原阅读应用焦点
      constructorOptions.skipTaskbar = true
      constructorOptions.focusable = false
      if (process.platform === 'darwin') {
        constructorOptions.type = 'panel'
        constructorOptions.hiddenInMissionControl = true
      }
    }

    const win = new BrowserWindow(constructorOptions)
    if (process.platform !== 'darwin') {
      win.setMenuBarVisibility?.(false)
      win.removeMenu?.()
      this.syncWindowCaptionTheme(win, spec.frame)
    }
    const senderId = win.webContents.id
    this.senderToSurface.set(senderId, surface)

    const entry: ManagedWindowEntry = {
      surface,
      window: win,
      loaded: false,
      loadCount: 0,
      visibleIntent: opts.show,
      pendingSends: [],
    }
    this.singleWindows.set(surface, entry)

    this.hardenShellWebContents(win, surface)

    win.webContents.on('did-start-loading', () => {
      entry.loaded = false
      // 仅在重载（loadCount > 0）时丢弃旧页排队消息，保留首次冷启动期间写入的 result:open / workspace:navigate 等首帧消息
      if (entry.loadCount > 0) {
        entry.pendingSends.length = 0
      }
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
      if (
        !win.isDestroyed() &&
        surface === 'settings' &&
        queue.every((m) => m.channel !== 'settings:navigate' && m.channel !== 'workspace:navigate')
      ) {
        win.webContents.send('settings:navigate', { section: this.currentSettingsSection })
      }
      if (
        !win.isDestroyed() &&
        surface === 'knowledge' &&
        queue.every((m) => m.channel !== 'knowledge:init')
      ) {
        win.webContents.send('knowledge:init', this.currentKnowledgeState)
      }
      if (!win.isDestroyed() && surface === 'review' && entry.visibleIntent) {
        const queuedInit = queue.some((m) => m.channel === 'draft:init')
        if (!queuedInit && this.currentReviewDraftId) {
          win.webContents.send('draft:init', { draftId: this.currentReviewDraftId })
        }
        if (this.currentReviewDraftId && !this.reviewDraftFetched) {
          this.armReviewHandshakeTimer(this.currentReviewDraftId)
        }
      }
      if (isReload && surface === 'result') {
        this.onResultPanelReloaded?.()
      }
      if (isReload && surface === 'toolbar') {
        this.onToolbarReloaded?.()
      }
      if (surface === 'search') {
        this.onSearchWindowLoaded?.()
      }
    })

    // 单实例窗口关闭时隐藏而非销毁，退出应用时放行销毁
    win.on('close', (event) => {
      if (!this.isQuitting && surface !== 'capture') {
        event.preventDefault()
        if (surface === 'search') {
          this.onSearchWindowClosedByUser?.()
        } else if (surface === 'result') {
          if (this.onResultWindowClosedByUser) {
            this.onResultWindowClosedByUser()
          } else {
            this.hideResultPanel()
          }
        } else {
          entry.visibleIntent = false
          win.hide()
        }
      }
    })

    if (surface === 'search') {
      const recordSearchBounds = () => {
        if (win.isDestroyed() || !win.isVisible()) return
        const bounds = win.getBounds()
        const display = screen.getDisplayMatching(bounds)
        this.searchBoundsByDisplay.set(display.id, bounds)
      }
      win.on('resize', () => {
        this.onSearchWindowResize?.()
        recordSearchBounds()
      })
      win.on('moved', () => {
        recordSearchBounds()
      })
    }

    if (MAC_DOCK_VISIBLE_SURFACES.has(surface)) {
      win.on('show', () => {
        this.syncMacDockVisibility()
      })
      win.on('hide', () => {
        this.syncMacDockVisibility()
      })
    }

    win.webContents.on('render-process-gone', (_event, details) => {
      this.options.logger?.warn('window', {
        code: 'E_RENDERER_CRASHED',
        message: `窗口 ${surface} 渲染进程异常退出（reason=${details.reason}），销毁僵尸窗口以便下次重建`,
      })
      entry.pendingSends.length = 0
      entry.visibleIntent = false
      this.senderToSurface.delete(senderId)
      if (this.singleWindows.get(surface) === entry) {
        this.singleWindows.delete(surface)
      }
      if (surface === 'result') {
        this.onResultWindowClosedByUser?.()
      } else if (surface === 'search') {
        this.onSearchWindowClosedByUser?.()
      } else if (surface === 'review') {
        this.clearReviewHandshakeTimer()
        this.currentReviewDraftId = null
        this.reviewDraftFetched = false
      }
      if (!win.isDestroyed()) {
        win.destroy()
      }
      if (MAC_DOCK_VISIBLE_SURFACES.has(surface)) {
        this.syncMacDockVisibility()
      }
    })

    win.on('closed', () => {
      entry.pendingSends.length = 0
      this.senderToSurface.delete(senderId)
      if (this.singleWindows.get(surface) === entry) {
        this.singleWindows.delete(surface)
      }
      if (MAC_DOCK_VISIBLE_SURFACES.has(surface)) {
        this.syncMacDockVisibility()
      }
    })

    if (opts.show) {
      win.once('ready-to-show', () => {
        if (win.isDestroyed() || !entry.visibleIntent) return
        if (surface === 'toolbar' || surface === 'result' || surface === 'search') {
          win.showInactive()
        } else {
          win.show()
        }
      })
    }

    void this.loadSurfaceUrl(win, surface).catch((err) => {
      if (win.isDestroyed()) return
      this.options.logger?.warn('window', {
        message: `窗口 ${surface} 加载失败: ${err instanceof Error ? err.message : String(err)}`,
      })
    })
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
      this.enqueuePendingSend(entry.pendingSends, channel, payload)
      return true
    }

    entry.window.webContents.send(channel, payload)
    return true
  }

  private enqueuePendingSend(
    queue: Array<{ channel: SendChannel; payload: unknown }>,
    channel: SendChannel,
    payload: unknown,
  ): void {
    if (COALESCIBLE_PENDING_CHANNELS.has(channel)) {
      const idx = queue.findIndex((item) => item.channel === channel)
      if (idx >= 0) {
        queue[idx] = { channel, payload }
        return
      }
    }
    if (queue.length >= MAX_PENDING_SENDS) {
      // 队列满时优先驱逐最早的流式增量帧，次选驱逐最早的非关键控制帧，避免挤出 result:open / ai:started 等初始化控制帧
      const deltaIdx = queue.findIndex(
        (item) => item.channel === 'ai:delta' || item.channel === 'workspace:aiDelta',
      )
      if (deltaIdx >= 0) {
        queue.splice(deltaIdx, 1)
      } else {
        const nonControlIdx = queue.findIndex(
          (item) =>
            !COALESCIBLE_PENDING_CHANNELS.has(item.channel) &&
            item.channel !== 'ai:started' &&
            item.channel !== 'workspace:aiStarted',
        )
        queue.splice(nonControlIdx >= 0 ? nonControlIdx : 0, 1)
      }
    }
    queue.push({ channel, payload })
  }

  /**
   * 统一加固所有外壳窗口（含单实例表面与多屏截图覆盖层）的导航、重定向、子帧、webview 与外部弹窗边界：
   * - 仅允许开发态同源 dev server 导航
   * - 仅允许 result 与 settings 表面通过 window.open 调起系统浏览器，对齐 SURFACE_ALLOWED_INVOKES 矩阵
   */
  private hardenShellWebContents(win: BrowserWindow, surface: WindowSurface): void {
    const isAllowedDevNav = (targetUrl: string): boolean => {
      if (!this.options.isDev || !this.options.rendererDevUrl) return false
      try {
        return new URL(targetUrl).origin === new URL(this.options.rendererDevUrl).origin
      } catch {
        return false
      }
    }

    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedDevNav(targetUrl)) {
        event.preventDefault()
      }
    })
    win.webContents.on('will-redirect', (event, targetUrl) => {
      if (!isAllowedDevNav(targetUrl)) {
        event.preventDefault()
      }
    })
    win.webContents.on('will-frame-navigate', (event) => {
      if (event.url && !isAllowedDevNav(event.url)) {
        event.preventDefault()
      }
    })
    win.webContents.on('will-attach-webview', (event) => {
      event.preventDefault()
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (EXTERNAL_OPEN_ALLOWED_SURFACES.has(surface) && isSafeExternalUrl(url)) {
        void shell.openExternal(url).catch((err) => {
          this.options.logger?.warn('window', {
            message: `外部链接打开失败: ${err instanceof Error ? err.message : String(err)}`,
          })
        })
      }
      return { action: 'deny' }
    })
  }

  private async loadSurfaceUrl(
    win: BrowserWindow,
    surface: WindowSurface,
    extraQuery?: Record<string, string>,
  ): Promise<void> {
    if (this.options.isDev && this.options.rendererDevUrl) {
      const url = new URL(this.options.rendererDevUrl)
      url.searchParams.set('surface', surface)
      if (extraQuery) {
        for (const [k, v] of Object.entries(extraQuery)) {
          url.searchParams.set(k, v)
        }
      }
      await win.loadURL(url.toString())
      return
    }
    await win.loadFile(this.options.rendererHtmlPath, {
      query: { surface, ...(extraQuery ?? {}) },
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
