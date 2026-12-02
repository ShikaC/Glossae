import path from 'node:path'
import { app, Menu, nativeTheme, Tray } from 'electron'
import type { SelectionSnapshot } from '@contracts/types'
import { bindRouterToElectronIpc, createElectronIpcPlatformHelpers } from './ipc/electron-ipc'
import { createAppIpcRouter } from './ipc/handlers'
import { ElectronHotkeyAdapter } from './platform/hotkey'
import { ElectronPermissionAdapter } from './platform/permission'
import { ElectronSecretAdapter } from './platform/secret'
import { ElectronSelectionAdapter } from './platform/selection'
import { createTrayNativeImage } from './platform/tray-icon'
import { ElectronWindowAdapter } from './platform/window'
import { CompositeProviderAdapter } from './providers/registry'
import { StructuredLogger } from './services/logger'
import { RequestPipelineService } from './services/requests'
import { SearchService } from './services/search'
import { SelectionContextService } from './services/selection'
import { SettingsService } from './services/settings'
import { ModelUsageService } from './services/usage'
import { resolvePreloadPath, resolveRendererHtmlPath, WindowManager } from './windows/manager'
import { SearchViewController } from './windows/search-view'

/**
 * Glossae 主进程入口：单实例锁、日志、安全存储、设置服务、划词监听、双协议模型适配、
 * 统一请求管线、IPC 路由、7 窗口管理器与系统托盘。
 */

if (process.env.GLOSSAE_USER_DATA_DIR) {
  app.setPath('userData', process.env.GLOSSAE_USER_DATA_DIR)
}

let tray: Tray | null = null
let windowManager: WindowManager | null = null
let selectionAdapter: ElectronSelectionAdapter | null = null
let hotkeyAdapter: ElectronHotkeyAdapter | null = null
let searchViewController: SearchViewController | null = null
let toolbarAppWatchTimer: ReturnType<typeof setInterval> | null = null

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    windowManager?.openSettings('general')
  })

  app.whenReady().then(() => {
    // 打包后的正式 .app 已在 Info.plist 声明 LSUIElement: true，静默驻留菜单栏；
    // 未打包开发态使用默认 Electron.app（无 LSUIElement），保持 regular 策略让启动完成一次即静止常驻，避免与系统 Dock 冲突导致图标反复跳动
    if (process.platform === 'darwin' && app.isPackaged) {
      app.setActivationPolicy('accessory')
      app.dock?.hide()
    }
    bootstrapMainProcess()
  })

  app.on('before-quit', () => {
    if (toolbarAppWatchTimer) {
      clearInterval(toolbarAppWatchTimer)
      toolbarAppWatchTimer = null
    }
    searchViewController?.detachAndDestroy()
    void searchViewController?.clearCacheOnQuit()
    hotkeyAdapter?.unregisterAll()
    selectionAdapter?.stop()
    windowManager?.markQuitting()
  })

  app.on('window-all-closed', () => {
    // 桌面阅读助手常驻托盘，关闭所有窗口后保持后台运行
  })

  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) {
      windowManager?.openSettings('general')
    }
  })
}

