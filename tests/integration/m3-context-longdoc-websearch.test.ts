import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AiDeltaPayload,
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  ResultOpenPayload,
  WebSourceRef,
} from '@contracts/types'
import { GlossaeError } from '@core/errors'
import type {
  PageFetchPort,
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  SecretPort,
  WebPageExtractResult,
  WebSearchOptions,
  WebSearchPort,
  WindowPort,
} from '@core/ports/index'
import { RequestPipelineService } from '@main/services/requests'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'

class FakeSecretPort implements SecretPort {
  isAvailable = () => true
  encrypt = (p: string) => `b64:${Buffer.from(p, 'utf8').toString('base64')}`
  decrypt = (c: string) => Buffer.from(c.slice(4), 'base64').toString('utf8')
}

class FakeWindowPort implements WindowPort {
  async getActiveWindow() {
    return null
  }
  async activateWindow() {
    return true
  }
}

class ScriptedProvider implements ProviderPort {
  requests: ProviderRequest[] = []
  private readonly handler: (
    req: ProviderRequest,
    callIndex: number,
    signal: AbortSignal,
  ) => AsyncIterable<ProviderDelta>
  private callIndex = 0

  constructor(
    handler: (
      req: ProviderRequest,
      callIndex: number,
      signal: AbortSignal,
    ) => AsyncIterable<ProviderDelta>,
  ) {
    this.handler = handler
  }

