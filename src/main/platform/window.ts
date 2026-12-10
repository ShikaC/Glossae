import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { app, clipboard, ClipboardItem, type ClipboardBookmark } from 'electron'
import type { WindowInfo, WindowPort } from '@core/ports/index'
import {
  activateWin32WindowNative,
  getForegroundWindowMatchingNative,
  sendWin32CtrlKeyNative,
} from './win32-native'

const execFileAsync = promisify(execFile)

/**
 * 固定系统工具绝对路径，防止便携版或可写当前目录中的同名可执行文件劫持 PATH 解析。
 */
export const OSASCRIPT_BIN = '/usr/bin/osascript'
const LSAPPINFO_BIN = '/usr/bin/lsappinfo'
export const POWERSHELL_BIN = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
)

/**
 * 进程级共享剪贴板互斥链：串行化快捷键取词兜底与“定位原文”的临时剪贴板读写与恢复，
 * 防止两路操作并发交错覆写用户剪贴板内容。
 */
let clipboardMutexChain: Promise<void> = Promise.resolve()

export async function withClipboardLock<T>(task: () => Promise<T>): Promise<T> {
  const prev = clipboardMutexChain
  let release!: () => void
  clipboardMutexChain = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await task()
  } finally {
    release()
  }
}

export interface ClipboardPortLike {
  read(): Promise<ReadonlyArray<Pick<ClipboardItem, 'types' | 'getType'>>>
  readText(): Promise<string>
  write(items: ClipboardItem[]): Promise<void>
  writeText(text: string): Promise<void>
  availableFormats?: () => string[]
}

export type ClipboardEntryValue = Blob | ClipboardBookmark

export interface ClipboardSnapshot {
  items: Array<Record<string, ClipboardEntryValue>>
  text: string
  /** 为 false 表示原剪贴板含超大二进制对象或文件引用等不可安全无损还原的内容，调用方应避免覆写剪贴板 */
  preservable: boolean
}

const MAX_CLIPBOARD_SNAPSHOT_BYTES = 32 * 1024 * 1024
const SAFE_FALLBACK_MIME_TYPES = new Set([
  'text/plain',
  'text/html',
  'image/png',
  'image/jpeg',
  'text/rtf',
])
const UNPRESERVABLE_CLIPBOARD_FORMAT_RE =
  /^(?:text\/uri-list|public\.file-url|nsfilenamespboardtype|filenamew?|cf_hdrop|application\/x-moz-file)/i

/**
 * 在写入临时剪贴板内容前物化原剪贴板快照：
 * Electron 45 禁止将 clipboard.read() 返回的只读 ClipboardItem 直接传回 clipboard.write()，
 * 因此提前读取各 MIME 载荷并拷贝为独立 Blob / Bookmark，还原时再构造全新 ClipboardItem 实例。
 */
