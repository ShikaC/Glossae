import { describe, expect, it } from 'vitest'
import type { AnswerPayload, DraftEntry, GlossaryEntry } from '@contracts/types'
import {
  buildDedupeKey,
  extractSiteTagFromUrl,
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  parseDomainTags,
  parseSiteTags,
  sanitizeFileNameSegment,
} from '@core/glossary/index'
import {
  GLOSSAE_BLOCK_BEGIN,
  GLOSSAE_BLOCK_END,
  buildObsidianCandidateFileNames,
  mergeObsidianManagedNote,
  parseObsidianNote,
  renderNewObsidianNote,
  renderObsidianSubfolder,
} from '@core/glossary/obsidian'
import {
  buildGlossaryEntryFromDraft,
  formatGlossaryFeedbackBlock,
  sanitizeTermTextForGlossary,
  stripOcrTextFromAnswer,
  toDraftEntryView,
} from '@core/review/transitions'

function makeSampleEntry(overrides?: Partial<GlossaryEntry>): GlossaryEntry {
  return {
    id: 'entry-1',
    term: 'muse',
    normalizedTerm: 'muse',
    domain: 'linux.do',
    action: 'explain',
    kind: 'term',
    coreMeaning: '当前语境下指某个编程大模型代号。',
    keyPoints: ['常见于开发者讨论', '具体含义随上下文变化'],
    evidenceQuote: '最近大家都在讨论用 muse 写代码',
    sourceUrl: 'https://example.com/t/123',
    sourceApp: 'Safari',
    sourceTitle: 'Linux.do 秘密窗口标题',
    capturedAt: '2026-12-01T10:00:00.000Z',
    reviewedAt: '2026-12-01T10:05:00.000Z',
    draftId: 'draft-1',
    model: 'gpt-4o-mini',
    confidence: 'high',
    alternatives: ['灵感女神'],
    createdAt: '2026-12-01T10:05:00.000Z',
    updatedAt: '2026-12-01T10:05:00.000Z',
    occurrences: [
      {
        id: 'occ-1',
        evidenceQuote: '最近大家都在讨论用 muse 写代码',
        sourceUrl: 'https://example.com/t/123',
        sourceApp: 'Safari',
        sourceTitle: 'Linux.do 秘密窗口标题',
        capturedAt: '2026-12-01T10:00:00.000Z',
        reviewedAt: '2026-12-01T10:05:00.000Z',
        draftId: 'draft-1',
        model: 'gpt-4o-mini',
        confidence: 'high',
      },
    ],
    revisions: [],
    ...overrides,
  }
}

