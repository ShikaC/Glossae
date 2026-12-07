import { createAppError, GlossaeError } from '@contracts/errors'
import type { AppError, Rect, SearchState, SettingsSection } from '@contracts/types'
import type { PageFetchPort } from '@core/ports/index'
import { pickEffectiveSearchEngine, resolveSearchUrl } from '@core/search/index'
import type { StructuredLogger } from './logger'
import type { SelectionContextService } from './selection'
import type { SettingsService } from './settings'

/**
 * 主进程搜索会话与引擎调度单一权威（M1b + M3）：
 * - 统一处理 search:open / search:show / search:update / search:navigate / search:openExternal / search:extract / search:explainPage / search:close / search:clearData
 * - 严格遵守引擎选择、首次默认持久化、停用回退与全部停用跳转设置页规则（AC-18/19/20/48/64/66）
 * - M3 支持在当前搜索页执行只读 DOM 正文提取与“解释当前页面”
 */

export interface SearchWindowBridge {
  openAndLoadUrl: (url: string, anchorBounds?: Rect) => Promise<void>
  showBlankOrUrl: (url: string | null, anchorBounds?: Rect) => Promise<void>
  navigate: (action: 'back' | 'forward' | 'reload' | 'stop') => void
  hideAndReleaseView: () => void
  clearSessionData: () => Promise<void>
  broadcastState: (state: SearchState) => void
  setPinned: (pinned: boolean) => boolean
  /** M3：从当前搜索 WebContentsView 读取只读 DOM HTML */
  extractCurrentHtml?: () => Promise<{ html: string; url: string; title: string }>
  /** M3：向搜索外壳推送 search:extracted 预览或失败状态 */
  sendExtracted?: (payload: { title: string; url: string; text?: string; error?: AppError }) => void
  /** M3：为底部抓取正文预览抽屉预留可见空间，避免被原生 WebContentsView 遮挡 */
  setExtractPreviewInset?: (px: number) => void
}

export interface SearchServiceOptions {
  settingsService: Pick<SettingsService, 'getSettingsView' | 'updateSettings'>
  selectionService: Pick<SelectionContextService, 'getCurrent' | 'dismiss'>
  windowBridge: SearchWindowBridge
  pageFetchPort?: PageFetchPort
  onExplainPage?: (params: {
    url: string
    title: string
    extractText: () => Promise<{ title: string; url: string; text: string }>
  }) => void
  openSettingsWindow: (section: SettingsSection) => void
  openExternalUrl: (url: string) => Promise<void>
  logger?: StructuredLogger
}

export function createInitialSearchState(): SearchState {
  return {
    query: '',
    engineId: null,
    url: '',
    title: '',
    canGoBack: false,
    canGoForward: false,
    loading: false,
    failed: false,
    lastUrl: null,
  }
}

export class SearchService {
  private readonly settingsService: Pick<SettingsService, 'getSettingsView' | 'updateSettings'>
  private readonly selectionService: Pick<SelectionContextService, 'getCurrent' | 'dismiss'>
  private readonly windowBridge: SearchWindowBridge
  private readonly pageFetchPort?: PageFetchPort
  private readonly onExplainPage?: SearchServiceOptions['onExplainPage']
  private readonly openSettingsWindow: (section: SettingsSection) => void
  private readonly openExternalUrl: (url: string) => Promise<void>
  private readonly logger?: StructuredLogger
  private state: SearchState = createInitialSearchState()
  private navSeq = 0
  private extractSeq = 0

  constructor(options: SearchServiceOptions) {
    this.settingsService = options.settingsService
    this.selectionService = options.selectionService
    this.windowBridge = options.windowBridge
    this.pageFetchPort = options.pageFetchPort
    this.onExplainPage = options.onExplainPage
    this.openSettingsWindow = options.openSettingsWindow
    this.openExternalUrl = options.openExternalUrl
    this.logger = options.logger
  }

  getState(): SearchState {
    return { ...this.state }
  }

