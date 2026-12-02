import { randomUUID } from 'node:crypto'
import { GlossaeError } from '@contracts/errors'
import type { ContextSnapshot, ContextUpdatePayload, SelectionSnapshot } from '@contracts/types'
import {
  codePointLength,
  DOCUMENT_ANCHOR_LENGTH,
  LONG_SELECTION_THRESHOLD,
  sliceByCodePoints,
} from '@core/context/index'
import type { SettingsService } from './settings'

/**
 * 选区与未冻结语境快照管理器（主进程单一权威）：
 * - 过滤空选区、Glossae 自身外壳窗口与用户排除应用列表
 * - 维护当前 selectionId 对应的可编辑 ContextSnapshot 及原始 sourceWindowHandle（仅驻留主进程内存）
 * - 在 toolbar:run 后冻结当前选区语境，后续 context:update 返回 E_CONTEXT_FROZEN
 * 遵循 PROJECT-SPEC.md 6.1.1、6.3、8.5 与 9.1。
 */

export interface ActiveSelectionRecord {
  selection: SelectionSnapshot
  context: ContextSnapshot
  sourceWindowHandle: unknown
  frozen: boolean
}

export interface SelectionContextServiceOptions {
  settingsService: Pick<SettingsService, 'getSettingsView'>
  onSelectionShow: (selection: SelectionSnapshot, context: ContextSnapshot) => void
  onContextChanged: (context: ContextSnapshot) => void
  onToolbarHide: (selectionId: string) => void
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
  private readonly isOwnWindowFocused: () => boolean
  private readonly ownAppNames: Set<string>
  private current: ActiveSelectionRecord | null = null
  private lastShownAt = 0

  constructor(options: SelectionContextServiceOptions) {
    this.settingsService = options.settingsService
    this.onSelectionShow = options.onSelectionShow
    this.onContextChanged = options.onContextChanged
    this.onToolbarHide = options.onToolbarHide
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
    const hasSearchPageUrl = Boolean(selection.surface === 'search' && options?.pageUrl)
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
      ...(hasSearchPageUrl && options?.pageUrl ? { pageUrl: options.pageUrl } : {}),
      ...(isLongSelection ? { documentText: selection.text } : {}),
      budgetTokens: settings.context.budgetTokens,
      layers: {
        l1: settings.context.enableWindowTitle,
        l2: false,
        l3: hasSearchPageUrl && settings.context.enableUrl,
        l4: isLongSelection,
      },
      capturedAt: selection.capturedAt,
    }

    this.current = {
      selection,
      context,
      sourceWindowHandle: sourceWindowHandle ?? null,
      frozen: false,
    }
    this.lastShownAt = Date.now()

    this.onSelectionShow(selection, context)
    return true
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

  private isOwnShellApp(selection: SelectionSnapshot): boolean {
    if (this.isOwnWindowFocused()) return true
    const appLower = selection.sourceApp.trim().toLowerCase()
    const idLower = (selection.sourceAppId ?? '').trim().toLowerCase()
    if (idLower === 'com.glossae.app') return true
    return this.ownAppNames.has(appLower)
  }

  private isExcludedApp(selection: SelectionSnapshot, excludedApps: readonly string[]): boolean {
    if (excludedApps.length === 0) return false
    const appLower = selection.sourceApp.trim().toLowerCase()
    const idLower = (selection.sourceAppId ?? '').trim().toLowerCase()
    return excludedApps.some((item) => {
      const normalized = item.trim().toLowerCase()
      return (
        normalized.length > 0 && (normalized === appLower || (idLower && normalized === idLower))
      )
    })
  }
}
