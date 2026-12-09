import path from 'node:path'
import { app, BrowserWindow, Menu, nativeTheme, screen, Tray } from 'electron'
import { normalizeAcceleratorForCompare } from '@contracts/settings'
import type { SelectionSnapshot, WebSourceRef } from '@contracts/types'
import { buildSingleDisplayRectFromDip } from '@core/capture/index'
import { extractSurroundingFromOcr } from '@core/context/index'
import type { CapturePort, OcrPort, WebSearchPort } from '@core/ports/index'
import { bindRouterToElectronIpc, createElectronIpcPlatformHelpers } from './ipc/electron-ipc'
import { createAppIpcRouter } from './ipc/handlers'
import {
  ElectronCaptureAdapter,
  prepareImageForVisionModel,
  writeImageDataUrlToClipboard,
} from './platform/capture'
import { ElectronHotkeyAdapter } from './platform/hotkey'
import { listInstalledApps } from './platform/installed-apps'
import { GutenOcrAdapter } from './platform/ocr'
import { SafePageFetchAdapter } from './platform/page-fetch'
import { ElectronPermissionAdapter } from './platform/permission'
import { ElectronSecretAdapter } from './platform/secret'
import { ElectronSelectionAdapter } from './platform/selection'
import { createTrayNativeImage } from './platform/tray-icon'
import { HybridWebSearchAdapter } from './platform/web-search'
import { ElectronWindowAdapter } from './platform/window'
import { CompositeProviderAdapter } from './providers/registry'
import { CaptureService } from './services/capture'
import { ConversationArchiveService } from './services/conversations'
import { KnowledgeService } from './services/knowledge'
import { StructuredLogger } from './services/logger'
import { RequestPipelineService } from './services/requests'
import { SearchService } from './services/search'
import { SelectionContextService } from './services/selection'
import { SettingsService } from './services/settings'
import { ModelUsageService } from './services/usage'
import { resolvePreloadPath, resolveRendererHtmlPath, WindowManager } from './windows/manager'
import { SearchViewController } from './windows/search-view'

/**
 * Glossae 主进程入口：单实例锁、日志、安全存储、设置服务、划词监听、截图与本地 OCR、
 * 双协议模型适配、统一请求管线、IPC 路由、7 窗口管理器与系统托盘。
 */

const isE2eHooksEnabled = !app.isPackaged && process.env.GLOSSAE_E2E_HOOKS === '1'

if (!app.isPackaged && process.env.GLOSSAE_USER_DATA_DIR) {
  app.setPath('userData', process.env.GLOSSAE_USER_DATA_DIR)
}

if (!app.isPackaged && process.env.GLOSSAE_E2E_LANG) {
  app.commandLine.appendSwitch('lang', process.env.GLOSSAE_E2E_LANG)
}

let tray: Tray | null = null
let windowManager: WindowManager | null = null
let selectionAdapter: ElectronSelectionAdapter | null = null
let hotkeyAdapter: ElectronHotkeyAdapter | null = null
let searchViewController: SearchViewController | null = null
let captureServiceRef: CaptureService | null = null
let knowledgeServiceRef: KnowledgeService | null = null
let requestPipelineRef: RequestPipelineService | null = null
let settingsServiceRef: SettingsService | null = null
let toolbarAppWatchTimer: ReturnType<typeof setInterval> | null = null
let prewarmTimer: ReturnType<typeof setTimeout> | null = null
let pendingSecondInstanceOpen = false
let quitCleanupFinished = false