  /**
   * 工具栏或外部发起搜索（AC-15 / AC-18 / AC-19 / AC-20 / AC-48 / AC-64 / AC-66）。
   */
  async openSearch(params: {
    query: string
    engineId?: string
    selectionId?: string
  }): Promise<{ engineId: string }> {
    const query = params.query.trim()
    if (!query) {
      throw new GlossaeError('E_CONTRACT_INVALID', '搜索关键词不能为空')
    }

    const settings = this.settingsService.getSettingsView()
    const picked = pickEffectiveSearchEngine({
      engines: settings.search.engines,
      activeEngineId: settings.search.activeEngineId,
      ...(params.engineId !== undefined ? { requestedEngineId: params.engineId } : {}),
    })

    if (!picked.ok) {
      if (picked.error.code === 'E_SEARCH_ENGINE_NONE') {
        this.openSettingsWindow('search')
      }
      throw new GlossaeError(picked.error.code, picked.error.message, {
        retryable: picked.error.retryable,
        details: picked.error.details,
      })
    }

    // 首次选择引擎时持久化为默认搜索引擎（AC-18 / AC-48 / AC-66）
    if (picked.shouldPersistAsDefault) {
      this.settingsService.updateSettings({
        search: {
          engines: settings.search.engines,
          activeEngineId: picked.engine.id,
        },
      })
    }

    const targetUrl = resolveSearchUrl(picked.engine.template, query)
    const currentSelection = this.selectionService.getCurrent()
    const anchorBounds = params.selectionId
      ? currentSelection?.selection.id === params.selectionId
        ? currentSelection.selection.bounds
        : undefined
      : currentSelection?.selection.bounds

    if (params.selectionId) {
      this.selectionService.dismiss(params.selectionId)
    }

    const seq = ++this.navSeq
    this.extractSeq += 1
    this.updateState({
      query,
      engineId: picked.engine.id,
      url: targetUrl,
      title: picked.engine.name,
      loading: true,
      failed: false,
      reason: undefined,
      lastUrl: targetUrl,
    })

    try {
      await this.windowBridge.openAndLoadUrl(targetUrl, anchorBounds)
    } catch (err) {
      if (seq === this.navSeq) {
        this.updateState({ loading: false, failed: true, reason: 'load' })
      }
      throw err
    }
    this.logger?.info('search', {
      message: `search:open engine=${picked.engine.id} persisted=${String(picked.shouldPersistAsDefault)}`,
    })
    return { engineId: picked.engine.id }
  }

  /**
   * 恢复或显示搜索窗口（AC-48）：加载会话内 lastUrl，无历史时显示空白起始页，不改变默认引擎。
   */
  async showSearch(): Promise<void> {
    const seq = ++this.navSeq
    this.extractSeq += 1
    const currentSelection = this.selectionService.getCurrent()
    const urlToRestore = this.state.lastUrl

    if (urlToRestore) {
      this.updateState({
        url: urlToRestore,
        loading: true,
        failed: false,
        reason: undefined,
      })
    } else {
      this.updateState({
        query: '',
        engineId: null,
        url: '',
        title: '',
        canGoBack: false,
        canGoForward: false,
        loading: false,
        failed: false,
        reason: undefined,
      })
    }

    try {
      await this.windowBridge.showBlankOrUrl(urlToRestore, currentSelection?.selection.bounds)
    } catch (err) {
      if (urlToRestore && seq === this.navSeq) {
        this.updateState({ loading: false, failed: true, reason: 'load' })
      }
      throw err
    }
  }

