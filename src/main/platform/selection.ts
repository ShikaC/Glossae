import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import { app, clipboard, screen } from 'electron'
import type {
  SelectionHookConstructor,
  SelectionHookInstance,
  TextSelectionData,
} from 'selection-hook'
import type { Rect, SelectionSnapshot } from '@contracts/types'
import {
  isSelectAllKeyEvent,
  normalizeSelectionParagraphs,
  pickStructurePreservingSelectionText,
  shouldAttemptStructurePreservingClipboardRead,
} from '@core/context/index'
import { resolveSelectionBoundsFromPoints, type Point2D } from '@core/context/placement'
import type { SelectionPort, WindowInfo, WindowPort } from '@core/ports/index'
import type { StructuredLogger } from '../services/logger'
import {
  OSASCRIPT_BIN,
  POWERSHELL_BIN,
  captureClipboardSnapshot,
  restoreClipboardSnapshot,
  withClipboardLock,
} from './window'
import { sendWin32CtrlKeyNative } from './win32-native'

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
/** selection-hook 中 SelectionHook.SelectionMethod.CLIPBOARD 的常量值 */
const SELECTION_METHOD_CLIPBOARD = 99
/** 全选快捷键（Command+A / Ctrl+A）防抖延迟：若用户在 220ms 内紧跟删除/复制/输入则取消弹窗 */
const SELECT_ALL_DEBOUNCE_MS = 220
/** 剪贴板补读轮询间隔与上限：短选区 25–50ms 即返回，万字长文富文本页面可稳定等待至 500ms */
const WIN32_LLKHF_INJECTED = 0x10
const CLIPBOARD_SENTINEL_RE = /^__glossae_clip_sentinel_[0-9a-f-]+__$/i

/**
 * 判断底层键盘钩子事件是否为 Windows 合成注入按键（WH_KEYBOARD_LL 的 LLKHF_INJECTED 标志）。
 * Glossae 经由 Win32 SendInput 发送 Ctrl+C/F/V 时会回流到键盘钩子，必须忽略以免误关悬浮工具栏或破坏修饰键状态机。
 */
export function isInjectedKeyboardEvent(platform: NodeJS.Platform, flags?: number): boolean {
  return platform === 'win32' && ((flags ?? 0) & WIN32_LLKHF_INJECTED) !== 0
}

export function isClipboardSentinelText(text: string): boolean {
  return CLIPBOARD_SENTINEL_RE.test(text.trim())
}
const CLIPBOARD_POLL_INTERVAL_MS = 25
const CLIPBOARD_POLL_MAX_MS = 500

export interface ElectronSelectionAdapterOptions {
  windowPort: WindowPort
  logger?: StructuredLogger
  onExternalScroll?: () => void
  onExternalMouseDown?: (point: Point2D) => void
  onExternalKeyDown?: (info: { key: string; isModifier: boolean }) => void
  enableClipboardFallback?: boolean
  /** 初始排除应用列表（实时下发至底层原生钩子，阻止向密码管理器发送模拟复制） */
  initialExcludedApps?: readonly string[]
  /** 快捷键主动取词前校验前台窗口是否处于排除列表或自身窗口 */
  isExcludedWindow?: (activeWin: WindowInfo | null) => boolean
}

const MODIFIER_UNI_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'Fn',
  'Super',
  'OS',
])

export class ElectronSelectionAdapter implements SelectionPort {
  private readonly windowPort: WindowPort
  private readonly logger?: StructuredLogger
  private readonly onExternalScroll?: () => void
  private readonly onExternalMouseDown?: (point: Point2D) => void
  private readonly onExternalKeyDown?: (info: { key: string; isModifier: boolean }) => void
  private readonly enableClipboardFallback: boolean
  private readonly isExcludedWindow?: (activeWin: WindowInfo | null) => boolean
  private excludedApps: string[] = []
  private hook: SelectionHookInstance | null = null
  private lastCallback: ((snapshot: SelectionSnapshot, handle?: unknown) => void) | null = null
  private running = false
  private trustedAtStart = false
  private selectionSeq = 0
  private clipboardFallbackInFlight = false
  private selectAllTimer: ReturnType<typeof setTimeout> | null = null
  private activeModifiers = { ctrl: false, alt: false, shift: false, meta: false }

