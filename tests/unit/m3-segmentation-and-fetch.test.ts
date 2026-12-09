import http from 'node:http'
import { describe, expect, it } from 'vitest'
import { GlossaeError } from '@contracts/errors'
import { estimateTokens, extractSurroundingFromOcr } from '@core/context/index'
import { buildActionPrompt, buildSegmentReducePrompt } from '@core/actions/prompts'
import {
  decideTextRoute,
  extractSearchQueryFromContext,
  extractUrlFromSelection,
  splitDocumentIntoSegments,
} from '@core/routing/index'
import {
  SafePageFetchAdapter,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlAsync,
  decodeHtmlEntities,
  fetchWithPinnedIp,
  htmlToCleanMarkdownText,
  isBlockedIpAddress,
  isBlockedPrivateHost,
  isCloudMetadataOrLinkLocalIp,
} from '@main/platform/page-fetch'
import { parseDuckDuckGoHtml } from '@main/platform/web-search'

describe('M3 纯核心：长文分段、URL 识别、联网检索关键词与 L2 OCR 定位', () => {
  it('按标题优先切分长文并保留 10% 上下文重叠且满足硬上限', () => {
    const doc = [
      '# 第一章 架构概览',
      'Glossae 采用模块化单体架构，在本地完成划词采集、语境预算裁剪与多模型路由。'.repeat(12),
      '## 第二章 语境采集与安全边界',
      'L2 上下文采集支持 1.5 秒超时自动降级，避免在复杂阅读场景阻塞用户。'.repeat(12),
      '## 第三章 长文分片与混合联网查证',
      '当正文估算 Token 超过模型单次可用窗口时，自动切换至 3 路并发 map-reduce 总结。'.repeat(12),
    ].join('\n\n')

    const segments = splitDocumentIntoSegments(doc, 180, 400)
    expect(segments.length).toBeGreaterThanOrEqual(3)
    expect(segments[0]?.index).toBe(1)
    expect(segments[0]?.total).toBe(segments.length)
    expect(segments[0]?.heading).toContain('第一章')
    // 第二段起携带上一段尾部重叠内容
    expect(segments[1]?.text.length).toBeGreaterThan(20)
    for (const seg of segments) {
      expect(estimateTokens(seg.text)).toBeLessThanOrEqual(400)
    }
  })

  it('无标题且超长单行文本会强制二分拆分且永不突破硬上限', () => {
    const giantLine = '这是一个没有任何换行符的超长连续技术段落用于测试强制二分逻辑。'.repeat(40)
    const segments = splitDocumentIntoSegments(giantLine, 120, 220)
    expect(segments.length).toBeGreaterThanOrEqual(3)
    for (const seg of segments) {
      expect(estimateTokens(seg.text)).toBeLessThanOrEqual(220)
      expect(seg.text.trim().length).toBeGreaterThan(0)
    }

    // 无空白超长压缩文本按字符密度下界估算并触发分段路由；硬切保留尾部载荷
    const minifiedTokens = estimateTokens('a'.repeat(40_000))
    expect(minifiedTokens).toBeGreaterThanOrEqual(10_000)
    expect(decideTextRoute(minifiedTokens, 8192, 1024).strategy).not.toBe('direct')

    const tailMarker = 'TAIL_PAYLOAD_MUST_SURVIVE'
    const hardSplit = splitDocumentIntoSegments(
      `${' '.repeat(4000)}${'x'.repeat(2500)}${tailMarker}`,
      400,
      1200,
    )
    expect(hardSplit.length).toBeGreaterThan(1)
    expect(hardSplit.every((seg) => seg.text.trim().length > 0)).toBe(true)
    expect(hardSplit.map((seg) => seg.text).join('\n')).toContain(tailMarker)
  })

  it('准确识别单条 http/https 链接并拒绝非安全协议与普通长句', () => {
    expect(extractUrlFromSelection('https://example.com/docs/intro')).toBe(
      'https://example.com/docs/intro',
    )
    expect(extractUrlFromSelection('（http://pebrel.com/about）')).toBe('http://pebrel.com/about')
    expect(extractUrlFromSelection('javascript:alert(1)')).toBeNull()
    expect(extractUrlFromSelection('file:///etc/passwd')).toBeNull()
    expect(
      extractUrlFromSelection('这是一整段包含 https://example.com 的普通句子，不是单条链接'),
    ).toBeNull()
  })

  it('从截图 OCR 或选区中提取精简搜索关键词与显式裸域名直链', () => {
    const res = extractSearchQueryFromContext({
      selection:
        'WTRENDSHIFT·RuSt\n#5 Repository Of The Day\nWebsite pebrel.com stars 4k\nDiscord join linux.do',
      instruction: '告诉我这是什么网站',
      windowTitle: 'Google Chrome',
    })
    expect(res.directUrls).toContain('https://pebrel.com')
    expect(res.directUrls).toContain('https://linux.do')
    expect(res.query).toContain('pebrel.com')
    expect(res.query.length).toBeLessThanOrEqual(180)

    // 纯“联网查证”指令不稀释原选区检索词
    const verifyRes = extractSearchQueryFromContext({
      selection: 'WTRENDSHIFT RuSt pebrel.com',
      instruction: '请联网搜索并核验上述内容，补充准确背景与参考来源。',
      windowTitle: 'Chrome',
    })
    expect(verifyRes.query).toContain('pebrel.com')
    expect(verifyRes.query).not.toContain('请联网搜索并核验')

    // 裸域名提取排除源码文件后缀、邮箱与代码命名空间
    const codeCtx = extractSearchQueryFromContext({
      selection:
        '请查看 ./deploy.sh、src/main.rs、libssl.so、dev@corp.com、System.io 和 pebrel.com / example.org',
    })
    expect(codeCtx.directUrls).toContain('https://pebrel.com')
    expect(codeCtx.directUrls).toContain('https://example.org')
    for (const excluded of [
      'https://deploy.sh',
      'https://main.rs',
      'https://libssl.so',
      'https://corp.com',
      'https://system.io',
    ]) {
      expect(codeCtx.directUrls).not.toContain(excluded)
    }
  })

  it('从 L2 局部 OCR 文本中按选区锚点提取前后上下文，并正确处理 Emoji 代理对与土耳其语 İ', () => {
    const ocrText =
      '前文背景介绍：在分布式系统中，共识算法用于确保多个副本就状态机日志达成一致。Raft 通过领导者选举与日志复制来简化理解。后文结论：这使得工程实现更容易验证。'
    const surrounding = extractSurroundingFromOcr(ocrText, '共识算法', 40)
    expect(surrounding).toContain('共识算法')
    expect(surrounding).toContain('前文背景介绍')
    expect(surrounding).toContain('Raft')

    expect(
      extractSurroundingFromOcr('İSTANBUL prefix 🚀🔥target term', 'TARGET TERM', 20),
    ).toContain('target term')
    expect(
      extractSurroundingFromOcr('🚀🔥🚀🔥🚀🔥Target Term trailing text', 'target term', 6),
    ).toContain('Target Term')
  })
})

