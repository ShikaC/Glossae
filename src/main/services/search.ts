import { GlossaeError } from '@contracts/errors'
import type { Rect, SearchState, SettingsSection } from '@contracts/types'
import { pickEffectiveSearchEngine, resolveSearchUrl } from '@core/search/index'
import type { StructuredLogger } from './logger'
import type { SelectionContextService } from './selection'
import type { SettingsService } from './settings'

/**
 * 主进程搜索会话与引擎调度单一权威（M1b）：
 * - 统一处理 search:open / search:show / search:update / search:navigate / search:openExternal / search:close / search:clearData
 * - 严格遵守引擎选择、首次默认持久化、停用回退与全部停用跳转设置页规则（AC-18/19/20/48/64/66）
 * - 维护当前会话 SearchState 与 lastUrl，不直接依赖 Electron 以便纯 Node 集成测试
 */

export interface SearchWindowBridge {
  openAndLoadUrl: (url: string, anchorBounds?: Rect) => Promise<void>
  showBlankOrUrl: (url: string | null, anchorBounds?: Rect) => Promise<void>
  navigate: (action: 'back' | 'forward' | 'reload' | 'stop') => void
  hideAndReleaseView: () => void
  clearSessionData: () => Promise<void>
  broadcastState: (state: SearchState) => void
  setPinned: (pinned: boolean) => boolean
}

export interface SearchServiceOptions {
  settingsService: Pick<SettingsService, 'getSettingsView' | 'updateSettings'>
  selectionService: Pick<SelectionContextService, 'getCurrent' | 'dismiss'>
  windowBridge: SearchWindowBridge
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
  private readonly openSettingsWindow: (section: SettingsSection) => void
  private readonly openExternalUrl: (url: string) => Promise<void>
  private readonly logger?: StructuredLogger
  private state: SearchState = createInitialSearchState()

  constructor(options: SearchServiceOptions) {
    this.settingsService = options.settingsService
    this.selectionService = options.selectionService
    this.windowBridge = options.windowBridge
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
          ...settings.search,
          activeEngineId: picked.engine.id,
        },
      })
    }

    const targetUrl = resolveSearchUrl(picked.engine.template, query)
    const currentSelection = this.selectionService.getCurrent()
    const anchorBounds =
      params.selectionId && currentSelection?.selection.id === params.selectionId
        ? currentSelection.selection.bounds
        : currentSelection?.selection.bounds

    if (params.selectionId) {
      this.selectionService.dismiss(params.selectionId)
    }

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

    await this.windowBridge.openAndLoadUrl(targetUrl, anchorBounds)
    this.logger?.info('search', {
      message: `search:open engine=${picked.engine.id} persisted=${String(picked.shouldPersistAsDefault)}`,
    })
    return { engineId: picked.engine.id }
  }

  /**
   * 恢复或显示搜索窗口（AC-48）：加载会话内 lastUrl，无历史时显示空白起始页，不改变默认引擎。
   */
  async showSearch(): Promise<void> {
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

    await this.windowBridge.showBlankOrUrl(urlToRestore, currentSelection?.selection.bounds)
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

    const requestedEngineId = params.engineId ?? this.state.engineId ?? undefined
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
          ...settings.search,
          activeEngineId: picked.engine.id,
        },
      })
    }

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

    await this.windowBridge.openAndLoadUrl(targetUrl)
  }

  /**
   * 导航控制：后退、前进、刷新、停止（AC-44 / AC-48）。
   */
  navigateSearch(action: 'back' | 'forward' | 'reload' | 'stop'): void {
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
    await this.windowBridge.clearSessionData()
    this.state = createInitialSearchState()
    this.windowBridge.broadcastState(this.getState())
    this.logger?.info('search', { message: 'persist:search 会话数据已清除' })
  }

  setPinned(pinned: boolean): boolean {
    return this.windowBridge.setPinned(pinned)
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