function openPrimaryAppWindow(): void {
  if (!windowManager) return
  const view = settingsServiceRef?.getSettingsView()
  if (view && (!view.onboardingCompleted || !view.activeProfileId)) {
    windowManager.openSettings('general')
    return
  }
  windowManager.openWorkspace({ view: 'conversations' })
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (commandLine.includes('--silent')) return
    if (windowManager) {
      openPrimaryAppWindow()
    } else {
      pendingSecondInstanceOpen = true
    }
  })

  app
    .whenReady()
    .then(() => {
      bootstrapMainProcess()
    })
    .catch((err) => {
      console.error('[glossae] 主进程启动失败:', err)
    })

  app.on('before-quit', (event) => {
    if (quitCleanupFinished) return

    if (prewarmTimer) {
      clearTimeout(prewarmTimer)
      prewarmTimer = null
    }
    if (toolbarAppWatchTimer) {
      clearInterval(toolbarAppWatchTimer)
      toolbarAppWatchTimer = null
    }
    // 先中止全部在途模型请求与计时器，再关闭 SQLite，避免退出期间异步写库竞态
    requestPipelineRef?.disposeAll()
    const activeCaptureId = captureServiceRef?.getActiveSession()?.sessionId
    if (activeCaptureId) {
      captureServiceRef?.releaseSession(activeCaptureId)
    }
    windowManager?.closeCaptureOverlays()
    searchViewController?.detachAndDestroy()
    knowledgeServiceRef?.close()
    hotkeyAdapter?.unregisterAll()
    selectionAdapter?.stop()
    if (tray) {
      tray.destroy()
      tray = null
    }
    windowManager?.markQuitting()

    if (searchViewController) {
      event.preventDefault()
      quitCleanupFinished = true
      const cleanup = searchViewController.clearCacheOnQuit().catch(() => undefined)
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 1200))
      void Promise.race([cleanup, timeout]).finally(() => {
        app.quit()
      })
      return
    }
    quitCleanupFinished = true
  })

  app.on('window-all-closed', () => {
    // 桌面阅读助手常驻托盘，关闭所有窗口后保持后台运行
  })

  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) {
      openPrimaryAppWindow()
    }
  })
}

function resolveSafeDevRendererUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]' ||
        parsed.hostname === '::1')
    ) {
      return parsed.toString()
    }
  } catch {
    // 非法 URL 一律忽略，回退本地打包资源
  }
  return undefined
}

