import { describe, expect, it } from 'vitest'
import { buildInterruptedAnswerPlaceholder, extractStreamingCoreMeaning } from '@core/answer/index'
import {
  allocateContextBudget,
  codePointLength,
  estimateTokens,
  type ContextSnapshot,
} from '@core/context/index'
import {
  buildDedupeKey,
  normalizeDomain,
  normalizeTerm,
  sanitizeFileNameSegment,
} from '@core/glossary/index'
import { canPurgeDraft, evaluateDraftRejectability, validateDraftReview } from '@core/review/index'
import {
  applyUsageFailure,
  computeDocumentThresholdD,
  computeSegmentTargetTokens,
  decideTextRoute,
  MODEL_PROFILE_DEFAULTS,
  validateModelProfileInput,
} from '@core/routing/index'
import { validateSearchTemplate } from '@core/search/index'
import {
  extractApiKeyLastFour,
  isValidObsidianFileNameTemplate,
  isValidObsidianRelativeFolder,
  resolveUiLanguage,
} from '@core/settings/index'
import { sanitizeLogMessage } from '@main/services/logger'

describe('AC-35: 语言跟随系统与回退规则', () => {
  it('显式语言设置原样返回', () => {
    expect(resolveUiLanguage('zh-CN', 'en-US')).toBe('zh-CN')
    expect(resolveUiLanguage('en-US', 'zh-CN')).toBe('en-US')
  })

  it('system 模式匹配受支持语言，不受支持时回退 zh-CN', () => {
    expect(resolveUiLanguage('system', 'en-US')).toBe('en-US')
    expect(resolveUiLanguage('system', 'en-GB')).toBe('en-US')
    expect(resolveUiLanguage('system', 'zh-Hans-CN')).toBe('zh-CN')
    expect(resolveUiLanguage('system', 'fr-FR')).toBe('zh-CN')
    expect(resolveUiLanguage('system', 'ja-JP')).toBe('zh-CN')
    expect(resolveUiLanguage('system', '')).toBe('zh-CN')
    expect(resolveUiLanguage('system', undefined)).toBe('zh-CN')
  })
})

