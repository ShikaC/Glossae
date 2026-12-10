import { createRequire } from 'node:module'

/**
 * Windows 原生 Win32 进程内调用适配层（基于 koffi，零子进程、不拉起隐藏 powershell.exe）：
 * - activateWin32WindowNative: 精确还原最小化并激活目标 HWND（替代隐藏 PowerShell Add-Type）
 * - sendWin32CtrlKeyNative: 使用原子 SendInput + GetAsyncKeyState 发送 Ctrl+<Key> 组合键，避免修饰键串扰
 * - applyWin32WindowCaptionTheme: 调用 dwmapi.dll DwmSetWindowAttribute 同步 Windows 11 原生标题栏背景与文字颜色
 */

const SW_RESTORE = 9
const ASFW_ANY = 0xffffffff
const INPUT_KEYBOARD = 1
const KEYEVENTF_EXTENDEDKEY = 0x0001
const KEYEVENTF_KEYUP = 0x0002

const VK_LSHIFT = 0xa0
const VK_RSHIFT = 0xa1
const VK_LCONTROL = 0xa2
const VK_RCONTROL = 0xa3
const VK_LMENU = 0xa4
const VK_RMENU = 0xa5
const VK_LWIN = 0x5b
const VK_RWIN = 0x5c
const VK_MENU = 0x12

const DWMWA_USE_IMMERSIVE_DARK_MODE = 20
const DWMWA_CAPTION_COLOR = 35
const DWMWA_TEXT_COLOR = 36

export interface Win32KeyboardInputEvent {
  vk: number
  keyUp?: boolean
  extended?: boolean
}

export interface PressedModifierState {
  lShift: boolean
  rShift: boolean
  lAlt: boolean
  rAlt: boolean
  lWin: boolean
  rWin: boolean
  lCtrl: boolean
  rCtrl: boolean
}

export type Win32HwndValue = number | bigint

/**
 * 将 Win32 窗口句柄规范化为十进制字符串。
 * HWND 在 64 位进程中是指针宽度整数，超过 2^53 时 koffi 返回 bigint；
 * 统一以字符串跨函数传递，避免 double 精度丢失与 32 位截断。
 */
export function normalizeWin32Hwnd(value: Win32HwndValue): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null
    return String(value)
  }
  if (typeof value === 'bigint') {
    if (value <= 0n || value > 0xffffffffffffffffn) return null
    return value.toString()
  }
  return null
}

/**
 * 解析十进制 HWND 字符串；非法值、零值与超出指针宽度的值均返回 null。
 */
export function parseWin32HwndString(value: string): bigint | null {
  if (!/^[0-9]+$/.test(value)) return null
  try {
    const hwnd = BigInt(value)
    if (hwnd <= 0n || hwnd > 0xffffffffffffffffn) return null
    return hwnd
  } catch {
    return null
  }
}