  constructor(options: ElectronSelectionAdapterOptions) {
    this.windowPort = options.windowPort
    this.logger = options.logger
    this.onExternalScroll = options.onExternalScroll
    this.onExternalMouseDown = options.onExternalMouseDown
    this.onExternalKeyDown = options.onExternalKeyDown
    this.enableClipboardFallback = options.enableClipboardFallback ?? true
    this.isExcludedWindow = options.isExcludedWindow
    this.excludedApps = [...(options.initialExcludedApps ?? [])]
  }

  /**
   * 将用户排除应用列表实时同步至 selection-hook 原生层（全局过滤 + 剪贴板兜底过滤），
   * 杜绝在密码管理器等受保护应用中触发模拟 Cmd+C/Ctrl+C。
   */
  setExcludedApps(apps: readonly string[]): void {
    this.excludedApps = [...apps]
    if (this.hook) {
      this.applyNativeExcludeFilters(this.hook)
    }
  }

  private buildNativeExcludeProgramList(): string[] {
    const out = new Set<string>()
    for (const raw of this.excludedApps) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      out.add(trimmed)
      const stripped = trimmed.replace(/\.(?:app|exe)$/i, '')
      if (stripped && stripped !== trimmed) {
        out.add(stripped)
      }
      if (process.platform === 'win32' && stripped && !trimmed.toLowerCase().endsWith('.exe')) {
        out.add(`${stripped}.exe`)
      }
    }
    return Array.from(out)
  }

  private applyNativeExcludeFilters(instance: SelectionHookInstance): void {
    const list = this.buildNativeExcludeProgramList()
    try {
      // SelectionHook.FilterMode: DEFAULT = 0, EXCLUDE_LIST = 2
      if (list.length > 0) {
        instance.setGlobalFilterMode(2, list)
        instance.setClipboardMode(2, list)
      } else {
        instance.setGlobalFilterMode(0, [])
        instance.setClipboardMode(0, [])
      }
    } catch {
      // 部分平台版本若不支持动态过滤仍由 JS 层二次兜底拦截
    }
  }

  start(onSelection: (snapshot: SelectionSnapshot, handle?: unknown) => void): void {
    this.lastCallback = onSelection
    if (this.running && this.hook?.isRunning() && this.trustedAtStart) return
    if (!app.isPackaged && process.env.GLOSSAE_DISABLE_SELECTION_HOOK === '1') {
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
        this.clearSelectAllTimer()
        this.onExternalScroll?.()
      })

      instance.on('mouse-down', (data) => {
        this.clearSelectAllTimer()
        // 新的外部点击意味着用户已开始下一次交互，作废在途的异步选区/剪贴板补读，防止过时悬浮条弹出
        this.selectionSeq += 1
        const pt = toDipPoint({ x: data.x, y: data.y })
        if (pt) {
          this.onExternalMouseDown?.(pt)
        }
      })

      instance.on('key-down', (data) => {
        if (isInjectedKeyboardEvent(process.platform, data.flags)) {
          return
        }
        const key = data.uniKey ?? ''
        this.updateModifierState(key, true)
        const isModifier = MODIFIER_UNI_KEYS.has(key)

        if (
          isSelectAllKeyEvent({
            platform: process.platform,
            uniKey: data.uniKey,
            vkCode: data.vkCode,
            flags: data.flags,
            sys: data.sys,
            activeModifiers: this.activeModifiers,
          })
        ) {
          this.scheduleSelectAllCapture(onSelection)
        } else if (!isModifier) {
          // 用户在全选后紧跟按键（如退格、复制、粘贴或输入字符）时立即取消全选弹窗，不打扰正常编辑
          this.clearSelectAllTimer()
        }

        this.onExternalKeyDown?.({
          key,
          isModifier,
        })
      })

      instance.on('key-up', (data) => {
        if (isInjectedKeyboardEvent(process.platform, data.flags)) {
          return
        }
        this.updateModifierState(data.uniKey ?? '', false)
      })

      instance.on('error', (err: Error) => {
        this.logger?.warn('selection', {
          code: 'E_SELECTION_UNAVAILABLE',
          message: err.message,
        })
      })

      this.applyNativeExcludeFilters(instance)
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
    this.clearSelectAllTimer()
    this.activeModifiers = { ctrl: false, alt: false, shift: false, meta: false }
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

  private clearSelectAllTimer(): void {
    if (this.selectAllTimer !== null) {
      clearTimeout(this.selectAllTimer)
      this.selectAllTimer = null
    }
  }

  private updateModifierState(key: string, pressed: boolean): void {
    if (key === 'Control') this.activeModifiers.ctrl = pressed
    else if (key === 'Alt') this.activeModifiers.alt = pressed
    else if (key === 'Shift') this.activeModifiers.shift = pressed
    else if (key === 'Meta' || key === 'Super' || key === 'OS') this.activeModifiers.meta = pressed
  }

  private scheduleSelectAllCapture(
    onSelection: (snapshot: SelectionSnapshot, handle?: unknown) => void,
  ): void {
    this.clearSelectAllTimer()
    this.selectAllTimer = setTimeout(() => {
      this.selectAllTimer = null
      void this.captureCurrentSelectionNow({
        preferCursorBounds: true,
        skipOwnProcess: true,
      })
        .then((captured) => {
          if (captured) {
            onSelection(captured.snapshot, captured.handle)
          }
        })
        .catch(() => undefined)
    }, SELECT_ALL_DEBOUNCE_MS)
  }

  /**
   * 快捷键或全选（Command+A / Ctrl+A）触发时的即时取词：
   * 1. 优先读取 selection-hook.getCurrentSelection()，若无换行且为长段则按需走剪贴板结构补读
   * 2. 读取为空时尝试通过模拟复制读取当前选区，并立即恢复原剪贴板内容（不记原文）
   * 3. 仍为空时返回 null
   */
  async captureCurrentSelectionNow(options?: {
    preferCursorBounds?: boolean
    skipOwnProcess?: boolean
  }): Promise<{
    snapshot: SelectionSnapshot
    handle?: unknown
  } | null> {
    const seq = ++this.selectionSeq
    // 先读取前台窗口并检查隐私黑名单，杜绝在密码管理器中执行剪贴板模拟复制；
    // 当已配置排除列表且前台窗口识别失败（如 AppleEvents 未授权或 Windows 提权进程）时保守采取 Fail-Closed
    const activeWin = await this.windowPort.getActiveWindow()
    if (seq !== this.selectionSeq) {
      return null
    }
    if (!activeWin && this.excludedApps.length > 0) {
      this.logger?.warn('selection', {
        message: '已配置隐私排除列表但无法识别当前前台窗口，保守跳过快捷键模拟复制',
      })
      return null
    }
    if (this.isExcludedWindow?.(activeWin)) {
      this.logger?.info('selection', {
        message: '快捷键取词命中隐私排除应用或受保护窗口，已跳过读取与模拟复制',
      })
      return null
    }

    let text = ''
    let bounds: Rect | undefined
    let nativeCurrentMethod: number | undefined
    let nativeVerticalDragSpan: number | undefined

    const activePid =
      typeof activeWin?.handle === 'object' && activeWin.handle !== null
        ? (activeWin.handle as { pid?: number }).pid
        : undefined
    const isOwnProcess = activePid === process.pid
    if (options?.skipOwnProcess && isOwnProcess) {
      return null
    }

    try {
      const nativeCurrent = this.hook?.getCurrentSelection()
      if (nativeCurrent?.text?.trim()) {
        text = nativeCurrent.text
        bounds = extractSelectionDipBounds(nativeCurrent)
        nativeCurrentMethod = nativeCurrent.method
        nativeVerticalDragSpan = computeVerticalDragSpan(nativeCurrent)
      }
    } catch {
      // 转入剪贴板兜底读取
    }

    if (!text.trim()) {
      if (!this.enableClipboardFallback || isOwnProcess) {
        return null
      }
      const copied = await this.readSelectionViaClipboardFallback()
      if (seq !== this.selectionSeq) {
        return null
      }
      if (copied) {
        text = normalizeSelectionParagraphs(copied)
      }
    } else if (
      this.enableClipboardFallback &&
      !isOwnProcess &&
      shouldAttemptStructurePreservingClipboardRead({
        text,
        fromClipboard: nativeCurrentMethod === SELECTION_METHOD_CLIPBOARD,
        bounds,
        verticalDragSpan: nativeVerticalDragSpan,
      })
    ) {
      const copied = await this.readSelectionViaClipboardFallback()
      if (seq !== this.selectionSeq) {
        return null
      }
      text = pickStructurePreservingSelectionText(text, copied)
    } else if (nativeCurrentMethod === SELECTION_METHOD_CLIPBOARD) {
      text = normalizeSelectionParagraphs(text)
    }

    if (!text.trim()) {
      this.logger?.info('selection', { message: '快捷键呼出未检测到选中文本' })
      return null
    }

    if (!bounds || options?.preferCursorBounds) {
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
      ...(activeWin?.executableName ? { sourceExecutable: activeWin.executableName } : {}),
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
    if (this.clipboardFallbackInFlight) {
      return null
    }
    this.clipboardFallbackInFlight = true
    try {
      return await withClipboardLock(async () => {
        const snapshot = await captureClipboardSnapshot()
        if (!snapshot.preservable) {
          this.logger?.warn('selection', {
            message:
              '检测到剪贴板包含超大对象或不可无损还原的文件格式，已跳过模拟复制以保护原剪贴板',
          })
          return null
        }
        const sentinel = `__glossae_clip_sentinel_${randomUUID()}__`
        let capturedAfterText: string | null = null
        let execTimedOut = false

        try {
          await clipboard.writeText(sentinel)

          if (process.platform === 'darwin') {
            await execFileAsync(
              OSASCRIPT_BIN,
              ['-e', 'tell application "System Events" to keystroke "c" using command down'],
              { timeout: 1500 },
            )
          } else if (process.platform === 'win32') {
            if (!sendWin32CtrlKeyNative('C')) {
              await execFileAsync(
                POWERSHELL_BIN,
                [
                  '-NoProfile',
                  '-NonInteractive',
                  '-WindowStyle',
                  'Hidden',
                  '-Command',
                  'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("^c")',
                ],
                { timeout: 2500, windowsHide: true },
              )
            }
          } else {
            return null
          }

          const pollDeadline = Date.now() + CLIPBOARD_POLL_MAX_MS
          while (Date.now() < pollDeadline) {
            await new Promise((resolve) => setTimeout(resolve, CLIPBOARD_POLL_INTERVAL_MS))
            const afterText = await clipboard.readText()
            if (afterText && afterText !== sentinel) {
              capturedAfterText = afterText
              return afterText
            }
          }
          return null
        } catch (err) {
          const e = err as { killed?: boolean; signal?: string | null; code?: string | number }
          if (e?.killed || e?.signal || e?.code === 'ETIMEDOUT') {
            execTimedOut = true
          }
          return null
        } finally {
          // 仅当剪贴板内容仍为哨兵、本次模拟复制结果或模拟按键超时后的瞬时写入时执行还原，防止覆写用户主动复制的新内容
          const currentClipText = await clipboard.readText().catch(() => null)
          const shouldRestore =
            currentClipText === sentinel ||
            (capturedAfterText !== null && currentClipText === capturedAfterText) ||
            (execTimedOut && currentClipText !== null)
          if (shouldRestore) {
            const restored = await restoreClipboardSnapshot(snapshot)
            if (!restored) {
              this.logger?.warn('selection', {
                code: 'E_CLIPBOARD_RESTORE',
                message: '剪贴板兜底后恢复原内容失败',
              })
            }
          }
        }
      })
    } finally {
      this.clipboardFallbackInFlight = false
    }
  }

  private async handleNativeSelection(
    data: TextSelectionData,
    onSelection: (snapshot: SelectionSnapshot, handle?: unknown) => void,
  ): Promise<void> {
    const text = (data.text ?? '').trim()
    if (!text || isClipboardSentinelText(text)) return

    const seq = ++this.selectionSeq
    const activeWin = await this.windowPort.getActiveWindow()
    if (seq !== this.selectionSeq) {
      return
    }
    // 隐私防线 Fail-Closed：当已配置排除应用列表但无法识别前台窗口身份（如提权密码管理器或 AppleEvents 超时）时，
    // 保守丢弃自动划词，杜绝敏感内容进入工具栏或触发 L2 周围语境截屏 OCR
    if (!activeWin && this.excludedApps.length > 0) {
      this.logger?.warn('selection', {
        message: '已配置隐私排除列表但无法识别当前前台窗口，保守跳过自动划词与语境读取',
      })
      return
    }
    const bounds = extractSelectionDipBounds(data)
    const activePid =
      typeof activeWin?.handle === 'object' && activeWin.handle !== null
        ? (activeWin.handle as { pid?: number }).pid
        : undefined
    const isOwnProcess = activePid === process.pid

    // 优先保留 selection-hook 同步采集的原始程序名，防止异步查询 getActiveWindow 期间切窗覆盖排除判定
    const nativeProgramName = data.programName?.trim() || undefined
    if (
      nativeProgramName &&
      this.isExcludedWindow?.({
        appName: nativeProgramName,
        appId: nativeProgramName,
        executableName: nativeProgramName,
      })
    ) {
      return
    }
    if (this.isExcludedWindow?.(activeWin)) {
      return
    }

    // 浏览器（Chromium / Electron 等）通过 macOS AXAPI 返回多段选区时常会剥离段落换行，
    // 在满足隐私排除与非自身进程守卫的前提下按需静默执行剪贴板结构补读，恢复原始分段换行
    let finalText = data.text
    let upgradedNewlines = false
    const canSafeClipboardUpgrade =
      this.enableClipboardFallback &&
      !isOwnProcess &&
      (Boolean(activeWin) || this.excludedApps.length === 0)
    if (
      canSafeClipboardUpgrade &&
      shouldAttemptStructurePreservingClipboardRead({
        text: data.text,
        fromClipboard: data.method === SELECTION_METHOD_CLIPBOARD,
        bounds,
        verticalDragSpan: computeVerticalDragSpan(data),
      })
    ) {
      const copied = await this.readSelectionViaClipboardFallback()
      if (seq !== this.selectionSeq) {
        return
      }
      const upgraded = pickStructurePreservingSelectionText(data.text, copied)
      if (upgraded !== data.text) {
        finalText = upgraded
        upgradedNewlines = true
      }
    } else if (data.method === SELECTION_METHOD_CLIPBOARD && /[\r\n]/.test(data.text)) {
      finalText = normalizeSelectionParagraphs(data.text)
    }

    const sourceExecutable = nativeProgramName || activeWin?.executableName || undefined
    const snapshot: SelectionSnapshot = {
      id: randomUUID(),
      text: finalText,
      sourceApp: activeWin?.appName || data.programName || 'Unknown',
      ...(isOwnProcess
        ? { sourceAppId: 'com.glossae.app' }
        : activeWin?.appId
          ? { sourceAppId: activeWin.appId }
          : {}),
      ...(sourceExecutable ? { sourceExecutable } : {}),
      ...(activeWin?.windowTitle ? { windowTitle: activeWin.windowTitle } : {}),
      surface: 'external',
      ...(bounds ? { bounds } : {}),
      capturedAt: new Date().toISOString(),
    }

    this.logger?.info('selection', {
      message: `captured app=${snapshot.sourceApp} len=${finalText.trim().length} hasTitle=${String(Boolean(snapshot.windowTitle))} posLevel=${String(data.posLevel)} upgradedNewlines=${String(upgradedNewlines)} bounds=${bounds.x},${bounds.y},${bounds.width},${bounds.height}`,
    })
    onSelection(snapshot, activeWin?.handle)
  }
}

function toDipPoint(pt?: Point2D): Point2D | undefined {
  if (
    !pt ||
    !Number.isFinite(pt.x) ||
    !Number.isFinite(pt.y) ||
    pt.x === INVALID_COORD ||
    pt.y === INVALID_COORD
  ) {
    return undefined
  }
  if (process.platform === 'win32') {
    return screen.screenToDipPoint({ x: Math.round(pt.x), y: Math.round(pt.y) })
  }
  return { x: Math.round(pt.x), y: Math.round(pt.y) }
}

function computeVerticalDragSpan(data: TextSelectionData): number | undefined {
  const start = toDipPoint(data.mousePosStart)
  const end = toDipPoint(data.mousePosEnd)
  if (!start || !end) return undefined
  return Math.abs(end.y - start.y)
}

function extractSelectionDipBounds(data: TextSelectionData): Rect {
  const cursor = screen.getCursorScreenPoint()
  return resolveSelectionBoundsFromPoints({
    posLevel: data.posLevel,
    startTop: toDipPoint(data.startTop),
    endBottom: toDipPoint(data.endBottom),
    mousePosStart: toDipPoint(data.mousePosStart),
    mousePosEnd: toDipPoint(data.mousePosEnd),
    fallbackCursor: cursor,
  })
}
