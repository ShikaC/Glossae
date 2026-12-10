import { describe, expect, it } from 'vitest'
import { getActionCapabilities, isShortTranslationTerm } from '@core/actions/index'
import {
  buildActionPrompt,
  buildEvidenceRepairPrompt,
  buildSchemaRepairPrompt,
  buildSegmentMapPrompt,
  buildSegmentReducePrompt,
  normalizeConversationHistory,
} from '@core/actions/prompts'
import { SUPPORTED_PROMPT_LOCALES, type PromptLocale } from '@core/settings/index'
import { extractStreamingAnswerPreview, formatReadableAnswerText } from '@core/answer/index'
import { verifyEvidenceAgainstContext } from '@core/answer/evidence'
import {
  buildSchemaFallbackAnswer,
  parseModelAnswerJson,
  repairRawJsonLocally,
} from '@core/answer/parser'
import type { ContextSnapshot } from '@core/context/index'
import {
  computeFloatingWindowPosition,
  computeRightMiddlePlacement,
  resolveSelectionBoundsFromPoints,
} from '@core/context/placement'
import { applyUsageFailure, applyUsageSuccess, formatTokenCount } from '@core/routing/index'

describe('M1a: JSON 解析、本地修复与降级', () => {
  it('直接解析标准 AnswerPayload JSON', () => {
    const raw = JSON.stringify({
      title: 'muse',
      kind: 'term',
      coreMeaning: '指某款编程模型代号',
      keyPoints: ['常用于开发者社区'],
      evidenceSpan: '最近在用 muse 写代码',
      confidence: 'high',
      alternatives: ['灵感'],
      domain: 'linux.do',
    })
    const res = parseModelAnswerJson(raw, 'explain', 'muse')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.repairedLocally).toBe(false)
      expect(res.answer.coreMeaning).toBe('指某款编程模型代号')
      expect(res.answer.domain).toBe('linux.do')
    }
  })

  it('通过一次本地修复剥离 Markdown 围栏与前后说明文字', () => {
    const raw =
      '这是你要的解释结果：\n```json\n{"title":"muse","kind":"term","coreMeaning":"模型代号","keyPoints":[],"evidenceSpan":"muse","confidence":"medium","alternatives":[],"domain":null}\n```\n希望有帮助。'
    const res = parseModelAnswerJson(raw, 'explain', 'muse')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.repairedLocally).toBe(true)
      expect(res.answer.coreMeaning).toBe('模型代号')
    }
  })

  it('无法修复时按 9.2 规则降级为原始文本回答', () => {
    const failed = parseModelAnswerJson('纯文本非 JSON 输出', 'translate', 'hello')
    expect(failed.ok).toBe(false)

    const fallback = buildSchemaFallbackAnswer('纯文本非 JSON 输出', 'translate', 'hello')
    expect(fallback.coreMeaning).toBe('纯文本非 JSON 输出')
    expect(fallback.kind).toBe('sentence')
    expect(fallback.confidence).toBe('low')
    expect(fallback.evidenceUnverified).toBe(true)
    expect(fallback.keyPoints).toEqual([])
  })

  it('保留字符串内嵌代码块、兼容大小写与数组标签并过滤字符串 null/N/A', () => {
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

    expect(repairRawJsonLocally(raw)).not.toBeNull()
    const parsed = parseModelAnswerJson(raw, 'explain', 'Closure')
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.answer.coreMeaning).toContain('```js')
      expect(parsed.answer.confidence).toBe('high')
      expect(parsed.answer.kind).toBe('term')
      expect(parsed.answer.domain).toBe('JavaScript / 编程语言')
      expect(parsed.answer.site).toBe('mdn.mozilla.org')
    }

    const nullStringParsed = parseModelAnswerJson(
      JSON.stringify({
        title: 'Demo',
        kind: 'term',
        coreMeaning: '测试释义',
        keyPoints: [],
        evidenceSpan: 'Demo',
        confidence: 'high',
        alternatives: [],
        domain: 'null',
        site: 'N/A',
      }),
      'explain',
      'Demo',
    )
    expect(nullStringParsed.ok).toBe(true)
    if (nullStringParsed.ok) {
      expect(nullStringParsed.answer.domain).toBeNull()
      expect(nullStringParsed.answer.site).toBeUndefined()
    }
  })

  it('本地修复跳过示例围栏、空白 coreMeaning、前言英寸引号与孤立花括号，对病态输入安全返回 null', () => {
    const withExampleFence = [
      '说明示例格式如下：',
      '```json',
      '{"example": 1, "note": "not an answer"}',
      '```',
      '真实回答如下：',
      '{"coreMeaning":"这是真实核心含义","keyPoints":["要点A"]}',
    ].join('\n')
    expect(JSON.parse(repairRawJsonLocally(withExampleFence)!).coreMeaning).toBe('这是真实核心含义')

    const withBlankCoreMeaning =
      '模板：{"coreMeaning":"   "} 真实回答：{"coreMeaning":"有效核心释义","keyPoints":[]}'
    expect(JSON.parse(repairRawJsonLocally(withBlankCoreMeaning)!).coreMeaning).toBe('有效核心释义')

    const withInchQuote =
      '这是 14" MacBook 屏幕说明，左花括号 { 表示块开始：\n{"coreMeaning":"核心含义","keyPoints":["要点1"]}'
    expect(JSON.parse(repairRawJsonLocally(withInchQuote)!).coreMeaning).toBe('核心含义')

    const withEvenExtraQuotes =
      '说明 { 14" {"coreMeaning":"偶数引号恢复成功","keyPoints":[]} 对比 15"'
    expect(JSON.parse(repairRawJsonLocally(withEvenExtraQuotes)!).coreMeaning).toBe(
      '偶数引号恢复成功',
    )

    const trickyOutput =
      '说明：{foo} 为模板，在 {bar 中 "14"\n{"coreMeaning":"真实释义","title":"foo","keyPoints":[],"evidenceSpan":"foo","confidence":"high","alternatives":[],"domain":null}'
    expect(JSON.parse(repairRawJsonLocally(trickyOutput)!).coreMeaning).toBe('真实释义')

    expect(repairRawJsonLocally('{'.repeat(50_000))).toBeNull()
  })

  it('formatReadableAnswerText 自动分点换行且不误拆版本号与小数', () => {
    const circled =
      '按用途可分为：①编辑器规范（.editorconfig）；②Git 与依赖（package.json）；③构建与测试（vitest.config.ts）。'
    expect(formatReadableAnswerText(circled)).toBe(
      '按用途可分为：\n①编辑器规范（.editorconfig）；\n②Git 与依赖（package.json）；\n③构建与测试（vitest.config.ts）。',
    )

    const numbered = '主要特点：1. 轻量级 2. 零依赖 3. 易于扩展。'
    expect(formatReadableAnswerText(numbered)).toBe(
      '主要特点：\n1. 轻量级\n2. 零依赖\n3. 易于扩展。',
    )

    const versionAndDecimal = 'Electron v1.2.3 的圆周率近似值为 3.14，性能提升 2.5 倍。'
    expect(formatReadableAnswerText(versionAndDecimal)).toBe(versionAndDecimal)
  })
})

