import { describe, expect, it } from 'vitest'
import { ACTION_IDS, ACTION_REGISTRY, isModelActionId } from '@core/actions/index'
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
  computeDocumentThresholdD,
  computeSegmentTargetTokens,
  decideTextRoute,
  MODEL_PROFILE_DEFAULTS,
  validateModelProfileInput,
} from '@core/routing/index'
import {
  createDefaultSearchEngines,
  pickEffectiveSearchEngine,
  validateSearchTemplate,
} from '@core/search/index'
import {
  extractApiKeyLastFour,
  isValidObsidianFileNameTemplate,
  isValidObsidianRelativeFolder,
  resolveUiLanguage,
} from '@core/settings/index'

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

describe('动作注册表', () => {
  it('包含全部 6 个唯一动作并区分模型动作', () => {
    expect(ACTION_IDS).toHaveLength(6)
    expect(isModelActionId('explain')).toBe(true)
    expect(isModelActionId('translate')).toBe(true)
    expect(isModelActionId('summarize')).toBe(true)
    expect(isModelActionId('polish')).toBe(true)
    expect(isModelActionId('search')).toBe(false)
    expect(isModelActionId('copy')).toBe(false)
    expect(ACTION_REGISTRY.explain.promptVersion).toBe('explain-v1')
  })
})

describe('模型档案与文本路由纯规则', () => {
  it('拒绝上下文窗口不足 1536 可用空间的档案', () => {
    const err = validateModelProfileInput({
      id: 'p1',
      name: 'Small',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'mini',
      contextWindow: 3000,
      maxOutputTokens: 2048,
      vision: false,
      temperature: 0.7,
      jsonMode: false,
    })
    expect(err?.code).toBe('E_MODEL_PROFILE_INVALID')
  })

  it('默认参数满足 target <= D 且分档阈值符合公式', () => {
    const { contextWindow, maxOutputTokens } = MODEL_PROFILE_DEFAULTS
    const d = computeDocumentThresholdD(contextWindow, maxOutputTokens)
    const target = computeSegmentTargetTokens(contextWindow, maxOutputTokens)
    expect(d).toBe(Math.floor(Math.min(8000, 0.4 * 8192, 8192 - 2048)))
    expect(target).toBeLessThanOrEqual(d)
    expect(decideTextRoute(1000, contextWindow, maxOutputTokens).strategy).toBe('direct')
    expect(decideTextRoute(4000, contextWindow, maxOutputTokens).strategy).toBe('segmented')
    expect(decideTextRoute(7000, contextWindow, maxOutputTokens).strategy).toBe('forcedSegmented')
  })
})

describe('语境估算与贪心预算分配', () => {
  it('按 Unicode 码点计算长度并按公式估算 token', () => {
    expect(codePointLength('😀a中文')).toBe(4)
    expect(estimateTokens('中文测试 hello world')).toBe(Math.ceil(4 * 0.9 + 2 * 1.3))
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

  it('校验搜索模板与回退引擎逻辑', () => {
    expect(validateSearchTemplate('https://example.com/q={query}').ok).toBe(true)
    expect(validateSearchTemplate('https://example.com/no-placeholder').ok).toBe(false)
    expect(validateSearchTemplate('javascript:alert({query})').ok).toBe(false)

    const engines = createDefaultSearchEngines()
    const allDisabled = engines.map((e) => ({ ...e, enabled: false }))
    const noneRes = pickEffectiveSearchEngine({ engines: allDisabled, activeEngineId: null })
    expect(noneRes.ok).toBe(false)
    if (!noneRes.ok) expect(noneRes.error.code).toBe('E_SEARCH_ENGINE_NONE')

    const googleDisabled = engines.map((e) => (e.id === 'google' ? { ...e, enabled: false } : e))
    const fallbackRes = pickEffectiveSearchEngine({
      engines: googleDisabled,
      activeEngineId: 'google',
    })
    expect(fallbackRes.ok).toBe(true)
    if (fallbackRes.ok) {
      expect(fallbackRes.engine.id).toBe('bing')
      expect(fallbackRes.shouldPersistAsDefault).toBe(false)
    }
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
