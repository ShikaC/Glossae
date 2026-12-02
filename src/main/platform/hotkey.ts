import { globalShortcut } from 'electron'
import type { HotkeyPort } from '@core/ports/index'

/**
 * 基于 Electron globalShortcut 的全局快捷键适配器。
 */
export class ElectronHotkeyAdapter implements HotkeyPort {
  register(accelerator: string, handler: () => void): boolean {
    const trimmed = accelerator.trim()
    if (!trimmed) return false
    try {
      if (globalShortcut.isRegistered(trimmed)) {
        globalShortcut.unregister(trimmed)
      }
      return globalShortcut.register(trimmed, handler)
    } catch {
      return false
    }
  }

  unregister(accelerator: string): void {
    const trimmed = accelerator.trim()
    if (!trimmed) return
    try {
      globalShortcut.unregister(trimmed)
    } catch {
      // 忽略释放阶段的快捷键注销异常
    }
  }

  unregisterAll(): void {
    try {
      globalShortcut.unregisterAll()
    } catch {
      // 忽略退出阶段异常
    }
  }
}