describe('M1a: 证据片段校验与禁用层隔离', () => {
  const baseContext: ContextSnapshot = {
    id: 'ctx-1',
    selection: '最近在用 muse   写代码',
    mode: 'selection',
    origin: 'selection',
    sourceApp: 'Safari',
    windowTitle: 'Linux.do — 模型讨论区',
    budgetTokens: 1200,
    layers: { l1: true, l2: false, l3: false, l4: false },
    capturedAt: '2026-12-01T00:00:00Z',
  }

  it('空白归一化子串匹配命中', () => {
    const res = verifyEvidenceAgainstContext('最近在用 muse 写代码', baseContext)
    expect(res.status).toBe('matched')
    if (res.status === 'matched') {
      expect(res.matchMode).toBe('whitespace')
    }
  })

  it('标点与空白归一化本地重匹配命中', () => {
    const res = verifyEvidenceAgainstContext('Linux.do 模型讨论区', baseContext)
    expect(res.status).toBe('matched')
    if (res.status === 'matched') {
      expect(res.matchMode).toBe('punctuationLocal')
    }
  })

  it('禁用 L1 后窗口标题不参与证据匹配', () => {
    const disabledL1: ContextSnapshot = {
      ...baseContext,
      layers: { l1: false, l2: false, l3: false, l4: false },
    }
    const res = verifyEvidenceAgainstContext('模型讨论区', disabledL1)
    expect(res.status).toBe('mismatch')
    expect(res.needsModelRetry).toBe(true)
  })

  it('证据为空时跳过匹配、标记 evidenceUnverified 且不触发模型重试', () => {
    const res = verifyEvidenceAgainstContext('   ', baseContext)
    expect(res.status).toBe('empty')
    expect(res.needsModelRetry).toBe(false)
    expect(res.evidenceUnverified).toBe(true)
  })

  it('拦截无意义标点碎片，放行单字精确选区及真实存在的 C++，不误命中单字母', () => {
    expect(verifyEvidenceAgainstContext('.', baseContext).verified).toBe(false)
    expect(verifyEvidenceAgainstContext('-', baseContext).verified).toBe(false)

    expect(verifyEvidenceAgainstContext('道', { ...baseContext, selection: '道' }).verified).toBe(
      true,
    )
    expect(
      verifyEvidenceAgainstContext('C++', {
        ...baseContext,
        selection: 'We build the engine in C++ and C#.',
      }).status,
    ).toBe('matched')
    expect(
      verifyEvidenceAgainstContext('C++', {
        ...baseContext,
        selection: 'The architecture uses Rust.',
      }).verified,
    ).toBe(false)
  })
})