export async function captureClipboardSnapshot(
  clip: ClipboardPortLike = clipboard,
  maxTotalBytes = MAX_CLIPBOARD_SNAPSHOT_BYTES,
): Promise<ClipboardSnapshot> {
  const availableFormats = (() => {
    try {
      return typeof clip.availableFormats === 'function' ? clip.availableFormats() : []
    } catch {
      return []
    }
  })()
  const hasFileDropFormat = availableFormats.some((fmt) =>
    UNPRESERVABLE_CLIPBOARD_FORMAT_RE.test(fmt.trim()),
  )
  const text = await clip.readText().catch(() => '')
  const rawItems = await clip.read().catch(() => [])
  const items: Array<Record<string, ClipboardEntryValue>> = []
  let totalBytes = 0
  let exceededBudget = false
  let sawAnyRawTypes = false
  let sawUnreadableNonTextFormat = hasFileDropFormat

  for (const item of rawItems) {
    const entries: Record<string, ClipboardEntryValue> = {}
    if (item.types.length > 0) {
      sawAnyRawTypes = true
    }
    for (const type of item.types) {
      if (UNPRESERVABLE_CLIPBOARD_FORMAT_RE.test(type.trim())) {
        sawUnreadableNonTextFormat = true
      }
      try {
        const value = await item.getType(type)
        if (value instanceof Blob) {
          if (totalBytes + value.size > maxTotalBytes) {
            exceededBudget = true
            break
          }
          const buffer = await value.arrayBuffer()
          totalBytes += buffer.byteLength
          entries[type] = new Blob([buffer], { type: value.type || type })
        } else {
          const bookmarkBytes = Buffer.byteLength(value.title) + Buffer.byteLength(value.url)
          if (totalBytes + bookmarkBytes > maxTotalBytes) {
            exceededBudget = true
            break
          }
          totalBytes += bookmarkBytes
          entries[type] = { title: value.title, url: value.url }
        }
      } catch {
        // 单个不可读 MIME 格式跳过，保留其余可读格式
      }
    }
    if (exceededBudget) break
    if (Object.keys(entries).length > 0) {
      items.push(entries)
    }
  }

  const unreadableRichOnly = sawAnyRawTypes && items.length === 0 && text.length === 0
  const preservable = !exceededBudget && !sawUnreadableNonTextFormat && !unreadableRichOnly

  return {
    items: exceededBudget ? [] : items,
    text,
    preservable,
  }
}

export async function restoreClipboardSnapshot(
  snapshot: ClipboardSnapshot,
  clip: ClipboardPortLike = clipboard,
  ItemCtor: new (items: Record<string, ClipboardEntryValue>) => ClipboardItem = ClipboardItem,
): Promise<boolean> {
  if (snapshot.items.length > 0) {
    try {
      const freshItems = snapshot.items.map((entries) => new ItemCtor(entries))
      await clip.write(freshItems)
      return true
    } catch {
      // 含非标准自定义 MIME 被平台拒写时，剥离未知 MIME 仅保留标准安全格式再重试一次，避免直接退化丢图/丢 HTML
      const safeFiltered = snapshot.items
        .map((entries) => {
          const next: Record<string, ClipboardEntryValue> = {}
          for (const [mime, val] of Object.entries(entries)) {
            if (SAFE_FALLBACK_MIME_TYPES.has(mime.toLowerCase())) {
              next[mime] = val
            }
          }
          return next
        })
        .filter((entries) => Object.keys(entries).length > 0)
      if (safeFiltered.length > 0) {
        try {
          await clip.write(safeFiltered.map((entries) => new ItemCtor(entries)))
          return true
        } catch {
          // 继续回退纯文本
        }
      }
    }
  }
  try {
    await clip.writeText(snapshot.text)
    return true
  } catch {
    return false
  }
}

/**
 * 驻留在主进程内存中的平台精确窗口句柄（绝不进入 IPC、日志或磁盘）。
 */
export interface NativeWindowHandle {
  platform: 'macos' | 'windows' | 'other'
  pid: number
  /** Windows 为十进制 HWND 字符串（64 位安全）；macOS 不使用 */
  windowId: string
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
      const executableName =
        result.platform === 'windows' && result.owner.path
          ? path.basename(result.owner.path)
          : undefined
      const handle: NativeWindowHandle = {
        platform:
          result.platform === 'macos'
            ? 'macos'
            : result.platform === 'windows'
              ? 'windows'
              : 'other',
        pid: result.owner.processId,
        // active-win 将 HWND 截断为 32 位有符号 LONG，不能用于精确激活；
        // 优先以低 32 位校验当前前台窗口取得完整句柄，原生绑定不可用时退回截断值。
        windowId:
          result.platform === 'windows'
            ? (getForegroundWindowMatchingNative(result.id) ?? String(result.id))
            : String(result.id),
        ...(bundleId ? { bundleId } : {}),
        appName: result.owner.name,
        ...(result.title ? { title: result.title } : {}),
      }