describe('M4 Obsidian Markdown 渲染与托管块保护', () => {
  it('AC-38: 合并托管笔记时仅更新 8 个固定 frontmatter 键与托管块，保留用户自定义键与外部正文', () => {
    const initial = makeSampleEntry()
    const baseNote = renderNewObsidianNote(initial)
    const userCustomized = baseNote
      .replace('---\n', '---\ntags:\n  - ai\ncustom_author: shika\n')
      .concat('\n## 我的个人笔记\n\n这段正文必须原样保留。\n')

    const updated = makeSampleEntry({
      coreMeaning: '修订后的核心含义：指代某款代码助手模型。',
      confidence: 'medium',
      sourceUrl: 'https://example.com/t/456',
      updatedAt: '2026-12-02T12:00:00.000Z',
      occurrences: [
        ...initial.occurrences,
        {
          id: 'occ-2',
          evidenceQuote: 'muse 上下文很长',
          sourceUrl: 'https://example.com/t/456',
          sourceApp: 'Chrome',
          sourceTitle: '新帖',
          capturedAt: '2026-12-02T11:55:00.000Z',
          reviewedAt: '2026-12-02T12:00:00.000Z',
          draftId: 'draft-2',
          model: 'gpt-4o',
          confidence: 'medium',
        },
      ],
    })

    const merged = mergeObsidianManagedNote(userCustomized, updated)
    expect(merged.ok).toBe(true)
    if (!merged.ok) return

    const parsed = parseObsidianNote(merged.content)
    expect(parsed.frontmatterValid).toBe(true)
    expect(parsed.glossaeId).toBe('entry-1')
    expect(parsed.frontmatter.custom_author).toBe('shika')
    expect(parsed.frontmatter.tags).toEqual(['ai'])
    expect(parsed.frontmatter.created).toBe('2026-12-01T10:05:00.000Z')
    expect(parsed.frontmatter.updated).toBe('2026-12-02T12:00:00.000Z')
    expect(parsed.frontmatter.confidence).toBe('medium')
    expect(parsed.frontmatter.source_url).toBe('https://example.com/t/456')
    expect(merged.content).toContain('修订后的核心含义：指代某款代码助手模型。')
    expect(merged.content).toContain('muse 上下文很长')
    expect(merged.content).toContain('## 我的个人笔记')
    expect(merged.content).toContain('这段正文必须原样保留。')
  })

  it('缺少托管标记或 YAML 损坏时拒绝合并并返回 blocked 原因', () => {
    const entry = makeSampleEntry()
    const missingMarkers = '---\nglossae_id: entry-1\n---\n\n# muse\n手写内容\n'
    const res1 = mergeObsidianManagedNote(missingMarkers, entry)
    expect(res1.ok).toBe(false)
    if (!res1.ok) expect(res1.reason).toBe('missingMarkers')

    const brokenYaml =
      '---\nglossae_id: [unterminated\n---\n\n<!-- glossae:begin --><!-- glossae:end -->'
    const res2 = mergeObsidianManagedNote(brokenYaml, entry)
    expect(res2.ok).toBe(false)
    if (!res2.ok) expect(res2.reason).toBe('invalidYaml')
  })

  it('AC-08: 候选文件名顺序优先原名，其次 (领域) 后缀，再按 -2/-3 递增并净化非法字符', () => {
    const candidates = buildObsidianCandidateFileNames({
      template: '{{term}}.md',
      term: 'A/B:Test?',
      domain: 'linux.do',
      maxSuffixAttempts: 4,
    })
    expect(candidates.slice(0, 5)).toEqual([
      'abtest.md',
      'abtest (linux.do).md',
      'abtest-2.md',
      'abtest-3.md',
      'abtest-4.md',
    ])

    expect(renderObsidianSubfolder('Glossae/{{domain}}', null)).toBe('Glossae/general')
    expect(renderObsidianSubfolder('Glossae/{{domain}}', 'linux.do')).toBe('Glossae/linux.do')

    // $ 模板符号不注入额外目录或替换模式；UTF-8 字节截断与 Windows 保留名 CON.test 拦截
    expect(renderObsidianSubfolder('Glossae/{{domain}}/notes', "foo $' bar")).toBe(
      "Glossae/foo $' bar/notes",
    )
    expect(
      buildObsidianCandidateFileNames({
        template: '{{term}}.md',
        term: 'jQuery $$ selector',
        domain: null,
      })[0],
    ).toBe('jquery $$ selector.md')
    expect(Buffer.byteLength(sanitizeFileNameSegment('中'.repeat(80)), 'utf8')).toBeLessThanOrEqual(
      96,
    )
    expect(sanitizeFileNameSegment('CON.test')).toBe('_CON.test')
  })

  it('兼容标记注入防护、BOM/空 Frontmatter、危险标量、4 反引号围栏与嵌套 YAML 数组无损回写', () => {
    // 1. 字段中含注释标记被转义，用户代码块内提及托管标记不破坏真实托管块
    const injected = makeSampleEntry({
      id: 'entry-inject',
      term: 'foo <!-- glossae:end -->',
      domain: '<!-- glossae:end -->',
      coreMeaning: '含义 <!-- glossae:begin --> 测试',
      sourceApp: 'App <!-- glossae:end -->',
    })
    const renderedInjected = renderNewObsidianNote(injected)
    const withUserFence = renderedInjected.replace(
      '# foo',
      '```md\n<!-- glossae:begin -->\n```\n\n# foo',
    )
    const mergedFence = mergeObsidianManagedNote(withUserFence, {
      ...injected,
      coreMeaning: '代码块共存更新',
    })
    expect(mergedFence.ok).toBe(true)
    if (mergedFence.ok) {
      expect(mergedFence.content).toContain('```md\n<!-- glossae:begin -->\n```')
      expect(mergedFence.content).toContain('代码块共存更新')
    }

    // 2. 危险标量（-123 / ~）加引号保原值；UTF-8 BOM + 空 Frontmatter 正常解析
    const scalarEntry = makeSampleEntry({ id: 'obs-scalar', term: '-123', domain: '~' })
    const parsedScalar = parseObsidianNote(renderNewObsidianNote(scalarEntry))
    expect(parsedScalar.frontmatterValid).toBe(true)
    expect(parsedScalar.frontmatter.term).toBe('-123')
    expect(parsedScalar.frontmatter.domain).toBe('~')

    const parsedBom = parseObsidianNote(
      `\uFEFF---\n---\n${GLOSSAE_BLOCK_BEGIN}\n旧内容\n${GLOSSAE_BLOCK_END}\n`,
    )
    expect(parsedBom.hasFrontmatter).toBe(true)
    expect(parsedBom.frontmatterValid).toBe(true)
    expect(parsedBom.hasManagedMarkers).toBe(true)

    // 3. 4 反引号代码块嵌套 3 反引号及伪造标记不提前闭合
    const fourBacktickNote = [
      '---',
      'glossae_id: obs-4bt',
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
    const merged4bt = mergeObsidianManagedNote(
      fourBacktickNote,
      makeSampleEntry({ id: 'obs-4bt', coreMeaning: '新托管释义' }),
    )
    expect(merged4bt.ok).toBe(true)
    if (merged4bt.ok) {
      expect(merged4bt.content).toContain('示例代码块里的伪标记')
      expect(merged4bt.content).toContain('用户末尾笔记')
      expect(merged4bt.content).toContain('新托管释义')
    }

    // 4. 嵌套 YAML 行内数组无损回写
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
      makeSampleEntry({ id: 'obs-nested', coreMeaning: '新释义' }),
    )
    expect(mergedNested.ok).toBe(true)
    if (mergedNested.ok) {
      expect(mergedNested.content).toContain('- [1, 2]')
      expect(mergedNested.content).toContain('- [3, 4]')
      expect(mergedNested.content).toContain('- [{a: 1}]')
      expect(mergedNested.content).not.toContain('[object Object]')
    }
  })
})