describe('M1a: 提示词构造与悬浮窗口多边缘定位', () => {
  it('规范化追问历史：最多保留 20 轮且合并连续同角色消息', () => {
    const longHistory = Array.from({ length: 50 }, (_, idx) => ({
      role: idx % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `msg-${idx}`,
    }))
    const normalized = normalizeConversationHistory(longHistory)
    expect(normalized).toHaveLength(40)

    const merged = normalizeConversationHistory([
      { role: 'user', content: 'A' },
      { role: 'user', content: 'B' },
      { role: 'assistant', content: 'C' },
    ])
    expect(merged).toEqual([
      { role: 'user', content: 'A\n\nB' },
      { role: 'assistant', content: 'C' },
    ])
  })

  it('翻译动作支持 instruction 覆盖目标语言', () => {
    const prompt = buildActionPrompt({
      actionId: 'translate',
      translationTargetLanguage: 'zh-CN',
      instruction: 'Japanese',
      context: {
        id: 'c1',
        selection: 'Hello world',
        mode: 'selection',
        origin: 'selection',
        budgetTokens: 1200,
        layers: { l1: false, l2: false, l3: false, l4: false },
        capturedAt: '2026-12-01T00:00:00Z',
      },
    })
    expect(prompt.system).toContain('Japanese')
  })

  it('translate 追问保留原目标语言，工作台续聊保留首轮提问，长文与分片指令按预算裁剪', () => {
    const baseCtx: ContextSnapshot = {
      id: 'ctx-prompt',
      selection: 'Hello world',
      mode: 'selection',
      origin: 'selection',
      budgetTokens: 1200,
      layers: { l1: false, l2: false, l3: false, l4: false },
      capturedAt: '2026-12-06T00:00:00.000Z',
    }

    const followUp = buildActionPrompt({
      actionId: 'translate',
      context: baseCtx,
      translationTargetLanguage: '简体中文',
      instruction: '请改成更口语化的表达',
      history: [{ role: 'assistant', content: '你好，世界。' }],
    })
    expect(followUp.system).toContain('翻译为 简体中文')
    expect(followUp.system).not.toContain('翻译为 请改成更口语化的表达')
    expect(followUp.messages[followUp.messages.length - 1]?.content).toContain(
      '请改成更口语化的表达',
    )

    const wsPrompt = buildActionPrompt({
      actionId: 'explain',
      context: baseCtx,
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

    const docCtx: ContextSnapshot = {
      ...baseCtx,
      mode: 'document',
      layers: { l1: false, l2: false, l3: false, l4: true },
      documentText: 'A'.repeat(25_000),
    }
    const directPrompt = buildActionPrompt({
      actionId: 'summarize',
      context: docCtx,
      translationTargetLanguage: '简体中文',
      includeDocumentText: true,
      maxInputTokens: 20_000,
    })
    expect(directPrompt.messages[0]!.content.length).toBeGreaterThan(8_000)

    const trimmedPrompt = buildActionPrompt({
      actionId: 'explain',
      context: baseCtx,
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

    const reducePrompt = buildSegmentReducePrompt({
      segmentSummaries: Array.from({ length: 12 }, (_, idx) => ({
        index: idx + 1,
        heading: `第 ${idx + 1} 节`,
        summary: '要点'.repeat(1200),
      })),
      context: docCtx,
      actionId: 'summarize',
      translationTargetLanguage: '简体中文',
      maxInputTokens: 2000,
    })
    expect(reducePrompt.estimatedInputTokens).toBeLessThan(3500)

    const translateMap = buildSegmentMapPrompt({
      segment: { index: 1, total: 3, text: 'Hello world', estimatedTokens: 10 },
      actionId: 'translate',
      translationTargetLanguage: 'English',
    })
    expect(translateMap.system).toContain('长文分片翻译助手')
    expect(translateMap.system).toContain('翻译为 English')

    const polishMap = buildSegmentMapPrompt({
      segment: { index: 1, total: 3, text: 'Hello world', estimatedTokens: 10 },
      actionId: 'polish',
      translationTargetLanguage: '简体中文',
    })
    expect(polishMap.system).toContain('润色')
    expect(polishMap.system).toContain('不是 A，而是 B')
  })

  it('润色包含 Markdown 标题、列表与代码块的文档时，裸 JSON 与外层围栏 JSON 均可无损解析', () => {
    const markdownBody = [
      '# 架构说明',
      '',
      '- 模块职责单一',
      '- 数据流向清晰',
      '',
      '```ts',
      'export const greet = (name: string) => `Hello, ${name}`',
      '```',
    ].join('\n')

    const rawJson = JSON.stringify({
      coreMeaning: markdownBody,
      keyPoints: [],
      evidenceSpan: '',
      title: '架构说明文档',
      kind: 'document',
      confidence: 'high',
      alternatives: [],
      domain: null,
      site: null,
    })

    const directParsed = parseModelAnswerJson(rawJson, 'polish', '润色')
    expect(directParsed.ok).toBe(true)
    if (directParsed.ok) {
      expect(directParsed.answer.coreMeaning).toBe(markdownBody)
      expect(directParsed.answer.title).toBe('架构说明文档')
    }

    const fencedJson = `\`\`\`json\n${rawJson}\n\`\`\``
    const repairedParsed = parseModelAnswerJson(fencedJson, 'polish', '润色')
    expect(repairedParsed.ok).toBe(true)
    if (repairedParsed.ok) {
      expect(repairedParsed.repairedLocally).toBe(true)
      expect(repairedParsed.answer.coreMeaning).toBe(markdownBody)
    }
  })

  it('全部 8 种内置回答语言与自定义语言均完整同步约束提示词、修复重试与长文分片指令', () => {
    const baseCtx: ContextSnapshot = {
      id: 'ctx-i18n',
      selection: 'Muse',
      mode: 'selection',
      origin: 'selection',
      sourceApp: 'Chrome',
      windowTitle: 'LINUX DO Topic',
      pageUrl: 'https://linux.do/t/topic/1',
      surrounding: 'Muse is a personal AI agent.',
      budgetTokens: 1200,
      layers: { l1: true, l2: true, l3: true, l4: false },
      capturedAt: '2026-12-07T00:00:00.000Z',
    }

    const localeExpectations: Record<
      PromptLocale,
      { roleMarker: string; purityMarker: string; styleMarker: string; glossaryHeader: string }
    > = {
      'zh-CN': {
        roleMarker: '你是 Glossae 桌面阅读助手',
        purityMarker: '核心含义纯粹性要求',
        styleMarker: '不是 A，而是 B',
        glossaryHeader: '[用户术语表]',
      },
      'zh-TW': {
        roleMarker: '你是 Glossae 桌面閱讀助手',
        purityMarker: '核心含義純粹性要求',
        styleMarker: '不是 A，而是 B',
        glossaryHeader: '[使用者術語表]',
      },
      'en-US': {
        roleMarker: 'You are Glossae, a desktop reading assistant',
        purityMarker: 'Core Meaning Purity Rule',
        styleMarker: 'not A, but B',
        glossaryHeader: '[User Glossary]',
      },
      'ja-JP': {
        roleMarker: 'あなたは Glossae デスクトップ読書アシスタント',
        purityMarker: '核心定義の純粋性要件',
        styleMarker: 'A ではなく B である',
        glossaryHeader: '[ユーザー用語集]',
      },
      'ko-KR': {
        roleMarker: '당신은 Glossae 데스크톱 읽기 도우미',
        purityMarker: '핵심 정의 순수성 규칙',
        styleMarker: 'A가 아니라 B이다',
        glossaryHeader: '[사용자 용어집]',
      },
      'fr-FR': {
        roleMarker: 'Vous êtes Glossae, un assistant de lecture bureautique',
        purityMarker: 'Exigence de pureté de la définition principale',
        styleMarker: 'pas A, mais B',
        glossaryHeader: '[Glossaire utilisateur]',
      },
      'de-DE': {
        roleMarker: 'Du bist Glossae, ein Desktop-Leseassistent',
        purityMarker: 'Reinheit der Kerndefinition',
        styleMarker: 'nicht A, sondern B',
        glossaryHeader: '[Nutzerglossar]',
      },
      'es-ES': {
        roleMarker: 'Eres Glossae, un asistente de lectura de escritorio',
        purityMarker: 'Regla de pureza de la definición esencial',
        styleMarker: 'no es A, sino B',
        glossaryHeader: '[Glosario del usuario]',
      },
    }

    for (const locale of SUPPORTED_PROMPT_LOCALES) {
      const expected = localeExpectations[locale]
      const prompt = buildActionPrompt({
        actionId: 'explain',
        context: baseCtx,
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
        webSources: [{ title: 'Muse', url: 'https://muse.ai', snippet: 'Personal AI agent' }],
        glossaryEntries: [
          {
            id: 'g1',
            term: 'Muse',
            normalizedTerm: 'muse',
            domain: 'AI',
            action: 'explain',
            kind: 'term',
            coreMeaning: 'Personal AI agent',
            keyPoints: [],
            evidenceQuote: 'Muse is a personal AI agent.',
            sourceUrl: null,
            sourceApp: null,
            sourceTitle: null,
            capturedAt: '2026-12-07T00:00:00Z',
            reviewedAt: '2026-12-07T00:00:00Z',
            draftId: 'd1',
            model: 'gpt-4o-mini',
            confidence: 'high',
            alternatives: [],
            createdAt: '2026-12-07T00:00:00Z',
            updatedAt: '2026-12-07T00:00:00Z',
            occurrences: [],
            revisions: [],
          },
        ],
      })

      expect(prompt.system).toContain(expected.roleMarker)
      expect(prompt.system).toContain(expected.purityMarker)
      expect(prompt.system).toContain(expected.styleMarker)
      expect(prompt.system).toContain('❌')
      expect(prompt.system).toContain('✅')
      expect(prompt.system).toContain('"coreMeaning"')
      expect(prompt.messages[0]!.content).toContain(expected.glossaryHeader)

      // 非中文模板不得夹杂中文系统提示指令
      if (locale !== 'zh-CN' && locale !== 'zh-TW') {
        expect(prompt.system).not.toContain('你是 Glossae')
        expect(prompt.system).not.toContain('核心含义纯粹性要求')
        expect(prompt.messages[0]!.content).not.toContain('[选区 L0]')
      }

      // 修复提示词与分段 Map-Reduce 同步目标语言
      const schemaRepair = buildSchemaRepairPrompt('{bad json', locale)
      expect(schemaRepair.system).toContain(expected.purityMarker)
      const evidenceRepair = buildEvidenceRepairPrompt({
        previousJson: '{"coreMeaning":"x"}',
        evidenceSources: ['Muse is a personal AI agent.'],
        answerLanguage: locale,
      })
      expect(evidenceRepair.system).toContain(expected.purityMarker)
      const mapPrompt = buildSegmentMapPrompt({
        segment: { index: 1, total: 2, text: 'Segment body', estimatedTokens: 10 },
        actionId: 'summarize',
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      if (locale !== 'zh-CN' && locale !== 'zh-TW') {
        expect(mapPrompt.system).not.toContain('中文输出本节摘要')
      }
      const reducePrompt = buildSegmentReducePrompt({
        segmentSummaries: [{ index: 1, heading: 'Intro', summary: 'Summary text' }],
        context: baseCtx,
        actionId: 'summarize',
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(reducePrompt.system).toContain('"evidenceSpan": ""')
      expect(reducePrompt.system).toContain('"domain": null')
      const explainReducePrompt = buildSegmentReducePrompt({
        segmentSummaries: [{ index: 1, heading: 'Intro', summary: 'Summary text' }],
        context: baseCtx,
        actionId: 'explain',
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(explainReducePrompt.system).toContain(expected.purityMarker)

      // 翻译契约保持精简译文，仅允许单词/短语附带备选译法，固定清空 keyPoints / evidenceSpan / domain / site
      const translatePrompt = buildActionPrompt({
        actionId: 'translate',
        context: baseCtx,
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(translatePrompt.system).toContain('"keyPoints": []')
      expect(translatePrompt.system).toContain('"evidenceSpan": ""')
      expect(translatePrompt.system).toContain('"domain": null')

      // 润色契约同步表达风格约束与 Markdown 结构保留说明
      const polishPrompt = buildActionPrompt({
        actionId: 'polish',
        context: baseCtx,
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(polishPrompt.system).toContain(expected.styleMarker)
      expect(polishPrompt.system).toContain('Markdown')
      const polishMapPrompt = buildSegmentMapPrompt({
        segment: { index: 1, total: 2, text: '# Title\n\nBody text', estimatedTokens: 10 },
        actionId: 'polish',
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(polishMapPrompt.system).toContain('Markdown')

      // 多轮追问（如对润色结果追问“和原文有哪些不同”或提出修改要求）自动切换至追问专用契约：
      // 先展示思考与分析过程，再按需输出最新正文，不再套用首轮禁止说明的润色模板
      const polishFollowUp = buildActionPrompt({
        actionId: 'polish',
        context: baseCtx,
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
        instruction: '和原文有哪些不同？请改得更简练。',
        history: [{ role: 'assistant', content: '上一轮润色结果' }],
      })
      expect(polishFollowUp.system).toContain(expected.styleMarker)
      expect(polishFollowUp.system).not.toContain('严禁输出修改说明')
      expect(polishFollowUp.system).not.toContain('NEVER output editing notes')
      expect(polishFollowUp.system).not.toContain(expected.purityMarker)
    }

    // 简体中文首轮润色强约束实质性润色；追问轮明确要求先展示思考与分析过程再输出最新内容
    const zhPolishFirst = buildActionPrompt({
      actionId: 'polish',
      context: baseCtx,
      translationTargetLanguage: 'zh-CN',
      answerLanguage: 'zh-CN',
    })
    expect(zhPolishFirst.system).toContain('实质性润色')
    expect(zhPolishFirst.system).toContain('禁止原封不动照搬原文一字不改')

    const zhPolishFollowUp = buildActionPrompt({
      actionId: 'polish',
      context: baseCtx,
      translationTargetLanguage: 'zh-CN',
      answerLanguage: 'zh-CN',
      instruction: '和原文有哪些不同？',
      history: [{ role: 'assistant', content: '上一轮润色文本' }],
    })
    expect(zhPolishFollowUp.system).toContain('先结合对话历史、原文与用户最新的提问或要求进行思考')
    expect(zhPolishFollowUp.system).toContain('展示你的思考与分析过程')
    expect(zhPolishFollowUp.system).toContain('严禁忽略用户追问而机械套用首轮固定模板')

    // 自定义语言（如 pt-BR）：使用英文完整约束底座 + 显式 pt-BR 输出要求
    const customPrompt = buildActionPrompt({
      actionId: 'explain',
      context: baseCtx,
      translationTargetLanguage: 'en-US',
      answerLanguage: 'pt-BR',
    })
    expect(customPrompt.system).toContain('You are Glossae, a desktop reading assistant')
    expect(customPrompt.system).toContain('in pt-BR')
    expect(customPrompt.system).toContain('Core Meaning Purity Rule')

    // 润色动作在全部 8 种内置语言下使用纯文本片段专用契约：不引入解释类 1–2 句核心定义约束，强制 keyPoints 为空数组
    for (const locale of SUPPORTED_PROMPT_LOCALES) {
      const polishPrompt = buildActionPrompt({
        actionId: 'polish',
        context: baseCtx,
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(polishPrompt.system).toContain('"keyPoints": []')
      expect(polishPrompt.system).toContain('"evidenceSpan": ""')
      expect(polishPrompt.system).toContain('\\n\\n')
      expect(polishPrompt.system).not.toContain('Core Meaning Purity Rule')
      expect(polishPrompt.system).not.toContain('核心含义纯粹性要求')

      const polishReduce = buildSegmentReducePrompt({
        segmentSummaries: [{ index: 1, summary: 'Polished paragraph one.' }],
        context: baseCtx,
        actionId: 'polish',
        translationTargetLanguage: 'zh-CN',
        answerLanguage: locale,
      })
      expect(polishReduce.system).toContain('"keyPoints": []')
      expect(polishReduce.system).not.toContain('Core Meaning Purity Rule')
    }
  })

  it('悬浮窗口默认右下定位，靠近边缘自动翻转并夹紧在工作区内', () => {
    const workArea = { x: 0, y: 0, width: 1440, height: 900 }
    const normal = computeFloatingWindowPosition({
      anchorBounds: { x: 200, y: 200, width: 80, height: 20 },
      windowSize: { width: 400, height: 200 },
      workArea,
    })
    expect(normal).toEqual({ x: 288, y: 228 })

    const nearBottomRight = computeFloatingWindowPosition({
      anchorBounds: { x: 1320, y: 840, width: 80, height: 20 },
      windowSize: { width: 400, height: 200 },
      workArea,
    })
    expect(nearBottomRight.x).toBeLessThanOrEqual(workArea.width - 400)
    expect(nearBottomRight.y).toBeLessThanOrEqual(workArea.height - 200)
    expect(nearBottomRight.x).toBeGreaterThanOrEqual(0)
    expect(nearBottomRight.y).toBeGreaterThanOrEqual(0)

    // 工具栏 belowCenter 居中贴近选区：靠近右侧边缘时仅向内夹紧，不甩到左侧远处
    const toolbarNearRight = computeFloatingWindowPosition({
      anchorBounds: { x: 1080, y: 240, width: 80, height: 26 },
      windowSize: { width: 416, height: 260 },
      workArea,
      align: 'belowCenter',
    })
    // 选区中心 1120 -> 1120 - 208 = 912（紧贴选区下方正中，未被甩到 656）
    expect(toolbarNearRight).toEqual({ x: 912, y: 274 })
  })

  it('按 posLevel 解析原生划词坐标，忽略未填充的 (0, 0) startTop/endBottom 避免偏移到左上角', () => {
    // macOS MOUSE_DUAL (posLevel = 2) 场景：startTop/endBottom 为未填充的 (0, 0)
    const mouseDual = resolveSelectionBoundsFromPoints({
      posLevel: 2,
      startTop: { x: 0, y: 0 },
      endBottom: { x: 0, y: 0 },
      mousePosStart: { x: 420, y: 310 },
      mousePosEnd: { x: 560, y: 332 },
      fallbackCursor: { x: 560, y: 332 },
    })
    expect(mouseDual).toEqual({ x: 420, y: 310, width: 140, height: 22 })

    // macOS MOUSE_SINGLE (posLevel = 1) 场景：双击选词仅 mousePosEnd 有效
    const mouseSingle = resolveSelectionBoundsFromPoints({
      posLevel: 1,
      startTop: { x: 0, y: 0 },
      endBottom: { x: 0, y: 0 },
      mousePosStart: { x: 0, y: 0 },
      mousePosEnd: { x: 640, y: 400 },
      fallbackCursor: { x: 640, y: 400 },
    })
    expect(mouseSingle).toEqual({ x: 640, y: 400, width: 12, height: 18 })

    // SEL_FULL (posLevel = 3) 且有效矩形时优先使用 startTop-endBottom
    const selFull = resolveSelectionBoundsFromPoints({
      posLevel: 3,
      startTop: { x: 300, y: 200 },
      endBottom: { x: 480, y: 224 },
      mousePosStart: { x: 305, y: 210 },
      mousePosEnd: { x: 475, y: 215 },
      fallbackCursor: { x: 500, y: 250 },
    })
    expect(selFull).toEqual({ x: 300, y: 200, width: 180, height: 24 })

    // 所有原生点位均为 -99999 或 (0, 0) 时安全回退到鼠标光标位置
    const fallback = resolveSelectionBoundsFromPoints({
      posLevel: 0,
      startTop: { x: 0, y: 0 },
      endBottom: { x: 0, y: 0 },
      mousePosStart: { x: -99999, y: -99999 },
      mousePosEnd: { x: -99999, y: -99999 },
      fallbackCursor: { x: 720, y: 450 },
    })
    expect(fallback).toEqual({ x: 720, y: 450, width: 12, height: 18 })
  })

  it('流式全字段增量解析实时提取 coreMeaning、keyPoints 与 evidenceSpan，并在纯文本时安全回退', () => {
    const step1 = extractStreamingAnswerPreview('{"coreMeaning":"核心含义正在')
    expect(step1.coreMeaning).toBe('核心含义正在')
    expect(step1.coreMeaningDone).toBe(false)
    expect(step1.keyPoints).toEqual([])

    const step2 = extractStreamingAnswerPreview(
      '{"coreMeaning":"核心含义完成","keyPoints":["第一条补充","第二条正在生',
    )
    expect(step2.coreMeaning).toBe('核心含义完成')
    expect(step2.coreMeaningDone).toBe(true)
    expect(step2.keyPoints).toEqual(['第一条补充', '第二条正在生'])
    expect(step2.keyPointsDone).toBe(false)

    const step3 = extractStreamingAnswerPreview(
      '{"coreMeaning":"核心含义完成","keyPoints":["第一条补充","第二条完成"],"evidenceSpan":"原文片段正',
    )
    expect(step3.keyPointsDone).toBe(true)
    expect(step3.evidenceSpan).toBe('原文片段正')
    expect(step3.evidenceSpanDone).toBe(false)

    const plainFallback = extractStreamingAnswerPreview(
      '这是一段模型直接返回的纯文本解释内容，没有按 JSON 开头。',
    )
    expect(plainFallback.coreMeaning).toContain('纯文本解释内容')

    // 非法 \u 转义不冻结后续流式输出，跨 chunk 高代理不劈裂
    expect(
      extractStreamingAnswerPreview('{"coreMeaning":"路径 \\user\\local 正常继续输出').coreMeaning,
    ).toContain('正常继续输出')
    expect(extractStreamingAnswerPreview('{"coreMeaning":"hello \\uD83D').coreMeaning).toBe(
      'hello ',
    )
    expect(
      extractStreamingAnswerPreview('{"coreMeaning":"hello \\uD83D\\uDE00"}').coreMeaning,
    ).toBe('hello 😀')
  })

  it('模型使用量统计准确累计请求次数、成功/失败分布与 Token 数', () => {
    const after1 = applyUsageSuccess(undefined, 'p1', {
      promptTokens: 1200,
      completionTokens: 300,
      estimated: false,
      timestamp: '2026-12-02T15:00:00.000Z',
    })
    expect(after1.totalRequests).toBe(1)
    expect(after1.successRequests).toBe(1)
    expect(after1.totalTokens).toBe(1500)

    const after2 = applyUsageFailure(after1, 'p1', {
      timestamp: '2026-12-02T15:05:00.000Z',
    })
    expect(after2.totalRequests).toBe(2)
    expect(after2.successRequests).toBe(1)
    expect(after2.failedRequests).toBe(1)
    expect(after2.totalTokens).toBe(1500)

    expect(formatTokenCount(12_500)).toBe('12.5K')
  })

  it('右侧垂直居中定位在单窗与双窗并排场景下均保持工作区内且不重叠', () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 875 }
    const resultPos = computeRightMiddlePlacement({
      windowSize: { width: 600, height: 740 },
      workArea,
    })
    expect(resultPos).toEqual({
      x: 1440 - 600 - 20,
      y: Math.round(25 + (875 - 740) / 2),
    })

    // 搜索窗口在结果面板已显示时自动向左并排错开，互不重叠
    const searchPos = computeRightMiddlePlacement({
      windowSize: { width: 680, height: 780 },
      workArea,
      siblingRect: { x: resultPos.x, y: resultPos.y, width: 600, height: 740 },
    })
    expect(searchPos.x + 680).toBeLessThanOrEqual(resultPos.x)
    expect(searchPos.x).toBeGreaterThanOrEqual(workArea.x)
    expect(searchPos.y).toBe(Math.round(25 + (875 - 780) / 2))

    // 跨屏副屏 siblingRect 仍被夹紧在主屏工作区内
    const crossDisplay = computeRightMiddlePlacement({
      siblingRect: { x: -800, y: 1200, width: 420, height: 500 },
      windowSize: { width: 520, height: 600 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })
    expect(crossDisplay.x).toBeGreaterThanOrEqual(0)
    expect(crossDisplay.x + 520).toBeLessThanOrEqual(1440)
    expect(crossDisplay.y).toBeGreaterThanOrEqual(0)
    expect(crossDisplay.y + 600).toBeLessThanOrEqual(900)
  })

  it('各动作能力边界与单词/短语翻译判定准确收敛', () => {
    expect(getActionCapabilities('explain')).toMatchObject({
      awaitPendingL2: true,
      autoWebSearch: true,
      glossaryFeedback: true,
      verifyEvidence: true,
      glossaryReview: true,
      showEvidenceCard: true,
      showTermMetaBadges: true,
      showAlternativesBadge: true,
      showExplainQuickTools: true,
    })
    expect(getActionCapabilities('translate')).toMatchObject({
      awaitPendingL2: false,
      autoWebSearch: false,
      glossaryFeedback: false,
      verifyEvidence: false,
      glossaryReview: false,
      showEvidenceCard: false,
      showTermMetaBadges: false,
      showAlternativesBadge: true,
      showExplainQuickTools: false,
    })
    expect(getActionCapabilities('summarize')).toMatchObject({
      awaitPendingL2: false,
      autoWebSearch: false,
      glossaryFeedback: false,
      verifyEvidence: false,
      glossaryReview: false,
      showEvidenceCard: false,
      showTermMetaBadges: false,
      showAlternativesBadge: false,
      showExplainQuickTools: false,
    })
    expect(getActionCapabilities('polish')).toMatchObject({
      awaitPendingL2: false,
      autoWebSearch: false,
      glossaryFeedback: false,
      verifyEvidence: false,
      glossaryReview: false,
      showEvidenceCard: false,
      showTermMetaBadges: false,
      showAlternativesBadge: false,
      showExplainQuickTools: false,
    })

    // 单词与极短词组允许极简备选译法，整句/多句/带逗号或换行文本收口为纯净译文
    expect(isShortTranslationTerm('glossary')).toBe(true)
    expect(isShortTranslationTerm('local-first')).toBe(true)
    expect(isShortTranslationTerm('context-grounded AI')).toBe(true)
    expect(isShortTranslationTerm('本地优先')).toBe(true)
    expect(
      isShortTranslationTerm(
        'Local-first desktop reading assistant for macOS & Windows with context-grounded AI actions, offline OCR, and Obsidian glossary sync.',
      ),
    ).toBe(false)
    expect(isShortTranslationTerm('这是一句完整的话。')).toBe(false)
    expect(isShortTranslationTerm('第一行\n第二行')).toBe(false)
    expect(isShortTranslationTerm('   ')).toBe(false)
  })
})
