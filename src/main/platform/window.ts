import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { app, clipboard } from 'electron'
import type { WindowInfo, WindowPort } from '@core/ports/index'

const execFileAsync = promisify(execFile)

/**
 * 驻留在主进程内存中的平台精确窗口句柄（绝不进入 IPC、日志或磁盘）。
 */
export interface NativeWindowHandle {
  platform: 'macos' | 'windows' | 'other'
  pid: number
  windowId: number
  bundleId?: string
  appName: string
  title?: string
}

/**
 * 基于 active-win 的跨平台前台窗口读取与精确窗口激活适配器。
 * active-win 9.0.0 为纯 ESM 模块，采用异步动态 import() 加载。
 */
export class ElectronWindowAdapter implements WindowPort {
  private ownAppTokenPromise: Promise<string | null> | null = null

  async getActiveWindow(): Promise<WindowInfo | null> {
    // macOS 直接使用轻量原生查询，避免 active-win 9.0.0 在 Node 24/arm64 触发 dlopen 失败或拉起辅助进程
    if (process.platform === 'darwin') {
      return getMacFrontmostWindowFallback()
    }

    try {
      const mod = await import('active-win')
      const result = await mod.activeWindow({
        accessibilityPermission: true,
        screenRecordingPermission: false,
      })
      if (!result) return null

      const bundleId = result.platform === 'macos' ? result.owner.bundleId : undefined
      const handle: NativeWindowHandle = {
        platform:
          result.platform === 'macos'
            ? 'macos'
            : result.platform === 'windows'
              ? 'windows'
              : 'other',
        pid: result.owner.processId,
        windowId: result.id,
        ...(bundleId ? { bundleId } : {}),
        appName: result.owner.name,
        ...(result.title ? { title: result.title } : {}),
      }

      return {
        appName: result.owner.name,
        ...(bundleId ? { appId: bundleId } : {}),
        ...(result.title ? { windowTitle: result.title } : {}),
        bounds: {
          x: result.bounds.x,
          y: result.bounds.y,
          width: result.bounds.width,
          height: result.bounds.height,
        },
        handle,
      }
    } catch {
      return null
    }
  }

  /**
   * 获取 Glossae 当前进程自身的 macOS ASN 标识（缓存复用），用于区分“用户点击了工具栏自身”与“切换到了其他外部应用”。
   */
  getOwnAppToken(): Promise<string | null> {
    if (this.ownAppTokenPromise) return this.ownAppTokenPromise
    this.ownAppTokenPromise = (async () => {
      if (process.platform === 'darwin') {
        try {
          const { stdout } = await execFileAsync('lsappinfo', ['find', `pid=${process.pid}`], {
            timeout: 800,
          })
          const token = stdout.trim()
          return token || null
        } catch {
          return null
        }
      }
      return null
    })()
    return this.ownAppTokenPromise
  }

  /**
   * macOS 极轻量前台应用标识读取（通过 CoreServices lsappinfo，不触达 System Events 也不弹窗）。
   */
  async getFrontmostAppToken(): Promise<string | null> {
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync('lsappinfo', ['front'], { timeout: 800 })
        const token = stdout.trim()
        return token || null
      } catch {
        return null
      }
    }
    const active = await this.getActiveWindow()
    return active ? `${active.appId ?? ''}|${active.appName}` : null
  }

  async activateWindow(rawHandle: unknown): Promise<boolean> {
    if (!isNativeWindowHandle(rawHandle)) {
      return false
    }

    if (process.platform === 'darwin' && rawHandle.platform === 'macos') {
      return activateMacWindow(rawHandle)
    }

    if (process.platform === 'win32' && rawHandle.platform === 'windows') {
      return activateWin32Window(rawHandle)
    }

    return false
  }

  async locateInActiveWindow(text: string): Promise<boolean> {
    if (!app.isPackaged && process.env.GLOSSAE_E2E_HOOKS === '1') {
      return true
    }
    const query = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
      ?.slice(0, 160)
    if (!query) return false

    // 自管剪贴板写入与恢复，仅发送查找 + 粘贴（不盲目发送回车，防止终端或聊天窗口误执行/误发）
    const previousItems = await clipboard.read().catch(() => [])
    const previousText = await clipboard.readText().catch(() => '')
    await clipboard.writeText(query)

    try {
      if (process.platform === 'darwin') {
        const script = [
          'delay 0.14',
          'tell application "System Events"',
          '  keystroke "f" using command down',
          '  delay 0.09',
          '  keystroke "v" using command down',
          'end tell',
        ].join('\n')
        await execFileAsync('osascript', ['-e', script], { timeout: 2500 })
        return true
      }

      if (process.platform === 'win32') {
        const psScript = [
          'Start-Sleep -Milliseconds 140',
          'Add-Type -AssemblyName System.Windows.Forms',
          '[System.Windows.Forms.SendKeys]::SendWait("^f")',
          'Start-Sleep -Milliseconds 90',
          '[System.Windows.Forms.SendKeys]::SendWait("^v")',
        ].join('; ')
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
          {
            timeout: 3000,
            windowsHide: true,
          },
        )
        return true
      }
      return false
    } catch {
      return false
    } finally {
      try {
        if (previousItems.length > 0) {
          await clipboard.write(previousItems)
        } else {
          await clipboard.writeText(previousText)
        }
      } catch {
        try {
          await clipboard.writeText(previousText)
        } catch {
          // ignore restore error
        }
      }
    }
  }
}

