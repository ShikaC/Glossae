import path from 'node:path'
import { app, Menu, nativeTheme, Tray } from 'electron'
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

if (process.env.GLOSSAE_USER_DATA_DIR) {
  app.setPath('userData', process.env.GLOSSAE_USER_DATA_DIR)
}

let tray: Tray | null = null
let windowManager: WindowManager | null = null
let selectionAdapter: ElectronSelectionAdapter | null = null
let hotkeyAdapter: ElectronHotkeyAdapter | null = null
let searchViewController: SearchViewController | null = null
let captureServiceRef: CaptureService | null = null
let knowledgeServiceRef: KnowledgeService | null = null
let toolbarAppWatchTimer: ReturnType<typeof setInterval> | null = null

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    windowManager?.openWorkspace({ view: 'conversations' })
  })

  app.whenReady().then(() => {
    bootstrapMainProcess()
  })

  app.on('before-quit', () => {
    if (toolbarAppWatchTimer) {
      clearInterval(toolbarAppWatchTimer)
      toolbarAppWatchTimer = null
    }
    const activeCaptureId = captureServiceRef?.getActiveSession()?.sessionId
    if (activeCaptureId) {
      captureServiceRef?.releaseSession(activeCaptureId)
    }
    windowManager?.closeCaptureOverlays()
    searchViewController?.detachAndDestroy()
    void searchViewController?.clearCacheOnQuit()
    knowledgeServiceRef?.close()
    hotkeyAdapter?.unregisterAll()
    selectionAdapter?.stop()
    windowManager?.markQuitting()
  })

  app.on('window-all-closed', () => {
    // 桌面阅读助手常驻托盘，关闭所有窗口后保持后台运行
  })

  app.on('activate', (_event, hasVisibleWindows) => {
    if (!hasVisibleWindows) {
      windowManager?.openWorkspace({ view: 'conversations' })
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
  let registeredCaptureShortcut: string | null = null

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

  const syncCaptureHotkey = (shortcuts: { capture: string }) => {
    if (!hotkeyAdapter) return
    if (registeredCaptureShortcut) {
      hotkeyAdapter.unregister(registeredCaptureShortcut)
      registeredCaptureShortcut = null
    }
    const accel = shortcuts.capture.trim()
    if (!accel) return
    const ok = hotkeyAdapter.register(accel, () => {
      void captureServiceRef?.startCapture().catch((err) => {
        logger.warn('capture', {
          message: `全局截图快捷键触发失败: ${err instanceof Error ? err.message : String(err)}`,
        })
      })
    })
    if (ok) {
      registeredCaptureShortcut = accel
      logger.info('hotkey', { message: `截图快捷键已注册: ${accel}` })
    } else {
      logger.warn('hotkey', { message: `截图快捷键注册失败或被占用: ${accel}` })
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
      syncCaptureHotkey(params.shortcuts)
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

  // M2/M3 截图、本地 OCR、安全网页抓取与混合联网搜索适配器
  const baseCapturePort = new ElectronCaptureAdapter(logger)
  const baseOcrPort = new GutenOcrAdapter(logger)
  const pageFetchPort = new SafePageFetchAdapter({
    allowLoopbackForTest: process.env.GLOSSAE_E2E_HOOKS === '1',
    logger,
  })
  const baseWebSearchPort = new HybridWebSearchAdapter({ logger })

  let e2eMockCapturePng: string | null = null
  let e2eMockOcrText: string | null = null
  let e2eMockOcrError: string | null = null
  let e2eMockWebSearchResults: WebSourceRef[] | null = null

  const capturePort: CapturePort =
    process.env.GLOSSAE_E2E_HOOKS === '1'
      ? {
          getDisplays: () => baseCapturePort.getDisplays(),
          captureAndCompose: async (session, displayRects) => {
            if (e2eMockCapturePng) return e2eMockCapturePng
            return baseCapturePort.captureAndCompose(session, displayRects)
          },
        }
      : baseCapturePort

  const ocrPort: OcrPort =
    process.env.GLOSSAE_E2E_HOOKS === '1'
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

  const webSearchPort: WebSearchPort =
    process.env.GLOSSAE_E2E_HOOKS === '1'
      ? {
          search: async (query, options) => {
            if (e2eMockWebSearchResults !== null) {
              return e2eMockWebSearchResults.slice(0, options.maxResults)
            }
            return baseWebSearchPort.search(query, options)
          },
        }
      : baseWebSearchPort

  const effectivePermissionPort =
    process.env.GLOSSAE_E2E_HOOKS === '1'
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
    captureSurroundingL2: async (selection) => {
      // E2E 模式下除非显式测试，不跑真实屏幕 L2 抓拍以保持测试稳定快速
      if (process.env.GLOSSAE_E2E_HOOKS === '1') {
        return { surrounding: null }
      }
      const perm = effectivePermissionPort.getStatus()
      if (perm.screen === 'denied') {
        return { surrounding: null, skippedForPermission: true }
      }
      if (!selection.bounds) {
        return { surrounding: null }
      }
      try {
        const displays = capturePort.getDisplays()
        const primary = displays.find((d) => d.isPrimary) ?? displays[0]
        if (!primary) return { surrounding: null }
        const scale = primary.scaleFactor > 0 ? primary.scaleFactor : 1
        const dispDipW = Math.round(primary.bounds.width / scale)
        const dispDipH = Math.round(primary.bounds.height / scale)
        const dispDipX = Math.round(primary.bounds.x / scale)
        const dispDipY = Math.round(primary.bounds.y / scale)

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
          primary,
        )
        if (!stripRect) return { surrounding: null }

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
  let requestPipelineRef: RequestPipelineService | null = null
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
    pageFetchPort,
    onExplainPage: (params) => {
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
  knowledgeService.initializeAndRecover()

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
    captureSettleMs: process.env.GLOSSAE_E2E_HOOKS === '1' ? 0 : 45,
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
    onCaptureOverlayDestroyed: (senderId) => {
      captureService.handleOverlayDestroyed(senderId)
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
    openKnowledgeWindow: (state) => {
      windowManager?.openKnowledgeWindow(state)
    },
    onReviewDraftFetched: (draftId) => {
      windowManager?.markReviewDraftFetched(draftId)
    },
    onRevisionDraftUpdated: (draftId) => {
      windowManager?.rebindReviewIfMatching(draftId)
    },
    ...platformHelpers,
    logger,
  })

  bindRouterToElectronIpc(router, windowManager, logger)
  createAppTray(windowManager, searchService, captureService, logger)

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

  // 启动时注册呼出悬浮工具栏与全局截图快捷键
  const currentSettingsForHotkey = settingsService.getSettingsView()
  syncToolbarHotkey({
    selectionTriggerMode: currentSettingsForHotkey.selectionTriggerMode,
    shortcuts: currentSettingsForHotkey.shortcuts,
  })
  syncCaptureHotkey(currentSettingsForHotkey.shortcuts)

  // 仅在 E2E 测试环境下暴露主进程选区、搜索页与截图测试钩子，不面向 renderer 或生产环境
  if (process.env.GLOSSAE_E2E_HOOKS === '1') {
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

  // 首次启动引导或尚未配置模型档案时打开设置窗口；已有配置时静默常驻托盘并隐藏 macOS 程序坞图标
  const initialView = settingsService.getSettingsView()
  if (!initialView.onboardingCompleted || !initialView.activeProfileId) {
    windowManager.openSettings('general')
  }
  windowManager.syncMacDockVisibility({ immediate: true })

  // 启动后异步静默预热悬浮工具栏与结果面板，消除首次划词冷启动延迟（不影响首窗顺序）
  if (process.env.GLOSSAE_E2E_HOOKS !== '1') {
    setTimeout(() => {
      windowManager?.prewarmFloatingWindows()
    }, 300)
  }

  logger.info('app', { message: 'Glossae M4 main process ready' })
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
        void searchService.showSearch()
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