interface Win32NativeBindings {
  // Win32 BOOL 是 32 位 int（任意非零为真），必须用 int32_t 而非 C99 bool（后者仅取 bit 0）
  isWindow: (hwnd: number | bigint) => number
  isIconic: (hwnd: number | bigint) => number
  showWindowAsync: (hwnd: number | bigint, cmdShow: number) => number
  allowSetForegroundWindow: (dwProcessId: number) => number
  setForegroundWindow: (hwnd: number | bigint) => number
  getForegroundWindow: () => number | bigint
  getWindowThreadProcessId: (hwnd: number | bigint, pidOut: Uint32Array) => number
  attachThreadInput: (idAttach: number, idAttachTo: number, attach: number) => number
  getCurrentThreadId: () => number
  getAsyncKeyState: (vKey: number) => number
  sendInput: (cInputs: number, pInputs: Uint8Array, cbSize: number) => number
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
        'int32_t __stdcall IsWindow(uintptr_t hWnd)',
      ) as Win32NativeBindings['isWindow'],
      isIconic: user32.func(
        'int32_t __stdcall IsIconic(uintptr_t hWnd)',
      ) as Win32NativeBindings['isIconic'],
      showWindowAsync: user32.func(
        'int32_t __stdcall ShowWindowAsync(uintptr_t hWnd, int32_t nCmdShow)',
      ) as Win32NativeBindings['showWindowAsync'],
      allowSetForegroundWindow: user32.func(
        'int32_t __stdcall AllowSetForegroundWindow(uint32_t dwProcessId)',
      ) as Win32NativeBindings['allowSetForegroundWindow'],
      setForegroundWindow: user32.func(
        'int32_t __stdcall SetForegroundWindow(uintptr_t hWnd)',
      ) as Win32NativeBindings['setForegroundWindow'],
      getForegroundWindow: user32.func(
        'uintptr_t __stdcall GetForegroundWindow()',
      ) as Win32NativeBindings['getForegroundWindow'],
      getWindowThreadProcessId: user32.func(
        'uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *lpdwProcessId)',
      ) as Win32NativeBindings['getWindowThreadProcessId'],
      attachThreadInput: user32.func(
        'int32_t __stdcall AttachThreadInput(uint32_t idAttach, uint32_t idAttachTo, int32_t fAttach)',
      ) as Win32NativeBindings['attachThreadInput'],
      getCurrentThreadId: kernel32.func(
        'uint32_t __stdcall GetCurrentThreadId()',
      ) as Win32NativeBindings['getCurrentThreadId'],
      getAsyncKeyState: user32.func(
        'int16_t __stdcall GetAsyncKeyState(int32_t vKey)',
      ) as Win32NativeBindings['getAsyncKeyState'],
      sendInput: user32.func(
        'uint32_t __stdcall SendInput(uint32_t cInputs, const uint8_t *pInputs, int32_t cbSize)',
      ) as Win32NativeBindings['sendInput'],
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
 * 构造 Win32 SendInput 所需的 INPUT 结构体字节数组：
 * - 64 位 Windows（x64 / arm64）：sizeof(INPUT) = 40 字节（type@0 + 4B 对齐 + KEYBDINPUT@8）
 * - 32 位 Windows（ia32）：sizeof(INPUT) = 28 字节（type@0 + KEYBDINPUT@4）
 */
export function buildWin32KeyboardInputsBuffer(
  events: readonly Win32KeyboardInputEvent[],
  arch: string = process.arch,
): { buffer: Uint8Array; cbSize: number } {
  const is64Bit = arch !== 'ia32'
  const cbSize = is64Bit ? 40 : 28
  const kiOffset = is64Bit ? 8 : 4
  const buffer = new Uint8Array(events.length * cbSize)
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!
    const base = i * cbSize
    let flags = 0
    if (ev.extended) flags |= KEYEVENTF_EXTENDEDKEY
    if (ev.keyUp) flags |= KEYEVENTF_KEYUP

    view.setUint32(base, INPUT_KEYBOARD, true)
    view.setUint16(base + kiOffset, ev.vk & 0xffff, true)
    view.setUint16(base + kiOffset + 2, 0, true)
    view.setUint32(base + kiOffset + 4, flags, true)
    view.setUint32(base + kiOffset + 8, 0, true)
  }

  return { buffer, cbSize }
}

/**
 * 根据当前物理修饰键状态规划发送 Ctrl+<vk> 的原子键盘序列：
 * - 先释放用户正在按住的 Shift / Alt / Win（例如默认热键 Ctrl+Shift+E 触发瞬间 Shift 仍被按下，
 *   若不先弹起会向浏览器投递 Ctrl+Shift+C 打开 DevTools 而非复制）；
 * - 若用户已按住左/右 Ctrl，直接复用并保持对称，不强制弹起用户的物理 Ctrl。
 */
export function planWin32CtrlKeyEvents(
  vk: number,
  pressed: PressedModifierState,
): Win32KeyboardInputEvent[] {
  const events: Win32KeyboardInputEvent[] = []
  if (pressed.lShift) events.push({ vk: VK_LSHIFT, keyUp: true })
  if (pressed.rShift) events.push({ vk: VK_RSHIFT, keyUp: true, extended: true })
  if (pressed.lAlt) events.push({ vk: VK_LMENU, keyUp: true })
  if (pressed.rAlt) events.push({ vk: VK_RMENU, keyUp: true, extended: true })
  if (pressed.lWin) events.push({ vk: VK_LWIN, keyUp: true, extended: true })
  if (pressed.rWin) events.push({ vk: VK_RWIN, keyUp: true, extended: true })

  const ctrlAlreadyPressed = pressed.lCtrl || pressed.rCtrl
  if (!ctrlAlreadyPressed) {
    events.push({ vk: VK_LCONTROL })
  }
  events.push({ vk })
  events.push({ vk, keyUp: true })
  if (!ctrlAlreadyPressed) {
    events.push({ vk: VK_LCONTROL, keyUp: true })
  }
  return events
}

