import { randomUUID } from 'node:crypto'
import { GlossaeError } from '@contracts/errors'
import type { ContextSnapshot, ContextUpdatePayload, SelectionSnapshot } from '@contracts/types'
import {
  codePointLength,
  DOCUMENT_ANCHOR_LENGTH,
  LONG_SELECTION_THRESHOLD,
  sliceByCodePoints,
} from '@core/context/index'
import { extractUrlFromSelection } from '@core/routing/index'
import type { SettingsService } from './settings'

/**
 * 选区与未冻结语境快照管理器（主进程单一权威）：
 * - 过滤空选区、Glossae 自身外壳窗口与用户排除应用列表
 * - 自动识别 URL 选区（L3）、长选区文档模式（L4）与异步 L2 选区前后文采集（1.5s 超时配合）
 * - 维护当前 selectionId 对应的可编辑 ContextSnapshot 及原始 sourceWindowHandle（仅驻留主进程内存）
 * - 在 toolbar:run 后冻结当前选区语境，后续 context:update 返回 E_CONTEXT_FROZEN
 * 遵循 PROJECT-SPEC.md 6.1.1、6.1.3、6.3、8.5 与 9.1。
 */

export interface PendingL2Task {
  promise: Promise<string | null>
  settled: boolean
  result: string | null
}

export interface ActiveSelectionRecord {
  selection: SelectionSnapshot
  context: ContextSnapshot
  sourceWindowHandle: unknown
  frozen: boolean
  userEditedL2?: boolean
  l2Task?: PendingL2Task
}

export interface SelectionContextServiceOptions {
  settingsService: Pick<SettingsService, 'getSettingsView'>
  onSelectionShow: (selection: SelectionSnapshot, context: ContextSnapshot) => void
  onContextChanged: (context: ContextSnapshot) => void
  onToolbarHide: (selectionId: string) => void
  /** M3：仅普通外部文字选区触发的异步 L2 窗体条带 OCR 采集（权限缺失返回 { skippedForPermission: true }） */
  captureSurroundingL2?: (
    selection: SelectionSnapshot,
  ) => Promise<{ surrounding: string | null; skippedForPermission?: boolean }>
  isOwnWindowFocused?: () => boolean
  ownAppNames?: readonly string[]
}

const DEFAULT_OWN_APP_NAMES = ['glossae']
const SCROLL_HIDE_GRACE_MS = 300

export class SelectionContextService {
  private readonly settingsService: Pick<SettingsService, 'getSettingsView'>
  private readonly onSelectionShow: (selection: SelectionSnapshot, context: ContextSnapshot) => void
  private readonly onContextChanged: (context: ContextSnapshot) => void
  private readonly onToolbarHide: (selectionId: string) => void
  private readonly captureSurroundingL2?: SelectionContextServiceOptions['captureSurroundingL2']
  private readonly isOwnWindowFocused: () => boolean
  private readonly ownAppNames: Set<string>
  private current: ActiveSelectionRecord | null = null
  private lastShownAt = 0

  constructor(options: SelectionContextServiceOptions) {
    this.settingsService = options.settingsService
    this.onSelectionShow = options.onSelectionShow
    this.onContextChanged = options.onContextChanged
    this.onToolbarHide = options.onToolbarHide
    this.captureSurroundingL2 = options.captureSurroundingL2
    this.isOwnWindowFocused = options.isOwnWindowFocused ?? (() => false)
    this.ownAppNames = new Set(
      (options.ownAppNames ?? DEFAULT_OWN_APP_NAMES).map((name) => name.toLowerCase()),
    )
  }

  getCurrent(): ActiveSelectionRecord | null {
    return this.current
  }