  async *stream(req: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderDelta> {
    this.requests.push(req)
    const idx = this.callIndex++
    yield* this.handler(req, idx, signal)
  }

  async listModels() {
    return ['mock-model']
  }

  async test() {
    return { ok: true, latencyMs: 5, models: ['mock-model'] }
  }
}

function jsonAnswer(partial: Record<string, unknown>): string {
  return JSON.stringify({
    kind: 'term',
    title: '测试标题',
    coreMeaning: '测试核心含义',
    keyPoints: ['要点一'],
    evidenceSpan: '测试证据',
    confidence: 'high',
    alternatives: [],
    ...partial,
  })
}

const tempDirs: string[] = []

function createM3Harness(options: {
  provider: ProviderPort
  pageFetchPort?: PageFetchPort
  webSearchPort?: WebSearchPort
  captureSurroundingL2?: (selection: {
    text: string
  }) => Promise<{ surrounding: string | null; skippedForPermission?: boolean }>
  l2WaitTimeoutMs?: number
  contextWindow?: number
  maxOutputTokens?: number
}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-m3-int-'))
  tempDirs.push(userDataDir)

  const settingsService = new SettingsService({
    userDataDir,
    secretPort: new FakeSecretPort(),
  })

  settingsService.updateSettings({
    profiles: [
      {
        id: 'p1',
        name: 'M3 Mock Model',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        model: 'mock-model',
        contextWindow: options.contextWindow ?? 8192,
        maxOutputTokens: options.maxOutputTokens ?? 1024,
        vision: false,
        temperature: 0.3,
        jsonMode: false,
      },
    ],
    activeProfileId: 'p1',
    apiKeyWrites: [{ profileId: 'p1', apiKey: 'sk-m3-test-9999' }],
  })

  const events = {
    opens: [] as ResultOpenPayload[],
    started: [] as AiStartedPayload[],
    deltas: [] as AiDeltaPayload[],
    done: [] as AiDonePayload[],
    errors: [] as AiErrorPayload[],
  }

  const selectionService = new SelectionContextService({
    settingsService,
    captureSurroundingL2: options.captureSurroundingL2
      ? (sel) => options.captureSurroundingL2!(sel)
      : undefined,
    onSelectionShow: () => undefined,
    onContextChanged: () => undefined,
    onToolbarHide: () => undefined,
  })

  const requestPipeline = new RequestPipelineService({
    settingsService,
    selectionService,
    providerPort: options.provider,
    windowPort: new FakeWindowPort(),
    pageFetchPort: options.pageFetchPort,
    webSearchPort: options.webSearchPort,
    getWebSearchApiKey: () => settingsService.getDecryptedWebSearchApiKey(),
    l2WaitTimeoutMs: options.l2WaitTimeoutMs ?? 1500,
    callbacks: {
      openResultPanel: (payload) => events.opens.push(payload),
      closeResultPanel: () => undefined,
      hideToolbar: () => undefined,
      sendAiStarted: (p) => events.started.push(p),
      sendAiDelta: (p) => events.deltas.push(p),
      sendAiDone: (p) => events.done.push(p),
      sendAiError: (p) => events.errors.push(p),
      writeClipboardText: () => undefined,
      openExternalUrl: async () => undefined,
    },
  })

  return { userDataDir, settingsService, selectionService, requestPipeline, events }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('waitUntil timed out')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('M3 集成测试：语境采集 L2 超时、链接/页面抓取、长文分片与混合联网搜索', () => {
  it('AC-56：L2 上下文采集超过 1.5s 时自动降级 contextTimeout 且不回写冻结快照', async () => {
    const lateHolder: { resolve?: (value: { surrounding: string | null }) => void } = {}
    const provider = new ScriptedProvider(async function* () {
      yield {
        type: 'text',
        text: jsonAnswer({
          title: 'Raft',
          coreMeaning: '分布式一致性算法',
          evidenceSpan: 'Raft',
        }),
      }
      yield { type: 'done', usage: { inputTokens: 100, outputTokens: 50 } }
    })

    const { settingsService, selectionService, requestPipeline, events } = createM3Harness({
      provider,
      l2WaitTimeoutMs: 60,
      captureSurroundingL2: () =>
        new Promise((resolve) => {
          lateHolder.resolve = resolve
        }),
    })

    settingsService.updateSettings({
      context: {
        ...settingsService.getSettingsView().context,
        enableSurrounding: true,
      },
    })

    selectionService.handleSelectionDetected({
      id: 'sel-l2-timeout',
      text: 'Raft',
      sourceApp: 'Safari',
      windowTitle: 'Distributed Systems',
      surface: 'external',
      bounds: { x: 100, y: 100, width: 60, height: 20 },
      capturedAt: new Date().toISOString(),
    })

    const reqId = requestPipeline.runToolbarAction({
      selectionId: 'sel-l2-timeout',
      actionId: 'explain',
    })
    expect(events.opens[0]?.view.preparation).toBe('fetching')
    expect(events.opens[0]?.view.preparationReason).toBe('contextL2')

    requestPipeline.handleResultReady(reqId)
    await waitUntil(() => events.done.length === 1)

    // 迟到的 L2 结果此时返回，不应污染已冻结的快照或结果
    lateHolder.resolve?.({ surrounding: '迟到的周边文本' })
    await new Promise((r) => setTimeout(r, 20))

    expect(events.done[0]?.answer.degradedReasons).toContain('contextTimeout')
    expect(provider.requests[0]?.messages[0]?.content).not.toContain('迟到的周边文本')
  })

  it('链接选区触发 summarize 时自动安全抓取目标页面正文并标记 origin=link', async () => {
    const fetchedUrls: string[] = []
    const pageFetchPort: PageFetchPort = {
      async fetchUrl(url): Promise<WebPageExtractResult> {
        fetchedUrls.push(url)
        return {
          url,
          title: 'Pebrel Docs',
          siteName: 'Pebrel',
          text: '# Pebrel Overview\nPebrel indexes Rust repositories with clean search.',
        }
      },
      extractFromHtml() {
        throw new Error('unused')
      },
    }

    const provider = new ScriptedProvider(async function* () {
      yield {
        type: 'text',
        text: jsonAnswer({
          kind: 'document',
          title: 'Pebrel Docs',
          coreMeaning: 'Pebrel 是一个提供清晰检索的 Rust 仓库索引文档。',
          evidenceSpan: 'Pebrel indexes Rust repositories',
        }),
      }
      yield { type: 'done', usage: { inputTokens: 120, outputTokens: 60 } }
    })

    const { selectionService, requestPipeline, events } = createM3Harness({
      provider,
      pageFetchPort,
    })

    selectionService.handleSelectionDetected({
      id: 'sel-link-1',
      text: 'https://pebrel.com/docs',
      sourceApp: 'Slack',
      windowTitle: 'Engineering',
      surface: 'external',
      bounds: { x: 100, y: 100, width: 140, height: 20 },
      capturedAt: new Date().toISOString(),
    })

    const reqId = requestPipeline.runToolbarAction({
      selectionId: 'sel-link-1',
      actionId: 'summarize',
    })
    expect(events.opens[0]?.view.origin).toBe('link')
    expect(events.opens[0]?.view.preparation).toBe('fetching')
    expect(events.opens[0]?.view.preparationReason).toBe('linkFetch')

    requestPipeline.handleResultReady(reqId)
    await waitUntil(() => events.done.length === 1)

    expect(fetchedUrls).toEqual(['https://pebrel.com/docs'])
    expect(provider.requests[0]?.messages[0]?.content).toContain('Pebrel indexes Rust repositories')
    expect(events.done[0]?.answer.title).toBe('Pebrel Docs')
  })

  it('搜索页解释在正文抓取失败时自动降级 pageFetchFailed 且不触发额外证据二次重试', async () => {
    const provider = new ScriptedProvider(async function* () {
      yield {
        type: 'text',
        text: jsonAnswer({
          kind: 'document',
          title: 'Example Page',
          coreMeaning: '基于标题与链接的降级解释',
          evidenceSpan: '不可能在正文中命中的片段',
        }),
      }
      yield { type: 'done', usage: { inputTokens: 80, outputTokens: 40 } }
    })

    const { requestPipeline, events } = createM3Harness({ provider })
    const reqId = requestPipeline.runPageExplain({
      url: 'https://example.com/blocked',
      title: 'Example Page',
      extractText: async () => {
        throw new Error('DOM blocked')
      },
    })

    expect(events.opens[0]?.view.origin).toBe('page')
    expect(events.opens[0]?.view.preparation).toBe('fetching')
    requestPipeline.handleResultReady(reqId)
    await waitUntil(() => events.done.length === 1)

    // 仅调用一次模型，跳过证据二次重试
    expect(provider.requests).toHaveLength(1)
    expect(events.done[0]?.answer.degradedReasons).toContain('pageFetchFailed')
  })

  it('长文超预算时走 3 路并发 map-reduce 分段总结并持续推送 progress 增量', async () => {
    let mapCalls = 0
    let reduceCalls = 0

    const provider = new ScriptedProvider(async function* (req) {
      if (req.stream === false) {
        mapCalls += 1
        await new Promise((r) => setTimeout(r, 15))
        yield { type: 'text', text: `- 分段要点 #${mapCalls}` }
        yield { type: 'done', usage: { inputTokens: 150, outputTokens: 30 } }
        return
      }
      reduceCalls += 1
      yield {
        type: 'text',
        text: jsonAnswer({
          kind: 'document',
          title: '长文综合摘要',
          coreMeaning: '综合各分节要点后的完整总结。',
          keyPoints: ['第一节核心', '第二节核心', '第三节核心'],
          evidenceSpan: '第一章 系统设计',
        }),
      }
      yield { type: 'done', usage: { inputTokens: 300, outputTokens: 90 } }
    })

    // 将 contextWindow 设为较小值（2048），确保长文档触发分段策略
    const { selectionService, requestPipeline, events } = createM3Harness({
      provider,
      contextWindow: 2048,
      maxOutputTokens: 512,
    })

    const longDocument = [
      '# 第一章 系统设计',
      'Glossae 在本地完成文本采集、上下文预算分配与多模型协议适配。'.repeat(28),
      '## 第二章 安全隔离',
      '搜索窗口采用独立持久化分区，抓取模块严格拦截内网与回环地址。'.repeat(28),
      '## 第三章 长文总结与联网查证',
      '长文档自动拆分为重叠分片并发提取，最终汇总成结构化摘要。'.repeat(28),
    ].join('\n\n')

    selectionService.handleSelectionDetected({
      id: 'sel-longdoc-1',
      text: longDocument,
      sourceApp: 'Preview',
      windowTitle: 'Architecture Spec',
      surface: 'external',
      bounds: { x: 100, y: 100, width: 200, height: 30 },
      capturedAt: new Date().toISOString(),
    })

    const reqId = requestPipeline.runToolbarAction({
      selectionId: 'sel-longdoc-1',
      actionId: 'summarize',
    })
    requestPipeline.handleResultReady(reqId)
    await waitUntil(() => events.done.length === 1)

    expect(events.started[0]?.segmentCount).toBeGreaterThanOrEqual(2)
    const progressEvents = events.deltas.filter((d) => d.type === 'progress')
    expect(progressEvents.length).toBeGreaterThanOrEqual(2)
    const lastProgress = progressEvents[progressEvents.length - 1]
    if (lastProgress?.type === 'progress') {
      expect(lastProgress.completed).toBe(lastProgress.total)
    }
    expect(mapCalls).toBeGreaterThanOrEqual(2)
    expect(reduceCalls).toBe(1)
    expect(events.done[0]?.answer.title).toBe('长文综合摘要')
  })

  it('混合联网搜索：builtin 检索 + 官网直抓、native 400 自动回退 builtin、一键联网查证与密钥加密隔离', async () => {
    const searchCalls: Array<{ query: string; opts: WebSearchOptions }> = []
    const webSearchPort: WebSearchPort = {
      async search(query, opts): Promise<WebSourceRef[]> {
        searchCalls.push({ query, opts })
        return [
          {
            title: 'Trendshift Rust #5 — Pebrel',
            url: 'https://trendshift.io/repositories/pebrel',
            snippet: 'Pebrel ranked #5 Rust Repository of the Day.',
            siteName: 'trendshift.io',
          },
        ]
      },
    }
    const pageFetchPort: PageFetchPort = {
      async fetchUrl(url): Promise<WebPageExtractResult> {
        return {
          url,
          title: 'Pebrel Official Site',
          siteName: 'pebrel.com',
          text: 'Pebrel is a Rust corpus hub and developer knowledge index.',
        }
      },
      extractFromHtml() {
        throw new Error('unused')
      },
    }

    const provider = new ScriptedProvider(async function* (req) {
      // 模拟 provider 原生联网不支持返回 400，触发自动回退 builtin
      if (req.enableNativeWebSearch) {
        throw new GlossaeError('E_PROVIDER_BAD_REQUEST', 'web_search_options unsupported', {
          details: { status: 400 },
        })
      }
      yield {
        type: 'text',
        text: jsonAnswer({
          title: 'Pebrel 网站介绍',
          coreMeaning: 'Pebrel（pebrel.com）是一个面向 Rust 生态的开源语料与项目索引站。',
          evidenceSpan: 'pebrel.com',
        }),
      }
      yield { type: 'done', usage: { inputTokens: 160, outputTokens: 70 } }
    })

    const { userDataDir, settingsService, selectionService, requestPipeline, events } =
      createM3Harness({
        provider,
        pageFetchPort,
        webSearchPort,
      })

    // 1. 验证联网搜索 API Key 加密落盘与 RuntimeConfigView 密钥隔离
    const updatedView = settingsService.updateSettings({
      search: {
        engines: settingsService.getSettingsView().search.engines,
        activeEngineId: settingsService.getSettingsView().search.activeEngineId,
        webSearch: {
          mode: 'native',
          trigger: 'auto',
          provider: 'tavily',
          maxResults: 5,
          searxngBaseUrl: '',
          fallbackToBuiltin: true,
        },
      },
      webSearchApiKeyWrite: { apiKey: 'tvly-secret-token-7788' },
    })
    expect(updatedView.search.webSearch.apiKeyLastFour).toBe('7788')
    const rawDisk = fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8')
    expect(rawDisk).not.toContain('tvly-secret-token-7788')
    expect(rawDisk).toContain('b64:')

    const runtimeView = settingsService.getRuntimeConfigView()
    expect(runtimeView.search.webSearch).toEqual({
      enabled: true,
      mode: 'native',
      trigger: 'auto',
      provider: 'tavily',
    })
    expect('apiKeyLastFour' in runtimeView.search.webSearch).toBe(false)

    // 2. 触发含裸域名 pebrel.com 的选区：先尝试 native → 400 自动回退 builtin（带解密 API Key + 官网直抓）
    selectionService.handleSelectionDetected({
      id: 'sel-web-1',
      text: 'WTRENDSHIFT RuSt Website pebrel.com',
      sourceApp: 'Chrome',
      windowTitle: 'Screenshot',
      surface: 'external',
      bounds: { x: 80, y: 80, width: 120, height: 22 },
      capturedAt: new Date().toISOString(),
    })

    const reqId = requestPipeline.runToolbarAction({
      selectionId: 'sel-web-1',
      actionId: 'explain',
    })
    requestPipeline.handleResultReady(reqId)
    await waitUntil(() => events.done.length === 1)

    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[0]?.enableNativeWebSearch).toBe(true)
    expect(provider.requests[1]?.enableNativeWebSearch).toBeFalsy()
    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0]?.opts.apiKey).toBe('tvly-secret-token-7788')

    const sources = events.done[0]?.answer.webSources ?? []
    expect(sources.length).toBe(2)
    expect(sources[0]?.url).toBe('https://pebrel.com')
    expect(sources[1]?.url).toBe('https://trendshift.io/repositories/pebrel')

    // 3. 关闭自动联网后，验证一键“联网查证”（retryRequest({ enableWebSearch: true })）仍可生效
    settingsService.updateSettings({
      search: {
        engines: settingsService.getSettingsView().search.engines,
        activeEngineId: settingsService.getSettingsView().search.activeEngineId,
        webSearch: {
          mode: 'off',
          trigger: 'manual',
          provider: 'duckduckgo',
          maxResults: 5,
          searxngBaseUrl: '',
          fallbackToBuiltin: true,
        },
      },
      webSearchApiKeyWrite: { apiKey: '' },
    })
    expect(settingsService.getSettingsView().search.webSearch.apiKeyLastFour).toBeNull()

    requestPipeline.retryRequest({ requestId: reqId, enableWebSearch: true })
    await waitUntil(() => events.done.length === 2)
    expect(searchCalls).toHaveLength(2)
    expect(events.done[1]?.answer.webSources?.length).toBe(2)
  })

