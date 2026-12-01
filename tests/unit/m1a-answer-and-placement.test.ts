import { describe, expect, it } from 'vitest'
import { buildActionPrompt, normalizeConversationHistory } from '@core/actions/prompts'
import { verifyEvidenceAgainstContext } from '@core/answer/evidence'
import { buildSchemaFallbackAnswer, parseModelAnswerJson } from '@core/answer/parser'
import type { ContextSnapshot } from '@core/context/index'
import { computeFloatingWindowPosition } from '@core/context/placement'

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
  })
})