function sendWin32KeyboardEvents(
  win32: Win32NativeBindings,
  events: readonly Win32KeyboardInputEvent[],
): boolean {
  if (events.length === 0) return true
  const { buffer, cbSize } = buildWin32KeyboardInputsBuffer(events)
  return win32.sendInput(events.length, buffer, cbSize) === events.length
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
 * 用 active-win 返回的 32 位 id 校验并返回当前前台窗口的完整 HWND。
 *
 * active-win 原生侧把 HWND 强转成 32 位有符号 LONG，只保留了低 32 位；
 * 这里比较低 32 位而不是进程 PID，既能在异步读取期间用户已切换窗口时拒绝
 * 误激活，也兼容前台窗口属于 ApplicationFrameHost 等代理进程的 UWP 应用。
 */
export function getForegroundWindowMatchingNative(truncatedId: number): string | null {
  if (!Number.isInteger(truncatedId)) return null
  const win32 = loadWin32Bindings()
  if (!win32) return null
  const hwnd = normalizeWin32Hwnd(win32.getForegroundWindow())
  if (!hwnd) return null
  const low32 = BigInt(hwnd) & 0xffff_ffffn
  if (low32 !== BigInt(truncatedId >>> 0)) return null
  return hwnd
}

/**
 * 在主进程内直接调用 Win32 API 激活目标窗口句柄，不拉起任何外部 PowerShell 进程。
 * 返回 null 表示原生绑定不可用，由调用方决定是否降级。
 */
export function activateWin32WindowNative(windowId: string | bigint): boolean | null {
  const hwnd = typeof windowId === 'string' ? parseWin32HwndString(windowId) : windowId
  if (hwnd === null || hwnd <= 0n) return false
  const win32 = loadWin32Bindings()
  if (!win32) return null

  if (win32.isWindow(hwnd) === 0) return false
  if (win32.isIconic(hwnd) !== 0) {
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
    win32.allowSetForegroundWindow(ASFW_ANY)
    if (fgTid !== 0 && fgTid !== curTid) {
      attachedFg = win32.attachThreadInput(curTid, fgTid, 1) !== 0
    }
    if (tgtTid !== 0 && tgtTid !== curTid && tgtTid !== fgTid) {
      attachedTgt = win32.attachThreadInput(curTid, tgtTid, 1) !== 0
    }
    let ok = win32.setForegroundWindow(hwnd) !== 0
    if (!ok) {
      // 偶发前台锁保护时在按住扩展 Alt 期间调用 SetForegroundWindow 再释放，
      // 避免单次裸 Alt down+up 将目标窗口切入菜单栏激活态（SC_KEYMENU）吞掉后续 Ctrl+F/V
      sendWin32KeyboardEvents(win32, [{ vk: VK_MENU, extended: true }])
      try {
        ok = win32.setForegroundWindow(hwnd) !== 0
      } finally {
        sendWin32KeyboardEvents(win32, [{ vk: VK_MENU, extended: true, keyUp: true }])
      }
    }
    return ok
  } finally {
    if (attachedTgt) {
      win32.attachThreadInput(curTid, tgtTid, 0)
    }
    if (attachedFg) {
      win32.attachThreadInput(curTid, fgTid, 0)
    }
  }
}

/**
 * 在主进程内通过原子 Win32 SendInput 发送 Ctrl+<ASCII 字母键>（如 'C' / 'F' / 'V'）。
 * 返回 false 表示原生绑定不可用或注入未完整送达。
 */
export function sendWin32CtrlKeyNative(asciiLetter: string): boolean {
  const win32 = loadWin32Bindings()
  if (!win32) return false
  const upper = asciiLetter.trim().toUpperCase()
  if (upper.length !== 1) return false
  const vk = upper.charCodeAt(0)
  if (vk < 0x41 || vk > 0x5a) return false

  const isDown = (keyCode: number): boolean => (win32.getAsyncKeyState(keyCode) & 0x8000) !== 0
  const events = planWin32CtrlKeyEvents(vk, {
    lShift: isDown(VK_LSHIFT),
    rShift: isDown(VK_RSHIFT),
    lAlt: isDown(VK_LMENU),
    rAlt: isDown(VK_RMENU),
    lWin: isDown(VK_LWIN),
    rWin: isDown(VK_RWIN),
    lCtrl: isDown(VK_LCONTROL),
    rCtrl: isDown(VK_RCONTROL),
  })
  return sendWin32KeyboardEvents(win32, events)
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
