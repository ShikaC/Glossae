import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AnswerPayload,
  GlossaryEntry,
  ObsidianSettings,
  ProviderRequest,
  SinkReport,
} from '@contracts/types'
import type { PermissionPort, ProviderPort, SecretPort, WindowPort } from '@core/ports/index'
import { createAppIpcRouter } from '@main/ipc/handlers'
import { KnowledgeService } from '@main/services/knowledge'
import { RequestPipelineService } from '@main/services/requests'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'
import { appendJsonlLineSync, readJsonlLatestWinsSync } from '@main/storage/jsonl-store'
import { ObsidianSinkAdapter } from '@main/storage/obsidian-sink'
import { SqliteGlossaryIndex } from '@main/storage/sqlite-index'

class FakeSecretPort implements SecretPort {
  isAvailable(): boolean {
    return true
  }
  encrypt(plaintext: string): string {
    return `enc::${Buffer.from(plaintext, 'utf8').toString('base64')}`
  }
  decrypt(ciphertext: string): string {
    return Buffer.from(ciphertext.slice(5), 'base64').toString('utf8')
  }
}

class FakePermissionPort implements PermissionPort {
  getStatus() {
    return { accessibility: 'granted' as const, screen: 'granted' as const }
  }
  async request() {
    return this.getStatus()
  }
}

class FakeWindowPort implements WindowPort {
  async activateWindow() {
    return true
  }
  async getActiveWindow() {
    return null
  }
}