  /**
   * 收到平台选区事件或全局快捷键呼出后，按触发模式过滤并构建初始语境快照。
   * 返回 true 表示选区有效并已推送到悬浮工具栏。
   */
  handleSelectionDetected(
    selection: SelectionSnapshot,
    sourceWindowHandle?: unknown,
    options?: { viaHotkey?: boolean; pageUrl?: string },
  ): boolean {
    if (!selection.text.trim()) {
      return false
    }

    const settings = this.settingsService.getSettingsView()
    const viaHotkey = Boolean(options?.viaHotkey)
    if (viaHotkey && settings.selectionTriggerMode === 'auto') {
      return false
    }
    if (!viaHotkey && settings.selectionTriggerMode === 'hotkey') {
      return false
    }

    // 过滤 Glossae 自身外壳窗口（搜索页 WebContentsView 属于 surface: 'search' 例外）
    if (selection.surface === 'external' && this.isOwnShellApp(selection)) {
      return false
    }

    if (this.isExcludedApp(selection, settings.excludedApps)) {
      return false
    }

    const isLongSelection = codePointLength(selection.text) >= LONG_SELECTION_THRESHOLD
    const selectionUrl = extractUrlFromSelection(selection.text)
    const effectivePageUrl =
      selection.surface === 'search' && options?.pageUrl
        ? options.pageUrl
        : (selectionUrl ?? undefined)
    const hasPageUrl = Boolean(effectivePageUrl)

    const context: ContextSnapshot = {
      id: randomUUID(),
      selection: isLongSelection
        ? sliceByCodePoints(selection.text, DOCUMENT_ANCHOR_LENGTH)
        : selection.text,
      mode: isLongSelection ? 'document' : 'selection',
      origin: 'selection',
      ...(selection.sourceApp ? { sourceApp: selection.sourceApp } : {}),
      ...(selection.sourceAppId ? { sourceAppId: selection.sourceAppId } : {}),
      ...(selection.windowTitle ? { windowTitle: selection.windowTitle } : {}),
      ...(effectivePageUrl ? { pageUrl: effectivePageUrl } : {}),
      ...(isLongSelection ? { documentText: selection.text } : {}),
      budgetTokens: settings.context.budgetTokens,
      layers: {
        l1: settings.context.enableWindowTitle,
        l2: false,
        l3: hasPageUrl && settings.context.enableUrl,
        l4: isLongSelection,
      },
      capturedAt: selection.capturedAt,
    }

    const record: ActiveSelectionRecord = {
      selection,
      context,
      sourceWindowHandle: sourceWindowHandle ?? null,
      frozen: false,
    }

    // 必须在启动异步 L2 采集之前提交 current，确保 captureSurroundingL2 同步首检 isSelectionActive(selection.id) 为 true
    this.current = record
    this.lastShownAt = Date.now()

    // M3：普通外部文字选区且开启 L2 开关时，后台异步采集选区前后文（链接与长文跳过）
    if (
      this.captureSurroundingL2 &&
      selection.surface === 'external' &&
      !isLongSelection &&
      !selectionUrl &&
      settings.context.enableSurrounding
    ) {
      const task: PendingL2Task = {
        settled: false,
        result: null,
        promise: this.captureSurroundingL2(selection)
          .then((res) => {
            task.settled = true
            if (res.skippedForPermission || !res.surrounding) {
              task.result = null
              return null
            }
            task.result = res.surrounding
            // 按 selection.id 匹配活跃选区（而非对象引用相等），允许用户在 L2 返回前编辑其他层；
            // 若选区未冻结且用户未手动改写 L2，则直接回填语境卡片并推送 context:changed
            if (
              this.current &&
              this.current.selection.id === record.selection.id &&
              !this.current.frozen &&
              !this.current.userEditedL2
            ) {
              const nextContext: ContextSnapshot = {
                ...this.current.context,
                id: randomUUID(),
                surrounding: res.surrounding,
                layers: {
                  ...this.current.context.layers,
                  l2: true,
                },
              }
              this.current = {
                ...this.current,
                context: nextContext,
              }
              this.onContextChanged(nextContext)
            }
            return res.surrounding
          })
          .catch(() => {
            task.settled = true
            task.result = null
            return null
          }),
      }
      record.l2Task = task
    }

    this.onSelectionShow(selection, context)
    return true
  }

  /**
   * M3 AC-56：判断指定选区是否存在尚未完成的后台 L2 采集任务（用户已手动编辑或关闭 L2 时不再等待覆盖）。
   */
  hasPendingL2(selectionId: string): boolean {
    if (!this.current || this.current.selection.id !== selectionId) return false
    if (this.current.userEditedL2) return false
    return Boolean(this.current.l2Task && !this.current.l2Task.settled)
  }

