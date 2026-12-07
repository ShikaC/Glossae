import path from 'node:path'
import { app, clipboard, dialog, ipcMain, shell } from 'electron'
import { INVOKE_CHANNELS } from '@contracts/channels'
import { saveImageDataUrlToFile } from '../platform/capture'
import { withClipboardLock } from '../platform/window'
import type { StructuredLogger } from '../services/logger'
import { isSafeExternalUrl, type WindowManager } from '../windows/manager'
import type { IpcRouter } from './router'

/**
 * 将纯业务 IpcRouter 绑定到 Electron ipcMain，并提供 Electron 平台能力包装函数。
 */
export function bindRouterToElectronIpc(
  router: IpcRouter,
  windowManager: Pick<WindowManager, 'resolveSenderContext'>,
  logger?: StructuredLogger,
): void {
  for (const channel of INVOKE_CHANNELS) {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, async (event, payload) => {
      // 纵深防御：要求 senderFrame 非空且严格等于顶层主帧，阻断空帧竞态与子帧调用
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) {
        return {
          ok: false,
          error: {
            code: 'E_CONTRACT_INVALID',
            message: '仅允许应用主帧发起 IPC 调用',
            retryable: false,
          },
        }
      }
      const sender = windowManager.resolveSenderContext(event.sender.id)
      const startedAt = Date.now()
      const result = await router.dispatch(channel, payload, sender)
      if (!result.ok) {
        logger?.warn('ipc', {
          code: result.error.code,
          durationMs: Date.now() - startedAt,
          message: `channel=${channel} surface=${sender?.surface ?? 'unknown'}`,
        })
      }
      return result
    })
  }
}

export function createElectronIpcPlatformHelpers(windowManager: Pick<WindowManager, 'getWindow'>) {
  return {
    openPath: (targetPath: string) => shell.openPath(targetPath),
    openExternal: (url: string) => {
      if (!isSafeExternalUrl(url)) {
        return Promise.reject(new Error('仅允许使用外部浏览器打开 http 或 https 链接'))
      }
      return shell.openExternal(url)
    },
    writeClipboardText: (text: string) => {
      void withClipboardLock(async () => {
        await clipboard.writeText(text)
      }).catch(() => undefined)
    },
    pickDirectory: async (): Promise<string | null> => {
      const parent = windowManager.getWindow('settings')
      const result = parent
        ? await dialog.showOpenDialog(parent, {
            properties: ['openDirectory', 'createDirectory'],
          })
        : await dialog.showOpenDialog({
            properties: ['openDirectory', 'createDirectory'],
          })
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0] ?? null
    },
    saveCaptureImage: async (dataUrl: string): Promise<{ saved: boolean; filePath?: string }> => {
      const parent = windowManager.getWindow('result')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const defaultPath = path.join(app.getPath('desktop'), `glossae-capture-${stamp}.png`)
      const dialogOpts: Electron.SaveDialogOptions = {
        defaultPath,
        filters: [{ name: 'PNG Image', extensions: ['png'] }],
      }
      const result = parent
        ? await dialog.showSaveDialog(parent, dialogOpts)
        : await dialog.showSaveDialog(dialogOpts)
      if (result.canceled || !result.filePath) {
        return { saved: false }
      }
      saveImageDataUrlToFile(dataUrl, result.filePath)
      return { saved: true, filePath: result.filePath }
    },
  }
}
