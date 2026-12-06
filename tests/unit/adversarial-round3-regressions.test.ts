import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContextSnapshot, GlossaryEntry, ObsidianSettings } from '@contracts/types'
import {
  buildActionPrompt,
  buildSegmentMapPrompt,
  buildSegmentReducePrompt,
} from '@core/actions/prompts'
import { verifyEvidenceAgainstContext } from '@core/answer/evidence'
import { repairRawJsonLocally } from '@core/answer/parser'
import {
  GLOSSAE_BLOCK_BEGIN,
  GLOSSAE_BLOCK_END,
  mergeObsidianManagedNote,
  parseObsidianNote,
  renderNewObsidianNote,
} from '@core/glossary/obsidian'
import type { SecretPort } from '@core/ports/index'
import { applyUsageFailure } from '@core/routing/usage'
import { SafePageFetchAdapter, htmlToCleanMarkdownText } from '@main/platform/page-fetch'
import { fetchWithRetryAndTimeout } from '@main/providers/http'
import { parseSseStream } from '@main/providers/sse'
import { ConversationArchiveService } from '@main/services/conversations'
import { KnowledgeService } from '@main/services/knowledge'
import { sanitizeLogMessage } from '@main/services/logger'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'
import { appendJsonlLineSync, readJsonlLatestWinsSync } from '@main/storage/jsonl-store'
import { ObsidianSinkAdapter } from '@main/storage/obsidian-sink'
import { SqliteGlossaryIndex } from '@main/storage/sqlite-index'

vi.mock('electron', () => ({
  app: { getFileIcon: vi.fn() },
  shell: { readShortcutLink: vi.fn() },
}))

