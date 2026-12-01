import path from 'node:path'
import { app, Menu, nativeImage, Tray } from 'electron'
import { bindRouterToElectronIpc, createElectronIpcPlatformHelpers } from './ipc/electron-ipc'
import { createM0IpcRouter } from './ipc/handlers'
import { ElectronPermissionAdapter } from './platform/permission'
import { ElectronSecretAdapter } from './platform/secret'
import { StructuredLogger } from './services/logger'
import { SettingsService } from './services/settings'
import { resolvePreloadPath, resolveRendererHtmlPath, WindowManager } from './windows/manager'

/**
 * Glossae 主进程入口：单实例锁、日志、安全存储、设置服务、IPC 路由、7 窗口管理器与系统托盘。
 * 遵循 PROJECT-SPEC.md 4.1、6.8、8.2、8.4 与 M0 验收退出条件。
 */

let tray: Tray | null = null
let windowManager: WindowManager | null = null

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    windowManager?.openSettings('general')
  })

  app.whenReady().then(() => {
    bootstrapMainProcess()
  })

  app.on('before-quit', () => {
    windowManager?.markQuitting()
  })

  app.on('window-all-closed', () => {
    // 桌面阅读助手常驻托盘，关闭所有窗口后不退出应用
  })

  app.on('activate', () => {
    windowManager?.openSettings('general')
  })
}

function bootstrapMainProcess(): void {
  const userDataDir = app.getPath('userData')
  const appVersion = app.getVersion()
  const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)

  const logger = new StructuredLogger(path.join(userDataDir, 'logs'), appVersion)
  const secretPort = new ElectronSecretAdapter()
  const permissionPort = new ElectronPermissionAdapter()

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
  })

  const platformHelpers = createElectronIpcPlatformHelpers(windowManager)
  const router = createM0IpcRouter({
    userDataDir,
    settingsService,
    permissionPort,
    openSettingsWindow: (section) => {
      windowManager?.openSettings(section)
    },
    ...platformHelpers,
    logger,
  })

  bindRouterToElectronIpc(router, windowManager, logger)
  createAppTray(windowManager)

  // M0 阶段及首次启动引导（onboardingCompleted = false）默认打开设置窗口
  windowManager.openSettings('general')

  logger.info('app', { message: 'Glossae M0 main process ready' })
}

function createAppTray(manager: WindowManager): void {
  // 使用内联 16x16 极简模板图标，避免外部资源缺失导致托盘创建失败
  const iconSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">' +
    '<rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="#111827"/>' +
    '<text x="8" y="11.5" text-anchor="middle" font-size="9" font-family="sans-serif" fill="#ffffff">G</text>' +
    '</svg>'
  const icon = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(iconSvg).toString('base64')}`,
  )
  if (process.platform === 'darwin') {
    icon.setTemplateImage(true)
  }

  tray = new Tray(icon)
  tray.setToolTip('Glossae')

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '打开设置',
      click: () => manager.openSettings('general'),
    },
    {
      label: '显示搜索窗口（M1b）',
      enabled: false,
    },
    {
      label: '打开术语库（M4）',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '退出 Glossae',
      click: () => {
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