function bootstrapMainProcess(): void {
  const userDataDir = app.getPath('userData')
  const appVersion = app.getVersion()
  const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)

  const logger = new StructuredLogger(path.join(userDataDir, 'logs'), appVersion)
  const secretPort = new ElectronSecretAdapter()
  const permissionPort = new ElectronPermissionAdapter()
  const windowPort = new ElectronWindowAdapter()
  hotkeyAdapter = new ElectronHotkeyAdapter()
  let registeredToolbarShortcut: string | null = null

  const syncToolbarHotkey = (params: {
    selectionTriggerMode: 'both' | 'hotkey' | 'auto'
    shortcuts: { triggerToolbar: string }
  }) => {
    if (!hotkeyAdapter) return
    if (registeredToolbarShortcut) {
      hotkeyAdapter.unregister(registeredToolbarShortcut)
      registeredToolbarShortcut = null
    }
    if (params.selectionTriggerMode === 'auto') {
      return
    }
    const accel = params.shortcuts.triggerToolbar.trim()
    if (!accel) return
    const ok = hotkeyAdapter.register(accel, () => {
      void (async () => {
        const captured = await selectionAdapter?.captureCurrentSelectionNow()
        if (captured) {
          selectionService.handleSelectionDetected(captured.snapshot, captured.handle, {
            viaHotkey: true,
          })
        }
      })()
    })
    if (ok) {
      registeredToolbarShortcut = accel
      logger.info('hotkey', { message: `工具栏快捷键已注册: ${accel}` })
    } else {
      logger.warn('hotkey', { message: `工具栏快捷键注册失败或被占用: ${accel}` })
    }
  }

  windowManager = new WindowManager({
    preloadPath: resolvePreloadPath(__dirname),
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl: process.env.ELECTRON_RENDERER_URL,
    isDev,
    logger,
  })

  const settingsService = new SettingsService({
    userDataDir,
    secretPort,
    logger,
    onRuntimeConfigChanged: (runtimeConfig) => {
      windowManager?.broadcastRuntimeConfig(runtimeConfig)
    },
    onLaunchAtLoginChanged: (enabled) => {
      try {
        app.setLoginItemSettings({ openAtLogin: enabled })
      } catch {
        logger.warn('app', { message: '同步开机自启设置失败' })
      }
    },
    onThemeChanged: (theme) => {
      nativeTheme.themeSource = theme
    },
    onShortcutsChanged: (params) => {
      syncToolbarHotkey(params)
    },
  })

  // 启动时立即同步持久化主题到 Electron 原生窗口主题
  nativeTheme.themeSource = settingsService.getSettingsView().theme

  const providerPort = new CompositeProviderAdapter({
    getApiKey: (profileId) => settingsService.getDecryptedApiKey(profileId),
  })

  const stopToolbarAppWatch = () => {
    if (toolbarAppWatchTimer) {
      clearInterval(toolbarAppWatchTimer)
      toolbarAppWatchTimer = null
    }
  }

  const startToolbarAppWatch = (_selection: SelectionSnapshot) => {
    void _selection
    stopToolbarAppWatch()
    if (process.env.GLOSSAE_E2E_HOOKS === '1') return

    let initialToken: string | null = null
    let checking = false

    void windowPort
      .getFrontmostAppToken()
      .then((token) => {
        initialToken = token
      })
      .catch(() => undefined)

    toolbarAppWatchTimer = setInterval(() => {
      if (checking) return
      if (!windowManager?.isToolbarVisible()) {
        stopToolbarAppWatch()
        return
      }
      if (!initialToken) return
      checking = true
      void windowPort
        .getFrontmostAppToken()
        .then((currentToken) => {
          if (currentToken && currentToken !== initialToken) {
            selectionService.hideActiveToolbar({ force: true })
          }
        })
        .catch(() => undefined)
        .finally(() => {
          checking = false
        })
    }, 450)
  }

  const selectionService = new SelectionContextService({
    settingsService,
    onSelectionShow: (selection, context) => {
      windowManager?.showToolbarAt(selection, context)
      startToolbarAppWatch(selection)
    },
    onContextChanged: (context) => {
      windowManager?.sendToSurface('toolbar', 'context:changed', context)
    },
    onToolbarHide: (selectionId) => {
      stopToolbarAppWatch()
      windowManager?.hideToolbar(selectionId)
    },
  })

  const platformHelpers = createElectronIpcPlatformHelpers(windowManager)

  let searchServiceRef: SearchService | null = null
  searchViewController = new SearchViewController({
    onStatePatch: (patch) => {
      searchServiceRef?.syncFromView(patch)
    },
    onPageSelection: (snapshot, pageUrl) => {
      selectionService.handleSelectionDetected(snapshot, null, { pageUrl })
    },
    logger,
  })

  const searchService = new SearchService({
    settingsService,
    selectionService,
    openSettingsWindow: (section) => {
      windowManager?.openSettings(section)
    },
    openExternalUrl: platformHelpers.openExternal,
    logger,
    windowBridge: {
      openAndLoadUrl: async (url, anchorBounds) => {
        if (!windowManager || !searchViewController) return
        const win = windowManager.openSearchWindow(anchorBounds)
        await searchViewController.loadUrl(win, url)
      },
      showBlankOrUrl: async (url, anchorBounds) => {
        if (!windowManager || !searchViewController) return
        const win = windowManager.openSearchWindow(anchorBounds)
        if (url) {
          await searchViewController.loadUrl(win, url)
        } else {
          searchViewController.showBlankOverlay()
        }
      },
      navigate: (action) => {
        searchViewController?.navigate(action)
      },
      hideAndReleaseView: () => {
        searchViewController?.detachAndDestroy()
        windowManager?.hideSearchWindow()
      },
      clearSessionData: async () => {
        await searchViewController?.clearSessionData()
        windowManager?.hideSearchWindow()
      },
      broadcastState: (state) => {
        windowManager?.sendToSurface('search', 'search:state', state)
      },
      setPinned: (pinned) => windowManager?.setSearchPinned(pinned) ?? pinned,
    },
  })
  searchServiceRef = searchService

  const usageService = new ModelUsageService({
    userDataDir,
    logger,
  })

  const requestPipeline = new RequestPipelineService({
    settingsService,
    selectionService,
    providerPort,
    windowPort,
    usageService,
    logger,
    callbacks: {
      openResultPanel: (payload, anchorBounds) => {
        windowManager?.openResultPanel(payload, anchorBounds)
      },
      closeResultPanel: () => {
        windowManager?.hideResultPanel()
      },
      hideToolbar: (selectionId) => {
        windowManager?.hideToolbar(selectionId)
      },
      sendAiStarted: (payload) => {
        windowManager?.sendToSurface('result', 'ai:started', payload)
      },
      sendAiDelta: (payload) => {
        windowManager?.sendToSurface('result', 'ai:delta', payload)
      },
      sendAiDone: (payload) => {
        windowManager?.sendToSurface('result', 'ai:done', payload)
      },
      sendAiError: (payload) => {
        windowManager?.sendToSurface('result', 'ai:error', payload)
      },
      writeClipboardText: platformHelpers.writeClipboardText,
      openExternalUrl: platformHelpers.openExternal,
    },
  })

  windowManager.setReloadCallbacks({
    onResultPanelReloaded: () => {
      requestPipeline.handleResultPanelReloaded()
    },
    onToolbarReloaded: () => {
      const current = selectionService.getCurrent()
      if (current && !current.frozen) {
        windowManager?.sendToSurface('toolbar', 'selection:changed', current.selection)
        windowManager?.sendToSurface('toolbar', 'context:changed', current.context)
      }
    },
    onSearchWindowLoaded: () => {
      windowManager?.sendToSurface('search', 'search:state', searchService.getState())
    },
    onSearchWindowResize: () => {
      searchViewController?.syncBounds()
    },
    onSearchWindowClosedByUser: () => {
      searchService.closeSearch()
    },
  })

  const router = createAppIpcRouter({
    userDataDir,
    settingsService,
    permissionPort,
    providerPort,
    selectionService,
    requestPipeline,
    searchService,
    usageService,
    onAccessibilityGranted: () => {
      selectionAdapter?.ensureStarted()
    },
    setResultPinned: (pinned) => windowManager?.setResultPinned(pinned) ?? pinned,
    openSettingsWindow: (section) => {
      windowManager?.openSettings(section)
    },
    ...platformHelpers,
    logger,
  })

  bindRouterToElectronIpc(router, windowManager, logger)
  createAppTray(windowManager, searchService)

  // 启动全局划词监听
  selectionAdapter = new ElectronSelectionAdapter({
    windowPort,
    logger,
    onExternalScroll: () => {
      selectionService.hideActiveToolbar()
    },
    onExternalMouseDown: (point) => {
      if (windowManager?.isToolbarVisible() && !windowManager.isPointInsideToolbar(point)) {
        selectionService.hideActiveToolbar({ force: true })
      }
    },
    onExternalKeyDown: ({ key, isModifier }) => {
      if (!windowManager?.isToolbarVisible()) return
      if (key === 'Escape') {
        selectionService.hideActiveToolbar({ force: true })
        return
      }
      if (!isModifier && !windowManager.isToolbarFocused()) {
        selectionService.hideActiveToolbar({ force: true })
      }
    },
  })
  selectionAdapter.start((snapshot, handle) => {
    selectionService.handleSelectionDetected(snapshot, handle)
  })

  // 启动时注册呼出悬浮工具栏全局快捷键
  const currentSettingsForHotkey = settingsService.getSettingsView()
  syncToolbarHotkey({
    selectionTriggerMode: currentSettingsForHotkey.selectionTriggerMode,
    shortcuts: currentSettingsForHotkey.shortcuts,
  })

  // 仅在 E2E 测试环境下暴露主进程选区与搜索页选区钩子，不面向 renderer 或生产环境
  if (process.env.GLOSSAE_E2E_HOOKS === '1') {
    ;(
      globalThis as unknown as {
        __glossaeE2e?: {
          emitSelection: (snapshot: SelectionSnapshot, handle?: unknown) => boolean
          inspectSearchViewSelection: () => Promise<boolean>
          selectTextInSearchView: (selector: string) => Promise<boolean>
        }
      }
    ).__glossaeE2e = {
      emitSelection: (snapshot, handle) =>
        selectionService.handleSelectionDetected(snapshot, handle),
      inspectSearchViewSelection: async () => {
        const searchWin = windowManager?.getWindow('search')
        if (!searchWin || !searchViewController) return false
        return searchViewController.inspectSearchViewSelection(searchWin)
      },
      selectTextInSearchView: async (selector: string) => {
        const searchWin = windowManager?.getWindow('search')
        if (!searchWin || !searchViewController) return false
        const views = searchWin.contentView.children
        const childView = views[0] as { webContents?: Electron.WebContents } | undefined
        if (!childView?.webContents || childView.webContents.isDestroyed()) return false
        await childView.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
            return true;
          })()`,
          true,
        )
        return searchViewController.inspectSearchViewSelection(searchWin, childView.webContents)
      },
    }
  }

  // 首次启动引导或尚未配置模型档案时打开设置窗口；已有配置时静默常驻托盘
  const initialView = settingsService.getSettingsView()
  if (!initialView.onboardingCompleted || !initialView.activeProfileId) {
    windowManager.openSettings('general')
  }

  // 启动后异步静默预热悬浮工具栏与结果面板，消除首次划词冷启动延迟（不影响首窗顺序）
  if (process.env.GLOSSAE_E2E_HOOKS !== '1') {
    setTimeout(() => {
      windowManager?.prewarmFloatingWindows()
    }, 300)
  }

  logger.info('app', { message: 'Glossae M1b main process ready' })
}

function createAppTray(manager: WindowManager, searchService: SearchService): void {
  const icon = createTrayNativeImage()

  tray = new Tray(icon)
  tray.setToolTip('Glossae')

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '打开设置',
      click: () => manager.openSettings('general'),
    },
    {
      label: '显示搜索窗口',
      click: () => {
        void searchService.showSearch()
      },
    },
    {
      label: '打开知识库（M4）',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '退出 Glossae',
      click: () => {
        selectionAdapter?.stop()
        manager.markQuitting()
        app.quit()
      },
    },
  ])

  tray.setContextMenu(contextMenu)
  tray.on('click', () => {
    manager.openSettings('general')
  })
}