describe('M4 草稿净化、合并修订与术语回灌纯逻辑', () => {
  it('AC-72: stripOcrTextFromAnswer 与 toDraftEntryView 彻底剔除 answer.ocrText', () => {
    const answer: AnswerPayload = {
      title: 'muse',
      kind: 'term',
      coreMeaning: '含义',
      keyPoints: [],
      evidenceSpan: 'muse',
      confidence: 'high',
      alternatives: [],
      domain: 'linux.do',
      ocrText: 'TOP_SECRET_FULL_SCREEN_OCR_TEXT',
    }
    const stripped = stripOcrTextFromAnswer(answer)
    expect('ocrText' in stripped).toBe(false)
    expect(JSON.stringify(stripped)).not.toContain('TOP_SECRET_FULL_SCREEN_OCR_TEXT')

    const draft: DraftEntry = {
      id: 'd1',
      status: 'draft',
      draftKind: 'auto',
      baseRequestId: 'r1',
      sourceRequestId: 'r1',
      action: 'explain',
      answer,
      review: {
        term: 'muse',
        domain: 'linux.do',
        coreMeaning: '含义',
        keyPoints: [],
        evidenceQuote: 'muse',
      },
      sinkTargets: [],
      sourceApp: 'Safari',
      sourceTitle: 'Title',
      sourceUrl: null,
      capturedAt: '2026-12-01T00:00:00Z',
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
      model: 'gpt-4o',
      duplicateOf: null,
      mergeMode: 'create',
      reviewedAt: null,
    }
    const view = toDraftEntryView(draft)
    expect(JSON.stringify(view)).not.toContain('TOP_SECRET_FULL_SCREEN_OCR_TEXT')
  })

  it('AC-09 / AC-27: 同词同域合并无改写时不生成 revision，修改核心含义或要点时记录 revision', () => {
    const existing = makeSampleEntry()
    const baseDraft: DraftEntry = {
      id: 'd-merge-1',
      status: 'approved',
      draftKind: 'auto',
      baseRequestId: 'r2',
      sourceRequestId: 'r2',
      action: 'explain',
      answer: {
        title: 'muse',
        kind: 'term',
        coreMeaning: existing.coreMeaning,
        keyPoints: existing.keyPoints,
        evidenceSpan: '新出现的证据片段',
        confidence: 'high',
        alternatives: [],
        domain: 'linux.do',
      },
      review: {
        term: 'muse',
        domain: 'linux.do',
        coreMeaning: existing.coreMeaning,
        keyPoints: [...existing.keyPoints],
        evidenceQuote: '新出现的证据片段',
      },
      sinkTargets: ['jsonl'],
      sourceApp: 'Chrome',
      sourceTitle: 'New Tab',
      sourceUrl: null,
      capturedAt: '2026-12-02T01:00:00Z',
      createdAt: '2026-12-02T01:00:00Z',
      updatedAt: '2026-12-02T01:00:00Z',
      model: 'gpt-4o',
      duplicateOf: existing.id,
      mergeMode: 'merge',
      reviewedAt: '2026-12-02T01:05:00Z',
    }

    const mergedSame = buildGlossaryEntryFromDraft({
      draft: baseDraft,
      existingEntry: existing,
      entryId: existing.id,
      occurrenceId: 'occ-2',
      revisionId: 'rev-1',
      reviewedAt: '2026-12-02T01:05:00Z',
    })
    expect(mergedSame.occurrences).toHaveLength(2)
    expect(mergedSame.revisions).toHaveLength(0)

    const mergedChanged = buildGlossaryEntryFromDraft({
      draft: {
        ...baseDraft,
        review: {
          ...baseDraft.review,
          coreMeaning: '全新修订的核心含义',
        },
      },
      existingEntry: existing,
      entryId: existing.id,
      occurrenceId: 'occ-3',
      revisionId: 'rev-2',
      reviewedAt: '2026-12-02T02:00:00Z',
    })
    expect(mergedChanged.occurrences).toHaveLength(2)
    expect(mergedChanged.revisions).toHaveLength(1)
    expect(mergedChanged.revisions[0]?.previousCoreMeaning).toBe(existing.coreMeaning)
    expect(mergedChanged.revisions[0]?.newCoreMeaning).toBe('全新修订的核心含义')
  })

  it('6.7.5 / AC-02: 术语回灌只取最近 3 条高/中置信度条目且不含来源窗口标题', () => {
    const entries: GlossaryEntry[] = [
      makeSampleEntry({
        id: 'e1',
        domain: 'linux.do',
        confidence: 'high',
        updatedAt: '2026-12-01T10:00:00Z',
        sourceTitle: 'SHOULD_NOT_LEAK_WINDOW_TITLE_1',
      }),
      makeSampleEntry({
        id: 'e2',
        domain: 'music',
        confidence: 'medium',
        coreMeaning: '英国摇滚乐队 Muse',
        updatedAt: '2026-12-02T10:00:00Z',
        sourceTitle: 'SHOULD_NOT_LEAK_WINDOW_TITLE_2',
      }),
      makeSampleEntry({
        id: 'e3',
        domain: 'low-conf',
        confidence: 'low',
        coreMeaning: '低置信度不应注入',
        updatedAt: '2026-12-03T10:00:00Z',
      }),
    ]
    const block = formatGlossaryFeedbackBlock(entries)
    expect(block).toContain('[用户术语表]')
    expect(block).toContain('linux.do')
    expect(block).toContain('music')
    expect(block).not.toContain('低置信度不应注入')
    expect(block).not.toContain('SHOULD_NOT_LEAK_WINDOW_TITLE')

    const enBlock = formatGlossaryFeedbackBlock(entries, 'en-US')
    expect(enBlock).toContain('[User Glossary]')
    expect(enBlock).toContain('Core Meaning:')
    const jaBlock = formatGlossaryFeedbackBlock(entries, 'ja-JP')
    expect(jaBlock).toContain('[ユーザー用語集]')
    expect(jaBlock).toContain('核心定義：')
  })

  it('领域与站点标签归一化、编程符号术语保留、NFKC 去重及“当前语境”清理', () => {
    expect(normalizeTerm('「C++」!')).toBe('c++')
    expect(normalizeTerm('  C#  ')).toBe('c#')
    expect(normalizeTerm('F#.')).toBe('f#')
    expect(normalizeTerm('ＡＰＩ')).toBe('api')
    expect(normalizeTerm('hello + ')).toBe('hello')
    expect(normalizeTerm('Résumé')).toBe(normalizeTerm('résumé'))
    expect(normalizeTerm('Retrieval-Augmented Generation (RAG)')).toBe(
      'retrieval-augmented generation (rag)',
    )
    expect(normalizeTerm('检索增强生成（RAG）！')).toBe('检索增强生成(rag)')
    expect(
      buildObsidianCandidateFileNames({
        template: '{{term}}.md',
        term: 'Retrieval-Augmented Generation (RAG)',
        domain: 'AI',
      })[0],
    ).toBe('retrieval-augmented generation (rag).md')

    expect(parseSiteTags('LINUX DO, www.linux.do, 知乎, Medium.com')).toEqual([
      'linux.do',
      'zhihu.com',
      'medium.com',
    ])
    expect(normalizeSite('https://www.github.com/org/repo, GitHub')).toBe('github.com')

    expect(parseDomainTags('AI 编程 / 社区论坛')).toEqual(['AI 编程', '社区论坛'])
    expect(parseDomainTags('LLM、Agent | linux.do, ai')).toEqual(['LLM', 'Agent', 'linux.do', 'ai'])
    expect(normalizeDomain('AI / 编程')).toBe('AI, 编程')
    expect(extractSiteTagFromUrl('https://www.linux.do/t/topic/3292656')).toBe('linux.do')
    expect(extractSiteTagFromUrl('https://github.com/org/repo')).toBe('github.com')
    expect(extractSiteTagFromUrl('not-a-url')).toBeNull()

    const cleaned1 = sanitizeTermTextForGlossary(
      '在当前语境（Agent 推理模式、ReAct 相关章节）中，CoT 通常作为与 ReAct 对比的基线推理方式出现。',
      'AI',
    )
    expect(cleaned1).not.toContain('当前语境')
    expect(cleaned1).toContain('Agent 推理模式、ReAct 相关章节')

    const cleaned2 = sanitizeTermTextForGlossary('当前语境下，muse 指代某款编程模型。', 'linux.do')
    expect(cleaned2).not.toContain('当前语境')
    expect(cleaned2).toContain('linux.do')

    expect(
      sanitizeTermTextForGlossary('In the current context, Muse refers to an AI agent.', 'AI'),
    ).toBe('Muse refers to an AI agent.')
    expect(
      sanitizeTermTextForGlossary('現在の文脈では、Muse は AI エージェントを指す。', 'AI'),
    ).toBe('Muse は AI エージェントを指す。')
    expect(sanitizeTermTextForGlossary('현재 맥락에서 Muse는 AI 에이전트를 가리킨다.', 'AI')).toBe(
      'Muse는 AI 에이전트를 가리킨다.',
    )

    // 去重键大小写、空白与 NFKC 归一化一致；normalizeSite 保留路径；文件名拦截 Windows 保留设备名与前导点
    expect(buildDedupeKey('LLM', 'AI, 编程')).toBe(buildDedupeKey('llm', '编程, ai'))
    expect(buildDedupeKey('RAG', 'AI  编程')).toBe(buildDedupeKey('RAG', 'AI\u3000编程'))
    expect(buildDedupeKey('RAG', 'caf\u00e9')).toBe(buildDedupeKey('RAG', 'cafe\u0301'))
    expect(normalizeSite('https://www.linux.do/t/1, github.com/org')).toBe(
      'linux.do, github.com/org',
    )
    expect(sanitizeFileNameSegment('CON')).toBe('_CON')
    expect(sanitizeFileNameSegment('.env')).toBe('env')

    // Obsidian 合并：清空 site 后应从 frontmatter 中移除旧 site，并转义托管块内注释标记
    const withSite = renderNewObsidianNote(
      makeSampleEntry({
        site: 'linux.do',
        coreMeaning: '包含 <!-- glossae:end --> 文本的释义',
      }),
    )
    expect(withSite).toContain('site: linux.do')
    expect(withSite).toContain('&lt;!-- glossae:end --&gt;')
    const cleared = mergeObsidianManagedNote(
      withSite,
      makeSampleEntry({ site: null, coreMeaning: '清空站点后的释义' }),
    )
    expect(cleared.ok).toBe(true)
    if (cleared.ok) {
      expect(cleared.content).not.toContain('site:')
    }
  })
})