  /**
   * 搜索窗口顶部栏修改关键词或临时切换引擎（AC-19 / AC-48 / AC-64）。
   */
  async updateSearch(params: { query?: string; engineId?: string }): Promise<void> {
    const nextQuery = (params.query ?? this.state.query).trim()
    const settings = this.settingsService.getSettingsView()

    // 若关键词为空仅切换引擎选择，不发起导航
    if (!nextQuery) {
      if (params.engineId) {
        const engine = settings.search.engines.find((e) => e.id === params.engineId && e.enabled)
        if (!engine) {
          throw new GlossaeError('E_SEARCH_ENGINE_INVALID', '所选搜索引擎已停用或不存在')
        }
        this.updateState({ query: '', engineId: engine.id })
      } else {
        this.updateState({ query: '' })
      }
      return
    }

    // 仅当记忆的 engineId 仍在当前已启用引擎中时才沿用，否则交由 pickEffectiveSearchEngine 自动回退默认启用引擎
    const currentStateEngineValid =
      this.state.engineId !== null &&
      settings.search.engines.some((e) => e.id === this.state.engineId && e.enabled)
    const requestedEngineId =
      params.engineId ?? (currentStateEngineValid ? (this.state.engineId ?? undefined) : undefined)
    const picked = pickEffectiveSearchEngine({
      engines: settings.search.engines,
      activeEngineId: settings.search.activeEngineId,
      ...(requestedEngineId !== undefined ? { requestedEngineId } : {}),
    })

    if (!picked.ok) {
      if (picked.error.code === 'E_SEARCH_ENGINE_NONE') {
        this.openSettingsWindow('search')
      }
      throw new GlossaeError(picked.error.code, picked.error.message, {
        retryable: picked.error.retryable,
        details: picked.error.details,
      })
    }

    if (picked.shouldPersistAsDefault) {
      this.settingsService.updateSettings({
        search: {
          engines: settings.search.engines,
          activeEngineId: picked.engine.id,
        },
      })
    }

    const seq = ++this.navSeq
    this.extractSeq += 1
    const targetUrl = resolveSearchUrl(picked.engine.template, nextQuery)
    this.updateState({
      query: nextQuery,
      engineId: picked.engine.id,
      url: targetUrl,
      title: picked.engine.name,
      loading: true,
      failed: false,
      reason: undefined,
      lastUrl: targetUrl,
    })

    try {
      await this.windowBridge.openAndLoadUrl(targetUrl)
    } catch (err) {
      if (seq === this.navSeq) {
        this.updateState({ loading: false, failed: true, reason: 'load' })
      }
      throw err
    }
  }

  /**
   * 导航控制：后退、前进、刷新、停止（AC-44 / AC-48）。
   */
  navigateSearch(action: 'back' | 'forward' | 'reload' | 'stop'): void {
    this.navSeq += 1
    this.extractSeq += 1
    if (action === 'stop') {
      this.updateState({ loading: false })
    } else if (action === 'reload') {
      this.updateState({ loading: true, failed: false, reason: undefined })
    }
    this.windowBridge.navigate(action)
  }

