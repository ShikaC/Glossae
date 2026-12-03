import { describe, expect, it } from 'vitest'
import { estimateTokens, extractSurroundingFromOcr } from '@core/context/index'
import {
  extractSearchQueryFromContext,
  extractUrlFromSelection,
  splitDocumentIntoSegments,
} from '@core/routing/index'
import { SafePageFetchAdapter, isBlockedPrivateHost } from '@main/platform/page-fetch'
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
  })

  it('从 L2 局部 OCR 文本中按选区锚点提取前后上下文片段', () => {
    const ocrText =
      '前文背景介绍：在分布式系统中，共识算法用于确保多个副本就状态机日志达成一致。Raft 通过领导者选举与日志复制来简化理解。后文结论：这使得工程实现更容易验证。'
    const surrounding = extractSurroundingFromOcr(ocrText, '共识算法', 40)
    expect(surrounding).toContain('共识算法')
    expect(surrounding).toContain('前文背景介绍')
    expect(surrounding).toContain('Raft')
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
  })
})