import { isUncPath } from '@main/platform/installed-apps'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `glossae-adv3-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

const plainSecretPort: SecretPort = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
}

function makeGlossaryEntry(overrides?: Partial<GlossaryEntry>): GlossaryEntry {
  const now = '2026-12-06T00:00:00.000Z'
  return {
    id: 'entry-1',
    term: 'Consensus',
    normalizedTerm: 'consensus',
    domain: 'Distributed Systems',
    action: 'explain',
    kind: 'term',
    coreMeaning: '分布式节点就同一状态达成一致的机制。',
    keyPoints: ['容错', '一致性'],
    evidenceQuote: 'Consensus ensures safety',
    alternatives: [],
    sourceApp: 'Safari',
    sourceTitle: 'Paper',
    sourceUrl: 'https://example.com/paper',
    capturedAt: now,
    confidence: 'high',
    model: 'gpt-4o-mini',
    reviewedAt: now,
    draftId: 'draft-1',
    createdAt: now,
    updatedAt: now,
    occurrences: [
      {
        id: 'occ-1',
        evidenceQuote: 'Consensus ensures safety',
        sourceUrl: 'https://example.com/paper',
        sourceApp: 'Safari',
        sourceTitle: 'Paper',
        capturedAt: now,
        reviewedAt: now,
        draftId: 'draft-1',
        model: 'gpt-4o-mini',
        confidence: 'high',
      },
    ],
    revisions: [],
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('第三轮对抗式审查全量回归测试', () => {
  it('C1: SelectionContextService 在启动异步 L2 采集前已写入当前选区，isSelectionActive 立即为 true', async () => {
    const userDataDir = makeTempDir('sel-c1')
    const settingsService = new SettingsService({ userDataDir, secretPort: plainSecretPort })
    let activeDuringCapture = false

    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
      captureSurroundingL2: async (sel) => {
        activeDuringCapture = selectionService.isSelectionActive(sel.id)
        return { surrounding: '周围段落上下文信息' }
      },
    })

    const accepted = selectionService.handleSelectionDetected({
      id: 'sel-c1',
      text: 'Paxos',
      sourceApp: 'Safari',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })

    expect(accepted).toBe(true)
    expect(activeDuringCapture).toBe(true)

    const waited = await selectionService.waitForPendingL2('sel-c1', 500)
    expect(waited.timedOut).toBe(false)
    expect(waited.surrounding).toBe('周围段落上下文信息')
  })

  it('C2 & C3: KnowledgeService 同毫秒连续合并保持单调 updatedAt，且 retryRecords 按 draftId 隔离互不覆盖', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T08:00:00.000Z'))

    const userDataDir = makeTempDir('kb-c2-c3')
    const vaultDir = makeTempDir('vault-c3')
    const settingsService = new SettingsService({ userDataDir, secretPort: plainSecretPort })
    const kb = new KnowledgeService({ userDataDir, settingsService })
    kb.initializeAndRecover()

    const now = new Date().toISOString()
    const makeDraft = (meaning: string, reqId: string) =>
      kb.createAutoDraft({
        action: 'explain',
        answer: {
          title: 'Raft',
          kind: 'term',
          coreMeaning: meaning,
          keyPoints: ['要点'],
          evidenceSpan: 'Raft',
          confidence: 'high',
          alternatives: [],
          domain: 'Tech',
        },
        selectionFallbackTerm: 'Raft',
        baseRequestId: reqId,
        sourceRequestId: reqId,
        sourceApp: 'Safari',
        sourceTitle: 'Paper',
        sourceUrl: null,
        capturedAt: now,
        model: 'gpt-4o-mini',
      })

    // C2: 冻结时钟下同毫秒连续三次审核合并同一术语，updatedAt 严格递增
    const d1 = makeDraft('释义一', 'req-1')
    const r1 = kb.approveDrafts([d1.id])
    const entryId = r1.reports[0]!.entryId
    const t1 = kb.getEntry(entryId).updatedAt

    const d2 = makeDraft('释义二', 'req-2')
    kb.approveDrafts([d2.id])
    const t2 = kb.getEntry(entryId).updatedAt

    const d3 = makeDraft('释义三', 'req-3')
    kb.approveDrafts([d3.id])
    const t3 = kb.getEntry(entryId).updatedAt

    expect(t2 > t1).toBe(true)
    expect(t3 > t2).toBe(true)

    // C3: 开启 Obsidian 写入并指向不存在目录触发可重试写入失败，同 entryId 多个草稿按 draftId 独立追踪互不覆盖
    const curKb = settingsService.getSettingsView().knowledge
    settingsService.updateSettings({
      knowledge: {
        ...curKb,
        obsidian: {
          enabled: true,
          vaultPath: path.join(vaultDir, 'missing-vault'),
          folder: 'Glossae/{{domain}}',
          fileNameTemplate: '{{term}}.md',
        },
      },
    })

    const dFailA = makeDraft('释义四', 'req-4')
    const resFailA = kb.approveDrafts([dFailA.id])
    expect(resFailA.reports[0]?.results.find((r) => r.sink === 'obsidian')?.retryQueued).toBe(true)

    // 先前已成功的同 entryId 草稿 d1 不受后续失败重试记录污染
    const statusD1 = kb.getSinkStatus(d1.id)
    expect(statusD1?.draftId).toBe(d1.id)
    expect(statusD1?.results.every((r) => !r.retryQueued)).toBe(true)

    // 停用 Obsidian 后再合并 dNoObsidian（其目标集合不含 obsidian），不得覆盖 dFailA 的未完成 obsidian 重试记录
    settingsService.updateSettings({
      knowledge: {
        ...settingsService.getSettingsView().knowledge,
        obsidian: {
          enabled: false,
          vaultPath: path.join(vaultDir, 'missing-vault'),
          folder: 'Glossae/{{domain}}',
          fileNameTemplate: '{{term}}.md',
        },
      },
    })
    const dNoObsidian = makeDraft('释义五', 'req-5')
    const resNoObs = kb.approveDrafts([dNoObsidian.id])
    expect(resNoObs.reports[0]?.results.every((r) => r.status === 'ok')).toBe(true)

    // dFailA 仍保留独立重试状态，且 getSinkStatus(dNoObsidian.id) 准确返回 ok
    expect(
      kb.getSinkStatus(dFailA.id)?.results.find((r) => r.sink === 'obsidian')?.retryQueued,
    ).toBe(true)
    expect(kb.getSinkStatus(dNoObsidian.id)?.results.every((r) => !r.retryQueued)).toBe(true)

    kb.stopRetry(entryId)
    expect(kb.getSinkStatus(dFailA.id)?.results.find((r) => r.sink === 'obsidian')?.status).toBe(
      'blocked',
    )
    kb.close()
  })

  it('H5 & M1: repairRawJsonLocally 与 htmlToCleanMarkdownText 对病态大输入保持线性耗时', () => {
    const startJson = performance.now()
    const pathologicalJson = '{'.repeat(100_000)
    const repaired = repairRawJsonLocally(pathologicalJson)
    const jsonElapsed = performance.now() - startJson
    expect(repaired).toBeNull()
    expect(jsonElapsed).toBeLessThan(300)

    const startHtml = performance.now()
    const pathologicalHtml =
      '<script>alert(1)</script>' +
      '<script>'.repeat(5_000) +
      '</script>' +
      '<!--'.repeat(5_000) +
      '-->' +
      '<p>正文段落内容</p>'
    const cleaned = htmlToCleanMarkdownText(pathologicalHtml)
    const htmlElapsed = performance.now() - startHtml
    expect(cleaned).toContain('正文段落内容')
    expect(cleaned).not.toContain('alert(1)')
    expect(htmlElapsed).toBeLessThan(500)

    // 同步验证 extractFromHtml 的 <meta> 解析在大量未闭合/重复标签下保持线性耗时
    const metaStart = performance.now()
    const metaAdapter = new SafePageFetchAdapter()
    const metaHtml =
      '<html><head>' +
      '<meta name="description" content="' +
      'a'.repeat(50_000) +
      '">' +
      '<title>测试页</title></head><body><article><p>真实正文内容测试，用于验证正文提取与线性解析性能。</p></article></body></html>'
    const extracted = metaAdapter.extractFromHtml(metaHtml, 'https://example.com/test')
    expect(extracted.text).toContain('真实正文内容测试')
    expect(performance.now() - metaStart).toBeLessThan(500)
  })

  it('H2: SafePageFetchAdapter 通过 fetchWithPinnedIp 在慢速流式响应体读取阶段响应 AbortSignal 及时中止', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.write('<html><body><p>partial streaming body</p>')
      // 保持连接挂起模拟慢速响应体
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      let lookupCalled = 0
      const adapter = new SafePageFetchAdapter({
        allowLoopbackForTest: true,
        timeoutMs: 5000,
        dnsLookup: async () => {
          lookupCalled += 1
          return [{ address: '127.0.0.1', family: 4 }]
        },
      })
      const ac = new AbortController()
      const abortTimer = setTimeout(() => ac.abort(), 80)
      const t0 = performance.now()
      // 使用域名 + dnsLookup 强制走真实的 fetchWithPinnedIps -> fetchWithPinnedIp 路径
      await expect(
        adapter.fetchUrl(`http://pinned-slow.test:${port}/slow`, ac.signal),
      ).rejects.toThrow()
      clearTimeout(abortTimer)
      expect(lookupCalled).toBe(1)
      expect(performance.now() - t0).toBeLessThan(1500)
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('H7 & H8: SQLite 同步指纹检测同条数编辑漂移，JSONL 追加自动补齐缺失末尾换行', () => {
    const dir = makeTempDir('storage-h7-h8')
    const dbPath = path.join(dir, 'glossary.db')
    const index = new SqliteGlossaryIndex(dbPath)
    index.open()

    const e1 = makeGlossaryEntry({ updatedAt: '2026-12-06T01:00:00.000Z' })
    index.rebuild([e1])
    const fp1 = index.getSyncFingerprint()
    expect(fp1).toEqual({ count: 1, maxUpdatedAt: '2026-12-06T01:00:00.000Z' })

    const e1Edited = makeGlossaryEntry({
      coreMeaning: '修订后的核心释义',
      updatedAt: '2026-12-06T02:00:00.000Z',
    })
    index.upsert(e1Edited)
    const fp2 = index.getSyncFingerprint()
    expect(fp2).toEqual({ count: 1, maxUpdatedAt: '2026-12-06T02:00:00.000Z' })
    expect(fp2.maxUpdatedAt).not.toBe(fp1.maxUpdatedAt)
    index.close()

    // H8: 现有 JSONL 尾部无换行（崩溃半行残留）时，appendJsonlLineSync 前置补齐 \n 避免粘连
    const jsonlPath = path.join(dir, 'entries.jsonl')
    fs.writeFileSync(jsonlPath, '{"id":"broken-half-line"', 'utf8')
    appendJsonlLineSync(jsonlPath, { id: 'ok-1', value: 'good' })
    const read = readJsonlLatestWinsSync<{ id: string; value: string }>(jsonlPath, (raw) => {
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      if (typeof obj.id !== 'string' || typeof obj.value !== 'string') return null
      return { id: obj.id, value: obj.value }
    })
    expect(read.items.get('ok-1')).toEqual({ id: 'ok-1', value: 'good' })
  })

  it('H9: Obsidian 解析兼容 BOM/空 Frontmatter/危险标量转义/4反引号代码块，并避开同名目录碰撞', () => {
    const entry = makeGlossaryEntry({
      id: 'obs-h9',
      term: '-123',
      domain: '~',
    })

    // 渲染危险标量（-123 与 ~）必须加引号，回读后保持字符串原值
    const rendered = renderNewObsidianNote(entry)
    const parsedRendered = parseObsidianNote(rendered)
    expect(parsedRendered.frontmatterValid).toBe(true)
    expect(parsedRendered.frontmatter.term).toBe('-123')
    expect(parsedRendered.frontmatter.domain).toBe('~')

    // UTF-8 BOM + 空 Frontmatter
    const bomEmptyFm = `\uFEFF---\n---\n${GLOSSAE_BLOCK_BEGIN}\n旧内容\n${GLOSSAE_BLOCK_END}\n`
    const parsedBom = parseObsidianNote(bomEmptyFm)
    expect(parsedBom.hasFrontmatter).toBe(true)
    expect(parsedBom.frontmatterValid).toBe(true)
    expect(parsedBom.hasManagedMarkers).toBe(true)

    // 4 反引号代码块内嵌套 3 反引号（含 info string）与伪造标记时，必须遵守 CommonMark fenceLen 规则不被提前闭合
    const noteWithFourBackticks = [
      '---',
      'glossae_id: obs-h9',
      '---',
      '````markdown',
      '```ts',
      GLOSSAE_BLOCK_BEGIN,
      '示例代码块里的伪标记',
      GLOSSAE_BLOCK_END,
      '```',
      '````',
      '',
      GLOSSAE_BLOCK_BEGIN,
      '旧托管块',
      GLOSSAE_BLOCK_END,
      '',
      '用户末尾笔记',
    ].join('\n')
    const merged = mergeObsidianManagedNote(noteWithFourBackticks, entry)
    expect(merged.ok).toBe(true)
    if (merged.ok) {
      expect(merged.content).toContain('示例代码块里的伪标记')
      expect(merged.content).toContain('用户末尾笔记')
      expect(merged.content).toContain(entry.coreMeaning)
    }

    // 同名目录碰撞时不抛 EISDIR，顺延写入候选文件名（buildObsidianCandidateFileNames 会将 term 归一为小写）
    const vaultDir = makeTempDir('obsidian-dir-collision')
    const targetFolder = path.join(vaultDir, 'Glossae')
    fs.mkdirSync(path.join(targetFolder, 'dirterm.md'), { recursive: true })
    const sink = new ObsidianSinkAdapter()
    const obsSettings: ObsidianSettings = {
      enabled: true,
      vaultPath: vaultDir,
      folder: 'Glossae',
      fileNameTemplate: '{{term}}.md',
    }
    const writeRes = sink.writeEntry(
      makeGlossaryEntry({ id: 'obs-dir-1', term: 'DirTerm', domain: 'Tech' }),
      obsSettings,
    )
    expect(writeRes.avoidedUnmanagedCollision).toBe(true)
    expect(fs.statSync(writeRes.filePath).isFile()).toBe(true)
    expect(path.basename(writeRes.filePath)).not.toBe('dirterm.md')
    expect(fs.statSync(path.join(targetFolder, 'dirterm.md')).isDirectory()).toBe(true)
  })

  it('H10 & H11: SettingsService 拒覆未来版本并挽救损坏配置有效字段；会话归档满 500 条时保留新建会话', () => {
    const futureDir = makeTempDir('settings-future')
    const futurePath = path.join(futureDir, 'settings.json')
    const futureRaw = JSON.stringify({ configVersion: 999, language: 'en-US' }, null, 2)
    fs.writeFileSync(futurePath, futureRaw, 'utf8')
    const futureSvc = new SettingsService({ userDataDir: futureDir, secretPort: plainSecretPort })
    expect(futureSvc.getSettingsView().configVersion).toBe(1)
    // 启动加载更高版本配置时严禁覆写磁盘原文件，同时生成只读备份
    expect(fs.readFileSync(futurePath, 'utf8')).toBe(futureRaw)
    expect(fs.readdirSync(futureDir).some((name) => name.startsWith('settings.future-v999-'))).toBe(
      true,
    )

    // 单个顶层字段损坏时挽救有效 profiles 与 secrets
    const corruptDir = makeTempDir('settings-salvage')
    const initSvc = new SettingsService({ userDataDir: corruptDir, secretPort: plainSecretPort })
    initSvc.updateSettings({
      profiles: [
        {
          id: 'prof-salvage',
          name: 'Saved Model',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          vision: true,
          temperature: 0.7,
          jsonMode: true,
        },
      ],
      activeProfileId: 'prof-salvage',
      apiKeyWrites: [{ profileId: 'prof-salvage', apiKey: 'sk-salvage-9999' }],
    })
    const rawSaved = JSON.parse(
      fs.readFileSync(path.join(corruptDir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    rawSaved.language = 'invalid-locale-999'
    fs.writeFileSync(path.join(corruptDir, 'settings.json'), JSON.stringify(rawSaved), 'utf8')

    const salvagedSvc = new SettingsService({
      userDataDir: corruptDir,
      secretPort: plainSecretPort,
    })
    expect(salvagedSvc.getSettingsView().profiles.some((p) => p.id === 'prof-salvage')).toBe(true)
    expect(salvagedSvc.getDecryptedApiKey('prof-salvage')).toBe('sk-salvage-9999')

    // H11: 500 条旧归档会话满额时新建会话不被误裁
    const convDir = makeTempDir('conv-h11')
    const convSettings = new SettingsService({ userDataDir: convDir, secretPort: plainSecretPort })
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
      path.join(convDir, 'conversations.json'),
      JSON.stringify({ version: 1, conversations: oldRecords }),
      'utf8',
    )
    const convSvc = new ConversationArchiveService({
      userDataDir: convDir,
      settingsService: convSettings,
    })
    const created = convSvc.createChat('全新会话')
    expect(convSvc.getById(created.id)?.title).toBe('全新会话')
    expect(convSvc.listSummaries({ archived: false }).map((s) => s.id)).toContain(created.id)
  })

  it('H12, H13 & M6: 长文直通预算与历史裁剪、translate/polish 分片指令以及无意义碎片证据拦截', () => {
    // H12: L4 文档直通放宽预算，且紧缩 maxInputTokens 时优先裁剪最旧历史轮次
    const longDoc = 'A'.repeat(25_000)
    const ctx: ContextSnapshot = {
      id: 'ctx-l4',
      selection: '核心片段',
      mode: 'document',
      origin: 'selection',
      budgetTokens: 1200,
      layers: { l1: false, l2: false, l3: false, l4: true },
      documentText: longDoc,
      capturedAt: new Date().toISOString(),
    }
    const directPrompt = buildActionPrompt({
      actionId: 'summarize',
      context: ctx,
      translationTargetLanguage: '简体中文',
      includeDocumentText: true,
      maxInputTokens: 20_000,
    })
    expect(directPrompt.messages[0]!.content.length).toBeGreaterThan(8_000)

    const trimmedPrompt = buildActionPrompt({
      actionId: 'explain',
      context: {
        ...ctx,
        mode: 'selection',
        layers: { l1: false, l2: false, l3: false, l4: false },
        documentText: undefined,
      },
      translationTargetLanguage: '简体中文',
      instruction: '最新追问问题',
      history: [
        { role: 'assistant', content: '很老的第一轮回答 ' + '答'.repeat(3000) },
        { role: 'user', content: '很老的第二轮追问 ' + '旧'.repeat(3000) },
        { role: 'assistant', content: '最近一轮回答' },
      ],
      maxInputTokens: 2800,
    })
    const combinedHistory = trimmedPrompt.messages.map((m) => m.content).join('\n')
    expect(combinedHistory).toContain('最新追问问题')
    expect(combinedHistory).toContain('最近一轮回答')
    expect(combinedHistory).not.toContain('很老的第一轮回答')
    expect(combinedHistory).not.toContain('很老的第二轮追问')

    // H12 Reduce 裁剪
    const reducePrompt = buildSegmentReducePrompt({
      segmentSummaries: Array.from({ length: 12 }, (_, idx) => ({
        index: idx + 1,
        heading: `第 ${idx + 1} 节`,
        summary: '要点'.repeat(1200),
      })),
      context: ctx,
      actionId: 'summarize',
      translationTargetLanguage: '简体中文',
      maxInputTokens: 2000,
    })
    expect(reducePrompt.estimatedInputTokens).toBeLessThan(3500)

    // H13: translate 与 polish 使用对应分片指令而非 summarize
    const translateMap = buildSegmentMapPrompt({
      segment: { index: 1, total: 3, text: 'Hello world', estimatedTokens: 10 },
      actionId: 'translate',
      translationTargetLanguage: 'English',
    })
    expect(translateMap.system).toContain('长文分片翻译助手')
    expect(translateMap.system).toContain('翻译为 English')
    expect(translateMap.system).not.toContain('用简洁清晰的中文输出本节摘要')
    const polishMap = buildSegmentMapPrompt({
      segment: { index: 1, total: 3, text: 'Hello world', estimatedTokens: 10 },
      actionId: 'polish',
      translationTargetLanguage: '简体中文',
    })
    expect(polishMap.system).toContain('润色')

    // M6: 拦截 "." / "-" 等无意义标点碎片，放行单字精确 L0 选区
    const evidenceCtx: ContextSnapshot = {
      id: 'ctx-ev',
      selection: 'HTTP/2 protocol',
      pageUrl: 'https://example.com/a-b.html',
      mode: 'selection',
      origin: 'selection',
      budgetTokens: 1200,
      layers: { l1: false, l2: false, l3: true, l4: false },
      capturedAt: new Date().toISOString(),
    }
    expect(verifyEvidenceAgainstContext('.', evidenceCtx).verified).toBe(false)
    expect(verifyEvidenceAgainstContext('-', evidenceCtx).verified).toBe(false)

    const singleCharCtx: ContextSnapshot = {
      ...evidenceCtx,
      selection: '道',
    }
    expect(verifyEvidenceAgainstContext('道', singleCharCtx).verified).toBe(true)
  })

  it('M5, M7 & M8: 日志脱敏覆盖 Basic/Token/JWT/Fragment/Password，SSE 尾事件不丢失，UNC 混合斜杠拦截', async () => {
    // M5（包含 ApiKey 认证方案与不含敏感键名的纯 URL #fragment）
    const sanitized = sanitizeLogMessage(
      'Authorization: Basic dXNlcjpwYXNz Authorization: ApiKey myApiKeySecret99 Token tok_abc123456 https://a.com/cb#pureHashSecret123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature123456 password=mySecret99',
    )
    expect(sanitized).not.toContain('dXNlcjpwYXNz')
    expect(sanitized).not.toContain('myApiKeySecret99')
    expect(sanitized).not.toContain('tok_abc123456')
    expect(sanitized).not.toContain('pureHashSecret123')
    expect(sanitized).not.toContain('signature123456')
    expect(sanitized).not.toContain('mySecret99')

    // M7: 整个事件位于无 \n 尾缓冲（使用单 \r 分隔）时，EOF 尾缓冲仍须解析并保留 event: error
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: error\rdata: {"message":"rate_limit"}'))
        controller.close()
      },
    })
    const events: Array<{ event?: string; data: string }> = []
    for await (const evt of parseSseStream(stream)) {
      events.push(evt)
    }
    expect(events).toEqual([{ event: 'error', data: '{"message":"rate_limit"}' }])

    // M8: UNC 混合斜杠与网络协议拦截
    expect(isUncPath('\\\\attacker.example/share/app.exe')).toBe(true)
    expect(isUncPath('/\\attacker.example\\share\\app.exe')).toBe(true)
    expect(isUncPath('\\??\\UNC\\attacker.example\\share\\app.exe')).toBe(true)
    expect(isUncPath('file://attacker.example/share/app.exe')).toBe(true)
    expect(isUncPath('http://attacker.example/icon.ico')).toBe(true)
    expect(isUncPath('https://attacker.example/icon.ico')).toBe(true)
    expect(isUncPath('ftp://attacker.example/app.exe')).toBe(true)
    expect(isUncPath('webdav://attacker.example/app.exe')).toBe(true)
    expect(isUncPath('C:\\Program Files\\Glossae\\Glossae.exe')).toBe(false)
  })

  it('交叉复检回归：嵌套 YAML 数组无损回写、Undici cause 重定向不重试、429 不超总预算、孤立花括号+引号恢复及未来版本运行期只读锁', async () => {
    // 1. Obsidian 嵌套行内数组回写不破坏为逗号字符串或 [object Object]
    const nestedNote = [
      '---',
      'glossae_id: obs-nested',
      'matrix: [[1, 2], [3, 4]]',
      'items: [[{a: 1}]]',
      '---',
      GLOSSAE_BLOCK_BEGIN,
      '旧内容',
      GLOSSAE_BLOCK_END,
    ].join('\n')
    const mergedNested = mergeObsidianManagedNote(
      nestedNote,
      makeGlossaryEntry({ id: 'obs-nested', coreMeaning: '新释义' }),
    )
    expect(mergedNested.ok).toBe(true)
    if (mergedNested.ok) {
      expect(mergedNested.content).toContain('- [1, 2]')
      expect(mergedNested.content).toContain('- [3, 4]')
      expect(mergedNested.content).toContain('- [{a: 1}]')
      expect(mergedNested.content).not.toContain('[object Object]')
      expect(mergedNested.content).not.toContain('"1,2"')
    }

    // 2. Undici 风格 TypeError("fetch failed", { cause: Error("unexpected redirect") }) 仅发 1 次即中止
    let redirectCalls = 0
    const redirectFetch = vi.fn(async () => {
      redirectCalls += 1
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
      err.cause = new Error('unexpected redirect')
      throw err
    }) as unknown as typeof fetch
    await expect(
      fetchWithRetryAndTimeout({
        url: 'https://api.example.com/v1/chat/completions',
        init: { method: 'POST' },
        options: { fetchImpl: redirectFetch, maxNetworkRetries: 3, totalTimeoutMs: 5000 },
      }),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_BAD_REQUEST' } })
    expect(redirectCalls).toBe(1)

    // 3. HTTP 429 的 Retry-After 超过剩余总预算时立即返回 429 响应，不睡满超预算
    let rateLimitCalls = 0
    const rateLimitFetch = vi.fn(async () => {
      rateLimitCalls += 1
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '10' },
      })
    }) as unknown as typeof fetch
    const rlStart = performance.now()
    const rlRes = await fetchWithRetryAndTimeout({
      url: 'https://api.example.com/v1/chat/completions',
      init: { method: 'POST' },
      options: { fetchImpl: rateLimitFetch, maxNetworkRetries: 2, totalTimeoutMs: 120 },
    })
    rlRes.clearTotalTimeout()
    expect(rlRes.response.status).toBe(429)
    expect(rateLimitCalls).toBe(1)
    expect(performance.now() - rlStart).toBeLessThan(800)

    // 4. parser 对前言中“孤立 { + 奇数个 "”能有界重扫恢复后续合法 JSON
    const preambleJson = '注意 { 尺寸 14" 的说明：\n{"coreMeaning":"有效释义","title":"测试"}'
    expect(repairRawJsonLocally(preambleJson)).toBe('{"coreMeaning":"有效释义","title":"测试"}')

    // 5. SettingsService 未来版本运行期只读保护：拒绝 updateSettings 覆写磁盘原文件
    const futureDir = makeTempDir('settings-future-ro')
    const futurePath = path.join(futureDir, 'settings.json')
    const futureRaw = JSON.stringify({ configVersion: 99, language: 'en-US' }, null, 2)
    fs.writeFileSync(futurePath, futureRaw, 'utf8')
    const futureSvc = new SettingsService({ userDataDir: futureDir, secretPort: plainSecretPort })
    expect(() => futureSvc.updateSettings({ language: 'zh-CN' })).toThrow()
    expect(fs.readFileSync(futurePath, 'utf8')).toBe(futureRaw)

    // 6. applyUsageFailure 支持记录失败前的部分 Token 消耗而不虚增 successRequests
    const failedStats = applyUsageFailure(undefined, 'prof-1', {
      promptTokens: 320,
      completionTokens: 80,
      estimated: false,
    })
    expect(failedStats.totalRequests).toBe(1)
    expect(failedStats.successRequests).toBe(0)
    expect(failedStats.failedRequests).toBe(1)
    expect(failedStats.totalTokens).toBe(400)
  })
})
