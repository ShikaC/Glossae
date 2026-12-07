import { describe, expect, it } from 'vitest'
import {
  buildActionPrompt,
  buildSegmentMapPrompt,
  buildSegmentReducePrompt,
  normalizeConversationHistory,
} from '@core/actions/prompts'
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
})
