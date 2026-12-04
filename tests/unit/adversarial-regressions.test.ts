import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { extractStreamingAnswerPreview } from '@core/answer/index'
import { parseModelAnswerJson, repairRawJsonLocally } from '@core/answer/parser'
import { estimateTokens } from '@core/context/index'
import { normalizeTerm } from '@core/glossary/index'
import { decideTextRoute } from '@core/routing/index'
import { splitDocumentIntoSegments } from '@core/routing/segmentation'
import type { SecretPort } from '@core/ports/index'
import { isBlockedIpAddress } from '../../src/main/platform/page-fetch'
import { KnowledgeService } from '../../src/main/services/knowledge'
import { SelectionContextService } from '../../src/main/services/selection'
import { SettingsService } from '../../src/main/services/settings'
import { SqliteGlossaryIndex } from '../../src/main/storage/sqlite-index'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `glossae-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

const plainSecretPort: SecretPort = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('对抗式审查 P0/P1/P2 回归测试', () => {
  it('P0 #4: estimateTokens 对无空白超长压缩文本按字符密度下界估算并触发分段路由', () => {
    const minifiedBlob = 'a'.repeat(40_000)
    const tokens = estimateTokens(minifiedBlob)
    expect(tokens).toBeGreaterThanOrEqual(10_000)

    const route = decideTextRoute(tokens, 8192, 1024)
    expect(route.strategy).not.toBe('direct')
  })

  it('P0 #3: splitDocumentIntoSegments 硬切超长文本时不丢弃右半段且不产生空分片', () => {
    // 构造前半段多为空白、后半段包含大量连续非空白字符的超长单段，触发 bisectOversizedText 硬切路径
    const tailMarker = 'TAIL_PAYLOAD_MUST_SURVIVE'
    const raw = `${' '.repeat(4000)}${'x'.repeat(2500)}${tailMarker}`
    const segments = splitDocumentIntoSegments(raw, 400, 1200)
    expect(segments.length).toBeGreaterThan(1)
    expect(segments.every((seg) => seg.text.trim().length > 0)).toBe(true)
    expect(segments.map((seg) => seg.text).join('\n')).toContain(tailMarker)
  })

  it('P1 #7: isBlockedIpAddress 拦截完整 128 位 IPv6 回环、内嵌 IPv4、NAT64 与 6to4 地址', () => {
    const blocked = [
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:0001',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::127.0.0.1',
      '2002:7f00:0001::1',
      '2002:c0a8:0101::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'ff02::1',
    ]
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true)
    }

    expect(isBlockedIpAddress('2606:4700:4700::1111')).toBe(false)
    expect(isBlockedIpAddress('1.1.1.1')).toBe(false)
  })

  it('P1 #15 & P2 #13: repairRawJsonLocally 保留字符串内嵌 Markdown 代码块并兼容大小写置信度与数组标签', () => {
    const raw = [
      '下面是结果：',
      '```json',
      JSON.stringify({
        title: 'Closure',
        kind: 'TERM',
        coreMeaning: '示例：\n```js\nfunction f() { return 1 }\n```\n闭包会捕获词法作用域。',
        keyPoints: ['支持内嵌代码块'],
        evidenceSpan: 'closure captures lexical scope',
        confidence: 'HIGH',
        alternatives: [],
        domain: ['JavaScript', '编程语言'],
        site: ['mdn.mozilla.org'],
      }),
      '```',
    ].join('\n')

    const repaired = repairRawJsonLocally(raw)
    expect(repaired).not.toBeNull()
    const parsed = parseModelAnswerJson(raw, 'explain', 'Closure')
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.answer.coreMeaning).toContain('```js')
    expect(parsed.answer.coreMeaning).toContain('闭包会捕获词法作用域')
    expect(parsed.answer.confidence).toBe('high')
    expect(parsed.answer.kind).toBe('term')
    expect(parsed.answer.domain).toBe('JavaScript / 编程语言')
    expect(parsed.answer.site).toBe('mdn.mozilla.org')
  })

  it('P1 #16: normalizeTerm 执行 NFKC 归一化并保留 C++ / C# / F# 编程符号', () => {
    expect(normalizeTerm('「C++」!')).toBe('c++')
    expect(normalizeTerm('  C#  ')).toBe('c#')
    expect(normalizeTerm('F#.')).toBe('f#')
    expect(normalizeTerm('ＡＰＩ')).toBe('api')
    expect(normalizeTerm('hello + ')).toBe('hello')
  })

  it('P2 #6: 流式 JSON 预览遇到非法 \\u 转义时不会永久冻结后续文本', () => {
    const partial = '{"coreMeaning":"路径 \\user\\local 正常继续输出'
    const preview = extractStreamingAnswerPreview(partial)
    expect(preview.coreMeaning).toContain('正常继续输出')
  })

  it('P1 #10: SelectionContextService 在用户编辑其他语境层与冻结后均不丢失后台 L2 结果', async () => {
    const userDataDir = makeTempDir('sel-l2')
    const settingsService = new SettingsService({ userDataDir, secretPort: plainSecretPort })

    let resolveL2!: (val: { surrounding: string | null }) => void
    const contextChanges: string[] = []

    const svc = new SelectionContextService({
      settingsService,
      onSelectionShow: () => undefined,
      onContextChanged: (ctx) => {
        if (ctx.surrounding) contextChanges.push(ctx.surrounding)
      },
      onToolbarHide: () => undefined,
      captureSurroundingL2: () =>
        new Promise((resolve) => {
          resolveL2 = resolve
        }),
    })

    // 场景 1：L2 在途时用户修改了 L1，L2 返回后仍应按 selection.id 正确回填
    svc.handleSelectionDetected({
      id: 'sel-1',
      text: 'Kubernetes',
      surface: 'external',
      sourceApp: 'Safari',
      windowTitle: 'Docs',
      capturedAt: new Date().toISOString(),
    })
    svc.updateContextLayer({ selectionId: 'sel-1', layer: 'l1', enabled: false })
    resolveL2({ surrounding: 'Kubernetes schedules containerized workloads.' })
    await new Promise((r) => setTimeout(r, 10))
    expect(contextChanges).toContain('Kubernetes schedules containerized workloads.')

    // 场景 2：freezeForRun 之后 L2 才完成，waitForPendingL2 仍应取回已完成结果
    svc.handleSelectionDetected({
      id: 'sel-2',
      text: 'Raft',
      surface: 'external',
      sourceApp: 'Safari',
      windowTitle: 'Paper',
      capturedAt: new Date().toISOString(),
    })
    svc.freezeForRun('sel-2')
    resolveL2({ surrounding: 'Raft is a consensus algorithm.' })
    await new Promise((r) => setTimeout(r, 10))
    const waited = await svc.waitForPendingL2('sel-2', 500)
    expect(waited.timedOut).toBe(false)
    expect(waited.surrounding).toBe('Raft is a consensus algorithm.')
  })

  it('P1 #8: KnowledgeService 原地编辑词条撞键时阻止覆盖其他词条并返回 E_REVIEW_INVALID', () => {
    const userDataDir = makeTempDir('kb-collision')
    const settingsService = new SettingsService({ userDataDir, secretPort: plainSecretPort })
    const kb = new KnowledgeService({ userDataDir, settingsService })
    kb.initializeAndRecover()

    const now = new Date().toISOString()
    const makeDraft = (term: string, domain: string, meaning: string, reqId: string) =>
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
        capturedAt: now,
        model: 'gpt-4o-mini',
      })

    const dA = makeDraft('Alpha', 'Tech', 'Alpha 原含义', 'req-a')
    const dB = makeDraft('Beta', 'Tech', 'Beta 原含义（绝不可被覆盖）', 'req-b')
    const resA = kb.approveDrafts([dA.id])
    const resB = kb.approveDrafts([dB.id])
    const entryAId = resA.reports[0]!.entryId
    const entryBId = resB.reports[0]!.entryId

    // 原地编辑 Alpha，将其术语改为与 Beta 同词同域
    const { draftId: editDraftId } = kb.createDraftFromEntry(entryAId)
    const updatedEdit = kb.updateDraft(editDraftId, { term: 'Beta', domain: 'Tech' })
    // duplicateOf 必须保持锚定原条目 A，而非静默漂移至条目 B
    expect(updatedEdit.duplicateOf).toBe(entryAId)

    const approveOutcome = kb.approveDrafts([editDraftId])
    expect(approveOutcome.reports).toHaveLength(0)
    expect(approveOutcome.invalid).toHaveLength(1)
    expect(approveOutcome.invalid[0]?.code).toBe('E_REVIEW_INVALID')

    // 条目 B 必须完好无损
    expect(kb.getEntry(entryBId).coreMeaning).toBe('Beta 原含义（绝不可被覆盖）')
    kb.close()
  })

  it('P1 #9: SqliteGlossaryIndex 版本升级在 rebuild() 提交前不提前递增 user_version', () => {
    const dir = makeTempDir('sqlite-ver')
    const dbPath = path.join(dir, 'glossary.db')

    // 模拟旧版 v1 数据库
    const rawDb = new Database(dbPath)
    rawDb.pragma('user_version = 1')
    rawDb.close()

    const idx1 = new SqliteGlossaryIndex(dbPath)
    const open1 = idx1.open()
    expect(open1).toEqual({ ok: true, needsRebuild: true })
    // 模拟在 rebuild() 执行前崩溃关闭
    idx1.close()

    const idx2 = new SqliteGlossaryIndex(dbPath)
    const open2 = idx2.open()
    expect(open2).toEqual({ ok: true, needsRebuild: true })
    idx2.rebuild([])
    idx2.close()

    const idx3 = new SqliteGlossaryIndex(dbPath)
    const open3 = idx3.open()
    expect(open3).toEqual({ ok: true, needsRebuild: false })
    idx3.close()
  })

  it('P2 #4: SettingsService 局部更新 archive 与 search.webSearch 时不覆盖已有开关与密钥', () => {
    const userDataDir = makeTempDir('settings-partial')
    const svc = new SettingsService({ userDataDir, secretPort: plainSecretPort })

    svc.updateSettings({
      archive: { enabled: true, saveCaptureImages: true },
      search: {
        engines: svc.getSettingsView().search.engines,
        activeEngineId: svc.getSettingsView().search.activeEngineId,
        webSearch: {
          mode: 'builtin',
          trigger: 'auto',
          provider: 'tavily',
          searxngBaseUrl: '',
          fallbackToBuiltin: true,
          maxResults: 5,
        },
      },
      webSearchApiKeyWrite: { apiKey: 'tvly-secret-1234' },
    })

    // 仅关闭 archive.enabled，不应重置 saveCaptureImages
    const afterArchivePatch = svc.updateSettings({
      archive: { enabled: false },
    })
    expect(afterArchivePatch.archive.enabled).toBe(false)
    expect(afterArchivePatch.archive.saveCaptureImages).toBe(true)

    // 仅关闭 webSearch.mode，不应把 provider 重置为 duckduckgo 而抹掉 tavily 密钥
    const afterWebSearchPatch = svc.updateSettings({
      search: {
        engines: afterArchivePatch.search.engines,
        activeEngineId: afterArchivePatch.search.activeEngineId,
        webSearch: { mode: 'off' },
      },
    })
    expect(afterWebSearchPatch.search.webSearch.mode).toBe('off')
    expect(afterWebSearchPatch.search.webSearch.provider).toBe('tavily')
    expect(afterWebSearchPatch.search.webSearch.apiKeyLastFour).toBe('1234')
    expect(svc.getDecryptedWebSearchApiKey()).toBe('tvly-secret-1234')
  })
})