describe('模型档案、用量与文本路由纯规则', () => {
  it('拒绝非法上下文窗口、非正 maxOutputTokens、小数窗口与带 query 的 baseUrl', () => {
    const baseProfile = {
      id: 'p1',
      name: 'Test',
      protocol: 'openai' as const,
      baseUrl: 'https://api.example.com/v1',
      model: 'mini',
      contextWindow: 16000,
      maxOutputTokens: 1024,
      vision: false,
      temperature: 0.7,
      jsonMode: false,
    }
    expect(
      validateModelProfileInput({ ...baseProfile, contextWindow: 3000, maxOutputTokens: 2048 })
        ?.code,
    ).toBe('E_MODEL_PROFILE_INVALID')
    expect(validateModelProfileInput({ ...baseProfile, maxOutputTokens: 0 })?.code).toBe(
      'E_MODEL_PROFILE_INVALID',
    )
    expect(validateModelProfileInput({ ...baseProfile, contextWindow: 16000.5 })?.code).toBe(
      'E_MODEL_PROFILE_INVALID',
    )
    expect(
      validateModelProfileInput({ ...baseProfile, baseUrl: 'https://api.openai.com/v1?foo=1' })
        ?.code,
    ).toBe('E_MODEL_PROFILE_INVALID')
  })

  it('默认参数满足 target <= D 且分档阈值符合预期', () => {
    const { contextWindow, maxOutputTokens } = MODEL_PROFILE_DEFAULTS
    const d = computeDocumentThresholdD(contextWindow, maxOutputTokens)
    const target = computeSegmentTargetTokens(contextWindow, maxOutputTokens)
    expect(d).toBe(3276)
    expect(target).toBeLessThanOrEqual(d)
    expect(decideTextRoute(1000, contextWindow, maxOutputTokens).strategy).toBe('direct')
    expect(decideTextRoute(4000, contextWindow, maxOutputTokens).strategy).toBe('segmented')
    expect(decideTextRoute(7000, contextWindow, maxOutputTokens).strategy).toBe('forcedSegmented')
  })

  it('applyUsageFailure 记录失败前已消耗 Token 且不增加 successRequests', () => {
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

describe('语境估算与贪心预算分配', () => {
  it('按 Unicode 码点计算长度并合理估算中英文混合 token', () => {
    expect(codePointLength('😀a中文')).toBe(4)
    expect(estimateTokens('中文测试 hello world')).toBe(7)
  })

  it('L0 不截断，剩余预算按 L1 -> L3 -> L2 -> L4 贪心分配并在超预算时 70/30 截断', () => {
    const snapshot: ContextSnapshot = {
      id: 'ctx-1',
      selection: 'muse',
      mode: 'selection',
      origin: 'selection',
      sourceApp: 'Browser',
      windowTitle: 'Linux.do 讨论区',
      pageUrl: 'https://example.com/t/12345',
      surrounding: '前缀文本'.repeat(40) + '中间内容'.repeat(40) + '尾部文本'.repeat(40),
      budgetTokens: 80,
      layers: { l1: true, l2: true, l3: true, l4: false },
      capturedAt: '2026-12-01T00:00:00Z',
    }
    const allocated = allocateContextBudget(snapshot)
    expect(allocated.selection).toBe('muse')
    expect(allocated.sourceApp).toBe('Browser')
    expect(allocated.pageUrl).toBe('https://example.com/t/12345')
    expect(allocated.truncatedLayers).toContain('l2')
    expect(allocated.surrounding).toContain('…')
  })
})

describe('流式 JSON 解析与取消占位回答', () => {
  it('增量提取 coreMeaning 并处理转义字符', () => {
    expect(extractStreamingCoreMeaning('{"title":"muse"')).toBeNull()
    expect(extractStreamingCoreMeaning('{"title":"muse","coreMeaning":"第一行\\n第二行')).toBe(
      '第一行\n第二行',
    )
    expect(extractStreamingCoreMeaning('{"coreMeaning":"完整\\"释义\\"","keyPoints":[]}')).toBe(
      '完整"释义"',
    )
  })

  it('构建带 interrupted = true 的占位回答', () => {
    const placeholder = buildInterruptedAnswerPlaceholder({
      actionId: 'explain',
      title: 'muse',
    })
    expect(placeholder.interrupted).toBe(true)
    expect(placeholder.coreMeaning).toBe('')
    expect(placeholder.confidence).toBe('low')
    expect(placeholder.kind).toBe('term')
  })
})

describe('术语归一化、搜索引擎与审核规则', () => {
  it('正确归一化术语与领域并生成去重键', () => {
    expect(normalizeTerm('  “Hello   WORLD”！ ')).toBe('hello world')
    expect(normalizeDomain('  general  ')).toBeNull()
    expect(normalizeDomain('  Linux.do  ')).toBe('Linux.do')
    expect(buildDedupeKey('Muse!', 'general')).toBe('muse::general')
    expect(sanitizeFileNameSegment('foo/bar:baz*?')).toBe('foobarbaz')
  })

  it('校验搜索模板与日志敏感凭证脱敏', () => {
    expect(validateSearchTemplate('https://example.com/q={query}').ok).toBe(true)
    expect(validateSearchTemplate('https://example.com/no-placeholder').ok).toBe(false)
    expect(validateSearchTemplate('javascript:alert({query})').ok).toBe(false)

    const sanitized = sanitizeLogMessage(
      'x-api-key: my-secret-header-12345 AIzaSyD1234567890abcdef data:image/png;base64,AAAA1111 Authorization: Basic dXNlcjpwYXNz Authorization: ApiKey myApiKeySecret99 Token tok_abc123456 https://a.com/cb#pureHashSecret123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature123456 password=mySecret99',
    )
    for (const secret of [
      'my-secret-header-12345',
      'AIzaSyD1234567890abcdef',
      'dXNlcjpwYXNz',
      'myApiKeySecret99',
      'tok_abc123456',
      'pureHashSecret123',
      'signature123456',
      'mySecret99',
    ]) {
      expect(sanitized).not.toContain(secret)
    }
    expect(sanitized).toContain('data:image/[REDACTED]')
  })

  it('校验审核字段与 Obsidian 路径安全边界', () => {
    const invalidTerm = validateDraftReview({
      draftId: 'd1',
      review: {
        term: '   ',
        domain: null,
        coreMeaning: '含义',
        keyPoints: [],
        evidenceQuote: '',
      },
      mergeMode: 'create',
      duplicateOf: null,
    })
    expect(invalidTerm?.field).toBe('term')

    expect(canPurgeDraft('written')).toBe(true)
    expect(canPurgeDraft('rejected')).toBe(true)
    expect(canPurgeDraft('partial')).toBe(false)

    expect(
      evaluateDraftRejectability({
        status: 'partial',
        hasOkTarget: true,
        hasPendingOrFailedTarget: true,
        isWriteLocked: false,
      }),
    ).toEqual({ allowed: false, reason: 'partialProtected' })

    expect(isValidObsidianRelativeFolder('Glossae/{{domain}}')).toBe(true)
    expect(isValidObsidianRelativeFolder('../escape')).toBe(false)
    expect(isValidObsidianRelativeFolder('/abs/path')).toBe(false)
    expect(isValidObsidianFileNameTemplate('{{term}}.md')).toBe(true)
    expect(isValidObsidianFileNameTemplate('note.md')).toBe(false)
    expect(extractApiKeyLastFour('sk-test-123456')).toBe('3456')
    expect(extractApiKeyLastFour('   ')).toBeNull()
  })
})
