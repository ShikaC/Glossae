import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect, test } from 'playwright/test'

/**
 * M1a 划词主链路真机 Electron E2E 验收：
 * 本地模拟 OpenAI SSE 服务器 + 真实编译后的 Glossae 应用，完整走通：
 * 设置模型档案并测试连接 -> 模拟外部选区 -> 悬浮工具栏与语境卡片 L0/L1 ->
 * 点击“解释” -> 结果面板流式增量渲染与结构化展示 -> 定位原文/复制 -> 追问对话。
 */

test('M1a 划词 -> 工具栏 -> 流式结果面板 -> 追问真机端到端验收', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m1a-'))
  let requestIndex = 0

  const mockServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += String(c)
    })
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }] }))
        return
      }
      if (req.url === '/v1/chat/completions') {
        requestIndex += 1
        const payload =
          requestIndex === 1
            ? JSON.stringify({
                title: 'muse',
                kind: 'term',
                coreMeaning: '在当前论坛语境下，muse 指代某款编程大模型代号。',
                keyPoints: ['常见于开发者技术社区讨论', '具体指代随版块上下文变化'],
                evidenceSpan: '最近大家都在讨论用 muse 写代码',
                confidence: 'high',
                alternatives: ['灵感女神'],
                domain: 'linux.do',
              })
            : JSON.stringify({
                title: 'muse',
                kind: 'term',
                coreMeaning: '追问回答：该模型擅长长上下文代码重构与调试。',
                keyPoints: ['适合大型仓库分析'],
                evidenceSpan: '最近大家都在讨论用 muse 写代码',
                confidence: 'high',
                alternatives: [],
                domain: 'linux.do',
              })

        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const mid = Math.floor(payload.length / 2)
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '结合窗口标题判断领域…' } }] })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: payload.slice(0, mid) } }] })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: payload.slice(mid) } }] })}\n\n`,
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      void body
      res.writeHead(404)
      res.end()
    })
  })

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = mockServer.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Mock OpenAI server failed to start')
  }
  const mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`

  const electronApp = await electron.launch({
    args: [path.resolve('out/main/index.js')],
    env: {
      ...process.env,
      GLOSSAE_USER_DATA_DIR: userDataDir,
      GLOSSAE_DISABLE_SELECTION_HOOK: '1',
      GLOSSAE_E2E_HOOKS: '1',
    },
  })

  try {
    const settingsPage = await electronApp.firstWindow()
    await settingsPage.waitForLoadState('domcontentloaded')

    // 1. 完成引导并在独立弹窗中配置指向本地模拟服务器的模型
    await settingsPage.getByRole('button', { name: /完成引导|Finish Setup/ }).click()
    await settingsPage.getByRole('button', { name: /模型|Models/ }).click()
    await settingsPage.getByRole('button', { name: /新增模型|Add Model/ }).click()

    const modal = settingsPage.getByRole('dialog')
    await expect(modal).toBeVisible()
    await modal.getByLabel(/模型名称|Model Name/).fill('Local Mock OpenAI')
    await modal.getByLabel(/服务地址|Base URL/).fill(mockBaseUrl)
    await modal.getByLabel(/模型 ID|Model ID/).fill('mock-gpt')
    await modal.locator('input[type="password"]').fill('sk-e2e-mock-1111')
    await modal.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(modal).toHaveCount(0)
    await expect(settingsPage.getByText(/••••1111/)).toBeVisible()

    // 验证“测试连接”按钮真实调通本地 /v1/models
    await settingsPage.getByRole('button', { name: /测试连接|Test Connection/ }).click()
    await expect(settingsPage.getByRole('status')).toContainText('OK')

    // 2. 通过主进程测试钩子模拟外部划词选区
    const toolbarWindowPromise = electronApp.waitForEvent('window', (win) =>
      win.url().includes('surface=toolbar'),
    )
    const emitted = await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown, handle?: unknown) => boolean }
        }
      ).__glossaeE2e
      if (!hooks) return false
      return hooks.emitSelection({
        id: 'sel-e2e-1',
        text: '最近大家都在讨论用 muse 写代码',
        sourceApp: 'Safari',
        windowTitle: 'Linux.do - AI 讨论区',
        surface: 'external',
        bounds: { x: 240, y: 240, width: 120, height: 22 },
        capturedAt: new Date().toISOString(),
      })
    })
    expect(emitted).toBe(true)

    const toolbarPage = await toolbarWindowPromise
    await toolbarPage.waitForLoadState('domcontentloaded')

    // 验证工具栏按钮状态（总结、解释、翻译、润色、搜索、复制均可用，且不再展示冗余的“语境”按钮）
    const toolbar = toolbarPage.getByRole('toolbar', { name: 'Glossae Actions' })
    await expect(toolbar).toHaveAttribute('data-selection-text', '最近大家都在讨论用 muse 写代码')
    await expect(toolbarPage.getByRole('button', { name: /总结|Summarize/ })).toBeEnabled()
    await expect(toolbarPage.getByRole('button', { name: /^搜索$|^Search$/ })).toBeEnabled()
    await expect(toolbarPage.getByRole('button', { name: /语境|Context/ })).toHaveCount(0)

    // 3. 点击“解释”，等待结果面板打开并流式渲染完成
    const resultWindowPromise = electronApp.waitForEvent('window', (win) =>
      win.url().includes('surface=result'),
    )
    await toolbarPage.getByRole('button', { name: /解释|Explain/ }).click()

    const resultPage = await resultWindowPromise
    await resultPage.waitForLoadState('domcontentloaded')

    await expect(
      resultPage.getByText(/(?:解释：|Explain: )最近大家都在讨论用 muse 写代码/),
    ).toBeVisible()
    await expect(resultPage.getByText(/指代某款编程大模型代号/)).toBeVisible()
    await expect(resultPage.getByText(/常见于开发者技术社区讨论/)).toBeVisible()
    await expect(resultPage.getByText(/最近大家都在讨论用 muse 写代码/).first()).toBeVisible()
    await expect(resultPage.getByText(/high/)).toBeVisible()

    // 4. 验证“定位原文”写入证据到系统剪贴板，且界面已精简掉“复制”和“回到原文”按钮
    await expect(resultPage.getByRole('button', { name: /^复制$|^Copy$/ })).toHaveCount(0)
    await expect(resultPage.getByRole('button', { name: /^回到原文$|^Source$/ })).toHaveCount(0)
    await resultPage.getByRole('button', { name: /定位原文|Locate Source/ }).click()
    const copiedEvidence = await electronApp.evaluate(({ clipboard }) => clipboard.readText())
    expect(copiedEvidence).toBe('最近大家都在讨论用 muse 写代码')

    // 5. 验证结果面板置顶切换与直接可见的底部聊天输入框多轮对话
    const pinButton = resultPage.getByRole('button', { name: /置顶窗口|Pin window/ })
    await expect(pinButton).toBeVisible()
    await pinButton.click()
    await expect(resultPage.getByRole('button', { name: /取消置顶|Unpin/ })).toBeVisible()
    await resultPage.getByRole('button', { name: /取消置顶|Unpin/ }).click()

    const followUpInput = resultPage.getByLabel(/追问输入框|Follow-up input/)
    await expect(followUpInput).toBeVisible()
    await followUpInput.fill('它擅长什么任务？')
    await resultPage.getByRole('button', { name: /发送|Send/ }).click()

    await expect(resultPage.getByText('它擅长什么任务？')).toBeVisible()
    await expect(resultPage.getByText(/长上下文代码重构与调试/)).toBeVisible()
    // 验证首轮对话在聊天会话中完整保留
    await expect(resultPage.getByText(/指代某款编程大模型代号/)).toBeVisible()
  } finally {
    await electronApp.close()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