function bootstrapMainProcess(): void {
  // Windows / Linux 不使用 macOS 顶部全局菜单栏，隐藏 Electron 默认 File/Edit/View/Window 菜单栏
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
  }

  const userDataDir = app.getPath('userData')
  const appVersion = app.getVersion()
  const rendererDevUrl = !app.isPackaged
    ? resolveSafeDevRendererUrl(process.env.ELECTRON_RENDERER_URL)
    : undefined
  const isDev = Boolean(rendererDevUrl)

  const logger = new StructuredLogger(path.join(userDataDir, 'logs'), appVersion)
  process.on('unhandledRejection', (reason) => {
    logger.error('app', {
      message: `unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    })
  })
  const secretPort = new ElectronSecretAdapter()
  const permissionPort = new ElectronPermissionAdapter()
  const windowPort = new ElectronWindowAdapter()
  hotkeyAdapter = new ElectronHotkeyAdapter()
  let registeredToolbarShortcut: string | null = null
  let registeredCaptureShortcut: string | null = null

  const unregisterGlobalHotkeys = () => {
    if (!hotkeyAdapter) return
    if (registeredToolbarShortcut) {
      hotkeyAdapter.unregister(registeredToolbarShortcut)
      registeredToolbarShortcut = null
    }
    if (registeredCaptureShortcut) {
      hotkeyAdapter.unregister(registeredCaptureShortcut)
      registeredCaptureShortcut = null
    }
  }

  // 原子重注册事务：先统一注销全部旧快捷键再统一注册新快捷键，防止解除同键冲突时后跑项误注销刚注册好的另一全局快捷键
  const syncGlobalHotkeys = (params: {
    selectionTriggerMode: 'both' | 'hotkey' | 'auto'
    shortcuts: { triggerToolbar: string; capture: string }
  }) => {
    if (!hotkeyAdapter) return
    unregisterGlobalHotkeys()

    if (params.selectionTriggerMode !== 'auto') {
      const toolbarAccel = params.shortcuts.triggerToolbar.trim()
      if (toolbarAccel) {
        const ok = hotkeyAdapter.register(toolbarAccel, () => {
          void (async () => {
            const captured = await selectionAdapter?.captureCurrentSelectionNow()
            if (captured) {
              selectionService.handleSelectionDetected(captured.snapshot, captured.handle, {
                viaHotkey: true,
              })
            }
          })().catch((err) => {
            logger.warn('hotkey', {
              message: `工具栏快捷键执行失败: ${err instanceof Error ? err.message : String(err)}`,
            })
          })
        })
        if (ok) {
          registeredToolbarShortcut = toolbarAccel
          logger.info('hotkey', { message: `工具栏快捷键已注册: ${toolbarAccel}` })
        } else {
          logger.warn('hotkey', { message: `工具栏快捷键注册失败或被占用: ${toolbarAccel}` })
        }
      }
    }

    const captureAccel = params.shortcuts.capture.trim()
    const toolbarNormalized = registeredToolbarShortcut
      ? normalizeAcceleratorForCompare(registeredToolbarShortcut, process.platform)
      : null
    if (
      captureAccel &&
      (!toolbarNormalized ||
        normalizeAcceleratorForCompare(captureAccel, process.platform) !== toolbarNormalized)
    ) {
      const ok = hotkeyAdapter.register(captureAccel, () => {
        void captureServiceRef?.startCapture().catch((err) => {
          logger.warn('capture', {
            message: `全局截图快捷键触发失败: ${err instanceof Error ? err.message : String(err)}`,
          })
        })
      })
      if (ok) {
        registeredCaptureShortcut = captureAccel
        logger.info('hotkey', { message: `截图快捷键已注册: ${captureAccel}` })
      } else {
        logger.warn('hotkey', { message: `截图快捷键注册失败或被占用: ${captureAccel}` })
      }
    } else if (captureAccel && toolbarNormalized) {
      logger.warn('hotkey', {
        message: `截图快捷键与工具栏快捷键在当前平台等价冲突，已跳过覆盖注册: ${captureAccel}`,
      })
    }
  }

  windowManager = new WindowManager({
    preloadPath: resolvePreloadPath(__dirname),
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl,
    isDev,
    logger,
  })

  const settingsService = new SettingsService({
    userDataDir,
    secretPort,
    logger,
    knowledgeStatusProvider: () =>
      knowledgeServiceRef?.getStatus() ?? {
        jsonlPath: path.join(userDataDir, 'glossary.jsonl'),
        jsonlOk: true,
        draftStoreOk: true,
        sinkRetryOk: true,
        sqliteEnabled: true,
        sqlitePath: path.join(userDataDir, 'glossary.db'),
        indexVersion: 0,
        entryCount: 0,
        draftCount: 0,
        incompleteSinkCount: 0,
        lastRebuiltAt: null,
      },
    onRuntimeConfigChanged: (runtimeConfig) => {
      windowManager?.broadcastRuntimeConfig(runtimeConfig)
    },
    onLaunchAtLoginChanged: (enabled, silentLaunch) => {
      try {
        if (process.platform === 'win32') {
          app.setLoginItemSettings({
            openAtLogin: enabled,
            path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
            ...(silentLaunch ? { args: ['--silent'] } : { args: [] }),
          })
        } else {
          app.setLoginItemSettings({ openAtLogin: enabled })
        }
      } catch {
        logger.warn('app', { message: '同步开机自启设置失败' })
      }
    },
    onThemeChanged: (theme) => {
      nativeTheme.themeSource = theme
    },
    onShortcutsChanged: (params) => {
      syncGlobalHotkeys(params)
    },
    onExcludedAppsChanged: (excludedApps) => {
      selectionAdapter?.setExcludedApps(excludedApps)
    },
  })

  // 启动时立即同步持久化主题到 Electron 原生窗口主题
  settingsServiceRef = settingsService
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

  const startToolbarAppWatch = () => {
    stopToolbarAppWatch()
    if (isE2eHooksEnabled) return

    let initialToken: string | null = null
    let ownAppToken: string | null = null
    let checking = false

    void Promise.all([windowPort.getFrontmostAppToken(), windowPort.getOwnAppToken()])
      .then(([frontToken, selfToken]) => {
        initialToken = frontToken
        ownAppToken = selfToken
      })
      .catch(() => undefined)

    toolbarAppWatchTimer = setInterval(() => {
      if (checking) return
      if (!windowManager?.isToolbarVisible()) {
        stopToolbarAppWatch()
        return
      }
      // 用户正在操作悬浮工具栏本身（例如展开搜索引擎下拉菜单或语境面板），不触发切应用自动隐藏
      if (windowManager.isToolbarFocused()) {
        return
      }
      if (!initialToken) return
      checking = true
      void windowPort
        .getFrontmostAppToken()
        .then((currentToken) => {
          if (!currentToken || currentToken === initialToken) return
          if (windowManager?.isToolbarFocused()) return
          // 点击悬浮工具栏按钮时 macOS 会先将前台应用切换至 Glossae 自身；只要未聚焦到其他主窗口，继续保留工具栏
          if (
            ownAppToken &&
            currentToken === ownAppToken &&
            !windowManager?.isAnyNonToolbarWindowFocused()
          ) {
            return
          }
          selectionService.hideActiveToolbar({ force: true })
        })
        .catch(() => undefined)
        .finally(() => {
          checking = false
        })
    }, 450)
  }

  // M2/M3 截图、本地 OCR、安全网页抓取与混合联网搜索适配器
  const baseCapturePort = new ElectronCaptureAdapter(logger)
  const baseOcrPort = new GutenOcrAdapter(logger)
  const pageFetchPort = new SafePageFetchAdapter({
    allowLoopbackForTest: isE2eHooksEnabled,
    logger,
  })
  const baseWebSearchPort = new HybridWebSearchAdapter({ logger })

  let e2eMockCapturePng: string | null = null
  let e2eMockOcrText: string | null = null
  let e2eMockOcrError: string | null = null
  let e2eMockWebSearchResults: WebSourceRef[] | null = null
  let e2eSimulatingExternalSelection = false

  const capturePort: CapturePort = isE2eHooksEnabled
    ? {
        getDisplays: () => baseCapturePort.getDisplays(),
        captureAndCompose: async (session, displayRects) => {
          if (e2eMockCapturePng) return e2eMockCapturePng
          return baseCapturePort.captureAndCompose(session, displayRects)
        },
      }
    : baseCapturePort

  const ocrPort: OcrPort = isE2eHooksEnabled
    ? {
        recognize: async (imageDataUrl, languages) => {
          if (e2eMockOcrError) {
            throw new Error(e2eMockOcrError)
          }
          if (e2eMockOcrText !== null) {
            return e2eMockOcrText
          }
          return baseOcrPort.recognize(imageDataUrl, languages)
        },
      }
    : baseOcrPort

  const webSearchPort: WebSearchPort = isE2eHooksEnabled
    ? {
        search: async (query, options) => {
          if (e2eMockWebSearchResults !== null) {
            return e2eMockWebSearchResults.slice(0, options.maxResults)
          }
          return baseWebSearchPort.search(query, options)
        },
      }
    : baseWebSearchPort

  const effectivePermissionPort = isE2eHooksEnabled
    ? {
        getStatus: () => ({
          ...permissionPort.getStatus(),
          screen: e2eMockCapturePng ? ('granted' as const) : permissionPort.getStatus().screen,
        }),
        request: (kind: 'accessibility' | 'screen') => permissionPort.request(kind),
      }
    : permissionPort

  const selectionService = new SelectionContextService({
    settingsService,
    isOwnWindowFocused: () => {
      // E2E 钩子模拟外部应用划词时，测试流程刚操作完设置窗导致其仍持有焦点，跳过焦点误拦但保留 sourceApp 校验
      if (isE2eHooksEnabled && e2eSimulatingExternalSelection) {
        return false
      }
      // 内置搜索窗口内由 SearchViewController 产生 surface: 'search' 快照，其余外壳窗口聚焦时一律阻断全局划词自循环
      const focused = BrowserWindow.getFocusedWindow()
      if (!focused) return false
      const surface = windowManager?.resolveSenderContext(focused.webContents.id)?.surface
      return surface !== undefined && surface !== 'search'
    },
    onSelectionShow: (selection, context) => {
      windowManager?.showToolbarAt(selection, context)
      startToolbarAppWatch()
    },
    onContextChanged: (context) => {
      windowManager?.sendToSurface('toolbar', 'context:changed', context)
    },
    onToolbarHide: (selectionId) => {
      stopToolbarAppWatch()
      windowManager?.hideToolbar(selectionId)
    },
    captureSurroundingL2: async (selection) => {
      // E2E 模式下除非显式测试，不跑真实屏幕 L2 抓拍以保持测试稳定快速
      if (isE2eHooksEnabled) {
        return { surrounding: null }
      }
      const perm = effectivePermissionPort.getStatus()
      if (perm.screen === 'denied') {
        return { surrounding: null, skippedForPermission: true }
      }
      if (!selection.bounds) {
        return { surrounding: null }
      }
      // 抓屏前复核选区仍处于活跃状态，避免快速切离或切入私密窗口后抓拍其他应用
      if (!selectionService.isSelectionActive(selection.id)) {
        return { surrounding: null }
      }
      // 若配置了隐私排除列表，抓屏前再校验当前前台窗口（识别失败采取 Fail-Closed，绝不抓拍排除应用周边明文）
      if (settingsService.getSettingsView().excludedApps.length > 0) {
        const currentWin = await windowPort.getActiveWindow()
        if (!currentWin || selectionService.isExcludedWindowInfo(currentWin)) {
          return { surrounding: null }
        }
      }
      try {
        const displays = capturePort.getDisplays()
        const centerPt = {
          x: Math.round(selection.bounds.x + selection.bounds.width / 2),
          y: Math.round(selection.bounds.y + selection.bounds.height / 2),
        }
        const nearestId = screen.getDisplayNearestPoint(centerPt).id
        const targetDisplay =
          displays.find((d) => d.displayId === nearestId) ??
          displays.find((d) => d.isPrimary) ??
          displays[0]
        if (!targetDisplay) return { surrounding: null }
        const scale = targetDisplay.scaleFactor > 0 ? targetDisplay.scaleFactor : 1
        const dispDipW =
          targetDisplay.dipBounds?.width ?? Math.round(targetDisplay.bounds.width / scale)
        const dispDipH =
          targetDisplay.dipBounds?.height ?? Math.round(targetDisplay.bounds.height / scale)
        const dispDipX = targetDisplay.dipBounds?.x ?? Math.round(targetDisplay.bounds.x / scale)
        const dispDipY = targetDisplay.dipBounds?.y ?? Math.round(targetDisplay.bounds.y / scale)

        // 取选区上下各 180px、左右宽 720px 的轻量条带，避免整屏 OCR 拖慢速度
        const localCenterX = selection.bounds.x - dispDipX + selection.bounds.width / 2
        const localCenterY = selection.bounds.y - dispDipY + selection.bounds.height / 2
        const stripW = Math.min(dispDipW, 760)
        const stripH = Math.min(dispDipH, 360)
        const stripRect = buildSingleDisplayRectFromDip(
          {
            x: Math.max(0, Math.min(dispDipW - stripW, localCenterX - stripW / 2)),
            y: Math.max(0, Math.min(dispDipH - stripH, localCenterY - stripH / 2)),
            width: stripW,
            height: stripH,
          },
          targetDisplay,
        )
        if (!stripRect) return { surrounding: null }

        // 二次复核活跃选区，降低切窗窗口期竞态
        if (!selectionService.isSelectionActive(selection.id)) {
          return { surrounding: null }
        }
        const pngDataUrl = await capturePort.captureAndCompose(
          {
            sessionId: `l2-${selection.id}`,
            displays,
            mode: 'region',
            sourceApp: selection.sourceApp,
            sourceAppId: selection.sourceAppId ?? null,
            sourceTitle: selection.windowTitle ?? null,
            imageRevision: 1,
            ocrRevision: 1,
            createdAt: selection.capturedAt,
          },
          [stripRect],
        )
        if (!selectionService.isSelectionActive(selection.id)) {
          return { surrounding: null }
        }
        const ocrLangs = settingsService.getSettingsView().context.ocrLanguages
        const recognized = await ocrPort.recognize(pngDataUrl, ocrLangs)
        return { surrounding: extractSurroundingFromOcr(recognized, selection.text, 300) }
      } catch {
        return { surrounding: null }
      }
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
    isDev,
    allowLoopbackForTest: isE2eHooksEnabled,
    logger,
  })

  const searchService = new SearchService({
    settingsService,
    selectionService,
    pageFetchPort,
    onExplainPage: (params) => {
      captureServiceRef?.cancelPendingExplainLaunch()
      requestPipelineRef?.runPageExplain(params)
    },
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
      extractCurrentHtml: async () => {
        if (!searchViewController) {
          throw new Error('搜索页面视图尚未初始化')
        }
        return searchViewController.extractCurrentHtml()
      },
      sendExtracted: (payload) => {
        windowManager?.sendToSurface('search', 'search:extracted', payload)
      },
      setExtractPreviewInset: (px) => {
        searchViewController?.setBottomInset(px)
      },
    },
  })
  searchServiceRef = searchService

  const usageService = new ModelUsageService({
    userDataDir,
    logger,
  })

  const conversationArchive = new ConversationArchiveService({
    userDataDir,
    settingsService,
    logger,
    onChanged: (summaries) => {
      windowManager?.sendToSurface('settings', 'conversations:changed', summaries)
    },
  })

  const knowledgeService = new KnowledgeService({
    userDataDir,
    settingsService,
    logger,
    onSinkStatus: (report) => {
      windowManager?.broadcastKnowledgeEvent('knowledge:sinkStatus', report)
    },
    onIndexStatus: (status) => {
      windowManager?.broadcastKnowledgeEvent('knowledge:indexStatus', status)
    },
  })
  knowledgeServiceRef = knowledgeService
  try {
    knowledgeService.initializeAndRecover()
  } catch (err) {
    logger.error('knowledge', {
      code: 'E_STORE_CORRUPT',
      message: `知识库启动恢复异常，已降级启动主进程: ${err instanceof Error ? err.message : String(err)}`,
    })
  }

  const requestPipeline = new RequestPipelineService({
    settingsService,
    selectionService,
    providerPort,
    windowPort,
    conversationArchive,
    knowledgeService,
    pageFetchPort,
    webSearchPort,
    getWebSearchApiKey: () => settingsService.getDecryptedWebSearchApiKey(),
    getSystemLocale: () => app.getLocale(),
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
      sendDraftCreated: (payload) => {
        windowManager?.sendToSurface('result', 'draft:create', payload)
        windowManager?.sendToSurface('settings', 'draft:create', payload)
        windowManager?.sendToSurface('knowledge', 'draft:create', payload)
      },
      sendWorkspaceAiStarted: (payload) => {
        windowManager?.sendToSurface('settings', 'workspace:aiStarted', payload)
      },
      sendWorkspaceAiDelta: (payload) => {
        windowManager?.sendToSurface('settings', 'workspace:aiDelta', payload)
      },
      sendWorkspaceAiDone: (payload) => {
        windowManager?.sendToSurface('settings', 'workspace:aiDone', payload)
      },
      sendWorkspaceAiError: (payload) => {
        windowManager?.sendToSurface('settings', 'workspace:aiError', payload)
      },
      writeClipboardText: platformHelpers.writeClipboardText,
      openExternalUrl: platformHelpers.openExternal,
      writeImageDataUrl: writeImageDataUrlToClipboard,
      saveImageDataUrl: platformHelpers.saveCaptureImage,
      onReleaseCaptureSession: (sessionId) => {
        captureServiceRef?.releaseSession(sessionId)
      },
      resolveOcrForVisionFallback: async (sessionId) =>
        (await captureServiceRef?.resolveOcrForVisionFallback(sessionId)) ?? null,
    },
  })
  requestPipelineRef = requestPipeline

  const captureService = new CaptureService({
    settingsService,
    permissionPort: effectivePermissionPort,
    windowPort,
    capturePort,
    ocrPort,
    logger,
    captureSettleMs: isE2eHooksEnabled ? 0 : 45,
    openSettingsWindow: (section) => {
      windowManager?.openSettings(section)
    },
    writeImageDataUrl: writeImageDataUrlToClipboard,
    writeClipboardText: platformHelpers.writeClipboardText,
    prepareVisionImage: (url) => prepareImageForVisionModel(url),
    onExplainLaunch: (payload) => {
      requestPipeline.runCaptureAction(payload)
    },
    windowBridge: {
      openOverlays: (session, activeDisplayId) =>
        windowManager?.openCaptureOverlays(session, activeDisplayId) ?? null,
      activateDisplay: (sessionId, displayId) =>
        windowManager?.activateCaptureDisplay(sessionId, displayId) ?? null,
      setOverlaysVisible: async (visible) => {
        await windowManager?.setCaptureOverlaysVisible(visible)
      },
      sendCompletedToOwner: (ownerSenderId, payload) => {
        windowManager?.sendToCaptureOwner(ownerSenderId, 'capture:completed', payload)
      },
      sendOcrResultToOwner: (ownerSenderId, payload) => {
        windowManager?.sendToCaptureOwner(ownerSenderId, 'capture:ocrResult', payload)
      },
      closeOverlays: () => {
        windowManager?.closeCaptureOverlays()
      },
      getCursorDisplayId: () => windowManager?.getCursorDisplayId() ?? null,
    },
  })
  captureServiceRef = captureService

  windowManager.setReloadCallbacks({
    onResultPanelReloaded: () => {
      requestPipeline.handleResultPanelReloaded()
    },
    onResultWindowClosedByUser: () => {
      requestPipeline.closeResult()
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
    onCaptureCursorDisplayChanged: (displayId) => {
      captureService.handleCursorDisplayChanged(displayId)
    },
    onCaptureOverlayDestroyed: (senderId, forceReleaseAll) => {
      captureService.handleOverlayDestroyed(senderId, forceReleaseAll)
    },
  })

  const router = createAppIpcRouter({
    userDataDir,
    settingsService,
    permissionPort: effectivePermissionPort,
    providerPort,
    webSearchPort,
    selectionService,
    requestPipeline,
    searchService,
    captureService,
    conversationArchive,
    knowledgeService,
    usageService,
    onAccessibilityGranted: () => {
      selectionAdapter?.ensureStarted()
    },
    setResultPinned: (pinned) => windowManager?.setResultPinned(pinned) ?? pinned,
    openSettingsWindow: (section) => {
      windowManager?.openSettings(section)
    },
    openWorkspaceWindow: (target) => {
      windowManager?.openWorkspace(target)
    },
    openReviewWindow: (draftId) => {
      windowManager?.openReviewWindow(draftId)
    },
    closeReviewWindow: () => {
      windowManager?.hideReviewWindow()
    },
    openKnowledgeWindow: (state) => {
      windowManager?.openKnowledgeWindow(state)
    },
    onReviewDraftFetched: (draftId) => {
      windowManager?.markReviewDraftFetched(draftId)
    },
    onRevisionDraftUpdated: (draftId) => {
      windowManager?.rebindReviewIfMatching(draftId)
    },
    listInstalledApps,
    ...platformHelpers,
    logger,
  })

  bindRouterToElectronIpc(router, windowManager, logger)
  createAppTray(windowManager, searchService, captureService, logger)

  // 启动全局划词监听（同步下发隐私排除列表至底层原生钩子，阻止向密码管理器注入复制快捷键）
  selectionAdapter = new ElectronSelectionAdapter({
    windowPort,
    logger,
    initialExcludedApps: settingsService.getSettingsView().excludedApps,
    isExcludedWindow: (activeWin) => selectionService.isExcludedWindowInfo(activeWin),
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

  // 启动时注册呼出悬浮工具栏与全局截图快捷键
  const currentSettingsForHotkey = settingsService.getSettingsView()
  syncGlobalHotkeys({
    selectionTriggerMode: currentSettingsForHotkey.selectionTriggerMode,
    shortcuts: currentSettingsForHotkey.shortcuts,
  })

  // 仅在非打包 E2E 测试环境下暴露主进程选区、搜索页与截图测试钩子，不面向 renderer 或生产包
  if (isE2eHooksEnabled) {
    ;(
      globalThis as unknown as {
        __glossaeE2e?: {
          emitSelection: (snapshot: SelectionSnapshot, handle?: unknown) => boolean
          inspectSearchViewSelection: () => Promise<boolean>
          selectTextInSearchView: (selector: string) => Promise<boolean>
          startCapture: () => Promise<{ sessionId: string; displayCount: number }>
          setMockCapturePng: (dataUrl: string | null) => void
          setMockOcrResult: (opts: { text?: string | null; error?: string | null }) => void
          setMockWebSearchResults: (results: WebSourceRef[] | null) => void
          hasActiveCaptureSession: (sessionId: string) => boolean
        }
      }
    ).__glossaeE2e = {
      emitSelection: (snapshot, handle) => {
        e2eSimulatingExternalSelection = true
        try {
          return selectionService.handleSelectionDetected(snapshot, handle)
        } finally {
          e2eSimulatingExternalSelection = false
        }
      },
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
      startCapture: async () => {
        const session = await captureService.startCapture()
        return { sessionId: session.sessionId, displayCount: session.displays.length }
      },
      setMockCapturePng: (dataUrl) => {
        e2eMockCapturePng = dataUrl
      },
      setMockOcrResult: (opts) => {
        e2eMockOcrText = opts.text ?? null
        e2eMockOcrError = opts.error ?? null
      },
      setMockWebSearchResults: (results) => {
        e2eMockWebSearchResults = results
      },
      hasActiveCaptureSession: (sessionId) => captureService.hasActiveSession(sessionId),
    }
  }

  // 首次启动引导或尚未配置模型档案时打开设置窗口；开启静默启动时驻留菜单栏/托盘，否则直接打开主工作台
  const initialView = settingsService.getSettingsView()
  const openedSilently = initialView.silentLaunch || process.argv.includes('--silent')
  if (!initialView.onboardingCompleted || !initialView.activeProfileId) {
    pendingSecondInstanceOpen = false
    windowManager.openSettings('general')
  } else if (pendingSecondInstanceOpen) {
    pendingSecondInstanceOpen = false
    windowManager.openWorkspace({ view: 'conversations' })
  } else if (!openedSilently) {
    windowManager.openWorkspace({ view: 'conversations' })
  }
  windowManager.syncMacDockVisibility({ immediate: true })

  // 启动后异步静默预热悬浮工具栏与结果面板，消除首次划词冷启动延迟（不影响首窗顺序）
  if (!isE2eHooksEnabled) {
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null
      windowManager?.prewarmFloatingWindows()
    }, 300)
  }

  logger.info('app', { message: 'Glossae main process ready' })
}

function createAppTray(
  manager: WindowManager,
  searchService: SearchService,
  captureService: CaptureService,
  logger: StructuredLogger,
): void {
  const icon = createTrayNativeImage()

  tray = new Tray(icon)
  tray.setToolTip('Glossae')

  if (process.platform !== 'darwin') {
    nativeTheme.on('updated', () => {
      if (tray && !tray.isDestroyed()) {
        tray.setImage(createTrayNativeImage())
      }
    })
  }

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '打开主窗口（会话与知识库）',
      click: () => manager.openWorkspace({ view: 'conversations' }),
    },
    { type: 'separator' },
    {
      label: '截图解释',
      click: () => {
        void captureService.startCapture().catch((err) => {
          logger.warn('capture', {
            message: `托盘触发截图失败: ${err instanceof Error ? err.message : String(err)}`,
          })
        })
      },
    },
    {
      label: '显示搜索窗口',
      click: () => {
        void searchService.showSearch().catch((err) => {
          logger.warn('search', {
            message: `托盘打开搜索窗口失败: ${err instanceof Error ? err.message : String(err)}`,
          })
        })
      },
    },
    {
      label: '打开知识库',
      click: () => manager.openWorkspace({ view: 'knowledge' }),
    },
    {
      label: '打开设置',
      click: () => manager.openSettings('general'),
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
    manager.openWorkspace({ view: 'conversations' })
  })
}
