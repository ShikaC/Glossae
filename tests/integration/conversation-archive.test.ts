import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppIpcRouter } from '@main/ipc/handlers'
import type {
  ArchivedConversationRecord,
  ArchivedConversationTurn,
  WebSourceRef,
} from '@contracts/types'
import type {
  ProviderDelta,
  ProviderPort,
  ProviderRequest,
  SecretPort,
  WebSearchPort,
  WindowPort,
} from '@core/ports/index'
import { ConversationArchiveService } from '@main/services/conversations'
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

class MockChatProvider implements ProviderPort {
  requests: ProviderRequest[] = []

  async *stream(req: ProviderRequest): AsyncIterable<ProviderDelta> {
    this.requests.push(req)
    const n = this.requests.length
    const answer = JSON.stringify({
      kind: 'term',
      title: n === 1 ? 'Pebrel 介绍' : '联网核验补充',
      coreMeaning: n === 1 ? '首轮回答内容' : '第 ' + n + ' 轮联网核验回复',
      keyPoints: [`要点 #${n}`],
      evidenceSpan: 'pebrel.com',
      confidence: 'high',
      alternatives: [],
    })
    yield { type: 'text', text: answer }
    yield { type: 'usage', promptTokens: 80, completionTokens: 40, totalTokens: 120 }
    yield { type: 'done' }
  }

  async listModels() {
    return ['mock-chat']
  }

  async test() {
    return { ok: true, latencyMs: 3, models: ['mock-chat'] }
  }
}

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const tempDirs: string[] = []

