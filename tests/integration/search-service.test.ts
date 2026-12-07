import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SearchState, SettingsSection } from '@contracts/types'
import type { SecretPort } from '@core/ports/index'
import { SafePageFetchAdapter } from '../../src/main/platform/page-fetch'
import { SearchService, type SearchWindowBridge } from '../../src/main/services/search'
import { SelectionContextService } from '../../src/main/services/selection'
import { SettingsService } from '../../src/main/services/settings'

const fakeCipher: SecretPort = {
  isAvailable: () => true,
  encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString('utf8'),
}

describe('SearchService 集成测试（M1b）', () => {
  let tmpDir: string
  let settingsService: SettingsService
  let selectionService: SelectionContextService
  let openedUrls: string[]
  let restoredUrls: Array<string | null>
  let navigatedActions: string[]
  let externalUrls: string[]
  let settingsSections: SettingsSection[]
  let states: SearchState[]
  let hideReleaseCount: number
  let clearDataCount: number
  let searchService: SearchService

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-m1b-search-'))
    settingsService = new SettingsService({
      userDataDir: tmpDir,
      secretPort: fakeCipher,
    })
    selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    openedUrls = []
    restoredUrls = []
    navigatedActions = []
    externalUrls = []
    settingsSections = []
    states = []
    hideReleaseCount = 0
    clearDataCount = 0

    const bridge: SearchWindowBridge = {
      openAndLoadUrl: vi.fn(async (url) => {
        openedUrls.push(url)
      }),
      showBlankOrUrl: vi.fn(async (url) => {
        restoredUrls.push(url)
      }),
      navigate: vi.fn((action) => {
        navigatedActions.push(action)
      }),
      hideAndReleaseView: vi.fn(() => {
        hideReleaseCount += 1
      }),
      clearSessionData: vi.fn(async () => {
        clearDataCount += 1
      }),
      broadcastState: vi.fn((state) => {
        states.push(state)
      }),
      setPinned: vi.fn((pinned) => pinned),
    }

    searchService = new SearchService({
      settingsService,
      selectionService,
      windowBridge: bridge,
      openSettingsWindow: (section) => {
        settingsSections.push(section)
      },
      openExternalUrl: async (url) => {
        externalUrls.push(url)
      },
    })
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('未配置任何模型时也能首次选引擎搜索并持久化默认引擎（AC-18 / AC-66）', async () => {
    expect(settingsService.getSettingsView().profiles).toHaveLength(0)
    expect(settingsService.getSettingsView().search.activeEngineId).toBeNull()

    const result = await searchService.openSearch({
      query: 'Electron WebContentsView',
      engineId: 'bing',
    })

    expect(result.engineId).toBe('bing')
    expect(settingsService.getSettingsView().search.activeEngineId).toBe('bing')
    expect(openedUrls).toEqual(['https://www.bing.com/search?q=Electron%20WebContentsView'])
    expect(searchService.getState().lastUrl).toBe(
      'https://www.bing.com/search?q=Electron%20WebContentsView',
    )
  })

  it('已存在默认引擎时，临时切换引擎不修改默认引擎（AC-19）', async () => {
    await searchService.openSearch({ query: 'first', engineId: 'google' })
    expect(settingsService.getSettingsView().search.activeEngineId).toBe('google')

    await searchService.openSearch({ query: 'second', engineId: 'duckduckgo' })
    expect(settingsService.getSettingsView().search.activeEngineId).toBe('google')
    expect(openedUrls[1]).toBe('https://duckduckgo.com/?q=second')
  })

  it('默认引擎被停用时自动回退至首个已启用引擎且不覆盖 activeEngineId（AC-64）', async () => {
    await searchService.openSearch({ query: 'seed', engineId: 'google' })
    const current = settingsService.getSettingsView().search
    settingsService.updateSettings({
      search: {
        ...current,
        engines: current.engines.map((e) => (e.id === 'google' ? { ...e, enabled: false } : e)),
      },
    })

    const result = await searchService.openSearch({ query: 'fallback test' })
    expect(result.engineId).toBe('bing')
    expect(settingsService.getSettingsView().search.activeEngineId).toBe('google')
  })

  it('所有引擎被停用时打开设置搜索页并抛出 E_SEARCH_ENGINE_NONE（AC-20）', async () => {
    const current = settingsService.getSettingsView().search
    settingsService.updateSettings({
      search: {
        ...current,
        engines: current.engines.map((e) => ({ ...e, enabled: false })),
      },
    })

    await expect(searchService.openSearch({ query: 'no engine' })).rejects.toMatchObject({
      appError: { code: 'E_SEARCH_ENGINE_NONE' },
    })
    expect(settingsSections).toEqual(['search'])
  })

  it('关闭搜索窗口释放视图并保留 lastUrl，showSearch 恢复该页；无历史时显示空白页（AC-48）', async () => {
    await searchService.showSearch()
    expect(restoredUrls).toEqual([null])

    await searchService.openSearch({ query: 'restore me', engineId: 'bing' })
    searchService.syncFromView({
      url: 'https://www.bing.com/search?q=restore+me&page=2',
      lastUrl: 'https://www.bing.com/search?q=restore+me&page=2',
      loading: false,
    })

    searchService.closeSearch()
    expect(hideReleaseCount).toBe(1)

    await searchService.showSearch()
    expect(restoredUrls[1]).toBe('https://www.bing.com/search?q=restore+me&page=2')
    expect(settingsService.getSettingsView().search.activeEngineId).toBe('bing')
  })

  it('clearSearchData 清空会话分区与历史但保留引擎配置与默认引擎（AC-64）', async () => {
    await searchService.openSearch({ query: 'cookie test', engineId: 'google' })
    await searchService.clearSearchData()

    expect(clearDataCount).toBe(1)
    expect(searchService.getState().lastUrl).toBeNull()
    expect(searchService.getState().url).toBe('')
    expect(settingsService.getSettingsView().search.activeEngineId).toBe('google')
    expect(settingsService.getSettingsView().search.engines.length).toBeGreaterThanOrEqual(4)
  })

  it('openExternal 仅放行 http/https 链接且不关闭搜索窗口（AC-22）', async () => {
    await expect(searchService.openExternal()).rejects.toMatchObject({
      appError: { code: 'E_CONTRACT_INVALID' },
    })

    await searchService.openSearch({ query: 'open external', engineId: 'google' })
    await searchService.openExternal()
    expect(externalUrls).toEqual(['https://www.google.com/search?q=open%20external'])
    expect(hideReleaseCount).toBe(0)
  })

  it('updateSearch 修改关键词并触发新导航，navigateSearch 更新状态（AC-44）', async () => {
    await searchService.openSearch({ query: 'initial', engineId: 'bing' })
    await searchService.updateSearch({ query: 'refined query' })
    expect(openedUrls[1]).toBe('https://www.bing.com/search?q=refined%20query')

    searchService.navigateSearch('stop')
    expect(searchService.getState().loading).toBe(false)
    searchService.navigateSearch('reload')
    expect(searchService.getState().loading).toBe(true)
    expect(navigatedActions).toEqual(['stop', 'reload'])
    expect(states.length).toBeGreaterThan(0)
  })

  it('并发导航旧请求失败不覆盖新搜索成功态，closePreview 阻断迟到页面提取回写', async () => {
    let rejectFirstLoad!: (err: Error) => void
    let loadCalls = 0
    let resolveExtract!: (val: { html: string; url: string; title: string }) => void
    const extractedEvents: unknown[] = []

    const raceSearch = new SearchService({
      settingsService,
      selectionService,
      pageFetchPort: new SafePageFetchAdapter(),
      windowBridge: {
        openAndLoadUrl: async () => {
          loadCalls += 1
          if (loadCalls === 1) {
            return new Promise<void>((_res, rej) => {
              rejectFirstLoad = rej
            })
          }
        },
        showBlankOrUrl: async () => undefined,
        navigate: () => undefined,
        hideAndReleaseView: () => undefined,
        clearSessionData: async () => undefined,
        setPinned: (p) => p,
        broadcastState: () => undefined,
        extractCurrentHtml: () =>
          new Promise((res) => {
            resolveExtract = res
          }),
        sendExtracted: (p) => extractedEvents.push(p),
      },
      openSettingsWindow: () => undefined,
      openExternalUrl: async () => undefined,
    })

    const p1 = raceSearch.openSearch({ query: 'first', engineId: 'bing' }).catch(() => undefined)
    await raceSearch.openSearch({ query: 'second', engineId: 'bing' })
    rejectFirstLoad(new Error('ERR_ABORTED'))
    await p1
    expect(raceSearch.getState().failed).toBe(false)
    expect(raceSearch.getState().query).toBe('second')

    const extractTask = raceSearch.extractCurrentPage('extract')
    await raceSearch.extractCurrentPage('closePreview')
    resolveExtract({
      html: '<html><body><p>Late extracted content should be ignored.</p></body></html>',
      url: raceSearch.getState().url,
      title: 'Late',
    })
    await extractTask
    expect(extractedEvents).toHaveLength(0)
  })
})