describe('M3 适配器：SafePageFetchAdapter SSRF 守卫、HTML 正文提取与 DuckDuckGo 解析', () => {
  it('准确拦截回环、内网与本地域名（SSRF 守卫）', () => {
    expect(isBlockedPrivateHost('localhost')).toBe(true)
    expect(isBlockedPrivateHost('127.0.0.1')).toBe(true)
    expect(isBlockedPrivateHost('10.1.2.3')).toBe(true)
    expect(isBlockedPrivateHost('172.16.0.9')).toBe(true)
    expect(isBlockedPrivateHost('192.168.1.10')).toBe(true)
    expect(isBlockedPrivateHost('169.254.169.254')).toBe(true)
    expect(isBlockedPrivateHost('::1')).toBe(true)
    expect(isBlockedPrivateHost('printer.local')).toBe(true)

    expect(isBlockedPrivateHost('example.com')).toBe(false)
    expect(isBlockedPrivateHost('pebrel.com')).toBe(false)
    expect(isBlockedPrivateHost('93.184.216.34')).toBe(false)
  })

  it('默认配置下 SafePageFetchAdapter 拒绝访问内网与回环地址', async () => {
    const adapter = new SafePageFetchAdapter()
    await expect(adapter.fetchUrl('http://127.0.0.1:8080/secret')).rejects.toMatchObject({
      appError: { code: 'E_SEARCH_EXTRACT_FAILED' },
    })
    await expect(adapter.fetchUrl('http://192.168.1.1/admin')).rejects.toMatchObject({
      appError: { code: 'E_SEARCH_EXTRACT_FAILED' },
    })
  })

  it('从 HTML 提取标题、站点名与保留标题层级的干净正文，剔除脚本与导航噪声', () => {
    const adapter = new SafePageFetchAdapter()
    const html = `<!doctype html>
      <html>
        <head>
          <title>Pebrel - Rust Corpus Hub</title>
          <meta property="og:site_name" content="Pebrel" />
          <style>body { color: red; }</style>
        </head>
        <body>
          <nav><a href="/">Home</a><a href="/login">Login</a></nav>
          <main>
            <h1>Pebrel Overview</h1>
            <p>Pebrel is an open-source Rust corpus hub featured on Trendshift.</p>
            <h2>Key Features</h2>
            <p>Fast indexing &amp; clean search across repositories.</p>
          </main>
          <script>console.log('noise')</script>
          <footer>Copyright 2026</footer>
        </body>
      </html>`

    const extracted = adapter.extractFromHtml(html, 'https://pebrel.com')
    expect(extracted.title).toBe('Pebrel - Rust Corpus Hub')
    expect(extracted.siteName).toBe('Pebrel')
    expect(extracted.text).toContain('# Pebrel Overview')
    expect(extracted.text).toContain('## Key Features')
    expect(extracted.text).toContain('Fast indexing & clean search across repositories.')
    expect(extracted.text).not.toContain('console.log')
    expect(extracted.text).not.toContain('Copyright 2026')
    expect(extracted.text).not.toContain('Login')
  })

  it('使用 Mozilla Readability 自动剔除订阅表单、相关推荐卡片与侧边栏噪点，仅保留文章正文', () => {
    const adapter = new SafePageFetchAdapter()
    const noisyBlogHtml = `<!doctype html>
      <html>
        <head>
          <title>Safety Nudges in the Workplace | ecoPortal</title>
          <meta property="og:site_name" content="ecoPortal" />
        </head>
        <body>
          <header role="banner"><a href="/">ecoPortal</a><a href="/pricing">Pricing</a></header>
          <div class="page-layout">
            <div class="sidebar-widget">
              <h3>Table of contents</h3>
              <ul><li><a href="#intro">Intro</a></li></ul>
            </div>
            <div class="article-body">
              <h1>Safety Nudges in the Workplace</h1>
              <p>Nudge Theory focuses on using subtle cues and environmental design to influence safer workplace behaviours. By appealing to subconscious decision-making, organisations can foster safety compliance naturally, without enforcing strict rules or micromanagement.</p>
              <h2>Why Visual Cues Work Better Than Manuals</h2>
              <p>Workers make hundreds of micro-decisions every shift. Placing clear floor markings, checklists at the point of action, and timely prompts reduces cognitive friction and measurably lowers incident rates across industrial sites.</p>
              <p>Research across manufacturing and healthcare teams confirms that low-friction behavioral nudges outperform periodic compliance memos when sustained over twelve months.</p>
              <div class="newsletter-cta">
                <h3>Get fresh H&amp;S insights weekly</h3>
                <form><label>Company email*</label><input type="email" /><button>Subscribe</button></form>
              </div>
              <section class="related-posts">
                <h2>YOU MIGHT ALSO LIKE:</h2>
                <div><span>blog</span><h3><a href="/retail">A Guide for Retail Managers</a></h3><a href="/retail">Read more</a></div>
                <div><span>webinars</span><h3><a href="/controls">Will Your Critical Controls Work When It Matters?</a></h3><a href="/controls">Read more</a></div>
              </section>
            </div>
          </div>
          <footer>All rights reserved</footer>
        </body>
      </html>`

    const extracted = adapter.extractFromHtml(
      noisyBlogHtml,
      'https://ecoportal.com/blog/safety-nudges',
    )
    expect(extracted.siteName).toBe('ecoPortal')
    expect(extracted.text).toContain('Nudge Theory focuses on using subtle cues')
    expect(extracted.text).toContain('Why Visual Cues Work Better Than Manuals')
    expect(extracted.text).toContain('Workers make hundreds of micro-decisions every shift.')
    // 确认订阅表单、相关推荐与页眉页脚噪点已被 Readability 与预剪枝彻底剔除
    expect(extracted.text).not.toContain('YOU MIGHT ALSO LIKE')
    expect(extracted.text).not.toContain('A Guide for Retail Managers')
    expect(extracted.text).not.toContain('Will Your Critical Controls Work')
    expect(extracted.text).not.toContain('Get fresh H&S insights weekly')
    expect(extracted.text).not.toContain('All rights reserved')
    expect(extracted.text).not.toContain('Pricing')
  })

  it('正确解析 DuckDuckGo HTML 结果、解包 uddg 重定向并去重', () => {
    const ddgHtml = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpebrel.com%2F&amp;rut=abc"><b>Pebrel</b> — Rust Corpus Hub</a>
        <a class="result__snippet">Pebrel is an open source Rust repository &amp; corpus hub.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://pebrel.com/">Duplicate Pebrel</a>
        <a class="result__snippet">Should be deduplicated.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://trendshift.io/repositories/123">Trendshift Rust #5</a>
        <a class="result__snippet">Daily trending open-source repositories.</a>
      </div>
    `
    const items = parseDuckDuckGoHtml(ddgHtml, 5)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      title: 'Pebrel — Rust Corpus Hub',
      url: 'https://pebrel.com/',
      siteName: 'pebrel.com',
    })
    expect(items[0]?.snippet).toContain('open source Rust repository & corpus hub')
    expect(items[1]?.url).toBe('https://trendshift.io/repositories/123')
  })

  it('SSRF 边界：拦截 IPv4 映射 IPv6、尾点 localhost 与 302 内网重定向，同时放行 fdroid.org / fc2.com', async () => {
    expect(isBlockedPrivateHost('localhost.')).toBe(true)
    expect(isBlockedPrivateHost('[::ffff:127.0.0.1]')).toBe(true)
    expect(isBlockedPrivateHost('[::ffff:7f00:1]')).toBe(true)
    expect(isBlockedPrivateHost('100.64.0.1')).toBe(true)
    expect(isBlockedPrivateHost('fe90::1')).toBe(true)
    expect(isBlockedPrivateHost('fdroid.org')).toBe(false)
    expect(isBlockedPrivateHost('fc2.com')).toBe(false)

    const adapter = new SafePageFetchAdapter({
      fetchImpl: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:8080/secret' },
        })) as unknown as typeof fetch,
    })
    await expect(adapter.fetchUrl('https://example.com/jump')).rejects.toThrow(/内网|本机/)

    // 完整 128 位 IPv6、内嵌 IPv4、NAT64、6to4、Teredo、云元数据与无效 IP 全部 fail-closed 拦截
    for (const ip of [
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:0001',
      '::ffff:0:127.0.0.1',
      '64:ff9b::10.0.0.1',
      '64:ff9b:1::127.0.0.1',
      '2002:7f00:0001::1',
      '2002:c0a8:0101::1',
      '2001:0000:4136:e378::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      'not-an-ip',
    ]) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true)
    }
    expect(isBlockedIpAddress('2606:4700:4700::1111')).toBe(false)
    expect(isBlockedIpAddress('1.1.1.1')).toBe(false)

    expect(isCloudMetadataOrLinkLocalIp('8.8.8.8')).toBe(false)
    for (const metaIp of ['192.0.0.192', '2001:0000::1', '64:ff9b:1::1', 'not-an-ip']) {
      expect(isCloudMetadataOrLinkLocalIp(metaIp)).toBe(true)
    }

    for (const badUrl of [
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://192.0.0.192/opc/v1',
      'https://api.openai.com/v1#evil',
      'https://api.openai.com/v1?foo=bar',
      'https://user:pass@api.openai.com/v1',
    ]) {
      expect(() => assertSafeServiceBaseUrl(badUrl)).toThrow(GlossaeError)
    }
    expect(() => assertSafeServiceBaseUrl('http://127.0.0.1:11434/v1')).not.toThrow()

    await expect(
      assertSafeServiceBaseUrlAsync('https://unresolvable.example/v1', 'E_MODEL_PROFILE_INVALID', {
        dnsLookup: async () => {
          throw new Error('SERVFAIL')
        },
      }),
    ).rejects.toMatchObject({ appError: { code: 'E_PROVIDER_TIMEOUT' } })
    await expect(
      assertSafeServiceBaseUrlAsync('https://empty.example/v1', 'E_MODEL_PROFILE_INVALID', {
        dnsLookup: async () => [],
      }),
    ).rejects.toMatchObject({ appError: { code: 'E_MODEL_PROFILE_INVALID' } })
  })

  it('HTML 实体解码保护越界码点，块级标签不粘连词元，深嵌套节点安全降级提取', () => {
    expect(() => decodeHtmlEntities('bad &#99999999; &#x110000; &#xD800; ok')).not.toThrow()
    expect(decodeHtmlEntities('bad &#99999999; &#x110000; ok')).toBe('bad   ok')
    expect(decodeHtmlEntities('&amp;#99999999; &amp;lt;')).toBe('&#99999999; &lt;')

    const cleaned = htmlToCleanMarkdownText(
      '<script>alert(1)</script><!--comment--><p>正文段落内容</p>',
    )
    expect(cleaned).toContain('正文段落内容')
    expect(cleaned).not.toContain('alert(1)')

    const adapter = new SafePageFetchAdapter()
    const glueRes = adapter.extractFromHtml(
      '<html><body><div>Intro<p>World</p></div><span>Label</span><div>Value</div></body></html>',
      'https://example.com/glue',
    )
    expect(glueRes.text).not.toContain('IntroWorld')
    expect(glueRes.text).not.toContain('LabelValue')
    expect(glueRes.text).toContain('Intro')
    expect(glueRes.text).toContain('World')

    const deepSiblingHtml = `<html><body><article><p>This article paragraph has more than sixty characters of valid readable content for extraction.</p></article>${'<div>'.repeat(400)}<span>deep</span>${'</div>'.repeat(400)}</body></html>`
    expect(adapter.extractFromHtml(deepSiblingHtml, 'https://example.com/deep').text).toContain(
      'more than sixty characters',
    )
  })

  it('fetchWithPinnedIp 支持慢速流 Abort 中止、双栈多 IP 顺序回退与 204 无体响应', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/slow') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.write('<html><body><p>partial streaming body</p>')
        return
      }
      if (req.url === '/no-content') {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<html><head><title>DualStack</title></head><body><p>双栈回退成功正文</p></body></html>',
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    try {
      const slowAdapter = new SafePageFetchAdapter({
        allowLoopbackForTest: true,
        timeoutMs: 5000,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      })
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 60)
      await expect(
        slowAdapter.fetchUrl(`http://pinned-slow.test:${port}/slow`, ac.signal),
      ).rejects.toThrow()
      clearTimeout(timer)

      const dualAdapter = new SafePageFetchAdapter({
        allowLoopbackForTest: true,
        timeoutMs: 3000,
        dnsLookup: async () => [
          { address: '::1', family: 6 },
          { address: '127.0.0.1', family: 4 },
        ],
      })
      const extracted = await dualAdapter.fetchUrl(`http://dual-stack.test:${port}/ok`)
      expect(extracted.text).toContain('双栈回退成功正文')

      const resp204 = await fetchWithPinnedIp(
        new URL(`http://dual-stack.test:${port}/no-content`),
        { address: '127.0.0.1', family: 4 },
        {},
        new AbortController().signal,
      )
      expect(resp204.status).toBe(204)
      expect(resp204.body).toBeNull()
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('自由会话不重复发送 2 倍用户输入、多轮保持正确时序，且超多分段 Reduce 严格不超过 maxInputTokens', () => {
    const emptyChatSnapshot = {
      id: 'snap-chat',
      selection: '',
      mode: 'selection' as const,
      origin: 'selection' as const,
      budgetTokens: 2000,
      layers: { l1: false, l2: false, l3: false, l4: false },
      capturedAt: new Date().toISOString(),
    }

    // 自由会话第 1 轮：用户输入仅出现 1 次
    const turn1 = buildActionPrompt({
      actionId: 'explain',
      context: emptyChatSnapshot,
      translationTargetLanguage: 'zh-CN',
      answerLanguage: 'zh-CN',
      instruction: '什么是分布式一致性？',
      maxInputTokens: 4096,
    })
    expect(turn1.messages).toHaveLength(1)
    expect(turn1.messages[0]!.content.match(/什么是分布式一致性/g)).toHaveLength(1)

    // 自由会话第 2 轮：第 1 轮历史在前，第 2 轮提问仅出现在末尾，不污染开头
    const turn2 = buildActionPrompt({
      actionId: 'explain',
      context: emptyChatSnapshot,
      translationTargetLanguage: 'zh-CN',
      answerLanguage: 'zh-CN',
      instruction: '那 Raft 和 Paxos 有什么区别？',
      history: [
        { role: 'user', content: '什么是分布式一致性？' },
        { role: 'assistant', content: '分布式一致性指多节点对状态达成共识。' },
      ],
      maxInputTokens: 4096,
    })
    expect(turn2.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(turn2.messages[0]!.content).toBe('什么是分布式一致性？')
    expect(turn2.messages[2]!.content).toContain('Raft 和 Paxos')
    expect(turn2.messages[0]!.content).not.toContain('Raft')

    // 4K 窗口模型下 45 个分段 Reduce 汇总必须严格不超过 maxInputTokens
    const manySegments = Array.from({ length: 45 }, (_, idx) => ({
      index: idx + 1,
      heading: `第 ${idx + 1} 节：架构细节与边界`,
      summary:
        `这是第 ${idx + 1} 节的详细总结内容，包含关键指标、依赖关系与故障恢复流程说明。`.repeat(4),
    }))
    const reducePrompt = buildSegmentReducePrompt({
      segmentSummaries: manySegments,
      context: { ...emptyChatSnapshot, selection: '超长架构文档' },
      actionId: 'summarize',
      translationTargetLanguage: 'zh-CN',
      answerLanguage: 'zh-CN',
      maxInputTokens: 2048,
    })
    expect(reducePrompt.estimatedInputTokens).toBeLessThanOrEqual(2048)
  })
})
