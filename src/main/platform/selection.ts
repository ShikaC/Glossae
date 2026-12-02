import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { clipboard, screen } from 'electron'
import type {
  SelectionHookConstructor,
  SelectionHookInstance,
  TextSelectionData,
} from 'selection-hook'
import type { Rect, SelectionSnapshot } from '@contracts/types'
import type { SelectionPort, WindowPort } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'

const require = createRequire(import.meta.url)
const execFileAsync = promisify(execFile)

/**
 * 基于 selection-hook 2.1.2 的全局划词监听适配器。
 * - 自动将物理/屏幕坐标转换为 Electron DIP Rect
 * - 搭配 WindowPort 补全来源应用、窗口标题与主进程独占窗口句柄
 * - 监听 mouse-wheel 通知主进程隐藏工具栏
 * 遵循 PROJECT-SPEC.md 6.1.1 与 8.7。
 */

const INVALID_COORD = -99999

export interface ElectronSelectionAdapterOptions {
  windowPort: WindowPort
  logger?: StructuredLogger
  onExternalScroll?: () => void
  enableClipboardFallback?: boolean
}

export class ElectronSelectionAdapter implements SelectionPort {
  private readonly windowPort: WindowPort
  private readonly logger?: StructuredLogger
  private readonly onExternalScroll?: () => void
  private readonly enableClipboardFallback: boolean
  private hook: SelectionHookInstance | null = null
  private lastCallback: ((snapshot: SelectionSnapshot, handle?: unknown) => void) | null = null
  private running = false
  private trustedAtStart = false

  constructor(options: ElectronSelectionAdapterOptions) {
    this.windowPort = options.windowPort
    this.logger = options.logger
    this.onExternalScroll = options.onExternalScroll
    this.enableClipboardFallback = options.enableClipboardFallback ?? true
  }

  start(onSelection: (snapshot: SelectionSnapshot, handle?: unknown) => void): void {
    this.lastCallback = onSelection
    if (this.running && this.hook?.isRunning() && this.trustedAtStart) return
    if (process.env.GLOSSAE_DISABLE_SELECTION_HOOK === '1') {
      this.logger?.info('selection', { message: 'selection-hook 已通过环境变量禁用（测试模式）' })
      return
    }

    if (this.hook) {
      this.stop()
    }

    try {
      const SelectionHookMod = require('selection-hook') as
        SelectionHookConstructor | { default: SelectionHookConstructor }
      const SelectionHookClass =
        typeof SelectionHookMod === 'function' ? SelectionHookMod : SelectionHookMod.default

      const instance = new SelectionHookClass()
      this.hook = instance
      this.trustedAtStart = process.platform !== 'darwin' || instance.macIsProcessTrusted()

      instance.on('text-selection', (data: TextSelectionData) => {
        void this.handleNativeSelection(data, onSelection)
      })

      instance.on('mouse-wheel', () => {
        this.onExternalScroll?.()
      })

      instance.on('error', (err: Error) => {
        this.logger?.warn('selection', {
          code: 'E_SELECTION_UNAVAILABLE',
          message: err.message,
        })
      })

      const started = instance.start({
        enableClipboard: this.enableClipboardFallback,
        enableMouseMoveEvent: false,
      })
      this.running = started

      if (!started || !this.trustedAtStart) {
        this.logger?.warn('selection', {
          code: 'E_PERMISSION_ACCESSIBILITY',
          message: `selection-hook 启动状态 started=${String(started)} trusted=${String(this.trustedAtStart)}`,
        })
      } else {
        this.logger?.info('selection', { message: 'selection-hook 划词监听已启动（权限就绪）' })
      }
    } catch (err) {
      this.running = false
      this.trustedAtStart = false
      this.logger?.warn('selection', {
        code: 'E_SELECTION_UNAVAILABLE',
        message: err instanceof Error ? err.message : '加载 selection-hook 失败',
      })
    }
  }

  ensureStarted(): void {
    if (this.running && this.hook?.isRunning() && this.trustedAtStart) return
    if (this.lastCallback) {
      this.start(this.lastCallback)
    }
  }

  stop(): void {
    this.running = false
    this.trustedAtStart = false
    if (!this.hook) return
    try {
      this.hook.stop()
      this.hook.cleanup()
    } catch {
      // 退出清理阶段忽略底层钩子异常
    } finally {
      this.hook = null
    }
  }

