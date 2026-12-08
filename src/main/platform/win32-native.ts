import { createRequire } from 'node:module'

/**
 * Windows 原生 Win32 进程内调用适配层（基于 koffi，零子进程、不拉起隐藏 powershell.exe）：
 * - activateWindowNative: 精确还原最小化并激活目标 HWND（替代隐藏 PowerShell Add-Type）
 * - sendCtrlKeyNative: 发送 Ctrl+<Key> 组合键（用于剪贴板结构补读 Ctrl+C 与定位原文 Ctrl+F / Ctrl+V）
 * - applyWin32WindowCaptionTheme: 调用 dwmapi.dll DwmSetWindowAttribute 同步 Windows 11 原生标题栏背景与文字颜色
 */

const SW_RESTORE = 9
const VK_CONTROL = 0x11
const VK_MENU = 0x12 // Alt
const KEYEVENTF_KEYUP = 0x0002
const DWMWA_USE_IMMERSIVE_DARK_MODE = 20
const DWMWA_CAPTION_COLOR = 35
const DWMWA_TEXT_COLOR = 36

interface Win32NativeBindings {
  isWindow: (hwnd: number | bigint) => boolean
  isIconic: (hwnd: number | bigint) => boolean
  showWindowAsync: (hwnd: number | bigint, cmdShow: number) => boolean
  setForegroundWindow: (hwnd: number | bigint) => boolean
  getForegroundWindow: () => number | bigint
  getWindowThreadProcessId: (hwnd: number | bigint, pidOut: Uint32Array) => number
  attachThreadInput: (idAttach: number, idAttachTo: number, attach: boolean) => boolean
  getCurrentThreadId: () => number
  keybdEvent: (bVk: number, bScan: number, dwFlags: number, dwExtraInfo: number) => void
  dwmSetWindowAttribute: (
    hwnd: number | bigint,
    dwAttribute: number,
    pvAttribute: Uint32Array,
    cbAttribute: number,
  ) => number
}

let cachedBindings: Win32NativeBindings | null | undefined

function loadWin32Bindings(): Win32NativeBindings | null {
  if (process.platform !== 'win32') return null
  if (cachedBindings !== undefined) return cachedBindings

  try {
    const req = createRequire(import.meta.url)
    const koffi = req('koffi') as {
      load: (dll: string) => {
        func: (signature: string) => (...args: never[]) => unknown
      }
    }
    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const dwmapi = koffi.load('dwmapi.dll')

    cachedBindings = {
      isWindow: user32.func(
        'bool __stdcall IsWindow(uintptr_t hWnd)',
      ) as Win32NativeBindings['isWindow'],
      isIconic: user32.func(
        'bool __stdcall IsIconic(uintptr_t hWnd)',
      ) as Win32NativeBindings['isIconic'],
      showWindowAsync: user32.func(
        'bool __stdcall ShowWindowAsync(uintptr_t hWnd, int nCmdShow)',
      ) as Win32NativeBindings['showWindowAsync'],
      setForegroundWindow: user32.func(
        'bool __stdcall SetForegroundWindow(uintptr_t hWnd)',
      ) as Win32NativeBindings['setForegroundWindow'],
      getForegroundWindow: user32.func(
        'uintptr_t __stdcall GetForegroundWindow()',
      ) as Win32NativeBindings['getForegroundWindow'],
      getWindowThreadProcessId: user32.func(
        'uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *lpdwProcessId)',
      ) as Win32NativeBindings['getWindowThreadProcessId'],
      attachThreadInput: user32.func(
        'bool __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, bool fAttach)',
      ) as Win32NativeBindings['attachThreadInput'],
      getCurrentThreadId: kernel32.func(
        'uint32_t __stdcall GetCurrentThreadId()',
      ) as Win32NativeBindings['getCurrentThreadId'],
      keybdEvent: user32.func(
        'void __stdcall keybd_event(uint8_t bVk, uint8_t bScan, uint32_t dwFlags, uintptr_t dwExtraInfo)',
      ) as Win32NativeBindings['keybdEvent'],
      dwmSetWindowAttribute: dwmapi.func(
        'int32_t __stdcall DwmSetWindowAttribute(uintptr_t hwnd, uint32_t dwAttribute, const uint32_t *pvAttribute, uint32_t cbAttribute)',
      ) as Win32NativeBindings['dwmSetWindowAttribute'],
    }
    return cachedBindings
  } catch {
    cachedBindings = null
    return null
  }
}

/**
 * 将 #RRGGBB 转换为 Win32 COLORREF（0x00BBGGRR）。
 */