      return {
        appName: result.owner.name,
        ...(bundleId ? { appId: bundleId } : {}),
        ...(executableName ? { executableName } : {}),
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
    const pending = (async () => {
      if (process.platform === 'darwin') {
        try {
          const { stdout } = await execFileAsync(LSAPPINFO_BIN, ['find', `pid=${process.pid}`], {
            timeout: 800,
          })
          const token = stdout.trim()
          return token || null
        } catch {
          return null
        }
      }
      if (process.platform === 'win32') {
        return `pid:${process.pid}`
      }
      return null
    })().then((token) => {
      // 瞬态超时或空串结果不永久缓存，允许后续按需重试直至获取有效自身进程标识
      if (!token && this.ownAppTokenPromise === pending) {
        this.ownAppTokenPromise = null
      }
      return token
    })
    this.ownAppTokenPromise = pending
    return pending
  }

  /**
   * 极轻量前台应用标识读取（macOS 走 CoreServices lsappinfo；Windows 结合进程 PID 识别自身与外部应用）。
   */
  async getFrontmostAppToken(): Promise<string | null> {
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync(LSAPPINFO_BIN, ['front'], { timeout: 800 })
        const token = stdout.trim()
        return token || null
      } catch {
        return null
      }
    }
    const active = await this.getActiveWindow()
    if (!active) return null
    const activePid = isNativeWindowHandle(active.handle) ? active.handle.pid : undefined
    if (process.platform === 'win32' && activePid === process.pid) {
      return `pid:${process.pid}`
    }
    return `${active.appId ?? active.executableName ?? ''}|${active.appName}`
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

    // 通过共享剪贴板锁保护临时查找词写入与延时恢复，确保目标应用完成粘贴消费后再按变更守卫还原原剪贴板
    return withClipboardLock(async () => {
      const snapshot = await captureClipboardSnapshot()
      if (!snapshot.preservable) {
        return false
      }
      await clipboard.writeText(query)

      let pasted = false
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
          await execFileAsync(OSASCRIPT_BIN, ['-e', script], { timeout: 2500 })
          pasted = true
          return true
        }

        if (process.platform === 'win32') {
          await new Promise((resolve) => setTimeout(resolve, 140))
          if (sendWin32CtrlKeyNative('F')) {
            await new Promise((resolve) => setTimeout(resolve, 90))
            if (sendWin32CtrlKeyNative('V')) {
              pasted = true
              return true
            }
          }
          const psScript = [
            'Add-Type -AssemblyName System.Windows.Forms',
            '[System.Windows.Forms.SendKeys]::SendWait("^f")',
            'Start-Sleep -Milliseconds 90',
            '[System.Windows.Forms.SendKeys]::SendWait("^v")',
          ].join('; ')
          await execFileAsync(
            POWERSHELL_BIN,
            ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
            {
              timeout: 3000,
              windowsHide: true,
            },
          )
          pasted = true
          return true
        }
        return false
      } catch {
        return false
      } finally {
        // 留出 180ms 让目标应用消费刚触发的粘贴事件，避免在粘贴生效前把旧剪贴板内容覆写回去
        if (pasted) {
          await new Promise((resolve) => setTimeout(resolve, 180))
        }
        // 仅当剪贴板仍保持本次临时查找词时执行还原，避免覆写用户在等待期间新复制的内容
        const currentClipText = await clipboard.readText().catch(() => null)
        if (currentClipText === query) {
          await restoreClipboardSnapshot(snapshot)
        }
      }
    })
  }
}