async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('waitUntil timed out')
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('会话留档、本地截图资产清理与主窗工作台续聊集成测试', () => {
  it('悬浮窗截图解释与追问自动留档、图片独立落盘、重载恢复且删除会话同步清理图片', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-archive-'))
    tempDirs.push(userDataDir)

    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })
    settingsService.updateSettings({
      profiles: [
        {
          id: 'p1',
          name: 'Mock',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'mock-chat',
          contextWindow: 8192,
          maxOutputTokens: 1024,
          vision: false,
          temperature: 0.3,
          jsonMode: false,
        },
      ],
      activeProfileId: 'p1',
      apiKeyWrites: [{ profileId: 'p1', apiKey: 'sk-test-1234' }],
      // 显式开启截图原图留档以验证图片资产写入与删除同步清理
      archive: { enabled: true, saveCaptureImages: true },
    })

    const archive = new ConversationArchiveService({ userDataDir, settingsService })
    const provider = new MockChatProvider()
    const webSearchPort: WebSearchPort = {
      async search(): Promise<WebSourceRef[]> {
        return [
          {
            title: 'Pebrel Official',
            url: 'https://pebrel.com/',
            snippet: 'Rust corpus hub',
            siteName: 'pebrel.com',
          },
        ]
      },
    }

    const doneIds: string[] = []
    const workspaceDone: Array<{
      conversationId: string
      turn: ArchivedConversationTurn
      conversation: ArchivedConversationRecord
    }> = []

    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    const pipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort: provider,
      windowPort: new FakeWindowPort(),
      conversationArchive: archive,
      webSearchPort,
      callbacks: {
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: (p) => doneIds.push(p.requestId),
        sendAiError: () => undefined,
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
        sendWorkspaceAiDone: (p) => workspaceDone.push(p),
      },
    })

    // 1. 发起截图解释并完成首轮
    const firstReqId = pipeline.runCaptureAction({
      captureSessionId: 'cap-1',
      context: {
        id: 'ctx-1',
        selection: 'Website pebrel.com',
        mode: 'capture',
        origin: 'capture',
        sourceApp: 'Chrome',
        windowTitle: 'Trendshift',
        captureSessionId: 'cap-1',
        budgetTokens: 1200,
        layers: { l1: true, l2: false, l3: false, l4: false },
        capturedAt: new Date().toISOString(),
      },
      imageDataUrl: TINY_PNG_DATA_URL,
      originalImageDataUrl: TINY_PNG_DATA_URL,
      ocrText: 'Website pebrel.com',
      includeImage: false,
    })
    pipeline.handleResultReady(firstReqId)
    await waitUntil(() => doneIds.length === 1)

    // 2. 在结果面板追加“联网查证”追问（不覆盖首轮回答）
    const verifyReqId = pipeline.followUp({
      baseRequestId: firstReqId,
      instruction: '请联网搜索并核验上述内容，补充准确背景与参考来源。',
      enableWebSearch: true,
    })
    pipeline.handleResultReady(verifyReqId)
    await waitUntil(() => doneIds.length === 2)

    // 3. 验证 conversations.json 留档完整且不含内联 base64，图片存在独立资产目录
    const rawIndex = fs.readFileSync(path.join(userDataDir, 'conversations.json'), 'utf8')
    expect(rawIndex).not.toContain('data:image/')
    const assetsDir = path.join(userDataDir, 'conversation-assets')
    expect(fs.readdirSync(assetsDir)).toHaveLength(1)

    // 4. 模拟重启重载 ConversationArchiveService，验证历史轮次、primaryAction 派生与截图 data URL 完整还原
    const reloaded = new ConversationArchiveService({ userDataDir, settingsService })
    const restored = reloaded.getById(firstReqId)
    expect(restored).not.toBeNull()
    expect(restored?.primaryAction).toBe('explain')
    expect(reloaded.listSummaries()[0]?.primaryAction).toBe('explain')
    expect(restored?.turns).toHaveLength(2)
    expect(restored?.turns[0]?.answer?.coreMeaning).toBe('首轮回答内容')
    expect(restored?.turns[0]?.durationMs).toBeGreaterThan(0)
    expect(restored?.turns[1]?.answer?.webSources?.[0]?.url).toBe('https://pebrel.com/')
    expect(restored?.captureImageDataUrl).toBe(TINY_PNG_DATA_URL)

    // 5. 在主窗口继续对历史留档会话发消息（runWorkspaceChatTurn），验证历史注入与新轮落盘
    pipeline.runWorkspaceChatTurn({
      conversationId: firstReqId,
      instruction: '主窗继续追问一下它的生态',
      enableWebSearch: true,
    })
    await waitUntil(() => workspaceDone.length === 1)
    expect(workspaceDone[0]?.conversation.turns).toHaveLength(3)
    expect(workspaceDone[0]?.turn.answer?.webSources?.length).toBe(1)

    // 5.5. 归档会话、重启后仍在归档箱、恢复回活跃列表，再永久删除
    expect(archive.archiveConversation(firstReqId)).toBe(true)
    expect(archive.listSummaries()).toHaveLength(0)
    expect(archive.listSummaries({ archived: true })).toHaveLength(1)
    expect(archive.listSummaries({ archived: true })[0]?.archivedAt).toBeTruthy()
    // 归档保留截图资产不提前销毁
    expect(fs.readdirSync(assetsDir)).toHaveLength(1)

    const reloadedArchived = new ConversationArchiveService({ userDataDir, settingsService })
    expect(reloadedArchived.listSummaries()).toHaveLength(0)
    expect(reloadedArchived.listSummaries({ archived: true })).toHaveLength(1)

    expect(archive.restoreConversation(firstReqId)).toBe(true)
    expect(archive.listSummaries()).toHaveLength(1)
    expect(archive.listSummaries({ archived: true })).toHaveLength(0)

    // 6. 删除会话同步清理本地图片资产文件
    expect(archive.deleteConversation(firstReqId)).toBe(true)
    expect(archive.listSummaries()).toHaveLength(0)
    expect(fs.readdirSync(assetsDir)).toHaveLength(0)

    // 6.5. 验证润色会话命名格式为“润色-[主要内容]”，并兼容历史旧泛化标题“润色”的动态派生
    archive.upsertTurn({
      conversationId: 'conv-polish-named',
      origin: 'selection',
      selectionText: '将 AstrBot 与 NapCat 整合为 Windows 本机群机器人',
      turn: {
        requestId: 'req-polish-named',
        requestKind: 'first',
        actionId: 'polish',
        promptText: '润色',
        answer: {
          title: '润色',
          kind: 'passage',
          coreMeaning: '将 AstrBot 与 NapCat 整合为 Windows 本机群机器人。',
          keyPoints: [],
          evidenceSpan: '',
          confidence: 'high',
          alternatives: [],
          domain: null,
        },
        createdAt: new Date().toISOString(),
      },
    })
    const polishSummary = archive.listSummaries().find((item) => item.id === 'conv-polish-named')
    expect(polishSummary?.title).toBe('润色-将 AstrBot 与 NapCat 整合为 Windows 本机群机器人')
    expect(polishSummary?.primaryAction).toBe('polish')
    archive.deleteConversation('conv-polish-named')

    // 7. 关闭 saveCaptureImages 后再留档，仅存文字不写图片文件
    settingsService.updateSettings({
      archive: { enabled: true, saveCaptureImages: false },
    })
    const noImg = archive.upsertTurn({
      conversationId: 'conv-text-only',
      origin: 'capture',
      selectionText: 'Only text archived',
      captureImageDataUrl: TINY_PNG_DATA_URL,
      turn: {
        requestId: 'r-only-text',
        requestKind: 'first',
        actionId: 'explain',
        promptText: 'Only text archived',
        createdAt: new Date().toISOString(),
      },
    })
    expect(noImg?.hasCaptureImage).toBe(false)
    expect(fs.readdirSync(assetsDir)).toHaveLength(0)

    // 8. 验证按范围清空及截图资产隔离：clearAll('active') 仅清空未归档会话与资产，保留已归档会话与资产；clearAll('archived') 与 clearAll('all') 同理
    settingsService.updateSettings({
      archive: { enabled: true, saveCaptureImages: true },
    })
    const activeWithImg = archive.upsertTurn({
      conversationId: 'conv-active-img',
      origin: 'capture',
      selectionText: '活跃截图会话',
      captureImageDataUrl: TINY_PNG_DATA_URL,
      turn: {
        requestId: 'r-active-img',
        requestKind: 'first',
        actionId: 'explain',
        promptText: '活跃截图会话',
        createdAt: new Date().toISOString(),
      },
    })
    const archivedWithImg = archive.upsertTurn({
      conversationId: 'conv-archived-img',
      origin: 'capture',
      selectionText: '归档截图会话',
      captureImageDataUrl: TINY_PNG_DATA_URL,
      turn: {
        requestId: 'r-archived-img',
        requestKind: 'first',
        actionId: 'explain',
        promptText: '归档截图会话',
        createdAt: new Date().toISOString(),
      },
    })
    expect(activeWithImg?.hasCaptureImage).toBe(true)
    expect(archivedWithImg?.hasCaptureImage).toBe(true)
    expect(archive.archiveConversation('conv-archived-img')).toBe(true)
    expect(fs.readdirSync(assetsDir)).toHaveLength(2)

    archive.clearAll('active')
    expect(archive.listSummaries()).toHaveLength(0)
    expect(archive.listSummaries({ archived: true }).map((c) => c.id)).toEqual([
      'conv-archived-img',
    ])
    expect(fs.readdirSync(assetsDir)).toHaveLength(1)

    const activeConv2 = archive.createChat('活跃会话 C')
    archive.clearAll('archived')
    expect(archive.listSummaries({ archived: true })).toHaveLength(0)
    expect(archive.listSummaries().map((c) => c.id)).toEqual([activeConv2.id])
    expect(fs.readdirSync(assetsDir)).toHaveLength(0)

    archive.clearAll('all')
    expect(archive.listSummaries()).toHaveLength(0)
  })

  it('500 条旧归档满额时新建会话不被误裁，且存储层彻底剥离 answer.ocrText 与顶层 ocrText', () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-archive-edge-'))
    tempDirs.push(userDataDir)
    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    const oldRecords = Array.from({ length: 500 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
      return {
        id: `old-${i}`,
        title: `旧归档 ${i}`,
        origin: 'chat',
        turnCount: 0,
        hasCaptureImage: false,
        createdAt: ts,
        updatedAt: ts,
        archivedAt: '2026-12-01T00:00:00.000Z',
        turns: [],
      }
    })
    fs.writeFileSync(
      path.join(userDataDir, 'conversations.json'),
      JSON.stringify({ version: 1, conversations: oldRecords }),
      'utf8',
    )

    const archive = new ConversationArchiveService({ userDataDir, settingsService })
    const created = archive.createChat('全新会话')
    expect(archive.getById(created.id)?.title).toBe('全新会话')
    expect(archive.listSummaries({ archived: false }).map((s) => s.id)).toContain(created.id)

    settingsService.updateSettings({ archive: { enabled: true, saveCaptureImages: false } })
    const saved = archive.upsertTurn({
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
    const rawDisk = fs.readFileSync(path.join(userDataDir, 'conversations.json'), 'utf8')
    expect(rawDisk).not.toContain('敏感 OCR 文本')
  })

  it('写盘失败时 archive/restore/delete/clear 显式抛出 E_STORE_CORRUPT、回滚内存且不提前中止在途工作台流', async () => {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-archive-persist-fail-'))
    tempDirs.push(userDataDir)
    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })
    const archive = new ConversationArchiveService({ userDataDir, settingsService })
    const c1 = archive.createChat('活跃会话 1')
    const c2 = archive.createChat('归档会话 2')
    expect(archive.archiveConversation(c2.id)).toBe(true)

    let cancelCalls = 0
    const router = createAppIpcRouter({
      userDataDir,
      settingsService,
      permissionPort: {
        getStatus: () => ({ accessibility: 'granted', screen: 'granted' }),
        request: async () => ({ accessibility: 'granted', screen: 'granted' }),
      },
      conversationArchive: archive,
      requestPipeline: {
        cancelWorkspaceChat: () => {
          cancelCalls += 1
        },
      } as unknown as RequestPipelineService,
      openSettingsWindow: () => undefined,
      writeClipboardText: () => undefined,
      openExternal: async () => undefined,
      openPath: async () => '',
      pickDirectory: async () => null,
    })

    // 模拟磁盘满导致原子写落盘失败
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    })
    try {
      const archiveRes = await router.dispatch(
        'conversations:archive',
        { conversationId: c1.id },
        { senderId: 1, surface: 'settings' },
      )
      expect(archiveRes.ok).toBe(false)
      if (!archiveRes.ok) expect(archiveRes.error.code).toBe('E_STORE_CORRUPT')
      expect(cancelCalls).toBe(0)
      expect(archive.listSummaries({ archived: false }).map((s) => s.id)).toContain(c1.id)

      const restoreRes = await router.dispatch(
        'conversations:restore',
        { conversationId: c2.id },
        { senderId: 1, surface: 'settings' },
      )
      expect(restoreRes.ok).toBe(false)
      if (!restoreRes.ok) expect(restoreRes.error.code).toBe('E_STORE_CORRUPT')
      expect(archive.listSummaries({ archived: true }).map((s) => s.id)).toContain(c2.id)

      const deleteRes = await router.dispatch(
        'conversations:delete',
        { conversationId: c2.id },
        { senderId: 1, surface: 'settings' },
      )
      expect(deleteRes.ok).toBe(false)
      if (!deleteRes.ok) expect(deleteRes.error.code).toBe('E_STORE_CORRUPT')
      expect(cancelCalls).toBe(0)

      const clearRes = await router.dispatch(
        'conversations:clear',
        { scope: 'active' },
        { senderId: 1, surface: 'settings' },
      )
      expect(clearRes.ok).toBe(false)
      if (!clearRes.ok) expect(clearRes.error.code).toBe('E_STORE_CORRUPT')
      expect(cancelCalls).toBe(0)
      expect(archive.listSummaries({ archived: false }).map((s) => s.id)).toContain(c1.id)
    } finally {
      spy.mockRestore()
    }

    // 恢复写盘后归档成功并正常触发 cancelWorkspaceChat
    const okRes = await router.dispatch(
      'conversations:archive',
      { conversationId: c1.id },
      { senderId: 1, surface: 'settings' },
    )
    expect(okRes.ok).toBe(true)
    expect(cancelCalls).toBe(1)
  })
})