const tempDirs: string[] = []
const servicesToClose: KnowledgeService[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createConfiguredSettings(
  userDataDir: string,
  options?: {
    obsidianVaultPath?: string | null
    obsidianEnabled?: boolean
    sqliteEnabled?: boolean
  },
): SettingsService {
  const settings = new SettingsService({
    userDataDir,
    secretPort: new FakeSecretPort(),
  })
  settings.updateSettings({
    onboardingCompleted: true,
    profiles: [
      {
        id: 'p1',
        name: 'Mock GPT',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:9999/v1',
        model: 'mock-gpt',
        contextWindow: 16384,
        maxOutputTokens: 2048,
        vision: false,
        temperature: 0.3,
        jsonMode: true,
      },
    ],
    activeProfileId: 'p1',
    knowledge: {
      draftRetentionDays: 7,
      obsidian: {
        enabled: options?.obsidianEnabled ?? false,
        vaultPath: options?.obsidianVaultPath ?? null,
        folder: 'Glossae',
        fileNameTemplate: '{{term}}.md',
      },
      sqlite: {
        enabled: options?.sqliteEnabled ?? true,
      },
    },
  })
  return settings
}

function makeSampleAnswer(overrides?: Partial<AnswerPayload>): AnswerPayload {
  return {
    title: 'muse',
    kind: 'term',
    coreMeaning: '论坛语境下的编程大模型代号。',
    keyPoints: ['支持长上下文'],
    evidenceSpan: '大家都在讨论 muse 写代码',
    confidence: 'high',
    alternatives: ['灵感女神'],
    domain: 'linux.do',
    ...overrides,
  }
}

afterEach(() => {
  while (servicesToClose.length > 0) {
    servicesToClose.pop()?.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('M4 集成测试：草稿生命周期、多目标持久化、崩溃恢复、Obsidian 保护与 FTS5 检索', () => {
  it('AC-08 / AC-13 / AC-27 / AC-38 / AC-72: 完整审核入库、重复合并修订、Obsidian 未托管文件保护与 OCR 零落盘', () => {
    const userDataDir = makeTempDir('glossae-m4-kb-')
    const vaultDir = makeTempDir('glossae-m4-vault-')

    // 预先放入一份未托管用户笔记 Glossae/muse.md，验证绝不覆盖
    const managedSubdir = path.join(vaultDir, 'Glossae')
    fs.mkdirSync(managedSubdir, { recursive: true })
    const unmanagedNotePath = path.join(managedSubdir, 'muse.md')
    fs.writeFileSync(unmanagedNotePath, '# 我的手工笔记\n请绝不要覆盖我。\n', 'utf8')

    const settingsService = createConfiguredSettings(userDataDir, {
      obsidianVaultPath: vaultDir,
      obsidianEnabled: true,
      sqliteEnabled: true,
    })

    const sinkEvents: SinkReport[] = []
    const kb = new KnowledgeService({
      userDataDir,
      settingsService,
      onSinkStatus: (r) => sinkEvents.push(r),
    })
    servicesToClose.push(kb)
    kb.initializeAndRecover()

    // 回归校验：SettingsService.knowledgeStatusProvider 与 KnowledgeService.getStatus() 无循环调用
    let wiredKb: KnowledgeService | null = null
    const wiredSettings = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
      knowledgeStatusProvider: () =>
        wiredKb?.getStatus() ?? {
          jsonlPath: '',
          jsonlOk: true,
          draftStoreOk: true,
          sinkRetryOk: true,
          sqliteEnabled: true,
          sqlitePath: '',
          indexVersion: 0,
          entryCount: 0,
          draftCount: 0,
          incompleteSinkCount: 0,
          lastRebuiltAt: null,
        },
    })
    wiredKb = kb
    expect(wiredSettings.getSettingsView().knowledgeStatus.entryCount).toBe(0)

    // 1. 生成自动草稿（附带 ocrText，验证绝不落盘），此时 JSONL / SQLite / Obsidian 均无新增
    const draft1 = kb.createAutoDraft({
      action: 'explain',
      answer: makeSampleAnswer({ ocrText: 'SENSITIVE_OCR_MUST_NOT_BE_PERSISTED' }),
      selectionFallbackTerm: 'muse',
      baseRequestId: 'req-1',
      sourceRequestId: 'req-1',
      sourceApp: 'Safari',
      sourceTitle: 'Linux.do',
      sourceUrl: 'https://example.com/t/1',
      capturedAt: '2026-12-01T08:00:00.000Z',
      model: 'mock-gpt',
    })
    expect(draft1.status).toBe('draft')
    expect(kb.listEntries({ limit: 50, offset: 0 })).toHaveLength(0)

    const draftsDisk = fs.readFileSync(path.join(userDataDir, 'drafts.jsonl'), 'utf8')
    expect(draftsDisk).not.toContain('SENSITIVE_OCR_MUST_NOT_BE_PERSISTED')

    // 2. 确认入库 → 三个目标全部成功，未托管 muse.md 保持原样，新建 muse (linux.do).md
    const approve1 = kb.approveDrafts([draft1.id])
    expect(approve1.invalid).toHaveLength(0)
    expect(approve1.skipped).toBe(0)
    expect(approve1.reports).toHaveLength(1)
    expect(approve1.reports[0]?.results.map((r) => `${r.sink}:${r.status}`)).toEqual([
      'jsonl:ok',
      'obsidian:ok',
      'sqlite:ok',
    ])
    expect(fs.readFileSync(unmanagedNotePath, 'utf8')).toBe('# 我的手工笔记\n请绝不要覆盖我。\n')

    const managedNotePath = path.join(managedSubdir, 'muse (linux.do).md')
    expect(fs.existsSync(managedNotePath)).toBe(true)
    const managedContent = fs.readFileSync(managedNotePath, 'utf8')
    expect(managedContent).toContain('glossae_id:')
    expect(managedContent).toContain('<!-- glossae:begin -->')
    expect(managedContent).not.toContain('SENSITIVE_OCR_MUST_NOT_BE_PERSISTED')

    // 用户在托管笔记添加自定义 frontmatter 键与托管块外正文
    const customizedNote = managedContent
      .replace('---\n', '---\nmy_custom_key: keep-me\n')
      .concat('\n## 手动补充\n不要丢弃。\n')
    fs.writeFileSync(managedNotePath, customizedNote, 'utf8')

    // 3. 再次出现同词同域草稿：命中 duplicateOf，默认 merge；改写核心含义后确认写入产生 1 条 revision
    const draft2 = kb.createAutoDraft({
      action: 'explain',
      answer: makeSampleAnswer({
        evidenceSpan: '第二条证据片段',
        coreMeaning: '模型返回的另一句解释',
      }),
      selectionFallbackTerm: 'muse',
      baseRequestId: 'req-2',
      sourceRequestId: 'req-2',
      sourceApp: 'Chrome',
      sourceTitle: 'Linux.do #2',
      sourceUrl: 'https://example.com/t/2',
      capturedAt: '2026-12-02T09:00:00.000Z',
      model: 'mock-gpt',
    })
    expect(draft2.duplicateOf).toBe(approve1.reports[0]!.entryId)
    expect(draft2.mergeMode).toBe('merge')

    const edited2 = kb.updateDraft(draft2.id, {
      coreMeaning: '用户人工修订后的核心含义',
    })
    expect(edited2.duplicateOf).toBe(approve1.reports[0]!.entryId)

    const approve2 = kb.approveDrafts([draft2.id])
    expect(approve2.reports[0]?.results.every((r) => r.status === 'ok')).toBe(true)

    const entry = kb.getEntry(approve1.reports[0]!.entryId)
    expect(entry.occurrences).toHaveLength(2)
    expect(entry.revisions).toHaveLength(1)
    expect(entry.revisions[0]?.newCoreMeaning).toBe('用户人工修订后的核心含义')

    // 验证 Obsidian 合并保留用户自定义键与外部正文并生成 .bak
    const afterMergeMd = fs.readFileSync(managedNotePath, 'utf8')
    expect(afterMergeMd).toContain('my_custom_key: keep-me')
    expect(afterMergeMd).toContain('## 手动补充')
    expect(afterMergeMd).toContain('用户人工修订后的核心含义')
    expect(afterMergeMd).toContain('第二条证据片段')
    expect(fs.existsSync(`${managedNotePath}.bak`)).toBe(true)

    // 4. SQLite FTS5 检索与多标签领域筛选
    const multiTagDraft = kb.createAutoDraft({
      action: 'explain',
      answer: makeSampleAnswer({
        title: 'CoT',
        coreMeaning: '思维链提示技术。',
        domain: 'linux.do, AI',
      }),
      selectionFallbackTerm: 'CoT',
      baseRequestId: 'req-cot',
      sourceRequestId: 'req-cot',
      sourceApp: 'Chrome',
      sourceTitle: 'AI 帖子',
      sourceUrl: null,
      capturedAt: '2026-12-03T08:00:00.000Z',
      model: 'mock-gpt',
    })
    kb.approveDrafts([multiTagDraft.id])

    const foundBySingleTag = kb.searchEntries('', 'AI')
    expect(foundBySingleTag).toHaveLength(1)
    expect(foundBySingleTag[0]?.term).toBe('CoT')

    const found = kb.searchEntries('修订后的核心含义', 'linux.do')
    expect(found).toHaveLength(1)
    expect(found[0]?.id).toBe(entry.id)
    expect(fs.readFileSync(path.join(userDataDir, 'glossary.jsonl'), 'utf8')).not.toContain(
      'SENSITIVE_OCR_MUST_NOT_BE_PERSISTED',
    )
    expect(sinkEvents.length).toBeGreaterThanOrEqual(2)
  })

  it('AC-14 / AC-17 / AC-42 / AC-60 / AC-68: 审核校验、批量确认、停用目标分母与既有词条重新审核', () => {
    const userDataDir = makeTempDir('glossae-m4-batch-')
    const settingsService = createConfiguredSettings(userDataDir, {
      obsidianEnabled: false,
      sqliteEnabled: false,
    })
    const kb = new KnowledgeService({ userDataDir, settingsService })
    servicesToClose.push(kb)
    kb.initializeAndRecover()

    const draftIds: string[] = []
    for (let i = 0; i < 10; i += 1) {
      const d = kb.createAutoDraft({
        action: 'explain',
        answer: makeSampleAnswer({ title: `term-${i}`, domain: 'docs' }),
        selectionFallbackTerm: `term-${i}`,
        baseRequestId: `b-${i}`,
        sourceRequestId: `b-${i}`,
        sourceApp: 'Chrome',
        sourceTitle: 'Docs',
        sourceUrl: null,
        capturedAt: '2026-12-01T10:00:00.000Z',
        model: 'mock-gpt',
      })
      draftIds.push(d.id)
    }

    // 把第 0 条改为空术语以触发字段校验错误，验证不阻断其余 9 条
    kb.updateDraft(draftIds[0]!, { term: '   ' })

    const batchRes = kb.approveDrafts([...draftIds, 'non-existent-id'])
    expect(batchRes.invalid).toHaveLength(1)
    expect(batchRes.invalid[0]?.field).toBe('term')
    expect(batchRes.invalid[0]?.code).toBe('E_REVIEW_INVALID')
    expect(batchRes.skipped).toBe(1)
    expect(batchRes.reports).toHaveLength(9)
    // AC-60：Obsidian 与 SQLite 均停用时，目标集合只含 jsonl
    expect(batchRes.reports[0]?.results.map((r) => r.sink)).toEqual(['jsonl'])

    // AC-42：原地编辑已有词条（可修改领域标签与核心含义）：不虚增出现次数、保留同一 entryId 并追加修订历史
    const entry1Id = batchRes.reports[0]!.entryId
    const entry1Before = kb.getEntry(entry1Id)
    const { draftId: editDraftId, draft: editDraftView } = kb.createDraftFromEntry(entry1Id)
    expect(editDraftView.editingEntryId).toBe(entry1Id)
    const afterInPlaceUpdate = kb.updateDraft(editDraftId, {
      domain: 'edited-domain',
      coreMeaning: '原地编辑后的释义内容',
    })
    expect(afterInPlaceUpdate.duplicateOf).toBe(entry1Id)
    expect(afterInPlaceUpdate.mergeMode).toBe('merge')
    const editApprove = kb.approveDrafts([editDraftId])
    expect(editApprove.invalid).toHaveLength(0)
    expect(editApprove.reports).toHaveLength(1)
    expect(editApprove.reports[0]?.entryId).toBe(entry1Id)
    const entry1After = kb.getEntry(entry1Id)
    expect(entry1After.domain).toBe('edited-domain')
    expect(entry1After.coreMeaning).toBe('原地编辑后的释义内容')
    expect(entry1After.occurrences).toHaveLength(entry1Before.occurrences.length)
    expect(entry1After.revisions).toHaveLength(entry1Before.revisions.length + 1)

    // AC-42：从已收录条目切换为新建独立条目；保留同领域应拒绝，修改领域后允许新建独立条目
    const { draftId: fromEntryDraftId } = kb.createDraftFromEntry(entry1Id)
    kb.updateDraft(fromEntryDraftId, { mergeMode: 'create' })
    const badCreate = kb.approveDrafts([fromEntryDraftId])
    expect(badCreate.invalid).toHaveLength(1)
    expect(badCreate.invalid[0]?.field).toBe('domain')

    const afterDomainChange = kb.updateDraft(fromEntryDraftId, { domain: 'another-domain' })
    expect(afterDomainChange.duplicateOf).toBeNull()
    expect(afterDomainChange.mergeMode).toBe('create')
    const okCreate = kb.approveDrafts([fromEntryDraftId])
    expect(okCreate.reports).toHaveLength(1)
    expect(kb.listEntries({ limit: 50, offset: 0 })).toHaveLength(10)
  })

  it('AC-37 / AC-63 / AC-69: JSONL 失败隔离、Obsidian blocked 停止重试、崩溃恢复重放与损坏文件恢复', () => {
    const userDataDir = makeTempDir('glossae-m4-crash-')
    const vaultDir = makeTempDir('glossae-m4-crash-vault-')
    const settingsService = createConfiguredSettings(userDataDir, {
      obsidianVaultPath: vaultDir,
      obsidianEnabled: true,
      sqliteEnabled: true,
    })

    // 1. 模拟 JSONL 写入失败：不得触碰 Obsidian 与 SQLite，草稿迁移为 failed
    let failJsonl = true
    let obsidianCalls = 0
    let sqliteCalls = 0
    const kb1 = new KnowledgeService({
      userDataDir,
      settingsService,
      appendGlossaryEntry: (entry) => {
        if (failJsonl) throw new Error('disk full')
        fs.appendFileSync(path.join(userDataDir, 'glossary.jsonl'), `${JSON.stringify(entry)}\n`)
      },
      writeObsidianEntry: () => {
        obsidianCalls += 1
      },
      upsertSqliteEntry: () => {
        sqliteCalls += 1
      },
    })
    servicesToClose.push(kb1)
    kb1.initializeAndRecover()

    const dFail = kb1.createAutoDraft({
      action: 'explain',
      answer: makeSampleAnswer({ title: 'isolation-term' }),
      selectionFallbackTerm: 'isolation-term',
      baseRequestId: 'iso-1',
      sourceRequestId: 'iso-1',
      sourceApp: null,
      sourceTitle: null,
      sourceUrl: null,
      capturedAt: '2026-12-01T10:00:00.000Z',
      model: 'mock-gpt',
    })

    const failApprove = kb1.approveDrafts([dFail.id])
    expect(obsidianCalls).toBe(0)
    expect(sqliteCalls).toBe(0)
    expect(kb1.getDraft(dFail.id).status).toBe('failed')
    expect(failApprove.reports[0]?.results.find((r) => r.sink === 'jsonl')?.retryQueued).toBe(true)

    // 恢复 JSONL 并手动 retrySink：成功后继续写入 Obsidian 与 SQLite，最终草稿迁移为 written
    failJsonl = false
    const retried = kb1.retrySink(failApprove.reports[0]!.entryId)
    expect(retried.results.every((r) => r.status === 'ok')).toBe(true)
    expect(obsidianCalls).toBe(1)
    expect(sqliteCalls).toBe(1)
    expect(kb1.getDraft(dFail.id).status).toBe('written')

    // 2. 模拟 Obsidian 失败 -> partial -> 停止重试(blocked) -> 结束处理(rejected) 保留 JSONL 条目
    const kb2 = new KnowledgeService({
      userDataDir,
      settingsService,
      writeObsidianEntry: () => {
        throw new Error('vault locked')
      },
    })
    servicesToClose.push(kb2)
    kb2.initializeAndRecover()

    const dPartial = kb2.createAutoDraft({
      action: 'explain',
      answer: makeSampleAnswer({ title: 'partial-term' }),
      selectionFallbackTerm: 'partial-term',
      baseRequestId: 'part-1',
      sourceRequestId: 'part-1',
      sourceApp: null,
      sourceTitle: null,
      sourceUrl: null,
      capturedAt: '2026-12-01T10:00:00.000Z',
      model: 'mock-gpt',
    })
    const partialRes = kb2.approveDrafts([dPartial.id])
    const partialEntryId = partialRes.reports[0]!.entryId
    expect(kb2.getDraft(dPartial.id).status).toBe('partial')

    // partial 且仍有 failed 目标时，批量 reject 必须保护并跳过
    const blockedReject = kb2.rejectDraftsBatch([dPartial.id, dFail.id])
    expect(blockedReject.rejected).toBe(0)
    expect(blockedReject.skips).toEqual([
      { draftId: dPartial.id, reason: 'partialProtected' },
      { draftId: dFail.id, reason: 'notRejectable' },
    ])

    // 停止重试后 obsidian 变为 blocked，随后允许结束处理并保留 JSONL 条目
    const stopped = kb2.stopRetry(partialEntryId)
    expect(stopped.results.find((r) => r.sink === 'obsidian')?.status).toBe('blocked')
    const finished = kb2.rejectDraft(dPartial.id)
    expect(finished.status).toBe('rejected')
    expect(kb2.getEntry(partialEntryId).term).toBe('partial-term')

    // 3. 损坏 sink-retry.json + 中间损坏行 + 尾部半行重启恢复 + draft:purge
    fs.writeFileSync(path.join(userDataDir, 'sink-retry.json'), '{corrupt json', 'utf8')
    fs.appendFileSync(
      path.join(userDataDir, 'glossary.jsonl'),
      '{corrupt middle line\n{"half":',
      'utf8',
    )
    const kb3 = new KnowledgeService({ userDataDir, settingsService })
    servicesToClose.push(kb3)
    const recoveredStatus = kb3.initializeAndRecover()
    expect(recoveredStatus.jsonlOk).toBe(false)
    expect(recoveredStatus.sinkRetryOk).toBe(true)
    expect(fs.readdirSync(userDataDir).some((f) => f.startsWith('sink-retry.corrupt-'))).toBe(true)

    const purgeRes = kb3.purgeDrafts([dFail.id, dPartial.id, 'missing-draft'])
    expect(purgeRes.purged).toBe(2)
    expect(purgeRes.skips).toEqual([{ draftId: 'missing-draft', reason: 'notFound' }])
  })

  it('AC-02 / AC-51 / AC-54 / AC-57 / AC-63: 术语回灌注入提示词、draft:createRevision 复用规则与非审核窗拒绝写通道', async () => {
    const userDataDir = makeTempDir('glossae-m4-pipeline-')
    const settingsService = createConfiguredSettings(userDataDir, {
      obsidianEnabled: false,
      sqliteEnabled: true,
    })

    const kb = new KnowledgeService({ userDataDir, settingsService })
    servicesToClose.push(kb)
    kb.initializeAndRecover()

    // 预先入库一条术语用于检验 AC-02 回灌注入
    const seedDraft = kb.createAutoDraft({
      action: 'explain',
      answer: makeSampleAnswer({
        title: 'voxi',
        coreMeaning: '团队内部语音转写微服务。',
        domain: 'infra',
        evidenceSpan: 'voxi 延迟降低',
      }),
      selectionFallbackTerm: 'voxi',
      baseRequestId: 'seed-1',
      sourceRequestId: 'seed-1',
      sourceApp: 'Slack',
      sourceTitle: 'PRIVATE_WINDOW_TITLE',
      sourceUrl: null,
      capturedAt: '2026-12-01T08:00:00.000Z',
      model: 'mock-gpt',
    })
    kb.approveDrafts([seedDraft.id])

    // 验证 AC-51：停用 SQLite 时依然能回退 JSONL 检索，重新启用后可重建索引
    settingsService.updateSettings({
      knowledge: {
        draftRetentionDays: 7,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: false },
      },
    })
    expect(kb.searchEntries('语音转写')).toHaveLength(1)
    settingsService.updateSettings({
      knowledge: {
        draftRetentionDays: 7,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: true },
      },
    })
    const rebuiltStatus = kb.rebuildIndex()
    expect(rebuiltStatus.sqliteEnabled).toBe(true)
    expect(rebuiltStatus.entryCount).toBe(1)

    // 捕获发送给模型的 Prompt 验证 [用户术语表] 回灌，且不含 PRIVATE_WINDOW_TITLE
    const capturedPrompts: ProviderRequest[] = []
    let callCount = 0
    const providerPort: ProviderPort = {
      async *stream(req) {
        capturedPrompts.push(req)
        callCount += 1
        const ans: AnswerPayload =
          callCount === 1
            ? {
                title: 'voxi',
                kind: 'term',
                coreMeaning: '首轮解释：voxi 服务。',
                keyPoints: ['低延迟'],
                evidenceSpan: 'voxi',
                confidence: 'high',
                alternatives: [],
                domain: 'infra',
              }
            : {
                title: 'voxi',
                kind: 'term',
                coreMeaning: '追问修正：voxi 是新版语音网关。',
                keyPoints: ['支持流式识别'],
                evidenceSpan: 'voxi',
                confidence: 'high',
                alternatives: [],
                domain: 'infra',
              }
        yield { type: 'text', text: JSON.stringify(ans) }
        yield { type: 'done' }
      },
      async listModels() {
        return ['mock-gpt']
      },
      async test() {
        return { ok: true, latencyMs: 5 }
      },
    }

    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    const createdDraftEvents: Array<{ requestId: string; draftId?: string }> = []
    let latestRequestId = ''
    let doneCount = 0
    let doneResolver: (() => void) | null = null

    const pipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort,
      windowPort: new FakeWindowPort(),
      knowledgeService: kb,
      callbacks: {
        openResultPanel: (payload) => {
          latestRequestId = payload.requestId
        },
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: () => {
          doneCount += 1
          doneResolver?.()
        },
        sendAiError: () => {
          doneResolver?.()
        },
        sendDraftCreated: (payload) => {
          createdDraftEvents.push({
            requestId: payload.requestId,
            ...('draft' in payload ? { draftId: payload.draft.id } : {}),
          })
        },
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
      },
    })

    const router = createAppIpcRouter({
      userDataDir,
      settingsService,
      permissionPort: new FakePermissionPort(),
      providerPort,
      selectionService,
      requestPipeline: pipeline,
      knowledgeService: kb,
      openSettingsWindow: () => undefined,
      writeClipboardText: () => undefined,
      openExternal: async () => undefined,
      openPath: async () => '',
      pickDirectory: async () => null,
    })

    // 模拟选区并执行首轮解释
    selectionService.handleSelectionDetected({
      id: 'sel-voxi',
      text: 'voxi',
      sourceApp: 'Safari',
      windowTitle: 'Infra Doc',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })

    const waitTurn = () =>
      new Promise<void>((resolve) => {
        doneResolver = resolve
      })

    const p1 = waitTurn()
    const firstReqId = pipeline.runToolbarAction({ actionId: 'explain', selectionId: 'sel-voxi' })
    pipeline.handleResultReady(firstReqId)
    await p1
    expect(doneCount).toBe(1)

    // 验证 AC-02 术语回灌生效且不泄漏 sourceTitle
    const firstPromptText = capturedPrompts[0]?.messages.map((m) => m.content).join('\n') ?? ''
    expect(firstPromptText).toContain('[用户术语表]')
    expect(firstPromptText).toContain('团队内部语音转写微服务')
    expect(firstPromptText).not.toContain('PRIVATE_WINDOW_TITLE')

    // 首轮自动生成 1 条草稿
    expect(createdDraftEvents).toHaveLength(1)
    const autoDraftId = createdDraftEvents[0]!.draftId!

    // 发起追问：追问绝不自动创建草稿，调用 draft:createRevision 复用首轮 draft 并刷新内容
    const p2 = waitTurn()
    const followUpId = pipeline.followUp({ baseRequestId: firstReqId, instruction: '更详细说明' })
    pipeline.handleResultReady(followUpId)
    await p2
    expect(latestRequestId).toBe(followUpId)
    expect(createdDraftEvents).toHaveLength(1)

    const revRes = await router.dispatch(
      'draft:createRevision',
      { requestId: followUpId },
      { senderId: 1, surface: 'result' },
    )
    expect(revRes.ok).toBe(true)
    if (revRes.ok) {
      expect(revRes.data.draftId).toBe(autoDraftId)
      const reused = kb.getDraft(autoDraftId)
      expect(reused.draftKind).toBe('revision')
      expect(reused.sourceRequestId).toBe(followUpId)
      expect(reused.review.coreMeaning).toContain('追问修正')
    }

    // AC-57：非审核窗口调用 draft:update 与 draft:reject 必须被拒绝
    const forbiddenUpdate = await router.dispatch(
      'draft:update',
      { draftId: autoDraftId, patch: { term: 'hacked' } },
      { senderId: 2, surface: 'settings' },
    )
    expect(forbiddenUpdate.ok).toBe(false)
    if (!forbiddenUpdate.ok) {
      expect(forbiddenUpdate.error.code).toBe('E_CONTRACT_INVALID')
    }

    const forbiddenReject = await router.dispatch(
      'draft:reject',
      { draftId: autoDraftId },
      { senderId: 3, surface: 'knowledge' },
    )
    expect(forbiddenReject.ok).toBe(false)
    if (!forbiddenReject.ok) {
      expect(forbiddenReject.error.code).toBe('E_CONTRACT_INVALID')
    }

    // 关闭结果面板后调用 draft:createRevision 返回 E_REQUEST_NOT_FOUND
    pipeline.closeResult(followUpId)
    const afterCloseRev = await router.dispatch(
      'draft:createRevision',
      { requestId: followUpId },
      { senderId: 1, surface: 'result' },
    )
    expect(afterCloseRev.ok).toBe(false)
    if (!afterCloseRev.ok) {
      expect(afterCloseRev.error.code).toBe('E_REQUEST_NOT_FOUND')
    }
  })

  it('开启 autoApproveHighConfidence 后，high 置信度自动入库，medium 与未核验证据保留在待审核队列', async () => {
    const userDataDir = makeTempDir('glossae-m4-auto-approve-')
    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    settingsService.updateSettings({
      profiles: [
        {
          id: 'p-auto',
          name: 'AutoApprove Model',
          protocol: 'openai',
          baseUrl: 'https://api.example.com/v1',
          model: 'mock-gpt',
          contextWindow: 16384,
          maxOutputTokens: 2048,
          vision: false,
          temperature: 0.2,
          jsonMode: true,
        },
      ],
      activeProfileId: 'p-auto',
      apiKeyWrites: [{ profileId: 'p-auto', apiKey: 'sk-auto-approve-1234' }],
      knowledge: {
        draftRetentionDays: 7,
        autoApproveHighConfidence: true,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: true },
      },
    })

    const kb = new KnowledgeService({ userDataDir, settingsService })
    servicesToClose.push(kb)
    kb.initializeAndRecover()

    const queuedAnswers: AnswerPayload[] = [
      {
        title: 'Muse',
        kind: 'term',
        coreMeaning: 'Muse 是 Meta 推出的个人 AI agent 产品。',
        keyPoints: ['支持日常任务自动化'],
        evidenceSpan: 'Muse',
        confidence: 'high',
        alternatives: [],
        domain: 'LINUX DO, AI',
        site: 'LINUX DO',
      },
      {
        title: 'Nebula',
        kind: 'term',
        coreMeaning: 'Nebula 可能指某款内部测试代号。',
        keyPoints: [],
        evidenceSpan: 'Nebula',
        confidence: 'medium',
        alternatives: [],
        domain: 'AI',
      },
      {
        title: 'Phantom',
        kind: 'term',
        coreMeaning: 'Phantom 是一段未在原文中出现的幻觉释义。',
        keyPoints: [],
        evidenceSpan: '完全不存在于原文中的捏造证据片段',
        confidence: 'high',
        alternatives: [],
        domain: 'AI',
      },
      // 证据校验失败后触发的 1 次修复请求仍返回伪造证据，确保 req3 保持 evidenceUnverified 且不消费 req4 的回复
      {
        title: 'Phantom',
        kind: 'term',
        coreMeaning: 'Phantom 是一段未在原文中出现的幻觉释义。',
        keyPoints: [],
        evidenceSpan: '依然不存在于原文中的捏造证据片段',
        confidence: 'high',
        alternatives: [],
        domain: 'AI',
      },
      {
        title: 'TranslatedTerm',
        kind: 'term',
        coreMeaning: '翻译结果不应自动进入术语知识库。',
        keyPoints: [],
        evidenceSpan: 'TranslatedTerm',
        confidence: 'high',
        alternatives: [],
        domain: 'AI',
      },
    ]
    let answerIdx = 0

    const providerPort: ProviderPort = {
      async *stream() {
        const next = queuedAnswers[answerIdx++]!
        yield { type: 'text', text: JSON.stringify(next) }
        yield { type: 'done' }
      },
      async listModels() {
        return ['mock-gpt']
      },
      async test() {
        return { ok: true, latencyMs: 5 }
      },
    }

    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    const createdDrafts: string[] = []
    let settleDone: (() => void) | null = null

    const pipeline = new RequestPipelineService({
      settingsService,
      selectionService,
      providerPort,
      windowPort: new FakeWindowPort(),
      knowledgeService: kb,
      callbacks: {
        openResultPanel: () => undefined,
        closeResultPanel: () => undefined,
        hideToolbar: () => undefined,
        sendAiStarted: () => undefined,
        sendAiDelta: () => undefined,
        sendAiDone: () => {
          settleDone?.()
        },
        sendAiError: () => {
          settleDone?.()
        },
        sendDraftCreated: (payload) => {
          if ('draft' in payload) {
            createdDrafts.push(payload.draft.id)
          }
        },
        writeClipboardText: () => undefined,
        openExternalUrl: async () => undefined,
      },
    })

    // 1. high 置信度 + 有效证据 -> 自动写入知识库（draft 状态变为 written）
    selectionService.handleSelectionDetected({
      id: 'sel-high',
      text: 'Muse',
      sourceApp: 'Chrome',
      windowTitle: 'AI News',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    const wait1 = new Promise<void>((r) => {
      settleDone = r
    })
    const req1 = pipeline.runToolbarAction({ actionId: 'explain', selectionId: 'sel-high' })
    pipeline.handleResultReady(req1)
    await wait1
    await new Promise((r) => setTimeout(r, 30))

    expect(createdDrafts).toHaveLength(1)
    const autoDraftView = kb.getDraft(createdDrafts[0]!)
    expect(autoDraftView.status).toBe('written')
    expect(autoDraftView.autoApproved).toBe(true)
    const museEntries = kb.searchEntries('Muse')
    expect(museEntries).toHaveLength(1)
    expect(museEntries[0]?.autoApproved).toBe(true)
    expect(museEntries[0]?.site).toBe('linux.do')
    expect(museEntries[0]?.domain).toBe('AI')

    // 2. medium 置信度 -> 保留在待审核队列，不自动写入知识库
    selectionService.handleSelectionDetected({
      id: 'sel-med',
      text: 'Nebula',
      sourceApp: 'Chrome',
      windowTitle: 'AI News',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    const wait2 = new Promise<void>((r) => {
      settleDone = r
    })
    const req2 = pipeline.runToolbarAction({ actionId: 'explain', selectionId: 'sel-med' })
    pipeline.handleResultReady(req2)
    await wait2
    await new Promise((r) => setTimeout(r, 30))

    expect(createdDrafts).toHaveLength(2)
    expect(kb.getDraft(createdDrafts[1]!).status).toBe('draft')
    expect(kb.searchEntries('Nebula')).toHaveLength(0)

    // 验证自动收录词条不直接进入术语回灌，避免未人工复核内容污染后续提示词
    expect(kb.lookupFeedbackEntries('Muse')).toHaveLength(0)

    // 3. high 置信度但证据未通过原文校验 -> 保留在待审核队列，不自动入库
    selectionService.handleSelectionDetected({
      id: 'sel-unverified',
      text: 'Phantom',
      sourceApp: 'Chrome',
      windowTitle: 'AI News',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    const wait3 = new Promise<void>((r) => {
      settleDone = r
    })
    const req3 = pipeline.runToolbarAction({ actionId: 'explain', selectionId: 'sel-unverified' })
    pipeline.handleResultReady(req3)
    await wait3
    await new Promise((r) => setTimeout(r, 30))

    expect(createdDrafts).toHaveLength(3)
    expect(kb.getDraft(createdDrafts[2]!).status).toBe('draft')
    expect(kb.searchEntries('Phantom')).toHaveLength(0)

    // 4. 非 explain 动作（如 translate）即使 high 置信度既不自动写入知识库，也不进入待审核草稿队列
    selectionService.handleSelectionDetected({
      id: 'sel-translate',
      text: 'TranslatedTerm',
      sourceApp: 'Chrome',
      windowTitle: 'AI News',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    const wait4 = new Promise<void>((r) => {
      settleDone = r
    })
    const req4 = pipeline.runToolbarAction({ actionId: 'translate', selectionId: 'sel-translate' })
    pipeline.handleResultReady(req4)
    await wait4
    await new Promise((r) => setTimeout(r, 30))

    expect(createdDrafts).toHaveLength(3)
    expect(kb.searchEntries('TranslatedTerm')).toHaveLength(0)

    // 5. 修订草稿二阶段查重：既有条目 domain="GitHub" + site="github.com" 且追问无 site 时保持 dedupeKey 一致并可正常合并入库
    const manualSeed = kb.createManualDraft({
      term: 'Actions',
      domain: 'GitHub',
      site: 'github.com',
      coreMeaning: 'GitHub 提供的内置 CI/CD 工作流服务。',
      keyPoints: ['通过 YAML 定义流水线'],
      evidenceQuote: 'GitHub Actions',
    })
    const seedApprove = kb.approveDrafts([manualSeed.draftId])
    expect(seedApprove.invalid).toHaveLength(0)

    const revRes = kb.createOrUpdateRevisionDraft({
      baseRequestId: 'req-rev-base',
      sourceRequestId: 'req-rev-follow',
      action: 'explain',
      answer: {
        title: 'Actions',
        kind: 'term',
        coreMeaning: 'GitHub 提供的内置自动化与 CI/CD 平台。',
        keyPoints: ['支持矩阵构建与托管 Runner'],
        evidenceSpan: 'Actions',
        confidence: 'high',
        alternatives: [],
        domain: 'GitHub',
      },
      selectionFallbackTerm: 'Actions',
      sourceApp: 'Chrome',
      sourceTitle: 'CI Notes',
      sourceUrl: null,
      capturedAt: new Date().toISOString(),
      model: 'mock-gpt',
    })
    const revApprove = kb.approveDrafts([revRes.draftId])
    expect(revApprove.invalid).toHaveLength(0)
    expect(revApprove.reports).toHaveLength(1)
  })

  it('原地编辑撞键阻断、同毫秒单调 updatedAt、按 draftId 隔离重试记录与停止重试', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T08:00:00.000Z'))

    try {
      const userDataDir = makeTempDir('glossae-kb-integrity-')
      const vaultDir = makeTempDir('glossae-kb-vault-')
      const settingsService = new SettingsService({
        userDataDir,
        secretPort: new FakeSecretPort(),
      })
      const kb = new KnowledgeService({ userDataDir, settingsService })
      servicesToClose.push(kb)
      kb.initializeAndRecover()

      const makeAuto = (term: string, domain: string, meaning: string, reqId: string) =>
        kb.createAutoDraft({
          action: 'explain',
          answer: {
            title: term,
            kind: 'term',
            coreMeaning: meaning,
            keyPoints: ['要点'],
            evidenceSpan: term,
            confidence: 'high',
            alternatives: [],
            domain,
          },
          selectionFallbackTerm: term,
          baseRequestId: reqId,
          sourceRequestId: reqId,
          sourceApp: 'Safari',
          sourceTitle: 'Test',
          sourceUrl: null,
          capturedAt: new Date().toISOString(),
          model: 'gpt-4o-mini',
        })

      // 1. 原地编辑撞键阻止覆盖其他词条
      const dA = makeAuto('Alpha', 'Tech', 'Alpha 原含义', 'req-a')
      const dB = makeAuto('Beta', 'Tech', 'Beta 原含义（不可被覆盖）', 'req-b')
      const entryAId = kb.approveDrafts([dA.id]).reports[0]!.entryId
      const entryBId = kb.approveDrafts([dB.id]).reports[0]!.entryId

      const { draftId: editDraftId } = kb.createDraftFromEntry(entryAId)
      const updatedEdit = kb.updateDraft(editDraftId, { term: 'Beta', domain: 'Tech' })
      expect(updatedEdit.duplicateOf).toBe(entryAId)

      const collision = kb.approveDrafts([editDraftId])
      expect(collision.reports).toHaveLength(0)
      expect(collision.invalid[0]?.code).toBe('E_REVIEW_INVALID')
      expect(kb.getEntry(entryBId).coreMeaning).toBe('Beta 原含义（不可被覆盖）')

      // 2. 冻结时钟同毫秒连续合并保持 updatedAt 严格递增
      const r1 = kb.approveDrafts([makeAuto('Raft', 'Tech', '释义一', 'req-1').id])
      const raftId = r1.reports[0]!.entryId
      const t1 = kb.getEntry(raftId).updatedAt
      kb.approveDrafts([makeAuto('Raft', 'Tech', '释义二', 'req-2').id])
      const t2 = kb.getEntry(raftId).updatedAt
      kb.approveDrafts([makeAuto('Raft', 'Tech', '释义三', 'req-3').id])
      const t3 = kb.getEntry(raftId).updatedAt
      expect(t2 > t1).toBe(true)
      expect(t3 > t2).toBe(true)

      // 3. retryRecords 按 draftId 独立追踪，后续禁用 Obsidian 的成功合并与 stopRetry 行为准确
      settingsService.updateSettings({
        knowledge: {
          ...settingsService.getSettingsView().knowledge,
          obsidian: {
            enabled: true,
            vaultPath: path.join(vaultDir, 'missing-vault'),
            folder: 'Glossae/{{domain}}',
            fileNameTemplate: '{{term}}.md',
          },
        },
      })
      const dFail = makeAuto('Raft', 'Tech', '释义四', 'req-4')
      const resFail = kb.approveDrafts([dFail.id])
      expect(resFail.reports[0]?.results.find((r) => r.sink === 'obsidian')?.retryQueued).toBe(true)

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
      const dNoObs = makeAuto('Raft', 'Tech', '释义五', 'req-5')
      kb.approveDrafts([dNoObs.id])
      expect(
        kb.getSinkStatus(dFail.id)?.results.find((r) => r.sink === 'obsidian')?.retryQueued,
      ).toBe(true)
      expect(kb.getSinkStatus(dNoObs.id)?.results.every((r) => !r.retryQueued)).toBe(true)

      kb.stopRetry(raftId)
      expect(kb.getSinkStatus(dFail.id)?.results.find((r) => r.sink === 'obsidian')?.status).toBe(
        'blocked',
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('retrySink 收敛旧失败合并、去重复验阻断重复创建/改域、重启叠加恢复且终止草稿在 .bak 损坏下不复活', () => {
    const dir = makeTempDir('glossae-kb-retry-')
    let clockMs = Date.parse('2026-12-06T08:00:00.000Z')
    const nextNow = () => {
      clockMs += 1000
      return new Date(clockMs)
    }
    const settingsService = new SettingsService({
      userDataDir: dir,
      secretPort: new FakeSecretPort(),
    })
    settingsService.updateSettings({
      knowledge: {
        draftRetentionDays: 30,
        autoApproveHighConfidence: false,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: false },
      },
    })

    let failJsonl = false
    const svc = new KnowledgeService({
      userDataDir: dir,
      settingsService,
      now: nextNow,
      appendGlossaryEntry: (entry) => {
        if (failJsonl) throw new Error('disk full')
        fs.appendFileSync(path.join(dir, 'glossary.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8')
      },
    })
    servicesToClose.push(svc)
    svc.initializeAndRecover()

    // 1. 连续合并失败后 retrySink 收敛旧版本，防真相源倒退
    const base = svc.createManualDraft({ term: 'RAG', domain: 'AI', coreMeaning: 'V0' })
    const ragId = svc.approveDrafts([base.draftId]).reports[0]!.entryId
    failJsonl = true
    const makeMerge = (meaning: string, reqId: string) => {
      const d = svc.createAutoDraft({
        action: 'explain',
        answer: {
          title: 'RAG',
          kind: 'term',
          coreMeaning: meaning,
          keyPoints: ['要点'],
          evidenceSpan: 'RAG',
          confidence: 'high',
          alternatives: [],
          domain: 'AI',
        },
        selectionFallbackTerm: 'RAG',
        baseRequestId: reqId,
        sourceRequestId: reqId,
        model: 'gpt-4o-mini',
        sourceApp: 'Browser',
        sourceTitle: 'Doc',
        sourceUrl: 'https://example.com',
        capturedAt: nextNow().toISOString(),
      })
      svc.updateDraft(d.id, { coreMeaning: meaning, mergeMode: 'merge' })
      return d
    }
    const d1 = makeMerge('V1 较早修订', 'req-m1')
    const d2 = makeMerge('V2 最新修订', 'req-m2')
    svc.approveDrafts([d1.id])
    svc.approveDrafts([d2.id])

    failJsonl = false
    expect(svc.retrySink(ragId).results.every((r) => r.status === 'ok')).toBe(true)
    const retriedRag = svc.getEntry(ragId)
    expect(retriedRag.coreMeaning).toBe('V2 最新修订')
    // 按时间升序重合并：较早失败的 d1（V1）与 d2（V2）的出现记录与修订历史均完整保留，不再丢失 d1
    expect(retriedRag.occurrences).toHaveLength(3)
    expect(retriedRag.revisions).toHaveLength(2)
    expect(() => svc.retrySink(ragId)).toThrow()

    // 2. 冲突新建草稿被永久终止（retryTerminated=true），即使后续原词条改域且 sink-retry 损坏回退 .bak 也不复活
    failJsonl = true
    const c1 = svc.createManualDraft({ term: 'MCP', domain: 'Agent', coreMeaning: '旧冲突草稿' })
    const c1EntryId = svc.approveDrafts([c1.draftId]).reports[0]!.entryId

    failJsonl = false
    const c2 = svc.createManualDraft({ term: 'MCP', domain: 'Agent', coreMeaning: '权威词条' })
    const c2EntryId = svc.approveDrafts([c2.draftId]).reports[0]!.entryId
    const c1Retry = svc.retrySink(c1EntryId)
    expect(c1Retry.results.find((r) => r.sink === 'jsonl')?.status).toBe('failed')
    expect(svc.getDraft(c1.draftId).retryTerminated).toBe(true)

    const editC2 = svc.createDraftFromEntry(c2EntryId)
    svc.updateDraft(editC2.draftId, { domain: 'Protocol' })
    svc.approveDrafts([editC2.draftId])

    // 原地编辑改域失败后被其他词条抢占，重试时同样被唯一键复验阻断
    const loraBase = svc.createManualDraft({ term: 'LoRA', domain: 'AI', coreMeaning: '低秩微调' })
    const loraId = svc.approveDrafts([loraBase.draftId]).reports[0]!.entryId
    const loraEdit = svc.createDraftFromEntry(loraId)
    svc.updateDraft(loraEdit.draftId, { domain: 'ML', coreMeaning: '改域版' })
    failJsonl = true
    svc.approveDrafts([loraEdit.draftId])
    failJsonl = false
    const loraOther = svc.createManualDraft({
      term: 'LoRA',
      domain: 'ML',
      coreMeaning: '另一条 ML',
    })
    svc.approveDrafts([loraOther.draftId])
    expect(svc.retrySink(loraId).results.find((r) => r.sink === 'jsonl')?.status).toBe('failed')
    expect(svc.listEntries({ query: 'LoRA', domain: 'ML', limit: 20, offset: 0 })).toHaveLength(1)

    // 3. 同一 entryId 同时存在「JSONL 已 ok、Obsidian 失败」与「JSONL 失败」记录时，
    //    批处理重试必须覆盖前者，不能只遍历 JSONL 未落盘的记录。
    let failObsidian = true
    const partialDir = makeTempDir('glossae-kb-retry-partial-')
    let failJsonlForDerived = false
    const partialSettings = createConfiguredSettings(partialDir, {
      obsidianEnabled: true,
      obsidianVaultPath: makeTempDir('glossae-kb-retry-vault-'),
    })
    const partialSvc = new KnowledgeService({
      userDataDir: partialDir,
      settingsService: partialSettings,
      appendGlossaryEntry: (entry) => {
        if (failJsonlForDerived) throw new Error('disk full')
        fs.appendFileSync(
          path.join(partialDir, 'glossary.jsonl'),
          `${JSON.stringify(entry)}\n`,
          'utf8',
        )
      },
      writeObsidianEntry: () => {
        if (failObsidian) throw new Error('vault locked')
      },
    })
    servicesToClose.push(partialSvc)
    partialSvc.initializeAndRecover()

    const derived = partialSvc.createManualDraft({
      term: 'HybridRetry',
      domain: 'AI',
      coreMeaning: '派生目标重试',
    })
    const derivedEntryId = partialSvc.approveDrafts([derived.draftId]).reports[0]!.entryId
    expect(
      partialSvc.getSinkStatus(derived.draftId)?.results.find((r) => r.sink === 'jsonl')?.status,
    ).toBe('ok')
    expect(
      partialSvc.getSinkStatus(derived.draftId)?.results.find((r) => r.sink === 'obsidian')?.status,
    ).toBe('failed')

    const unpersisted = partialSvc.createManualDraft({
      term: 'HybridRetry',
      domain: 'AI',
      coreMeaning: '同词条待落盘修订',
    })
    partialSvc.updateDraft(unpersisted.draftId, { mergeMode: 'merge' })
    // 让待落盘记录的目标集合不含 Obsidian，避免它在重放成功时顺带收敛上面的派生失败记录，
    // 从而确保只有「先重放 JSONL、再补派生目标」的修复路径能让断言通过。
    partialSettings.updateSettings({
      knowledge: {
        draftRetentionDays: 7,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: true },
      },
    })
    failJsonlForDerived = true
    const unpersistedEntryId = partialSvc.approveDrafts([unpersisted.draftId]).reports[0]!.entryId
    expect(unpersistedEntryId).toBe(derivedEntryId)
    expect(
      partialSvc.getSinkStatus(unpersisted.draftId)?.results.find((r) => r.sink === 'jsonl')
        ?.status,
    ).toBe('failed')

    partialSettings.updateSettings({
      knowledge: {
        draftRetentionDays: 7,
        obsidian: {
          enabled: true,
          vaultPath: makeTempDir('glossae-kb-retry-vault-2-'),
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: true },
      },
    })
    failObsidian = false
    failJsonlForDerived = false
    const derivedRetry = partialSvc.retrySink(derivedEntryId)
    expect(derivedRetry.results.find((r) => r.sink === 'obsidian')?.status).toBe('ok')
    expect(partialSvc.getDraft(derived.draftId).status).toBe('written')
    expect(partialSvc.getDraft(unpersisted.draftId).status).not.toBe('failed')

    // 注入损坏 sink-retry.json + 过期 .bak（残留 c1），验证重启不复活 c1
    const sinkRetryPath = path.join(dir, 'sink-retry.json')
    fs.writeFileSync(
      `${sinkRetryPath}.bak`,
      JSON.stringify([
        {
          entryId: c1EntryId,
          draftId: c1.draftId,
          snapshot: {
            ...svc.getEntry(c2EntryId),
            id: c1EntryId,
            term: 'MCP',
            normalizedTerm: 'mcp',
            domain: 'Agent',
            coreMeaning: '旧冲突草稿',
            draftId: c1.draftId,
          },
          targets: [{ sink: 'jsonl', status: 'failed', attempts: 1 }],
          createdAt: nextNow().toISOString(),
          updatedAt: nextNow().toISOString(),
        },
      ]),
      'utf8',
    )
    fs.writeFileSync(sinkRetryPath, '{broken json', 'utf8')
    svc.close()

    const svcReopened = new KnowledgeService({ userDataDir: dir, settingsService, now: nextNow })
    servicesToClose.push(svcReopened)
    svcReopened.initializeAndRecover()
    expect(svcReopened.getDraft(c1.draftId).retryTerminated).toBe(true)
    expect(
      svcReopened.listEntries({ query: 'MCP', limit: 10, offset: 0 }).map((e) => e.domain),
    ).toEqual(['Protocol'])
  })

  it('SQLite 版本升级延迟提交、损坏自愈、中文多词查询、分页越界保护、JSONL 尾换行补齐与 Obsidian 目录碰撞回退', () => {
    const dir = makeTempDir('glossae-storage-edge-')
    const dbPath = path.join(dir, 'glossary.db')

    // 1. user_version 在 rebuild() 提交前不提前递增
    const rawDb = new Database(dbPath)
    rawDb.pragma('user_version = 1')
    rawDb.close()
    const idx1 = new SqliteGlossaryIndex(dbPath)
    expect(idx1.open()).toEqual({ ok: true, needsRebuild: true })
    idx1.close()
    const idx2 = new SqliteGlossaryIndex(dbPath)
    expect(idx2.open()).toEqual({ ok: true, needsRebuild: true })
    idx2.rebuild([])
    idx2.close()
    const idx3 = new SqliteGlossaryIndex(dbPath)
    expect(idx3.open()).toEqual({ ok: true, needsRebuild: false })
    idx3.close()

    // 2. 损坏库头自愈、中文多词命中、分页越界不穿透 LIKE、指纹检测同条数更新
    fs.writeFileSync(dbPath, 'NOT A VALID SQLITE DATABASE HEADER')
    const healIdx = new SqliteGlossaryIndex(dbPath)
    expect(healIdx.open().ok).toBe(false)
    expect(healIdx.resetCorruptDatabase().ok).toBe(true)

    const baseEntry: GlossaryEntry = {
      id: 'e-cjk',
      term: 'B+树数据库索引',
      normalizedTerm: 'b+树数据库索引',
      domain: '系统架构',
      action: 'explain',
      kind: 'term',
      coreMeaning: '用于数据库高效范围查询与索引维护的数据结构',
      keyPoints: [],
      evidenceQuote: '数据库索引',
      alternatives: [],
      confidence: 'high',
      sourceApp: null,
      sourceTitle: null,
      sourceUrl: null,
      capturedAt: '2026-12-06T01:00:00.000Z',
      createdAt: '2026-12-06T01:00:00.000Z',
      reviewedAt: '2026-12-06T01:00:00.000Z',
      updatedAt: '2026-12-06T01:00:00.000Z',
      model: 'gpt-4o',
      draftId: 'd-cjk',
      revisions: [],
      occurrences: [],
    }
    const makeItem = (id: string, term: string): GlossaryEntry => ({
      ...baseEntry,
      id,
      term,
      normalizedTerm: term.toLowerCase(),
      coreMeaning: `${term} 核心定义`,
      evidenceQuote: term,
      draftId: `d-${id}`,
    })
    healIdx.rebuild([
      baseEntry,
      makeItem('e-alpha', 'alpha'),
      makeItem('e-pre-1', 'prealpha1'),
      makeItem('e-pre-2', 'prealpha2'),
    ])
    expect(healIdx.search({ query: '数据库 索引', limit: 10, offset: 0 }).map((e) => e.id)).toEqual(
      ['e-cjk'],
    )
    expect(
      healIdx.search({ query: 'alpha', domain: '系统架构', limit: 10, offset: 0 }).map((e) => e.id),
    ).toEqual(['e-alpha'])
    expect(healIdx.search({ query: 'alpha', domain: '系统架构', limit: 10, offset: 1 })).toEqual([])
    const fp1 = healIdx.getSyncFingerprint()
    healIdx.upsert({ ...baseEntry, updatedAt: '2026-12-06T02:00:00.000Z' })
    expect(healIdx.getSyncFingerprint().maxUpdatedAt).not.toBe(fp1.maxUpdatedAt)
    healIdx.close()

    // 3. JSONL 尾部半行无换行时自动补齐 \n 避免粘连
    const jsonlPath = path.join(dir, 'entries.jsonl')
    fs.writeFileSync(jsonlPath, '{"id":"broken-half-line"', 'utf8')
    appendJsonlLineSync(jsonlPath, { id: 'ok-1', value: 'good' })
    const read = readJsonlLatestWinsSync<{ id: string; value: string }>(jsonlPath, (raw) => {
      if (!raw || typeof raw !== 'object') return null
      const obj = raw as Record<string, unknown>
      return typeof obj.id === 'string' && typeof obj.value === 'string'
        ? { id: obj.id, value: obj.value }
        : null
    })
    expect(read.items.get('ok-1')).toEqual({ id: 'ok-1', value: 'good' })

    // 4. syncSqliteSetting 损坏库自愈重建
    const kbDir = makeTempDir('glossae-sync-sqlite-')
    const settingsService = new SettingsService({
      userDataDir: kbDir,
      secretPort: new FakeSecretPort(),
    })
    settingsService.updateSettings({
      knowledge: { ...settingsService.getKnowledgeSettings(), sqlite: { enabled: false } },
    })
    const kb = new KnowledgeService({ userDataDir: kbDir, settingsService })
    servicesToClose.push(kb)
    kb.initializeAndRecover()
    const acidDraft = kb.createManualDraft({
      term: 'ACID',
      domain: '数据库',
      coreMeaning: '数据库事务四大特性',
    })
    kb.approveDrafts([acidDraft.draftId])
    const dbFile = kb.getStatus().sqlitePath
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    fs.writeFileSync(dbFile, 'CORRUPT_HEADER_BYTES')
    settingsService.updateSettings({
      knowledge: { ...settingsService.getKnowledgeSettings(), sqlite: { enabled: true } },
    })
    const syncStatus = kb.syncSqliteSetting(true)
    expect(syncStatus.sqliteEnabled).toBe(true)
    expect(syncStatus.lastRebuiltAt).not.toBeNull()
    expect(kb.searchEntries('ACID').map((e) => e.term)).toContain('ACID')

    // 5. Obsidian 同名目录碰撞回退 + 带前缀 {{domain}} 托管文件复用
    const vaultDir = makeTempDir('glossae-obs-edge-')
    const sink = new ObsidianSinkAdapter()
    const targetFolder = path.join(vaultDir, 'Glossae')
    fs.mkdirSync(path.join(targetFolder, 'dirterm.md'), { recursive: true })
    const dirObs: ObsidianSettings = {
      enabled: true,
      vaultPath: vaultDir,
      folder: 'Glossae',
      fileNameTemplate: '{{term}}.md',
    }
    const dirRes = sink.writeEntry({ ...baseEntry, id: 'obs-dir', term: 'DirTerm' }, dirObs)
    expect(dirRes.avoidedUnmanagedCollision).toBe(true)
    expect(fs.statSync(dirRes.filePath).isFile()).toBe(true)
    expect(path.basename(dirRes.filePath)).not.toBe('dirterm.md')

    const prefixObs: ObsidianSettings = {
      enabled: true,
      vaultPath: vaultDir,
      folder: 'Glossae/domain-{{domain}}',
      fileNameTemplate: '{{term}}.md',
    }
    const firstWrite = sink.writeEntry(
      { ...baseEntry, id: 'obs-pref', term: 'Transformer', domain: 'NLP' },
      prefixObs,
    )
    const rawNote = fs.readFileSync(firstWrite.filePath, 'utf8')
    fs.writeFileSync(
      firstWrite.filePath,
      rawNote.replace('<!-- glossae:begin -->', '```foo```\n\n<!-- glossae:begin -->'),
      'utf8',
    )
    const secondWrite = sink.writeEntry(
      { ...baseEntry, id: 'obs-pref', term: 'Transformer', domain: 'AI', coreMeaning: '二次合并' },
      prefixObs,
    )
    expect(secondWrite.reusedManagedFile).toBe(true)
    expect(secondWrite.filePath).toBe(firstWrite.filePath)
  })

  it('已存在的同词同域草稿在先审一条后实时刷新 duplicateOf/mergeMode，且支持 #领域 与 @站点 内联搜索', () => {
    const userDataDir = makeTempDir('glossae-m4-live-dedupe-search-')
    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })
    const kb = new KnowledgeService({ userDataDir, settingsService })
    servicesToClose.push(kb)
    kb.initializeAndRecover()

    // 1. 连续创建两条同词同域草稿（此时词库尚为空，两者初始 duplicateOf 均为 null）
    const d1 = kb.createManualDraft({
      term: '检索增强生成（RAG）',
      domain: '人工智能, 信息检索',
      site: 'microsoft.com',
      coreMeaning: '结合外部检索与大模型生成的架构模式。',
      keyPoints: ['降低幻觉'],
      evidenceQuote: 'RAG 架构',
    })
    const d2 = kb.createManualDraft({
      term: '检索增强生成（RAG）',
      domain: '人工智能, 信息检索',
      site: 'duckduckgo.com',
      coreMeaning: '通过向量检索增强生成质量的模式。',
      keyPoints: ['动态注入知识'],
      evidenceQuote: '检索增强生成',
    })
    expect(kb.getDraft(d2.draftId).duplicateOf).toBeNull()

    // 先审入第 1 条
    const res1 = kb.approveDrafts([d1.draftId])
    expect(res1.invalid).toHaveLength(0)
    expect(res1.reports).toHaveLength(1)
    const entry1Id = res1.reports[0]!.entryId

    // 再读取第 2 条草稿时必须实时刷新 duplicateOf 与 mergeMode='merge'，不再触发死锁报错
    const refreshedD2 = kb.getDraft(d2.draftId)
    expect(refreshedD2.duplicateOf).toBe(entry1Id)
    expect(refreshedD2.mergeMode).toBe('merge')

    const res2 = kb.approveDrafts([d2.draftId])
    expect(res2.invalid).toHaveLength(0)
    expect(res2.reports).toHaveLength(1)
    const mergedEntry = kb.getEntry(entry1Id)
    expect(mergedEntry.occurrences.length).toBeGreaterThanOrEqual(2)
    expect(mergedEntry.revisions.length).toBeGreaterThanOrEqual(1)

    // 2. 验证 SQLite FTS5 路径下的 #领域 与 @站点 内联搜索（含子串、双站点保留与组合查询）
    expect(kb.searchEntries('#人工智能')).toHaveLength(1)
    expect(kb.searchEntries('#信息检索 RAG')).toHaveLength(1)
    expect(kb.searchEntries('@microsoft.com')).toHaveLength(1)
    expect(kb.searchEntries('@duckduckgo.com')).toHaveLength(1)
    expect(kb.searchEntries('@microsoft')).toHaveLength(1)
    expect(kb.searchEntries('#不存在的领域')).toHaveLength(0)

    // 3. 停用 SQLite 索引后，验证 JSONL 内存回退路径同样支持 #领域 与 @站点
    settingsService.updateSettings({
      knowledge: {
        draftRetentionDays: 7,
        autoApproveHighConfidence: false,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: false },
      },
    })
    expect(kb.searchEntries('#人工智能')).toHaveLength(1)
    expect(kb.searchEntries('@microsoft.com')).toHaveLength(1)
    expect(kb.searchEntries('#信息检索 RAG')).toHaveLength(1)
    expect(kb.searchEntries('@notfound.example')).toHaveLength(0)
    // 内存回退路径同样支持多词 AND 匹配
    expect(kb.searchEntries('RAG 检索')).toHaveLength(1)

    // 4. 批量确认两条同词同域旧草稿 + 并发多草稿合入保留全部站点标签 + 前缀术语 #define/@Override 字面回退检索
    const batchA = kb.createManualDraft({
      term: 'KV Cache',
      domain: 'AI',
      site: 'site-a.example',
      coreMeaning: '推理阶段缓存注意力键值张量。',
      keyPoints: ['减少重复计算'],
      evidenceQuote: 'KV Cache 加速',
    })
    const batchB = kb.createManualDraft({
      term: 'KV Cache',
      domain: 'AI',
      site: 'site-b.example',
      coreMeaning: '缓存历史层 KV 矩阵以降低解码延迟。',
      keyPoints: ['显存换计算'],
      evidenceQuote: 'KV Cache 矩阵',
    })
    const batchRes = kb.approveDrafts([batchA.draftId, batchB.draftId])
    expect(batchRes.invalid).toHaveLength(0)
    expect(batchRes.reports).toHaveLength(2)
    const kvEntry = kb.getEntry(batchRes.reports[0]!.entryId)
    expect(kvEntry.occurrences).toHaveLength(2)
    expect(kvEntry.site).toContain('site-a.example')
    expect(kvEntry.site).toContain('site-b.example')

    const macroDraft = kb.createManualDraft({
      term: '#define',
      domain: 'C语言',
      coreMeaning: '预处理器宏定义指令。',
      keyPoints: ['文本替换'],
      evidenceQuote: '#define MAX 100',
    })
    const annoDraft = kb.createManualDraft({
      term: '@Override',
      domain: 'Java',
      coreMeaning: '声明方法覆写父类或接口成员。',
      keyPoints: ['编译期检查'],
      evidenceQuote: '@Override public void run()',
    })
    kb.approveDrafts([macroDraft.draftId, annoDraft.draftId])
    expect(kb.searchEntries('#define')).toHaveLength(1)
    expect(kb.searchEntries('@Override')).toHaveLength(1)

    // 重新启用 SQLite 并同步索引，验证 #define / @Override 在 SQLite 路径同样命中
    settingsService.updateSettings({
      knowledge: {
        draftRetentionDays: 7,
        autoApproveHighConfidence: false,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: true },
      },
    })
    kb.syncSqliteSetting(true)
    expect(kb.searchEntries('#define')).toHaveLength(1)
    expect(kb.searchEntries('@Override')).toHaveLength(1)

    // 5. 历史旧规则 normalizedTerm（无尾括号）词条重启加载后，术语回灌仍可命中
    const legacyDir = makeTempDir('glossae-m4-legacy-norm-')
    const legacySettings = new SettingsService({
      userDataDir: legacyDir,
      secretPort: new FakeSecretPort(),
    })
    const legacyEntry = {
      ...mergedEntry,
      id: 'legacy-rag-id',
      term: 'Retrieval-Augmented Generation (RAG)',
      normalizedTerm: 'retrieval-augmented generation (rag',
      autoApproved: undefined,
    }
    fs.writeFileSync(
      path.join(legacyDir, 'glossary.jsonl'),
      `${JSON.stringify(legacyEntry)}\n`,
      'utf8',
    )
    const legacyKb = new KnowledgeService({
      userDataDir: legacyDir,
      settingsService: legacySettings,
    })
    servicesToClose.push(legacyKb)
    legacyKb.initializeAndRecover()
    expect(legacyKb.lookupFeedbackEntries('Retrieval-Augmented Generation (RAG)')).toHaveLength(1)

    // 6. Obsidian 托管笔记含嵌套/异常 YAML 时必须触发 E_SINK_BLOCKED，绝不静默分叉成重复文件
    const vaultDir = makeTempDir('glossae-m4-obs-invalid-yaml-')
    const obsAdapter = new ObsidianSinkAdapter()
    const obsSettings = {
      enabled: true,
      vaultPath: vaultDir,
      folder: 'Glossae',
      fileNameTemplate: '{{term}}.md',
    }
    const firstWrite = obsAdapter.writeEntry(mergedEntry, obsSettings)
    const brokenNote = fs
      .readFileSync(firstWrite.filePath, 'utf8')
      .replace(/^term:/m, 'nested_meta:\n  author: Alice\nterm:')
    fs.writeFileSync(firstWrite.filePath, brokenNote, 'utf8')
    expect(() => obsAdapter.writeEntry(mergedEntry, obsSettings)).toThrow(/YAML|阻断/)
    const mdFiles = fs.readdirSync(path.join(vaultDir, 'Glossae')).filter((f) => f.endsWith('.md'))
    expect(mdFiles).toHaveLength(1)
  })
})