function isNativeWindowHandle(value: unknown): value is NativeWindowHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as NativeWindowHandle).pid === 'number' &&
    typeof (value as NativeWindowHandle).windowId === 'string' &&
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
    const { stdout } = await execFileAsync(OSASCRIPT_BIN, ['-e', script], { timeout: 1500 })
    const [appNameRaw = '', pidRaw = '0', bundleRaw = '', titleRaw = ''] = stdout.split(/\r?\n/)
    const appName = appNameRaw.trim()
    if (!appName) return null
    const pid = Number.parseInt(pidRaw.trim(), 10) || 0
    const bundleId = bundleRaw.trim() || undefined
    const windowTitle = titleRaw.trim() || undefined
    const handle: NativeWindowHandle = {
      platform: 'macos',
      pid,
      windowId: '0',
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

  // 使用 osascript 参数传值（通过 on run argv，绝不拼接代码字符串）；若存在窗口标题则尝试 AXRaise 精确窗口
  const script = [
    'on run argv',
    '  set targetPid to (item 1 of argv) as integer',
    '  set targetTitle to ""',
    '  if (count of argv) >= 2 then set targetTitle to item 2 of argv',
    '  tell application "System Events"',
    '    set matchedProcs to (every process whose unix id is targetPid)',
    '    if (count of matchedProcs) is 0 then return "missing"',
    '    set proc to item 1 of matchedProcs',
    '    if targetTitle is not "" then',
    '      try',
    '        set matchedWins to (every window of proc whose name is targetTitle)',
    '        if (count of matchedWins) > 0 then',
    '          perform action "AXRaise" of (item 1 of matchedWins)',
    '        end if',
    '      end try',
    '    end if',
    '    set frontmost of proc to true',
    '  end tell',
    '  return "ok"',
    'end run',
  ].join('\n')

  try {
    const args = ['-e', script, '--', String(handle.pid)]
    if (handle.title?.trim()) {
      args.push(handle.title.trim())
    }
    const { stdout } = await execFileAsync(OSASCRIPT_BIN, args, {
      timeout: 3000,
    })
    return stdout.trim() === 'ok'
  } catch {
    return false
  }
}

async function activateWin32Window(handle: NativeWindowHandle): Promise<boolean> {
  if (!/^[0-9]+$/.test(handle.windowId) || BigInt(handle.windowId) <= 0n) {
    return false
  }
  // 优先走进程内原生 Win32 API（零子进程，避免触发安全软件“隐藏执行 PowerShell”高危拦截）
  const nativeOk = activateWin32WindowNative(handle.windowId)
  if (nativeOk !== null) {
    return nativeOk
  }
  const psScript = `
    $hwnd = [IntPtr]::new([Int64]${handle.windowId})
    Add-Type @"
      using System;
      using System.Runtime.InteropServices;
      public static class Win32Focus {
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
      }
"@
    if (-not [Win32Focus]::IsWindow($hwnd)) { Write-Output "missing"; exit 0 }
    if ([Win32Focus]::IsIconic($hwnd)) { [void][Win32Focus]::ShowWindowAsync($hwnd, 9) }
    $fg = [Win32Focus]::GetForegroundWindow()
    $p1 = 0; $p2 = 0
    $fgTid = [Win32Focus]::GetWindowThreadProcessId($fg, [ref]$p1)
    $tgtTid = [Win32Focus]::GetWindowThreadProcessId($hwnd, [ref]$p2)
    $curTid = [Win32Focus]::GetCurrentThreadId()
    $attachedFg = $false
    $attachedTgt = $false
    if ($fgTid -ne 0 -and $fgTid -ne $curTid) { $attachedFg = [Win32Focus]::AttachThreadInput($curTid, $fgTid, $true) }
    if ($tgtTid -ne 0 -and $tgtTid -ne $curTid) { $attachedTgt = [Win32Focus]::AttachThreadInput($curTid, $tgtTid, $true) }
    $ok = [Win32Focus]::SetForegroundWindow($hwnd)
    if ($attachedTgt) { [void][Win32Focus]::AttachThreadInput($curTid, $tgtTid, $false) }
    if ($attachedFg) { [void][Win32Focus]::AttachThreadInput($curTid, $fgTid, $false) }
    if ($ok) { Write-Output "ok" } else { Write-Output "failed" }
  `
  try {
    const { stdout } = await execFileAsync(
      POWERSHELL_BIN,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { timeout: 4500, windowsHide: true },
    )
    return stdout.trim() === 'ok'
  } catch {
    return false
  }
}
