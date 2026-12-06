import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GlossaeError } from '@contracts/errors'
import { buildActionPrompt } from '@core/actions/prompts'
import { repairRawJsonLocally } from '@core/answer/parser'
import { buildSingleDisplayRectFromDip, computeCompositeCanvasLayout } from '@core/capture/index'
import type { ContextSnapshot, DisplayGeometry, GlossaryEntry } from '@contracts/types'
import { normalizeTerm, sanitizeFileNameSegment } from '@core/glossary/index'
import { mergeObsidianManagedNote, renderNewObsidianNote } from '@core/glossary/obsidian'
import type { SecretPort } from '@core/ports/index'
import { validateModelProfileInput } from '@core/routing/index'
import { extractSearchQueryFromContext } from '@core/routing/segmentation'
import {
  assertSafeServiceBaseUrl,
  decodeHtmlEntities,
  isBlockedIpAddress,
} from '@main/platform/page-fetch'
import { parseSseStream } from '@main/providers/sse'
import { sanitizeLogMessage } from '@main/services/logger'
import { SelectionContextService } from '@main/services/selection'
import { SettingsService } from '@main/services/settings'
import { ModelUsageService } from '@main/services/usage'
import { SqliteGlossaryIndex } from '@main/storage/sqlite-index'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `glossae-adv2-${prefix}-`))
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