function isNativeWindowHandle(value: unknown): value is NativeWindowHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as NativeWindowHandle).pid === 'number' &&
    typeof (value as NativeWindowHandle).windowId === 'number' &&
    typeof (value as NativeWindowHandle).appName === 'string'
  )
}

async function getMacFrontmostWindowFallback(): Promise<WindowInfo | null> {
  const script = [
    'tell application "System Events"',
    '  set p to first application process whose frontmost is true',
    '  set appName to name of p',
    '  set appPid to unix id of p',
    '  set bid to ""',
    '  try',
    '    set bid to bundle identifier of p',
    '  end try',
    '  set winTitle to ""',
    '  try',
    '    set winTitle to name of front window of p',
    '  end try',
    '  return appName & linefeed & (appPid as text) & linefeed & bid & linefeed & winTitle',
    'end tell',
  ].join('\n')

  try {
    const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 1500 })
    const [appNameRaw = '', pidRaw = '0', bundleRaw = '', titleRaw = ''] = stdout.split(/\r?\n/)
    const appName = appNameRaw.trim()
    if (!appName) return null
    const pid = Number.parseInt(pidRaw.trim(), 10) || 0
    const bundleId = bundleRaw.trim() || undefined
    const windowTitle = titleRaw.trim() || undefined
    const handle: NativeWindowHandle = {
      platform: 'macos',
      pid,
      windowId: 0,
      ...(bundleId ? { bundleId } : {}),
      appName,
      ...(windowTitle ? { title: windowTitle } : {}),
    }
    return {
      appName,
      ...(bundleId ? { appId: bundleId } : {}),
      ...(windowTitle ? { windowTitle } : {}),
      handle,
    }
  } catch {
    return null
  }
}

async function activateMacWindow(handle: NativeWindowHandle): Promise<boolean> {
  if (!Number.isInteger(handle.pid) || handle.pid <= 0) {
    return false
  }
  // 先通过 kill(pid, 0) 检查来源进程是否仍存活，避免激活已关闭应用或向 pid <= 0 误发进程组信号
  try {
    process.kill(handle.pid, 0)
  } catch {
    return false
  }

  // 使用 osascript 参数传值（通过 on run argv，绝不拼接代码字符串）
  const script = [
    'on run argv',
    '  set targetPid to (item 1 of argv) as integer',
    '  tell application "System Events"',
    '    set matchedProcs to (every process whose unix id is targetPid)',
    '    if (count of matchedProcs) is 0 then return "missing"',
    '    set frontmost of (item 1 of matchedProcs) to true',
    '  end tell',
    '  return "ok"',
    'end run',
  ].join('\n')

  try {
    const { stdout } = await execFileAsync('osascript', ['-e', script, String(handle.pid)], {
      timeout: 3000,
    })
    return stdout.trim() === 'ok'
  } catch {
    return false
  }
}

async function activateWin32Window(handle: NativeWindowHandle): Promise<boolean> {
  if (!Number.isInteger(handle.windowId) || handle.windowId <= 0) {
    return false
  }
  const psScript = `
    $hwnd = [IntPtr]${Math.trunc(handle.windowId)}
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public static class Win32Focus {
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
      }
"@
    if (-not [Win32Focus]::IsWindow($hwnd)) { Write-Output "missing"; exit 0 }
    [void][Win32Focus]::ShowWindowAsync($hwnd, 9)
    $ok = [Win32Focus]::SetForegroundWindow($hwnd)
    if ($ok) { Write-Output "ok" } else { Write-Output "failed" }
  `
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { timeout: 4500, windowsHide: true },
    )
    return stdout.trim() === 'ok'
  } catch {
    return false
  }
}