  /**
   * M3 AC-56：最多等待 timeoutMs（默认 1.5s）让在途 L2 完成，超时返回 timedOut = true。
   * 支持外部 AbortSignal 及时唤醒取消，并在用户已手动修改/关闭 L2 时直接跳过。
   */
  async waitForPendingL2(
    selectionId: string,
    timeoutMs = 1500,
    signal?: AbortSignal,
  ): Promise<{ surrounding: string | null; timedOut: boolean }> {
    const rec = this.current
    if (!rec || rec.selection.id !== selectionId || rec.userEditedL2) {
      return { surrounding: null, timedOut: false }
    }
    if (!rec.l2Task) {
      return { surrounding: rec.context.surrounding ?? null, timedOut: false }
    }
    if (rec.l2Task.settled) {
      return {
        surrounding: rec.context.surrounding ?? rec.l2Task.result ?? null,
        timedOut: false,
      }
    }
    if (signal?.aborted) {
      return { surrounding: null, timedOut: false }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null
    try {
      const racers: Array<Promise<{ surrounding: string | null; timedOut: boolean }>> = [
        rec.l2Task.promise.then((surrounding) => ({ surrounding, timedOut: false })),
        new Promise<{ surrounding: null; timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ surrounding: null, timedOut: true }), timeoutMs)
        }),
      ]
      if (signal) {
        racers.push(
          new Promise<{ surrounding: null; timedOut: false }>((resolve) => {
            onAbort = () => resolve({ surrounding: null, timedOut: false })
            signal.addEventListener('abort', onAbort, { once: true })
          }),
        )
      }
      const result = await Promise.race(racers)
      return result
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 更新当前未冻结选区快照中的 L0–L4 层（AC-65 / AC-59）。
   */
  updateContextLayer(payload: ContextUpdatePayload): ContextSnapshot {
    if (!this.current || this.current.selection.id !== payload.selectionId) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '当前选区语境快照不存在或已失效')
    }
    if (this.current.frozen) {
      throw new GlossaeError('E_CONTEXT_FROZEN', '请求已启动，当前语境快照已冻结')
    }

    const prev = this.current.context
    const nextLayers = { ...prev.layers }
    let nextContext: ContextSnapshot = {
      ...prev,
      id: randomUUID(),
      layers: nextLayers,
    }

    switch (payload.layer) {
      case 'l0':
        nextContext = { ...nextContext, selection: payload.text }
        break
      case 'l1':
        if (payload.enabled !== undefined) nextLayers.l1 = payload.enabled
        if (payload.sourceApp !== undefined) nextContext.sourceApp = payload.sourceApp
        if (payload.windowTitle !== undefined) nextContext.windowTitle = payload.windowTitle
        break
      case 'l2':
        if (payload.enabled !== undefined) nextLayers.l2 = payload.enabled
        if (payload.surrounding !== undefined) nextContext.surrounding = payload.surrounding
        break
      case 'l3':
        if (payload.enabled !== undefined) nextLayers.l3 = payload.enabled
        if (payload.pageUrl !== undefined) nextContext.pageUrl = payload.pageUrl
        break
      case 'l4':
        if (prev.mode === 'document' && payload.enabled === false) {
          throw new GlossaeError('E_CONTEXT_LAYER_LOCKED', '文档模式下 L4 固定启用，无法关闭')
        }
        if (payload.enabled !== undefined) nextLayers.l4 = payload.enabled
        if (payload.documentText !== undefined) nextContext.documentText = payload.documentText
        break
    }

    this.current = {
      ...this.current,
      context: nextContext,
      ...(payload.layer === 'l2' ? { userEditedL2: true } : {}),
    }

    this.onContextChanged(nextContext)
    return nextContext
  }

  /**
   * toolbar:run 时冻结该 selectionId 的语境快照并返回给统一请求管线。
   */
  freezeForRun(selectionId: string): ActiveSelectionRecord {
    if (!this.current || this.current.selection.id !== selectionId) {
      throw new GlossaeError('E_REQUEST_NOT_FOUND', '指定的选区已失效，请重新选中文字')
    }
    if (!this.current.context.selection.trim()) {
      throw new GlossaeError('E_SELECTION_EMPTY', '选区文本为空')
    }
    this.current = {
      ...this.current,
      frozen: true,
    }
    return this.current
  }

  /**
   * 工具栏主动发出的关闭意图（点击外部或按 Esc）。
   */
  dismiss(selectionId: string): void {
    if (!this.current || this.current.selection.id !== selectionId) return
    const id = this.current.selection.id
    this.current = null
    this.onToolbarHide(id)
  }

  /**
   * 主进程检测到选区消失、页面滚动、点击外部、按键或切换应用时隐藏工具栏。
   * - 滚轮事件（force 未置位）保留 300ms 惯性防抖
   * - 点击外部、按 Esc 或切换应用（force: true）立即隐藏
   */
  hideActiveToolbar(options?: { force?: boolean }): void {
    if (!this.current) return
    if (!options?.force && Date.now() - this.lastShownAt < SCROLL_HIDE_GRACE_MS) return
    const id = this.current.selection.id
    this.current = null
    this.onToolbarHide(id)
  }

  /**
   * 检查给定选区是否仍为当前活跃选区（供 L2 抓屏与 OCR 前复核，防止切入私密窗口后继续截屏）。
   */
  isSelectionActive(selectionId: string): boolean {
    return this.current?.selection.id === selectionId
  }

  /**
   * 供快捷键取词前预判前台窗口是否命中自身外壳或用户隐私黑名单。
   */
  isExcludedWindowInfo(
    win: { appName: string; appId?: string; executableName?: string } | null,
  ): boolean {
    if (!win) {
      // 前台窗口信息缺失时仍先检查焦点是否处于 Glossae 自身窗口，避免对自家外壳注入模拟复制
      return Boolean(this.isOwnWindowFocused?.())
    }
    const probe: SelectionSnapshot = {
      id: '__probe__',
      text: '',
      sourceApp: win.appName,
      ...(win.appId ? { sourceAppId: win.appId } : {}),
      ...(win.executableName ? { sourceExecutable: win.executableName } : {}),
      surface: 'external',
      capturedAt: '',
    }
    if (this.isOwnShellApp(probe)) return true
    const settings = this.settingsService.getSettingsView()
    return this.isExcludedApp(probe, settings.excludedApps)
  }

  private normalizeAppIdentifier(raw: string): string {
    return raw
      .trim()
      .toLowerCase()
      .replace(/\.(?:app|exe)$/i, '')
  }

  private collectSelectionAppIdentifiers(selection: SelectionSnapshot): Set<string> {
    const ids = new Set<string>()
    const candidates = [selection.sourceApp, selection.sourceAppId, selection.sourceExecutable]
    for (const raw of candidates) {
      if (!raw) continue
      const lower = raw.trim().toLowerCase()
      if (lower) ids.add(lower)
      const normalized = this.normalizeAppIdentifier(raw)
      if (normalized) ids.add(normalized)
    }
    return ids
  }

  private isOwnShellApp(selection: SelectionSnapshot): boolean {
    if (this.isOwnWindowFocused()) return true
    const ids = this.collectSelectionAppIdentifiers(selection)
    if (
      ids.has('com.glossae.app') ||
      ids.has('com.github.electron') ||
      ids.has('glossae') ||
      ids.has('electron')
    ) {
      return true
    }
    for (const own of this.ownAppNames) {
      if (ids.has(this.normalizeAppIdentifier(own))) return true
    }
    return false
  }

  private isExcludedApp(selection: SelectionSnapshot, excludedApps: readonly string[]): boolean {
    if (excludedApps.length === 0) return false
    const ids = this.collectSelectionAppIdentifiers(selection)
    return excludedApps.some((item) => {
      const lower = item.trim().toLowerCase()
      const normalized = this.normalizeAppIdentifier(item)
      return (lower.length > 0 && ids.has(lower)) || (normalized.length > 0 && ids.has(normalized))
    })
  }
}
