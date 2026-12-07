import { describe, expect, it } from 'vitest'
import { buildInterruptedAnswerPlaceholder, extractStreamingCoreMeaning } from '@core/answer/index'
import { deriveConversationTitle } from '@core/conversations/index'
import {
  allocateContextBudget,
  codePointLength,
  estimateTokens,
  isSelectAllKeyEvent,
  normalizeSelectionParagraphs,
  pickStructurePreservingSelectionText,
  shouldAttemptStructurePreservingClipboardRead,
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
  matchPromptLocale,
  resolveAnswerLanguage,
  resolvePromptLocale,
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

  it('回答语言解析支持 auto 跟随界面/系统语言、8 国语言匹配与自定义语言底座回退', () => {
    // 显式回答语言优先
    expect(resolveAnswerLanguage('ja-JP', 'zh-CN', 'en-US')).toBe('ja-JP')
    expect(resolveAnswerLanguage('pt-BR', 'zh-CN', 'zh-CN')).toBe('pt-BR')

    // auto 时跟随显式界面语言
    expect(resolveAnswerLanguage('auto', 'en-US', 'ja-JP')).toBe('en-US')
    expect(resolveAnswerLanguage('auto', 'zh-CN', 'en-US')).toBe('zh-CN')

    // auto + system 界面语言时直接跟随任意系统 locale
    expect(resolveAnswerLanguage('auto', 'system', 'ja-JP')).toBe('ja-JP')
    expect(resolveAnswerLanguage('auto', 'system', 'ko_KR')).toBe('ko-KR')
    expect(resolveAnswerLanguage('auto', 'system', 'zh-Hant-TW')).toBe('zh-TW')
    expect(resolveAnswerLanguage('auto', 'system', 'fr-CA')).toBe('fr-FR')
    expect(resolveAnswerLanguage('auto', 'system', 'de-AT')).toBe('de-DE')
    expect(resolveAnswerLanguage('auto', 'system', 'es-MX')).toBe('es-ES')
    expect(resolveAnswerLanguage('auto', 'system', 'pt-BR')).toBe('pt-BR')
    expect(resolveAnswerLanguage('auto', 'system', '')).toBe('zh-CN')

    // 提示词模板解析：8 种内置语言精准匹配，自定义语言回退 en-US 约束底座
    expect(matchPromptLocale('Traditional Chinese')).toBe('zh-TW')
    expect(matchPromptLocale('日本語')).toBe('ja-JP')
    expect(matchPromptLocale('한국어')).toBe('ko-KR')
    expect(matchPromptLocale('Français')).toBe('fr-FR')
    expect(matchPromptLocale('Deutsch')).toBe('de-DE')
    expect(matchPromptLocale('Español')).toBe('es-ES')
    expect(matchPromptLocale('pt-BR')).toBeNull()
    expect(resolvePromptLocale('pt-BR')).toBe('en-US')
    expect(resolvePromptLocale('de-DE')).toBe('de-DE')
    expect(resolvePromptLocale(undefined)).toBe('zh-CN')
  })

  it('润色会话标题统一生成“润色-[主要内容]”，自动过滤泛化占位标题', () => {
    expect(
      deriveConversationTitle({
        actionId: 'polish',
        answerTitle: '剑网三 QQ 群机器人方案',
        selectionText: '把 AstrBot 整合进本机...',
      }),
    ).toBe('润色-剑网三 QQ 群机器人方案')

    // 模型返回泛化“润色”或“Polished Text”时自动回退至选区主要内容
    expect(
      deriveConversationTitle({
        actionId: 'polish',
        answerTitle: '润色',
        selectionText: '把 AstrBot、剑三查询插件和 NapCat 整合成一套 Windows 本机方案',
      }),
    ).toBe('润色-把 AstrBot、剑三查询插件和 NapCat 整合成一套 Windows 本机方案')

    // 已有“润色-”前缀不重复拼接
    expect(
      deriveConversationTitle({
        actionId: 'polish',
        answerTitle: '润色-发布前质量检查清单',
      }),
    ).toBe('润色-发布前质量检查清单')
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

  it('多行无换行选区自动判断是否需要剪贴板结构补读，并严格校验补读结果一致性', () => {
    // 短词、已有换行、已来自剪贴板或纯 URL 均跳过剪贴板补读
    expect(
      shouldAttemptStructurePreservingClipboardRead({
        text: 'Glossae',
        fromClipboard: false,
        bounds: { x: 0, y: 0, width: 60, height: 18 },
      }),
    ).toBe(false)
    expect(
      shouldAttemptStructurePreservingClipboardRead({
        text: '第一段内容较长且包含真实换行。\n\n第二段继续补充更多细节。',
        fromClipboard: false,
        bounds: { x: 0, y: 0, width: 320, height: 90 },
      }),
    ).toBe(false)
    expect(
      shouldAttemptStructurePreservingClipboardRead({
        text: '这是一段跨越多行但已经由剪贴板直接采集得到的长文本内容，不需要重复补读。'.repeat(2),
        fromClipboard: true,
        bounds: { x: 0, y: 0, width: 320, height: 90 },
      }),
    ).toBe(false)
    expect(
      shouldAttemptStructurePreservingClipboardRead({
        text: 'https://example.com/very/long/path/with/many/segments/that/should/never/trigger/clipboard-upgrade',
        fromClipboard: false,
        bounds: { x: 0, y: 0, width: 320, height: 48 },
      }),
    ).toBe(false)

    // 跨多行拖选（高度 ≥ 32 且字数 ≥ 20）或长段无换行（≥ 60 字符）触发结构补读
    expect(
      shouldAttemptStructurePreservingClipboardRead({
        text: '第一段核心描述内容。第二段补充详细说明。',
        fromClipboard: false,
        bounds: { x: 0, y: 0, width: 280, height: 64 },
      }),
    ).toBe(true)
    expect(
      shouldAttemptStructurePreservingClipboardRead({
        text: '将 AstrBot、剑三查询插件和 NapCat 整合成一套 Windows 本机 QQ 群机器人，提供游戏数据查询、群内组队工具和可选 AI 聊天。',
        fromClipboard: false,
        bounds: { x: 0, y: 0, width: 12, height: 18 },
      }),
    ).toBe(true)

    // 剪贴板文本去空白一致且恢复换行（含 CRLF 归一化）时采纳
    const axFlattened =
      '第一段说明整体方案与运行环境。第二段说明群内组队与避雷功能。第三段说明本地存储机制。'
    const clipStructured =
      '第一段说明整体方案与运行环境。\r\n\r\n第二段说明群内组队与避雷功能。\r\n\r\n第三段说明本地存储机制。'
    expect(pickStructurePreservingSelectionText(axFlattened, clipStructured)).toBe(
      '第一段说明整体方案与运行环境。\n\n第二段说明群内组队与避雷功能。\n\n第三段说明本地存储机制。',
    )

    // 浏览器列表项标记（•）导致少量字符差异但首尾锚点一致且长度接近时正常采纳
    const axWithBullet =
      '整体方案支持在本地一键运行。• 查询功能覆盖百余条常用中文指令• 群内工具按群隔离互不干扰数据保存在本机 SQLite。'
    const clipCleanList =
      '整体方案支持在本地一键运行。\n\n查询功能覆盖百余条常用中文指令\n群内工具按群隔离互不干扰\n\n数据保存在本机 SQLite。'
    expect(pickStructurePreservingSelectionText(axWithBullet, clipCleanList)).toBe(clipCleanList)

    // 剪贴板文本无关或同样无换行时回退保留原始 axText
    expect(
      pickStructurePreservingSelectionText(axFlattened, '完全不相关的另一段剪贴板内容\n第二行'),
    ).toBe(axFlattened)
    expect(pickStructurePreservingSelectionText(axFlattened, axFlattened)).toBe(axFlattened)
    expect(pickStructurePreservingSelectionText(axFlattened, null)).toBe(axFlattened)

    // 微信公众号长文场景：AXAPI 重复采集作者标签并丢失全部换行，剪贴板含清晰段落与多余空行时通过多点锚点采纳并归一化
    const wechatAx =
      'AI与密码学危机始末。原创数字生命卡兹克数字生命卡兹克2026年12月7日 07:56过去的这一周，大家应该听过无数关于AI与密码学的传闻了。' +
      '再加上比特币大幅波动，整个行业迅速进入高度紧张状态，多家科技公司与安全机构接连发布声明。' +
      '一. 密码学现代密码学最核心的思想其实非常朴素，依赖单向计算与大整数分解的复杂度不对称。' +
      '这也是著名的RSA密码体系所依赖的数学难题之一，在足够大的数字规模下分解极具挑战。' +
      '随着新一代推理模型能力提升，工程界开始全面审视抗量子迁移与底层协议升级路线。'
    const wechatClip = [
      'AI与密码学危机始末',
      '',
      '',
      '',
      '原创 数字生命卡兹克  2026年12月7日 07:56   ',
      '',
      '过去的这一周，大家应该听过无数关于AI与密码学的传闻了。再加上比特币大幅波动，整个行业迅速进入高度紧张状态，多家科技公司与安全机构接连发布声明。',
      '',
      '一. 密码学',
      '',
      '现代密码学最核心的思想其实非常朴素，依赖单向计算与大整数分解的复杂度不对称。这也是著名的RSA密码体系所依赖的数学难题之一，在足够大的数字规模下分解极具挑战。',
      '',
      '随着新一代推理模型能力提升，工程界开始全面审视抗量子迁移与底层协议升级路线。',
    ].join('\r\n')
    const pickedWechat = pickStructurePreservingSelectionText(wechatAx, wechatClip)
    expect(pickedWechat).toContain('\n\n一. 密码学\n\n')
    expect(pickedWechat).not.toContain('\n\n\n')
    expect(pickedWechat).not.toContain('\r')

    // 段落规范化保留单双换行并折叠过多空行
    expect(normalizeSelectionParagraphs('标题  \r\n\r\n\r\n\r\n第一段\r\n第二行  ')).toBe(
      '标题\n\n第一段\n第二行',
    )
  })

  it('跨平台准确识别全选快捷键（macOS Command+A、Windows/Linux Ctrl+A）且排除复合组合键', () => {
    const MAC_CMD = 0x00100000
    const MAC_SHIFT = 0x00020000
    const MAC_ALT = 0x00080000
    const MAC_CTRL = 0x00040000

    expect(
      isSelectAllKeyEvent({ platform: 'darwin', uniKey: 'a', vkCode: 0, flags: MAC_CMD }),
    ).toBe(true)
    expect(
      isSelectAllKeyEvent({
        platform: 'darwin',
        uniKey: 'a',
        vkCode: 0,
        flags: MAC_CMD | MAC_SHIFT,
      }),
    ).toBe(false)
    expect(
      isSelectAllKeyEvent({
        platform: 'darwin',
        uniKey: 'a',
        vkCode: 0,
        flags: MAC_CMD | MAC_ALT,
      }),
    ).toBe(false)
    expect(
      isSelectAllKeyEvent({ platform: 'darwin', uniKey: 'a', vkCode: 0, flags: MAC_CTRL }),
    ).toBe(false)
    expect(
      isSelectAllKeyEvent({ platform: 'darwin', uniKey: 'c', vkCode: 8, flags: MAC_CMD }),
    ).toBe(false)

    expect(
      isSelectAllKeyEvent({
        platform: 'win32',
        uniKey: 'a',
        vkCode: 0x41,
        sys: true,
        activeModifiers: { ctrl: true, alt: false, shift: false, meta: false },
      }),
    ).toBe(true)
    expect(
      isSelectAllKeyEvent({
        platform: 'win32',
        uniKey: 'a',
        vkCode: 0x41,
        sys: true,
        activeModifiers: { ctrl: true, alt: false, shift: true, meta: false },
      }),
    ).toBe(false)

    expect(isSelectAllKeyEvent({ platform: 'linux', uniKey: 'a', flags: 0x02 })).toBe(true)
    expect(isSelectAllKeyEvent({ platform: 'linux', uniKey: 'a', flags: 0x03 })).toBe(false)
  })
})