  it('联网检索异常时自动标记 webSearchFailed 但不阻塞主回答生成', async () => {
    const failingSearchPort: WebSearchPort = {
      async search() {
        throw new Error('network down')
      },
    }
    const provider = new ScriptedProvider(async function* () {
      yield {
        type: 'text',
        text: jsonAnswer({
          title: '降级回答',
          coreMeaning: '未获取到联网结果，基于已有知识回答。',
          evidenceSpan: 'Quantum',
        }),
      }
      yield { type: 'done', usage: { inputTokens: 60, outputTokens: 30 } }
    })

    const { selectionService, requestPipeline, events } = createM3Harness({
      provider,
      webSearchPort: failingSearchPort,
    })

    selectionService.handleSelectionDetected({
      id: 'sel-web-fail',
      text: 'Quantum',
      sourceApp: 'Notes',
      windowTitle: 'Physics',
      surface: 'external',
      bounds: { x: 50, y: 50, width: 60, height: 20 },
      capturedAt: new Date().toISOString(),
    })

    const reqId = requestPipeline.runToolbarAction({
      selectionId: 'sel-web-fail',
      actionId: 'explain',
      enableWebSearch: true,
    })
    requestPipeline.handleResultReady(reqId)
    await waitUntil(() => events.done.length === 1)

    expect(events.done[0]?.answer.degradedReasons).toContain('webSearchFailed')
    expect(events.done[0]?.answer.coreMeaning).toContain('基于已有知识回答')
  })
})