  /**
   * 在系统默认浏览器中打开当前搜索页 URL，搜索窗口保持打开（AC-22）。
   */
  async openExternal(): Promise<void> {
    const candidate = this.state.url || this.state.lastUrl
    if (!candidate) {
      throw new GlossaeError('E_CONTRACT_INVALID', '当前没有可在浏览器中打开的页面地址')
    }
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      throw new GlossaeError('E_CONTRACT_INVALID', '当前页面地址无效')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new GlossaeError('E_CONTRACT_INVALID', '仅允许在外部浏览器打开 http 或 https 地址')
    }
    await this.openExternalUrl(candidate)
  }

  /**
   * 关闭搜索窗口：记录 lastUrl、隐藏窗口并释放 WebContentsView（AC-48）。
   */
  closeSearch(): void {
    this.navSeq += 1
    this.extractSeq += 1
    const preservedUrl = this.state.url || this.state.lastUrl
    this.updateState({
      loading: false,
      lastUrl: preservedUrl,
    })
    this.windowBridge.hideAndReleaseView()
  }

  /**
   * 清除独立搜索分区数据与当前会话导航历史，保留引擎列表与默认引擎（AC-64）。
   */
  async clearSearchData(): Promise<void> {
    const seq = ++this.navSeq
    this.extractSeq += 1
    await this.windowBridge.clearSessionData()
    if (seq !== this.navSeq) return
    this.state = createInitialSearchState()
    this.windowBridge.broadcastState(this.getState())
    this.logger?.info('search', { message: 'persist:search 会话数据已清除' })
  }

  setPinned(pinned: boolean): boolean {
    return this.windowBridge.setPinned(pinned)
  }

  /**
   * M3“抓取正文”：只读提取当前搜索页 DOM 正文并通过 search:extracted 推送给搜索窗口。
   * 同步预留底部 240px 空间，确保预览抽屉不被原生 WebContentsView 遮挡。
   */
  async extractCurrentPage(action: 'extract' | 'closePreview' = 'extract'): Promise<void> {
    if (action === 'closePreview') {
      this.extractSeq += 1
      this.windowBridge.setExtractPreviewInset?.(0)
      return
    }
    const seq = ++this.extractSeq
    const currentUrl = this.state.url || this.state.lastUrl || ''
    const currentTitle = this.state.title || currentUrl
    if (!currentUrl || !this.windowBridge.extractCurrentHtml || !this.pageFetchPort) {
      const err = createAppError('E_SEARCH_EXTRACT_FAILED', '当前没有可提取正文的搜索页面')
      this.windowBridge.setExtractPreviewInset?.(180)
      this.windowBridge.sendExtracted?.({ title: currentTitle, url: currentUrl, error: err })
      throw new GlossaeError(err.code, err.message)
    }

    try {
      const snap = await this.windowBridge.extractCurrentHtml()
      if (seq !== this.extractSeq) return
      const extracted = this.pageFetchPort.extractFromHtml(
        snap.html,
        snap.url || currentUrl,
        snap.title || currentTitle,
      )
      if (seq !== this.extractSeq) return
      this.windowBridge.setExtractPreviewInset?.(240)
      this.windowBridge.sendExtracted?.({
        title: extracted.title,
        url: extracted.url,
        text: extracted.text,
      })
    } catch (err) {
      if (seq !== this.extractSeq) return
      const appErr =
        err instanceof GlossaeError
          ? err.appError
          : createAppError('E_SEARCH_EXTRACT_FAILED', '未能从当前页面提取到有效正文')
      this.windowBridge.setExtractPreviewInset?.(180)
      this.windowBridge.sendExtracted?.({
        title: currentTitle,
        url: currentUrl,
        error: appErr,
      })
      throw new GlossaeError(appErr.code, appErr.message, { retryable: appErr.retryable })
    }
  }

  /**
   * M3“解释当前页面”：立即打开结果面板并异步抓取当前页正文进入文档解释管线（6.6 / AC-36）。
   */
  explainCurrentPage(): void {
    const currentUrl = this.state.url || this.state.lastUrl || ''
    const currentTitle = this.state.title || currentUrl
    if (!currentUrl) {
      throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '当前没有可解释的搜索页面')
    }
    if (!this.onExplainPage) {
      throw new GlossaeError('E_REQUEST_STATE', '页面解释管线尚未初始化')
    }
    const extractHtml = this.windowBridge.extractCurrentHtml
    const pageFetchPort = this.pageFetchPort

    this.onExplainPage({
      url: currentUrl,
      title: currentTitle,
      extractText: async () => {
        if (!extractHtml || !pageFetchPort) {
          throw new GlossaeError('E_SEARCH_EXTRACT_FAILED', '页面正文提取器不可用')
        }
        const snap = await extractHtml()
        const extracted = pageFetchPort.extractFromHtml(
          snap.html,
          snap.url || currentUrl,
          snap.title || currentTitle,
        )
        return {
          title: extracted.title,
          url: extracted.url,
          text: extracted.text,
        }
      },
    })
  }

  /**
   * 供主进程 WebContentsView 生命周期事件回写状态并广播给搜索外壳窗口。
   */
  syncFromView(patch: Partial<SearchState>): void {
    this.updateState(patch)
  }

  private updateState(patch: Partial<SearchState>): void {
    const next: SearchState = {
      ...this.state,
      ...patch,
    }
    if (patch.reason === undefined && 'reason' in patch) {
      delete next.reason
    }
    this.state = next
    this.windowBridge.broadcastState(this.getState())
  }
}