export function hexToWin32ColorRef(hex: string): number | null {
  const m = hex.trim().match(/^#?([0-9a-fA-F]{6})$/)
  if (!m) return null
  const rgb = Number.parseInt(m[1]!, 16)
  const r = (rgb >> 16) & 0xff
  const g = (rgb >> 8) & 0xff
  const b = rgb & 0xff
  return (b << 16) | (g << 8) | r
}

/**
 * 读取 Electron BrowserWindow.getNativeWindowHandle() 返回的 HWND 数值。
 */
export function parseNativeHwndBuffer(buf: Buffer): number | bigint | null {
  if (!Buffer.isBuffer(buf)) return null
  if (buf.byteLength >= 8) {
    return buf.readBigUInt64LE(0)
  }
  if (buf.byteLength >= 4) {
    return buf.readUInt32LE(0)
  }
  return null
}

/**
 * 在主进程内直接调用 Win32 API 激活目标窗口句柄，不拉起任何外部 PowerShell 进程。
 * 返回 null 表示原生绑定不可用，由调用方决定是否降级。
 */
export function activateWin32WindowNative(windowId: number): boolean | null {
  if (!Number.isInteger(windowId) || windowId <= 0) return false
  const win32 = loadWin32Bindings()
  if (!win32) return null

  const hwnd = Math.trunc(windowId)
  if (!win32.isWindow(hwnd)) return false
  if (win32.isIconic(hwnd)) {
    win32.showWindowAsync(hwnd, SW_RESTORE)
  }

  const fg = win32.getForegroundWindow()
  const pidOut = new Uint32Array(1)
  const fgTid = fg ? win32.getWindowThreadProcessId(fg, pidOut) : 0
  const tgtTid = win32.getWindowThreadProcessId(hwnd, pidOut)
  const curTid = win32.getCurrentThreadId()

  let attachedFg = false
  let attachedTgt = false
  try {
    if (fgTid !== 0 && fgTid !== curTid) {
      attachedFg = win32.attachThreadInput(curTid, fgTid, true)
    }
    if (tgtTid !== 0 && tgtTid !== curTid) {
      attachedTgt = win32.attachThreadInput(curTid, tgtTid, true)
    }
    let ok = win32.setForegroundWindow(hwnd)
    if (!ok) {
      // 偶发前台锁保护时补发一次空 Alt 释放前台切换限制后重试
      win32.keybdEvent(VK_MENU, 0, 0, 0)
      win32.keybdEvent(VK_MENU, 0, KEYEVENTF_KEYUP, 0)
      ok = win32.setForegroundWindow(hwnd)
    }
    return ok
  } finally {
    if (attachedTgt) {
      win32.attachThreadInput(curTid, tgtTid, false)
    }
    if (attachedFg) {
      win32.attachThreadInput(curTid, fgTid, false)
    }
  }
}

/**
 * 在主进程内通过 Win32 keybd_event 发送 Ctrl+<ASCII 字母键>（如 'C' / 'F' / 'V'）。
 * 返回 false 表示原生绑定不可用。
 */
export function sendWin32CtrlKeyNative(asciiLetter: string): boolean {
  const win32 = loadWin32Bindings()
  if (!win32) return false
  const upper = asciiLetter.trim().toUpperCase()
  if (upper.length !== 1) return false
  const vk = upper.charCodeAt(0)
  if (vk < 0x41 || vk > 0x5a) return false

  win32.keybdEvent(VK_CONTROL, 0, 0, 0)
  win32.keybdEvent(vk, 0, 0, 0)
  win32.keybdEvent(vk, 0, KEYEVENTF_KEYUP, 0)
  win32.keybdEvent(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)
  return true
}

/**
 * 同步 Windows 11 原生窗口标题栏深浅色及背景/文字色，消除标题栏深灰与深蓝黑主背景之间的色差。
 */
export function applyWin32WindowCaptionTheme(
  nativeHandleBuf: Buffer,
  options: { dark: boolean; captionColorHex: string; textColorHex: string },
): boolean {
  const win32 = loadWin32Bindings()
  if (!win32) return false
  const hwnd = parseNativeHwndBuffer(nativeHandleBuf)
  if (hwnd === null) return false

  try {
    const darkVal = new Uint32Array([options.dark ? 1 : 0])
    win32.dwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, darkVal, 4)

    const captionRef = hexToWin32ColorRef(options.captionColorHex)
    if (captionRef !== null) {
      win32.dwmSetWindowAttribute(hwnd, DWMWA_CAPTION_COLOR, new Uint32Array([captionRef]), 4)
    }
    const textRef = hexToWin32ColorRef(options.textColorHex)
    if (textRef !== null) {
      win32.dwmSetWindowAttribute(hwnd, DWMWA_TEXT_COLOR, new Uint32Array([textRef]), 4)
    }
    return true
  } catch {
    return false
  }
}
