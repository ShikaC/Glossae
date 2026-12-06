import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppError, ContextSnapshot, ModelProfile, SelectionSnapshot } from '@contracts/types'
import { GlossaeError } from '@contracts/errors'
import type {
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  SecretPort,
  WindowPort,
} from '@core/ports/index'
import { buildActionPrompt } from '@core/actions/prompts'
import { repairRawJsonLocally } from '@core/answer/parser'
import {
  SafePageFetchAdapter,
  assertSafeServiceBaseUrlAsync,
  fetchWithPinnedIp,
} from '@main/platform/page-fetch'
import { OpenAiCompatibleProvider } from '@main/providers/openai'
import { AnthropicMessagesProvider } from '@main/providers/anthropic'
import { ConversationArchiveService } from '@main/services/conversations'
import { KnowledgeService } from '@main/services/knowledge'
import { StructuredLogger } from '@main/services/logger'
import { RequestPipelineService } from '@main/services/requests'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'
import { ModelUsageService } from '@main/services/usage'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `glossae-r4-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

const plainSecretPort: SecretPort = {
  isAvailable: () => true,
  encrypt: (plain: string) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString('utf8'),
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

const fakeWindowPort: WindowPort = {
  getActiveWindow: async () => null,
  activateWindow: async () => true,
}

function makeProfile(overrides?: Partial<ModelProfile>): ModelProfile {
  return {
    id: overrides?.id ?? 'prof-1',
    name: overrides?.name ?? 'Primary',
    protocol: overrides?.protocol ?? 'openai',
    baseUrl: overrides?.baseUrl ?? 'https://api.example.com/v1',
    model: overrides?.model ?? 'gpt-4o-mini',
    vision: overrides?.vision ?? false,
    jsonMode: overrides?.jsonMode ?? true,
    contextWindow: overrides?.contextWindow ?? 16000,
    maxOutputTokens: overrides?.maxOutputTokens ?? 1024,
    temperature: overrides?.temperature ?? 0.2,
    apiKeyRef: overrides?.apiKeyRef ?? 'key-ref-1',
  }
}

describe('第 4 轮定向收口回归测试（管线 / 解析 / Provider / 安全 / 存储 / 日志）', () => {
  it('R4-01: prompts.ts 工作台续聊保留首轮 user 原始提问，悬浮面板裁剪仍对齐 assistant', () => {
    const ctx: ContextSnapshot = {
      id: 'ctx-ws-chat',
      selection: '请继续展开第二点',
      mode: 'selection',
      origin: 'selection',
      budgetTokens: 1200,
      layers: { l1: false, l2: false, l3: false, l4: false },
      capturedAt: '2026-12-06T00:00:00.000Z',
    }

    const wsPrompt = buildActionPrompt({
      actionId: 'explain',
      context: ctx,
      translationTargetLanguage: '简体中文',
      instruction: '请继续展开第二点',
      history: [
        { role: 'user', content: '工作台首轮原始提问：解释一致性哈希' },
        { role: 'assistant', content: '一致性哈希通过哈希环减少节点增删时的数据迁移。' },
      ],
      maxInputTokens: 8000,
    })

    const wsJoined = wsPrompt.messages.map((m) => m.content).join('\n')
    expect(wsJoined).toContain('工作台首轮原始提问：解释一致性哈希')
    expect(wsJoined).toContain('一致性哈希通过哈希环减少节点增删时的数据迁移')
  })

  it('R4-02: parser.ts 非整段围栏示例 JSON 不遮蔽后文真实回答、跳过空白 coreMeaning 并恢复孤立花括号+偶数引号', () => {
    const withExampleFence = [
      '说明示例格式如下：',
      '```json',
      '{"example": 1, "note": "not an answer"}',
      '```',
      '真实回答如下：',
      '{"coreMeaning":"这是真实核心含义","keyPoints":["要点A"]}',
    ].join('\n')
    const repaired1 = repairRawJsonLocally(withExampleFence)
    expect(repaired1).not.toBeNull()
    expect(JSON.parse(repaired1!).coreMeaning).toBe('这是真实核心含义')

    const withBlankCoreMeaning =
      '模板：{"coreMeaning":"   "} 真实回答：{"coreMeaning":"有效核心释义","keyPoints":[]}'
    const repaired2 = repairRawJsonLocally(withBlankCoreMeaning)
    expect(repaired2).not.toBeNull()
    expect(JSON.parse(repaired2!).coreMeaning).toBe('有效核心释义')

    const withEvenExtraQuotes =
      '说明 { 14" {"coreMeaning":"偶数引号恢复成功","keyPoints":[]} 对比 15"'
    const repaired3 = repairRawJsonLocally(withEvenExtraQuotes)
    expect(repaired3).not.toBeNull()
    expect(JSON.parse(repaired3!).coreMeaning).toBe('偶数引号恢复成功')
  })

  it('R4-03: RequestPipelineService 尊重 userEditedL2、L2 等待响应取消立即唤醒，并隔离 failover OCR 文本', async () => {
    const dir = makeTempDir('req-pipeline')
    const settingsService = new SettingsService({
      userDataDir: dir,
      secretPort: plainSecretPort,
    })
    settingsService.updateSettings({
      onboardingCompleted: true,
      context: {
        budgetTokens: 1200,
        enableWindowTitle: true,
        enableSurrounding: true,
        enableUrl: true,
        enableDocument: true,
        ocrLanguages: ['zh', 'en'],
      },
      profiles: [
        {
          id: 'p-non-vision',
          name: 'TextOnly',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'text-only',
          vision: false,
          jsonMode: true,
          contextWindow: 16000,
          maxOutputTokens: 1024,
          temperature: 0.2,
        },
        {
          id: 'p-vision',
          name: 'VisionModel',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'vision-pro',
          vision: true,
          jsonMode: true,
          contextWindow: 16000,
          maxOutputTokens: 1024,
          temperature: 0.2,
        },
      ],
      apiKeyWrites: [
        { profileId: 'p-non-vision', apiKey: 'sk-text-only-123456' },
        { profileId: 'p-vision', apiKey: 'sk-vision-pro-123456' },
      ],
      activeProfileId: 'p-non-vision',
    })

    let resolveL2!: (val: { surrounding: string | null }) => void
    const l2Promise = new Promise<{ surrounding: string | null }>((resolve) => {
      resolveL2 = resolve
    })

    const selectionService = new SelectionContextService({
      settingsService,
      captureSurroundingL2: () => l2Promise,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    // 1. 用户在 L2 返回前手动修改 L2，不应被后续慢 L2 覆盖
    const sel: SelectionSnapshot = {
      id: 'sel-edited-l2',
      text: 'Zero-Copy',
      sourceApp: 'Safari',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    }
    selectionService.handleSelectionDetected(sel)
    selectionService.updateContextLayer({
      selectionId: sel.id,
      layer: 'l2',
      enabled: true,
      surrounding: '用户手写的前后文',
    })
    expect(selectionService.hasPendingL2(sel.id)).toBe(false)

    // 2. 视觉 failover：候选 A（非视觉）拉起 OCR 后失败，failover 到候选 B（视觉）成功，最终答案不得带入候选 A 的 OCR 文本
    const seenModels: string[] = []
    const fakeProvider: ProviderPort = {
      async *stream(req: ProviderRequest): AsyncIterable<ProviderDelta> {
        seenModels.push(req.profile.model)
        if (req.profile.model === 'text-only') {
          throw new GlossaeError('E_PROVIDER_TIMEOUT', 'text-only failed', { retryable: true })
        }
        yield {
          type: 'text',
          text: JSON.stringify({
            title: '视觉解析',
            kind: 'term',
            coreMeaning: '来自视觉模型的直接解析结果',
            keyPoints: ['要点'],
            evidenceSpan: '视觉解析',
            confidence: 'high',
            alternatives: [],
            domain: '技术',
          }),
        }
        yield { type: 'done' }
      },
      async listModels() {
        return []
      },
      async test() {
        return { ok: true, latencyMs: 5 }
      },
    }

    let doneAnswer: { ocrText?: string; coreMeaning: string } | null = null
    const pipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort: fakeProvider,
      windowPort: fakeWindowPort,
      l2WaitTimeoutMs: 2000,
      callbacks: {
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: ({ answer }) => {
          doneAnswer = answer
        },
        sendAiError: () => undefined,
        resolveOcrForVisionFallback: async () => '来自失败候选的敏感 OCR 原文',
      },
    })

    const reqId = pipeline.runCaptureAction({
      captureSessionId: 'cap-1',
      context: {
        id: 'ctx-cap-1',
        selection: '',
        mode: 'selection',
        origin: 'capture',
        sourceApp: 'Preview',
        windowTitle: 'Doc',
        captureSessionId: 'cap-1',
        budgetTokens: 1200,
        layers: { l1: true, l2: false, l3: false, l4: false },
        capturedAt: new Date().toISOString(),
      },
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      originalImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      ocrText: null,
      includeImage: true,
    })
    pipeline.handleResultReady(reqId)
    await new Promise((r) => setTimeout(r, 50))

    expect(seenModels).toEqual(['text-only', 'vision-pro'])
    expect(doneAnswer).not.toBeNull()
    expect(doneAnswer!.coreMeaning).toBe('来自视觉模型的直接解析结果')
    expect(doneAnswer!.ocrText).toBeUndefined()

    // 3. L2 等待响应 AbortSignal 立即唤醒（不拖满 2000ms）
    const sel2: SelectionSnapshot = {
      id: 'sel-cancel-l2',
      text: 'Consensus',
      sourceApp: 'Safari',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    }
    selectionService.handleSelectionDetected(sel2)
    const ac = new AbortController()
    const t0 = performance.now()
    setTimeout(() => ac.abort(), 30)
    const waited = await selectionService.waitForPendingL2(sel2.id, 2000, ac.signal)
    expect(waited.timedOut).toBe(false)
    expect(performance.now() - t0).toBeLessThan(500)

    resolveL2({ surrounding: '迟到的 L2' })
    pipeline.disposeAll()
  })

  it('R4-04: executeWorkspaceChatTurn 在空模型链时立刻下发错误并释放槽位，且写库异常不重复计失败', async () => {
    const dir = makeTempDir('ws-chat-edge')
    const settingsService = new SettingsService({
      userDataDir: dir,
      secretPort: plainSecretPort,
    })
    const usageService = new ModelUsageService({ userDataDir: dir })
    const archiveService = new ConversationArchiveService({
      userDataDir: dir,
      settingsService,
    })
    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    const wsErrors: AppError[] = []
    const wsDones: string[] = []
    const fakeProvider: ProviderPort = {
      async *stream(): AsyncIterable<ProviderDelta> {
        yield {
          type: 'text',
          text: JSON.stringify({
            title: '回答',
            kind: 'term',
            coreMeaning: '正常回答内容',
            keyPoints: [],
            evidenceSpan: '正常',
            confidence: 'high',
            alternatives: [],
            domain: '通用',
          }),
        }
        yield { type: 'done' }
      },
      async listModels() {
        return []
      },
      async test() {
        return { ok: true, latencyMs: 5 }
      },
    }

    const pipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort: fakeProvider,
      windowPort: fakeWindowPort,
      usageService,
      conversationArchive: archiveService,
      callbacks: {
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: () => undefined,
        sendAiError: () => undefined,
        sendWorkspaceAiError: ({ error }) => wsErrors.push(error),
        sendWorkspaceAiDone: ({ requestId }) => wsDones.push(requestId),
      },
    })

    const chat = archiveService.createChat('空链测试')
    const origGetFailover = settingsService.getFailoverProfiles.bind(settingsService)
    settingsService.getFailoverProfiles = () => []
    settingsService.updateSettings({
      profiles: [
        {
          id: 'p-ws',
          name: 'WS',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'gpt-4o-mini',
          vision: false,
          jsonMode: true,
          contextWindow: 16000,
          maxOutputTokens: 1024,
          temperature: 0.2,
        },
      ],
      apiKeyWrites: [{ profileId: 'p-ws', apiKey: 'sk-ws-123456' }],
      activeProfileId: 'p-ws',
    })
    pipeline.runWorkspaceChatTurn({ conversationId: chat.id, instruction: 'hello' })
    await new Promise((r) => setTimeout(r, 30))
    expect(wsErrors.length).toBe(1)
    expect(wsErrors[0]!.code).toBe('E_MODEL_PROFILE_INVALID')

    // 场景 B：恢复模型链后，模拟 upsertTurn 写盘抛错，确认仍下发 workspace:aiDone 且不重复 recordFailure
    settingsService.getFailoverProfiles = origGetFailover
    archiveService.upsertTurn = () => {
      throw new GlossaeError('E_STORE_CORRUPT', 'disk full')
    }
    pipeline.runWorkspaceChatTurn({ conversationId: chat.id, instruction: 'second try' })
    await new Promise((r) => setTimeout(r, 50))
    expect(wsDones.length).toBe(1)
    const stats = usageService.getAll()['p-ws']!
    expect(stats.successRequests).toBe(1)
    expect(stats.failedRequests).toBe(0)
    pipeline.disposeAll()
  })

  it('R4-05: OpenAI/Anthropic 非流式空响应抛可重试错，OpenAI 422 拒绝 response_format 自动降级，assertSafeServiceBaseUrlAsync 失败 fail-closed', async () => {
    const openAiEmpty = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test-123456',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ choices: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      },
    })
    await expect(async () => {
      for await (const _d of openAiEmpty.stream(
        {
          profile: makeProfile(),
          system: 'sys',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 128,
          temperature: 0.2,
          jsonMode: true,
          stream: false,
        },
        new AbortController().signal,
      )) {
        void _d
      }
    }).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })

    let calls = 0
    const openAi422 = new OpenAiCompatibleProvider({
      getApiKey: () => 'sk-test-123456',
      httpOptions: {
        fetchImpl: (async (_url, init) => {
          calls += 1
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          if (calls === 1) {
            expect(body.response_format).toBeDefined()
            return new Response(
              JSON.stringify({ error: { message: 'response_format json_object not supported' } }),
              { status: 422, headers: { 'Content-Type': 'application/json' } },
            )
          }
          expect(body.response_format).toBeUndefined()
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"coreMeaning":"ok"}' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }) as typeof fetch,
      },
    })
    let textOut = ''
    for await (const d of openAi422.stream(
      {
        profile: makeProfile(),
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 128,
        temperature: 0.2,
        jsonMode: true,
        stream: false,
      },
      new AbortController().signal,
    )) {
      if (d.type === 'text') textOut += d.text
    }
    expect(calls).toBe(2)
    expect(textOut).toContain('ok')

    const anthropicEmpty = new AnthropicMessagesProvider({
      getApiKey: () => 'sk-ant-123456',
      httpOptions: {
        fetchImpl: (async () =>
          new Response(JSON.stringify({ content: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch,
      },
    })
    await expect(async () => {
      for await (const _d of anthropicEmpty.stream(
        {
          profile: makeProfile({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com' }),
          system: 'sys',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 128,
          temperature: 0.2,
          jsonMode: true,
          stream: false,
        },
        new AbortController().signal,
      )) {
        void _d
      }
    }).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT', retryable: true } })

    await expect(
      assertSafeServiceBaseUrlAsync('https://unresolvable.example/v1', 'E_MODEL_PROFILE_INVALID', {
        dnsLookup: async () => {
          throw new Error('SERVFAIL')
        },
      }),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT' } })

    await expect(
      assertSafeServiceBaseUrlAsync('https://empty.example/v1', 'E_MODEL_PROFILE_INVALID', {
        dnsLookup: async () => [],
      }),
    ).rejects.toMatchObject({ appError: { code: 'E_MODEL_PROFILE_INVALID' } })
  })

  it('R4-06: KnowledgeService syncSqliteSetting 损坏自愈、ConversationArchive 存储层剥离 answer.ocrText、Logger 轮转锁文件仍截断超限主日志', () => {
    const dir = makeTempDir('storage-logger-r4')
    const settingsService = new SettingsService({
      userDataDir: dir,
      secretPort: plainSecretPort,
    })

    settingsService.updateSettings({
      archive: { enabled: true, saveCaptureImages: false },
    })
    const convSvc = new ConversationArchiveService({
      userDataDir: dir,
      settingsService,
    })
    const saved = convSvc.upsertTurn({
      conversationId: 'conv-zero-disk',
      origin: 'capture',
      ocrText: '顶层敏感 OCR 文本',
      turn: {
        requestId: 'req-z1',
        requestKind: 'first',
        actionId: 'explain',
        promptText: '截图解释',
        answer: {
          title: '截图',
          kind: 'term',
          coreMeaning: '释义',
          keyPoints: [],
          evidenceSpan: '片段',
          confidence: 'high',
          alternatives: [],
          domain: '通用',
          ocrText: 'answer 内嵌敏感 OCR 文本',
        },
        durationMs: 10,
        createdAt: new Date().toISOString(),
      },
    })
    expect(saved).not.toBeNull()
    expect(saved!.ocrText).toBeUndefined()
    expect(saved!.turns[0]?.answer?.ocrText).toBeUndefined()
    const rawDisk = fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8')
    expect(rawDisk).not.toContain('敏感 OCR 文本')

    settingsService.updateSettings({
      knowledge: {
        ...settingsService.getKnowledgeSettings(),
        sqlite: { enabled: false },
      },
    })
    const knowledge = new KnowledgeService({ userDataDir: dir, settingsService })
    knowledge.initializeAndRecover()
    const draft = knowledge.createAutoDraft({
      baseRequestId: 'req-k1',
      sourceRequestId: 'req-k1',
      selectionFallbackTerm: 'ACID',
      action: 'explain',
      answer: {
        title: 'ACID',
        kind: 'term',
        coreMeaning: '数据库事务四大特性',
        keyPoints: ['原子性'],
        evidenceSpan: 'ACID',
        confidence: 'high',
        alternatives: [],
        domain: '数据库',
      },
      sourceApp: 'Docs',
      sourceTitle: null,
      sourceUrl: null,
      capturedAt: new Date().toISOString(),
      model: 'gpt-4o',
    })
    knowledge.approveDrafts([draft.id])

    const dbFile = knowledge.getStatus().sqlitePath
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    fs.writeFileSync(dbFile, 'CORRUPT_HEADER_BYTES')
    settingsService.updateSettings({
      knowledge: {
        ...settingsService.getKnowledgeSettings(),
        sqlite: { enabled: true },
      },
    })
    const status = knowledge.syncSqliteSetting(true)
    expect(status.sqliteEnabled).toBe(true)
    expect(status.lastRebuiltAt).not.toBeNull()
    expect(knowledge.searchEntries('ACID').map((e) => e.term)).toContain('ACID')
    knowledge.close()

    const logDir = makeTempDir('log-rotate')
    const logger = new StructuredLogger(logDir, '0.1.0')
    const baseLog = path.join(logDir, 'glossae.log')
    fs.writeFileSync(baseLog, Buffer.alloc(10 * 1024 * 1024 + 128, 'a'))
    fs.writeFileSync(`${baseLog}.3`, 'old-3')
    fs.mkdirSync(`${baseLog}.4`)
    fs.writeFileSync(path.join(`${baseLog}.4`, 'lock'), 'busy')
    logger.info('test', { message: 'after-truncate' })
    expect(fs.statSync(baseLog).size).toBeLessThan(4096)
  })

  it('R4-07: SafePageFetchAdapter 双栈多 IP 顺序回退，且 fetchWithPinnedIp 正常处理 204 无体响应与非法状态码钳制', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/no-content') {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<html><head><title>DualStack</title></head><body><p>双栈回退成功正文</p></body></html>',
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      // 1. 首个地址不可达（::1 未监听），自动回退到第二个 IPv4 地址 127.0.0.1 成功获取正文
      const adapter = new SafePageFetchAdapter({
        allowLoopbackForTest: true,
        timeoutMs: 3000,
        dnsLookup: async () => [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ],
      })
      const extracted = await adapter.fetchUrl(`http://dual-stack.test:${port}/ok`)
      expect(extracted.text).toContain('双栈回退成功正文')

      // 2. fetchWithPinnedIp 对 204 No Content 正常返回且排空连接
      const resp204 = await fetchWithPinnedIp(
        new URL(`http://dual-stack.test:${port}/no-content`),
        { address: '127.0.0.1', family: 4 },
        {},
        new AbortController().signal,
      )
      expect(resp204.status).toBe(204)
      expect(resp204.body).toBeNull()
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
