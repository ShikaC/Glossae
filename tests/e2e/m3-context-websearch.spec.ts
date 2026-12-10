import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect, test } from 'playwright/test'

/**
 * M3 语境采集、搜索页正文抓取、长文分片总结与混合联网搜索真机 Electron E2E 验收：
 * 1. 设置页配置 AI 联网搜索（内置模式）并通过“测试联网搜索”验证连通与密钥安全落盘；
 * 2. 搜索窗口打开 Mock 文章页 -> 点击“抓取”只读预览正文 -> 点击“解释页面”打开结果面板；
 * 3. 超长文本选区唤醒工具栏 -> 展示“总结全文”与语境卡片 L4 锁定 -> 走分段 map-reduce 输出综合摘要；
 * 4. 结果面板点击一键“联网查证” -> 注入联网参考来源并展示可点击的“参考来源”卡片。
 */

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

test('M3 语境采集、页面抓取、长文分片与混合联网搜索真机端到端验收', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m3-'))
  let mapCallCount = 0
  let webSourcePromptSawPebrel = false

  const mockServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (reqUrl.pathname === '/article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
        <html>
          <head>
            <title>Glossae M3 Architecture</title>
            <meta property="og:site_name" content="Glossae Docs" />
          </head>
          <body>
            <main>
              <h1>Glossae M3 Architecture</h1>
              <p>Glossae extracts clean article markdown safely inside the isolated search window.</p>
              <h2>Hybrid Web Search</h2>
              <p>Users can verify unfamiliar terms or websites with one click.</p>
            </main>
          </body>
        </html>`)
      return
    }

    if (reqUrl.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-m3-model' }] }))
      return
    }

    if (reqUrl.pathname === '/v1/chat/completions' && req.method === 'POST') {
      const bodyRaw = await readBody(req)
      const parsed = JSON.parse(bodyRaw) as {
        stream?: boolean
        messages?: Array<{ role: string; content: string }>
      }
      const allPromptText = (parsed.messages ?? []).map((m) => String(m.content ?? '')).join('\n')
      if (allPromptText.includes('pebrel.com')) {
        webSourcePromptSawPebrel = true
      }

      // 分段 map 调用（stream: false）
      if (parsed.stream === false) {
        mapCallCount += 1
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: `- 第 ${mapCallCount} 节摘要要点` },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 },
          }),
        )
        return
      }

      const answerJson = allPromptText.includes('pebrel.com')
        ? JSON.stringify({
            kind: 'document',
            title: '长文综合摘要（已联网核验）',
            coreMeaning: '结合联网来源确认：Pebrel（pebrel.com）是 Rust 开源语料与项目索引站。',
            keyPoints: ['已整合分节核心要点', '已通过联网参考来源核验'],
            evidenceSpan: '第一章 系统设计',
            confidence: 'high',
            alternatives: [],
          })
        : allPromptText.includes('Glossae extracts clean article markdown')
          ? JSON.stringify({
              kind: 'document',
              title: 'Glossae M3 架构解析',
              coreMeaning: '本文介绍 Glossae M3 的安全页面正文抽取与混合联网查证设计。',
              keyPoints: ['支持搜索窗内只读抓取正文', '支持一键联网核验陌生概念'],
              evidenceSpan: 'Glossae extracts clean article markdown',
              confidence: 'high',
              alternatives: [],
            })
          : JSON.stringify({
              kind: 'document',
              title: '长文综合摘要',
              coreMeaning: '全部分段已合并完成，涵盖本地采集、安全隔离与长文分片管线。',
              keyPoints: ['第一节：本地采集架构', '第二节：安全隔离机制', '第三节：分片总结与联网'],
              evidenceSpan: '第一章 系统设计',
              confidence: 'high',
              alternatives: [],
            })

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      })
      const chunk1 = answerJson.slice(0, Math.floor(answerJson.length / 2))
      const chunk2 = answerJson.slice(Math.floor(answerJson.length / 2))
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: chunk1 }, finish_reason: null }] })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: chunk2 }, finish_reason: 'stop' }], usage: { prompt_tokens: 240, completion_tokens: 80, total_tokens: 320 } })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    res.writeHead(404)
    res.end('Not Found')
  })

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const address = mockServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to start M3 mock server')
  }
  const baseUrl = `http://127.0.0.1:${address.port}`

  const electronApp = await electron.launch({
    args: [path.resolve('.')],
    env: {
      ...process.env,
      GLOSSAE_USER_DATA_DIR: userDataDir,
      GLOSSAE_DISABLE_SELECTION_HOOK: '1',
      GLOSSAE_E2E_HOOKS: '1',
      ELECTRON_ENABLE_LOGGING: '1',
    },
  })

  try {
    // 1. 等待首次启动打开的设置窗口
    let settingsPage = electronApp.windows().find((w) => w.url().includes('surface=settings'))
    if (!settingsPage) {
      settingsPage = await electronApp.waitForEvent('window', (w) =>
        w.url().includes('surface=settings'),
      )
    }
    await settingsPage.waitForLoadState('domcontentloaded')

    // 注入本地 Mock 模型（较小 contextWindow=2048 以触发长文分片）与本地 Mock 搜索引擎
    await settingsPage.evaluate(async (mockBase) => {
      const api = (
        globalThis as unknown as {
          glossae: { invoke: (channel: string, payload?: unknown) => Promise<unknown> }
        }
      ).glossae
      await api.invoke('settings:update', {
        language: 'zh-CN',
        profiles: [
          {
            id: 'm3-mock',
            name: 'M3 Mock Model',
            protocol: 'openai',
            baseUrl: `${mockBase}/v1`,
            model: 'mock-m3-model',
            contextWindow: 2048,
            maxOutputTokens: 512,
            vision: false,
            temperature: 0.2,
            jsonMode: false,
          },
        ],
        activeProfileId: 'm3-mock',
        apiKeyWrites: [{ profileId: 'm3-mock', apiKey: 'sk-e2e-m3-test' }],
        search: {
          activeEngineId: 'mock-article',
          engines: [
            {
              id: 'mock-article',
              name: 'Mock Article',
              template: `${mockBase}/article?q={query}`,
              enabled: true,
              builtin: false,
              order: 0,
            },
          ],
          webSearch: {
            mode: 'builtin',
            trigger: 'manual',
            provider: 'duckduckgo',
            maxResults: 5,
            searxngBaseUrl: '',
            fallbackToBuiltin: true,
          },
        },
      })
    }, baseUrl)

    // 注入 E2E Mock 联网搜索结果，避免测试依赖外网波动
    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: {
            setMockWebSearchResults: (
              items: Array<{ title: string; url: string; snippet: string; siteName?: string }>,
            ) => void
          }
        }
      ).__glossaeE2e
      hooks?.setMockWebSearchResults([
        {
          title: 'Pebrel — Rust Corpus Hub',
          url: 'https://pebrel.com/',
          snippet: 'Pebrel is a Rust repository index and corpus hub.',
          siteName: 'pebrel.com',
        },
        {
          title: 'Trendshift Rust #5',
          url: 'https://trendshift.io/repositories/pebrel',
          snippet: 'Featured Rust repository of the day.',
          siteName: 'trendshift.io',
        },
      ])
    })

    // 在设置页切换到“搜索”分区，通过真实 UI 选择“内置搜索服务”并点击“测试联网搜索”
    await settingsPage.reload()
    await settingsPage.waitForLoadState('domcontentloaded')
    await settingsPage.getByRole('button', { name: /^搜索$|^Search$/ }).click()
    await settingsPage.getByRole('combobox', { name: /联网方式|Web Search Mode/ }).click()
    await settingsPage.getByRole('option', { name: /内置搜索服务|Built-in Search/ }).click()
    await expect(settingsPage.getByRole('button', { name: '测试联网搜索' })).toBeEnabled()
    await settingsPage.getByRole('button', { name: '测试联网搜索' }).click()
    await expect(settingsPage.getByRole('status')).toContainText('2 条结果')

    // 2. 通过划词工具栏点击“搜索”打开搜索窗口加载 Mock 文章页 -> 测试“抓取”只读预览 -> 测试“解释页面”
    const firstToolbarPromise = electronApp.waitForEvent('window', (w) =>
      w.url().includes('surface=toolbar'),
    )
    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      return hooks?.emitSelection({
        id: 'sel-e2e-m3-search',
        text: 'Glossae',
        sourceApp: 'Safari',
        windowTitle: 'Docs',
        surface: 'external',
        bounds: { x: 240, y: 200, width: 80, height: 22 },
        capturedAt: new Date().toISOString(),
      })
    })
    const toolbarPage = await firstToolbarPromise
    await toolbarPage.waitForLoadState('domcontentloaded')

    const searchWinPromise = electronApp.waitForEvent('window', (w) =>
      w.url().includes('surface=search'),
    )
    await toolbarPage.getByRole('button', { name: /^搜索$|^Search$/ }).click()
    const searchPage = await searchWinPromise
    await searchPage.waitForLoadState('domcontentloaded')

    // 等待文章加载完成后点击“抓取”按钮，验证按钮文案变为“已抓取”且展示预览；重新搜索后重置回“抓取”
    const extractBtn = searchPage.getByRole('button', { name: '抓取正文' })
    await expect(extractBtn).toBeEnabled({ timeout: 10000 })
    await expect(extractBtn).toHaveText('抓取')
    await extractBtn.click()
    await expect(extractBtn).toHaveText('已抓取', { timeout: 10000 })
    await expect(searchPage.getByRole('dialog', { name: '页面正文预览' })).toContainText(
      'Glossae M3 Architecture',
      { timeout: 10000 },
    )
    await searchPage.getByRole('button', { name: '关闭预览' }).click()
    await expect(extractBtn).toHaveText('已抓取')

    // 重新输入关键词并回车搜索，验证“已抓取”立即重置回“抓取”
    const searchInput = searchPage.getByLabel('搜索关键词')
    await searchInput.fill('Glossae Reload')
    await searchInput.press('Enter')
    await expect(extractBtn).toHaveText('抓取', { timeout: 10000 })

    // 点击“解释页面”打开结果面板并收到流式结构化回答
    const resultWinPromise = electronApp.waitForEvent('window', (w) =>
      w.url().includes('surface=result'),
    )
    await searchPage.getByRole('button', { name: '解释当前页面' }).click()
    const resultPage = await resultWinPromise
    await resultPage.waitForLoadState('domcontentloaded')
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      '解释页面',
    )
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      '本文介绍 Glossae M3 的安全页面正文抽取与混合联网查证设计',
      { timeout: 10000 },
    )
    // 解释页面属于 explain 动作：左下角提供一键“联网查证”与“查术语库”按钮，点击“联网查证”追加新轮次并展示折叠参考来源
    await expect(resultPage.getByRole('button', { name: /查术语库|Glossary/ })).toBeVisible()
    await resultPage.getByRole('button', { name: /联网查证|Verify on Web/ }).click()
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      '本文介绍 Glossae M3 的安全页面正文抽取与混合联网查证设计',
    )
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      'Pebrel（pebrel.com）是 Rust 开源语料与项目索引站',
      { timeout: 15000 },
    )
    const webSourcesDetails = resultPage.getByLabel(/联网参考来源|Web Reference Sources/)
    await expect(webSourcesDetails).not.toHaveAttribute('open', '')
    await webSourcesDetails.locator('summary').click()
    await expect(webSourcesDetails).toHaveAttribute('open', '')
    await expect(
      webSourcesDetails.getByRole('button', { name: /Pebrel — Rust Corpus Hub/ }),
    ).toBeVisible()
    expect(webSourcePromptSawPebrel).toBe(true)

    // 3. 发射长文选区（> 2000 字符）唤醒悬浮工具栏 -> 验证“总结全文”与语境卡片 L4 锁定 -> 验证分段 map-reduce
    const longDocument = [
      '# 第一章 系统设计',
      'Glossae 在本地完成文本采集、上下文预算分配与多模型协议适配。'.repeat(30),
      '## 第二章 安全隔离',
      '搜索窗口采用独立持久化分区，抓取模块严格拦截内网与回环地址。'.repeat(30),
      '## 第三章 长文总结与联网查证',
      '长文档自动拆分为重叠分片并发提取，最终汇总成结构化摘要。'.repeat(30),
    ].join('\n\n')

    await electronApp.evaluate((_electron, docText) => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      return hooks?.emitSelection({
        id: 'sel-e2e-m3-longdoc',
        text: docText,
        sourceApp: 'Preview',
        windowTitle: 'Glossae Spec',
        surface: 'external',
        bounds: { x: 240, y: 200, width: 160, height: 26 },
        capturedAt: new Date().toISOString(),
      })
    }, longDocument)

    const summarizeFullBtn = toolbarPage.getByRole('button', { name: '总结全文' })
    await expect(summarizeFullBtn).toBeEnabled()
    await expect(toolbarPage.getByRole('toolbar', { name: 'Glossae Actions' })).toHaveAttribute(
      'data-context-mode',
      'document',
    )

    await summarizeFullBtn.click()
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      '全部分段已合并完成',
      { timeout: 15000 },
    )
    expect(mapCallCount).toBeGreaterThanOrEqual(2)

    // 验证长文以文档附件卡片形式呈现，并支持点击弹出全文预览看到末尾章节
    const docCard = resultPage.getByRole('button', { name: /长文文档：/ })
    await expect(docCard).toBeVisible()
    await docCard.click()
    const docPreviewDialog = resultPage.getByRole('dialog', { name: '文档全文预览' })
    await expect(docPreviewDialog).toContainText('第三章 长文总结与联网查证')
    await docPreviewDialog.getByRole('button', { name: '关闭' }).click()
    await expect(docPreviewDialog).toHaveCount(0)

    // 4. 总结全文属于 summarize 动作：收敛隐藏置信度、证据片段与解释专属快捷按钮；仍可通过追问区手动开启联网开关追加联网追问
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).not.toContainText(
      '置信度',
    )
    await expect(resultPage.getByRole('button', { name: /联网查证|Verify on Web/ })).toHaveCount(0)
    await expect(resultPage.getByRole('button', { name: /查术语库|Glossary/ })).toHaveCount(0)
    const webToggleBtn = resultPage.getByRole('button', { name: /^联网$|^Web$/ })
    await expect(webToggleBtn).toHaveAttribute('aria-pressed', 'false')
    await webToggleBtn.click()
    await expect(webToggleBtn).toHaveAttribute('aria-pressed', 'true')
    const followUpInput = resultPage.getByLabel(/追问输入框|Follow-up input/)
    await followUpInput.fill('请联网核实 Pebrel 信息')
    await followUpInput.press('Enter')
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      '全部分段已合并完成',
    )
    await expect(resultPage.getByRole('dialog', { name: 'Glossae Result' })).toContainText(
      'Pebrel（pebrel.com）是 Rust 开源语料与项目索引站',
      { timeout: 15000 },
    )

    // 5. 点击结果面板顶栏“在主窗打开”，验证主窗口会话工作台已自动留档该会话并保留全部轮次
    await resultPage.getByRole('button', { name: '在主窗打开会话' }).click()
    await expect(settingsPage.getByLabel('历史会话列表')).toContainText('长文综合摘要', {
      timeout: 10000,
    })
    await expect(settingsPage.getByText('全部分段已合并完成')).toBeVisible()
    await expect(
      settingsPage.getByText('Pebrel（pebrel.com）是 Rust 开源语料与项目索引站'),
    ).toBeVisible()

    // 验证主窗口左侧“新建会话”与“知识库”入口可流畅切换
    await settingsPage.getByRole('link', { name: /知识库/ }).click()
    await expect(settingsPage.getByRole('heading', { name: /知识库/ })).toBeVisible()
    await settingsPage.getByRole('button', { name: '新建会话' }).click()
    await expect(settingsPage.getByLabel('会话输入框')).toBeVisible()
  } finally {
    await electronApp.close()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