  /**
   * 快捷键主动呼出悬浮工具栏时的即时取词：
   * 1. 优先读取 selection-hook.getCurrentSelection()
   * 2. 读取为空时尝试通过模拟复制读取当前选区，并立即恢复原剪贴板内容（不记原文）
   * 3. 仍为空时，若剪贴板本身有文本则不强行误读，返回 null（或在安全限制时记录提示）
   */
  async captureCurrentSelectionNow(): Promise<{
    snapshot: SelectionSnapshot
    handle?: unknown
  } | null> {
    let text = ''
    let bounds: Rect | undefined

    try {
      const nativeCurrent = this.hook?.getCurrentSelection()
      if (nativeCurrent?.text?.trim()) {
        text = nativeCurrent.text
        bounds = extractSelectionDipBounds(nativeCurrent)
      }
    } catch {
      // 转入剪贴板兜底读取
    }

    if (!text.trim()) {
      const copied = await this.readSelectionViaClipboardFallback()
      if (copied) {
        text = copied
      }
    }

    if (!text.trim()) {
      this.logger?.info('selection', { message: '快捷键呼出未检测到选中文本' })
      return null
    }

    const activeWin = await this.windowPort.getActiveWindow()
    const activePid =
      typeof activeWin?.handle === 'object' && activeWin.handle !== null
        ? (activeWin.handle as { pid?: number }).pid
        : undefined
    const isOwnProcess = activePid === process.pid

    if (!bounds) {
      const cursor = screen.getCursorScreenPoint()
      bounds = { x: cursor.x, y: cursor.y, width: 12, height: 18 }
    }

    const snapshot: SelectionSnapshot = {
      id: randomUUID(),
      text,
      sourceApp: activeWin?.appName || 'Unknown',
      ...(isOwnProcess
        ? { sourceAppId: 'com.glossae.app' }
        : activeWin?.appId
          ? { sourceAppId: activeWin.appId }
          : {}),
      ...(activeWin?.windowTitle ? { windowTitle: activeWin.windowTitle } : {}),
      surface: 'external',
      bounds,
      capturedAt: new Date().toISOString(),
    }

    this.logger?.info('selection', {
      message: `hotkey captured app=${snapshot.sourceApp} len=${text.trim().length} hasTitle=${String(Boolean(snapshot.windowTitle))}`,
    })

    return { snapshot, handle: activeWin?.handle }
  }

  private async readSelectionViaClipboardFallback(): Promise<string | null> {
    const previousText = await clipboard.readText()
    const sentinel = `__glossae_clip_sentinel_${randomUUID()}__`

    try {
      clipboard.writeText(sentinel)

      if (process.platform === 'darwin') {
        await execFileAsync(
          'osascript',
          ['-e', 'tell application "System Events" to keystroke "c" using command down'],
          { timeout: 1500 },
        )
      } else if (process.platform === 'win32') {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^c")',
          ],
          { timeout: 1500 },
        )
      } else {
        return null
      }

      await new Promise((resolve) => setTimeout(resolve, 140))
      const afterText = await clipboard.readText()
      if (afterText && afterText !== sentinel) {
        return afterText
      }
      return null
    } catch {
      return null
    } finally {
      try {
        clipboard.writeText(previousText)
      } catch {
        this.logger?.warn('selection', {
          code: 'E_CLIPBOARD_RESTORE',
          message: '剪贴板兜底后恢复原内容失败',
        })
      }
    }
  }

  private async handleNativeSelection(
    data: TextSelectionData,
    onSelection: (snapshot: SelectionSnapshot, handle?: unknown) => void,
  ): Promise<void> {
    const text = (data.text ?? '').trim()
    if (!text) return

    const activeWin = await this.windowPort.getActiveWindow()
    const bounds = extractSelectionDipBounds(data)
    const activePid =
      typeof activeWin?.handle === 'object' && activeWin.handle !== null
        ? (activeWin.handle as { pid?: number }).pid
        : undefined
    const isOwnProcess = activePid === process.pid

    const snapshot: SelectionSnapshot = {
      id: randomUUID(),
      text: data.text,
      sourceApp: activeWin?.appName || data.programName || 'Unknown',
      ...(isOwnProcess
        ? { sourceAppId: 'com.glossae.app' }
        : activeWin?.appId
          ? { sourceAppId: activeWin.appId }
          : {}),
      ...(activeWin?.windowTitle ? { windowTitle: activeWin.windowTitle } : {}),
      surface: 'external',
      ...(bounds ? { bounds } : {}),
      capturedAt: new Date().toISOString(),
    }

    this.logger?.info('selection', {
      message: `captured app=${snapshot.sourceApp} len=${text.length} hasTitle=${String(Boolean(snapshot.windowTitle))}`,
    })
    onSelection(snapshot, activeWin?.handle)
  }
}

function isValidPoint(pt?: { x: number; y: number }): pt is { x: number; y: number } {
  return (
    Boolean(pt) &&
    Number.isFinite(pt!.x) &&
    Number.isFinite(pt!.y) &&
    pt!.x !== INVALID_COORD &&
    pt!.y !== INVALID_COORD
  )
}

function toDipPoint(pt: { x: number; y: number }): { x: number; y: number } {
  if (process.platform === 'win32') {
    return screen.screenToDipPoint({ x: Math.round(pt.x), y: Math.round(pt.y) })
  }
  return { x: Math.round(pt.x), y: Math.round(pt.y) }
}

function extractSelectionDipBounds(data: TextSelectionData): Rect | undefined {
  if (isValidPoint(data.startTop) && isValidPoint(data.endBottom)) {
    const p1 = toDipPoint(data.startTop)
    const p2 = toDipPoint(data.endBottom)
    const left = Math.min(p1.x, p2.x)
    const top = Math.min(p1.y, p2.y)
    return {
      x: left,
      y: top,
      width: Math.max(12, Math.abs(p2.x - p1.x)),
      height: Math.max(18, Math.abs(p2.y - p1.y)),
    }
  }

  if (isValidPoint(data.mousePosEnd)) {
    const pt = toDipPoint(data.mousePosEnd)
    return { x: pt.x, y: pt.y, width: 12, height: 18 }
  }

  const cursor = screen.getCursorScreenPoint()
  return { x: cursor.x, y: cursor.y, width: 12, height: 18 }
}