describe('第二轮对抗式审查全量回归测试', () => {
  it('P0-01: 隐私黑名单跨平台归一化匹配 .exe/.app 后缀与 Windows 可执行文件名', () => {
    const userDataDir = makeTempDir('selection-excl')
    const settingsService = new SettingsService({ userDataDir, secretPort: plainSecretPort })
    settingsService.updateSettings({
      excludedApps: ['1Password', 'Bitwarden.app', 'keepassxc.exe'],
    })

    let shownCount = 0
    const selectionService = new SelectionContextService({
      settingsService,
      onSelectionShow: () => {
        shownCount += 1
      },
      onContextChanged: () => undefined,
      onToolbarHide: () => undefined,
    })

    // Windows 场景：active-win 返回 PE 描述名 + sourceExecutable 带 .exe
    expect(
      selectionService.isExcludedWindowInfo({
        appName: '1Password Password Manager',
        executableName: '1Password.exe',
      }),
    ).toBe(true)

    expect(
      selectionService.isExcludedWindowInfo({
        appName: 'KeePassXC',
        executableName: 'KeePassXC',
      }),
    ).toBe(true)

    const blocked = selectionService.handleSelectionDetected({
      id: 'sel-1',
      text: 'super-secret-password',
      sourceApp: 'Bitwarden',
      surface: 'external',
      capturedAt: new Date().toISOString(),
    })
    expect(blocked).toBe(false)
    expect(shownCount).toBe(0)
  })

  it('P0-03: translate 追问保留原目标语言并将用户追问作为末尾 user 消息发送', () => {
    const context: ContextSnapshot = {
      id: 'ctx-1',
      selection: 'Hello world',
      mode: 'selection',
      origin: 'selection',
      budgetTokens: 1200,
      layers: { l1: false, l2: false, l3: false, l4: false },
      capturedAt: new Date().toISOString(),
    }

    const followUp = buildActionPrompt({
      actionId: 'translate',
      context,
      translationTargetLanguage: '简体中文',
      instruction: '请改成更口语化的表达',
      history: [{ role: 'assistant', content: '你好，世界。' }],
    })

    expect(followUp.system).toContain('翻译为 简体中文')
    expect(followUp.system).not.toContain('翻译为 请改成更口语化的表达')
    const lastMsg = followUp.messages[followUp.messages.length - 1]
    expect(lastMsg?.role).toBe('user')
    expect(lastMsg?.content).toContain('请改成更口语化的表达')
  })

  it('P1-01/03/08: 拦截特殊 IPv6、云元数据绕过、URL #/? 截断与畸形 HTML 实体越界码点', () => {
    // RFC 2765 IPv4-translated 与 Teredo
    expect(isBlockedIpAddress('::ffff:0:127.0.0.1')).toBe(true)
    expect(isBlockedIpAddress('2001:0000:4136:e378::1')).toBe(true)
    expect(isBlockedIpAddress('2606:4700:4700::1111')).toBe(false)

    // 云元数据与 #/?/userinfo 拦截
    for (const badUrl of [
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'https://api.openai.com/v1#evil',
      'https://api.openai.com/v1?foo=bar',
      'https://user:pass@api.openai.com/v1',
    ]) {
      expect(() => assertSafeServiceBaseUrl(badUrl)).toThrow(GlossaeError)
    }
    expect(() => assertSafeServiceBaseUrl('http://127.0.0.1:11434/v1')).not.toThrow()

    // HTML 实体单次扫描与越界码点保护
    expect(() => decodeHtmlEntities('bad &#99999999; &#x110000; &#xD800; ok')).not.toThrow()
    expect(decodeHtmlEntities('bad &#99999999; &#x110000; ok')).toBe('bad   ok')
    expect(decodeHtmlEntities('&amp;#99999999; &amp;lt;')).toBe('&#99999999; &lt;')
  })

  it('P1-05: parseSseStream 取消时不刷残缺尾事件且兼容纯 \\r 行分隔', async () => {
    const encoder = new TextEncoder()
    const crStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"a":1}\r\rdata: [DONE]\r\r'))
        controller.close()
      },
    })
    const events: string[] = []
    for await (const evt of parseSseStream(crStream)) {
      events.push(evt.data)
    }
    expect(events).toEqual(['{"a":1}', '[DONE]'])

    // 中止时丢弃半截尾缓冲：先让 parseSseStream 实际消费半截数据进入 buffer，再在下一轮拉取时触发 abort
    const abortCtrl = new AbortController()
    let pullStep = 0
    const partialStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullStep += 1
        if (pullStep === 1) {
          controller.enqueue(encoder.encode('data: {"partial":true'))
          return
        }
        abortCtrl.abort()
        controller.close()
      },
    })
    const abortedEvents: string[] = []
    for await (const evt of parseSseStream(partialStream, { signal: abortCtrl.signal })) {
      abortedEvents.push(evt.data)
    }
    expect(pullStep).toBeGreaterThanOrEqual(2)
    expect(abortedEvents).toEqual([])
  })

  it('P1-07/09: JSON 本地修复兼容前言英寸引号与孤立花括号；裸域名提取排除源码文件后缀', () => {
    const withInchQuote =
      '这是 14" MacBook 屏幕说明，左花括号 { 表示块开始：\n{"coreMeaning":"核心含义","keyPoints":["要点1"]}'
    const repaired = repairRawJsonLocally(withInchQuote)
    expect(repaired).not.toBeNull()
    expect(JSON.parse(repaired!).coreMeaning).toBe('核心含义')

    const codeCtx = extractSearchQueryFromContext({
      selection: '请查看 ./deploy.sh、src/main.rs、libssl.so 和 pebrel.com / linux.do',
    })
    expect(codeCtx.directUrls).toContain('https://pebrel.com')
    expect(codeCtx.directUrls).toContain('https://linux.do')
    expect(codeCtx.directUrls).not.toContain('https://deploy.sh')
    expect(codeCtx.directUrls).not.toContain('https://main.rs')
    expect(codeCtx.directUrls).not.toContain('https://libssl.so')
  })

  it('P1-10/11: Obsidian 托管块防标记注入、长中文文件名按 UTF-8 字节截断且拦截 CON.test', () => {
    const maliciousEntry: GlossaryEntry = {
      id: 'entry-inject',
      term: 'foo <!-- glossae:end -->',
      normalizedTerm: 'foo',
      domain: '<!-- glossae:end -->',
      action: 'explain',
      kind: 'term',
      coreMeaning: '含义 <!-- glossae:begin --> 测试',
      keyPoints: ['要点'],
      evidenceQuote: '摘录',
      alternatives: [],
      confidence: 'high',
      sourceApp: 'App <!-- glossae:end -->',
      sourceTitle: null,
      sourceUrl: null,
      capturedAt: '2026-12-06T00:00:00.000Z',
      createdAt: '2026-12-06T00:00:00.000Z',
      reviewedAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      model: 'gpt-4o',
      draftId: 'd-1',
      revisions: [],
      occurrences: [
        {
          id: 'occ-1',
          draftId: 'd-1',
          model: 'gpt-4o',
          confidence: 'high',
          capturedAt: '2026-12-06T00:00:00.000Z',
          reviewedAt: '2026-12-06T00:00:00.000Z',
          sourceApp: 'App <!-- glossae:end -->',
          sourceTitle: null,
          sourceUrl: null,
          evidenceQuote: '摘录',
        },
      ],
    }

    const rendered = renderNewObsidianNote(maliciousEntry)
    const merged = mergeObsidianManagedNote(rendered, {
      ...maliciousEntry,
      coreMeaning: '更新后的含义',
    })
    expect(merged.ok).toBe(true)
    if (merged.ok) {
      expect(merged.content).toContain('更新后的含义')
    }

    // 用户代码块内提及托管标记不破坏真实托管块
    const withUserCodeBlock = rendered.replace(
      '# foo',
      '```md\n<!-- glossae:begin -->\n```\n\n# foo',
    )
    const mergedWithFence = mergeObsidianManagedNote(withUserCodeBlock, {
      ...maliciousEntry,
      coreMeaning: '代码块共存更新',
    })
    expect(mergedWithFence.ok).toBe(true)
    if (mergedWithFence.ok) {
      expect(mergedWithFence.content).toContain('```md\n<!-- glossae:begin -->\n```')
      expect(mergedWithFence.content).toContain('代码块共存更新')
    }

    // UTF-8 字节截断与 Windows CON.test 保留名拦截
    const longCjk = '中'.repeat(80)
    const safeName = sanitizeFileNameSegment(longCjk)
    expect(Buffer.byteLength(safeName, 'utf8')).toBeLessThanOrEqual(96)
    expect(sanitizeFileNameSegment('CON.test')).toBe('_CON.test')
    expect(normalizeTerm('Résumé')).toBe(normalizeTerm('résumé'))
  })

  it('P1-12/P2-7: SQLite 损坏自愈重建、分页越界不穿透 LIKE 且中文多词查询可命中', () => {
    const dir = makeTempDir('sqlite-heal')
    const dbPath = path.join(dir, 'glossary.db')
    // 写入损坏头字节模拟坏库
    fs.writeFileSync(dbPath, 'NOT A VALID SQLITE DATABASE HEADER')

    const index = new SqliteGlossaryIndex(dbPath)
    expect(index.open().ok).toBe(false)
    expect(index.resetCorruptDatabase().ok).toBe(true)

    const sample: GlossaryEntry = {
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
      capturedAt: '2026-12-06T00:00:00.000Z',
      createdAt: '2026-12-06T00:00:00.000Z',
      reviewedAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      model: 'gpt-4o',
      draftId: 'd-cjk',
      revisions: [],
      occurrences: [],
    }
    const makeTermEntry = (id: string, term: string, domain = '系统架构'): GlossaryEntry => ({
      ...sample,
      id,
      term,
      normalizedTerm: term.toLowerCase(),
      domain,
      coreMeaning: `${term} 核心定义`,
      evidenceQuote: term,
      draftId: `d-${id}`,
    })
    // 构造 1 条 FTS5 整词命中（alpha）+ 5 条仅子串 LIKE 命中（prealpha1..5），真实检验 offset > 0 不穿透 LIKE
    index.rebuild([
      sample,
      makeTermEntry('e-alpha-exact', 'alpha'),
      makeTermEntry('e-alpha-sub-1', 'prealpha1'),
      makeTermEntry('e-alpha-sub-2', 'prealpha2'),
      makeTermEntry('e-alpha-sub-3', 'prealpha3'),
      makeTermEntry('e-alpha-sub-4', 'prealpha4'),
      makeTermEntry('e-alpha-sub-5', 'prealpha5'),
      makeTermEntry('e-alpha-other-domain', 'alpha', '金融'),
    ])

    // 中文多词检索命中
    const multiWord = index.search({ query: '数据库 索引', limit: 10, offset: 0 })
    expect(multiWord.map((e) => e.id)).toEqual(['e-cjk'])

    // 英文分词命中第 1 页返回精确 FTS5 命中项；第 2 页（offset = 1）越界返回空数组，不穿透 LIKE 返回 prealpha*
    const page1 = index.search({ query: 'alpha', domain: '系统架构', limit: 10, offset: 0 })
    expect(page1.map((e) => e.id)).toEqual(['e-alpha-exact'])
    const page2 = index.search({ query: 'alpha', domain: '系统架构', limit: 10, offset: 1 })
    expect(page2).toEqual([])
    index.close()
  })

  it('P1-15/16 & P2-4/11: 日志脱敏、负边界截图裁剪、重复 displayId 合成裁剪、用量防原型污染与 maxOutputTokens 正数校验', () => {
    const redacted = sanitizeLogMessage(
      'x-api-key: my-secret-header-12345 AIzaSyD1234567890abcdef data:image/png;base64,AAAA1111',
    )
    expect(redacted).not.toContain('my-secret-header-12345')
    expect(redacted).not.toContain('AIzaSyD1234567890abcdef')
    expect(redacted).toContain('data:image/[REDACTED]')

    // 负左/上边界拖拽不应向右/下多截
    const display: DisplayGeometry = {
      displayId: 1,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
      workArea: { x: 0, y: 0, width: 1000, height: 800 },
      dipBounds: { x: 0, y: 0, width: 1000, height: 800 },
      scaleFactor: 1,
      isPrimary: true,
    }
    const cropped = buildSingleDisplayRectFromDip(
      { x: -50, y: -30, width: 150, height: 130 },
      display,
    )
    expect(cropped?.rect).toEqual({ x: 0, y: 0, width: 100, height: 100 })

    // 重复 displayId 且超大 rect 应去重并裁剪至显示器分辨率，不产生 50000x50000 OOM 画布
    const layout = computeCompositeCanvasLayout(
      [
        { displayId: 1, scaleFactor: 1, rect: { x: 0, y: 0, width: 50000, height: 50000 } },
        { displayId: 1, scaleFactor: 1, rect: { x: 0, y: 0, width: 50000, height: 50000 } },
      ],
      [display],
    )
    expect(layout?.width).toBe(1000)
    expect(layout?.height).toBe(800)
    expect(layout?.placements).toHaveLength(1)

    // ModelUsageService 防原型键碰撞
    const usageDir = makeTempDir('usage-proto')
    const usageSvc = new ModelUsageService({ userDataDir: usageDir })
    usageSvc.resetProfile('__proto__')
    usageSvc.resetProfile('constructor')
    expect(Object.keys(usageSvc.getAll())).toEqual([])

    // validateModelProfileInput 拒绝 maxOutputTokens <= 0
    const badProfileErr = validateModelProfileInput({
      id: 'p1',
      name: 'Bad',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      contextWindow: 4096,
      maxOutputTokens: 0,
      vision: false,
      temperature: 0.3,
      jsonMode: true,
    })
    expect(badProfileErr?.code).toBe('E_MODEL_PROFILE_INVALID')
  })
})
