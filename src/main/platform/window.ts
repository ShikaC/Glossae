import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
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
  async getActiveWindow(): Promise<WindowInfo | null> {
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

async function activateMacWindow(handle: NativeWindowHandle): Promise<boolean> {
  // 先通过 kill(pid, 0) 检查来源进程是否仍存活，避免激活已关闭应用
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
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 3000 },
    )
    return stdout.trim() === 'ok'
  } catch {
    return false
  }
}
