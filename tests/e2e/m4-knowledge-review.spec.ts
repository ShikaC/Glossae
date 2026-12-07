import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect, test } from 'playwright/test'

/**
 * M4 知识库、独立审核窗口、Obsidian 保护、FTS5 检索与术语回灌真机 Electron E2E 验收：
 * - 配置模型与 Obsidian 仓库（预先写入未托管同名 muse.md 验证不被覆盖）
 * - 划词解释生成自动草稿（确认前不落库）
 * - 结果面板点击“审核并保存”打开独立审核窗口 -> 修改释义并确认写入 -> 校验 JSONL、SQLite 与 Obsidian 托管笔记
 * - 追问后点击“更新术语” -> 复用修订草稿 -> 合并生成修订历史
 * - 打开术语库窗口检索词条、查看修订历史、点击“编辑后重新审核”、清理历史终态草稿
 * - 再次划词同名术语，校验模型请求中已自动回灌 [用户术语表]
 */

test('M4 审核入库、Obsidian 保护、修订历史、术语库检索与术语回灌真机端到端验收', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m4-'))
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m4-vault-'))
  const managedSubdir = path.join(vaultDir, 'Glossae')
  fs.mkdirSync(managedSubdir, { recursive: true })
  const unmanagedPath = path.join(managedSubdir, 'muse.md')
  fs.writeFileSync(unmanagedPath, '# 我的原生笔记\n请保留原样。\n', 'utf8')

  let requestIndex = 0
  const capturedBodies: string[] = []

  const mockServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }] }))
        return
      }
      if (req.url === '/v1/chat/completions') {
        requestIndex += 1
        capturedBodies.push(body)
        const payload =
          requestIndex === 1
            ? JSON.stringify({
                title: 'muse',
                kind: 'term',
                coreMeaning: '首轮解释：论坛中指代一款编程大模型。',
                keyPoints: ['适合代码理解'],
                evidenceSpan: '最近大家都在讨论 muse',
                confidence: 'high',
                alternatives: ['灵感女神'],
                domain: 'linux.do',
              })
            : requestIndex === 2
              ? JSON.stringify({
                  title: 'muse',
                  kind: 'term',
                  coreMeaning: '追问补充：muse 擅长多文件重构。',
                  keyPoints: ['支持大型仓库重构'],
                  evidenceSpan: '最近大家都在讨论 muse',
                  confidence: 'high',
                  alternatives: [],
                  domain: 'linux.do',
                })
              : JSON.stringify({
                  title: 'muse',
                  kind: 'term',
                  coreMeaning: '结合术语表回灌后的二次解释。',
                  keyPoints: ['已参考历史术语'],
                  evidenceSpan: 'muse 表现如何',
                  confidence: 'high',
                  alternatives: [],
                  domain: 'linux.do',
                })

        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payload } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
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

    // 1. 完成引导，配置本地模型并通过 IPC 开启 Obsidian 自动同步到临时 Vault
    await settingsPage.getByRole('button', { name: /完成引导|Finish Setup/ }).click()
    await settingsPage.getByRole('button', { name: /模型|Models/ }).click()
    await settingsPage.getByRole('button', { name: /新增模型|Add Model/ }).click()

    const modal = settingsPage.getByRole('dialog')
    await modal.getByLabel(/模型名称|Model Name/).fill('M4 Mock OpenAI')
    await modal.getByLabel(/服务地址|Base URL/).fill(mockBaseUrl)
    await modal.getByLabel(/模型 ID|Model ID/).fill('mock-gpt')
    await modal.locator('input[type="password"]').fill('sk-m4-mock-2222')
    await modal.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(modal).toHaveCount(0)

    await settingsPage.evaluate(async (targetVaultPath) => {
      const api = (
        globalThis as unknown as {
          glossae: { invoke: (ch: string, payload?: unknown) => Promise<unknown> }
        }
      ).glossae
      await api.invoke('settings:update', {
        knowledge: {
          draftRetentionDays: 7,
          obsidian: {
            enabled: true,
            vaultPath: targetVaultPath,
            folder: 'Glossae',
            fileNameTemplate: '{{term}}.md',
          },
          sqlite: { enabled: true },
        },
      })
    }, vaultDir)

    // 2. 触发划词“muse” -> 点击“解释” -> 等待自动草稿按钮“审核并保存”出现
    const toolbarWindowPromise = electronApp.waitForEvent('window', (win) =>
      win.url().includes('surface=toolbar'),
    )
    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      hooks?.emitSelection({
        id: 'sel-m4-1',
        text: '最近大家都在讨论 muse',
        sourceApp: 'Safari',
        windowTitle: 'Linux.do - AI 板块',
        surface: 'external',
        bounds: { x: 240, y: 240, width: 140, height: 22 },
        capturedAt: new Date().toISOString(),
      })
    })
    const toolbarPage = await toolbarWindowPromise
    await toolbarPage.waitForLoadState('domcontentloaded')

    const resultWindowPromise = electronApp.waitForEvent('window', (win) =>
      win.url().includes('surface=result'),
    )
    await toolbarPage.getByRole('button', { name: /解释|Explain/ }).click()
    const resultPage = await resultWindowPromise
    await resultPage.waitForLoadState('domcontentloaded')

    await expect(resultPage.getByText(/论坛中指代一款编程大模型/)).toBeVisible()
    const reviewSaveBtn = resultPage.getByRole('button', { name: /审核并保存|Review & Save/ })
    await expect(reviewSaveBtn).toBeVisible()

    // AC-13：未审核前 glossary.jsonl 不存在，Obsidian 目录下只有原未托管文件
    expect(fs.existsSync(path.join(userDataDir, 'glossary.jsonl'))).toBe(false)
    expect(fs.readdirSync(managedSubdir)).toEqual(['muse.md'])

    // 3. 置顶结果面板以便后续追问修订；点击“审核并保存”打开独立审核窗口 -> 修改核心含义 -> 确认写入
    await resultPage.getByRole('button', { name: /置顶|Pin/ }).click()
    const reviewWindowPromise = electronApp.waitForEvent('window', (win) =>
      win.url().includes('surface=review'),
    )
    await reviewSaveBtn.click()
    const reviewPage = await reviewWindowPromise
    await reviewPage.waitForLoadState('domcontentloaded')

    await expect(reviewPage.getByLabel(/^术语$|^Term$/)).toHaveValue('muse')
    await reviewPage
      .getByLabel(/核心含义|Core Meaning/)
      .fill('人工审核确认：linux.do 语境下的编程大模型代号。')
    await reviewPage.getByRole('button', { name: /确认写入|Approve & Save/ }).click()

    await expect(reviewPage.getByText(/已成功写入知识库|Saved to knowledge base/)).toBeVisible()

    // AC-08：未托管 muse.md 保持原样，托管笔记写入 muse (linux.do).md
    expect(fs.readFileSync(unmanagedPath, 'utf8')).toBe('# 我的原生笔记\n请保留原样。\n')
    const managedPath = path.join(managedSubdir, 'muse (linux.do).md')
    expect(fs.existsSync(managedPath)).toBe(true)
    expect(fs.readFileSync(managedPath, 'utf8')).toContain(
      '人工审核确认：linux.do 语境下的编程大模型代号。',
    )

    // 4. 在结果面板追问 -> 点击“更新术语” -> 在审核窗口合并产生修订历史
    const followUpInput = resultPage.getByLabel(/追问输入框|Follow-up input/)
    await followUpInput.fill('它有哪些优势？')
    await resultPage.getByRole('button', { name: /发送|Send/ }).click()
    await expect(resultPage.getByText(/muse 擅长多文件重构/)).toBeVisible()

    const updateTermBtn = resultPage.getByRole('button', { name: /更新术语|Update Term/ })
    await expect(updateTermBtn).toBeVisible()
    await updateTermBtn.click()

    await expect(
      reviewPage.getByText(/检测到同词同域已有词条|Existing entry matched/),
    ).toBeVisible()
    await reviewPage.getByRole('button', { name: /确认写入|Approve & Save/ }).click()
    await expect(reviewPage.getByText(/已成功写入知识库|Saved to knowledge base/)).toBeVisible()

    // 5. 点击“查术语库”打开独立术语库窗口 -> FTS5 检索与修订历史展示 -> 清理历史终态草稿
    const kbWindowPromise = electronApp.waitForEvent('window', (win) =>
      win.url().includes('surface=knowledge'),
    )
    await resultPage.getByRole('button', { name: /查术语库|Glossary/ }).click()
    const kbPage = await kbWindowPromise
    await kbPage.waitForLoadState('domcontentloaded')

    await expect(kbPage.getByLabel(/检索术语库|Search glossary/)).toHaveValue('muse')
    await expect(kbPage.getByText(/修订历史（1）|Revision History \(1\)/)).toBeVisible()
    await expect(kbPage.getByText(/出现记录（2）|Occurrences \(2\)/)).toBeVisible()

    // 切换到历史标签页清理终态草稿
    await kbPage.getByRole('tab', { name: /历史|History/ }).click()
    await kbPage.getByLabel(/全选终态草稿|Select All/).check()
    await kbPage.getByRole('button', { name: /清理所选历史草稿|Purge Selected/ }).click()
    const purgeConfirm = kbPage.getByRole('alertdialog')
    await expect(purgeConfirm).toBeVisible()
    await purgeConfirm.getByRole('button', { name: /确认清理|Confirm Purge/ }).click()
    await expect(
      kbPage.getByText(/暂无已收录或已放弃的历史草稿记录|No terminal draft history/),
    ).toBeVisible()

    // 手动添加词条：斜杠输入拆分多标签并直接收录
    await kbPage.getByRole('button', { name: /\+ 添加词条|\+ Add Entry/ }).click()
    const manualDialog = kbPage.getByRole('dialog', { name: /手动添加词条|Add Glossary Entry/ })
    await expect(manualDialog).toBeVisible()
    await manualDialog.getByLabel(/手动术语|Manual Term/).fill('MCP')
    const domainTagBox = manualDialog.getByLabel(/手动领域标签|Manual Domain Tags/)
    await domainTagBox.fill('AI / 协议')
    await domainTagBox.press('Enter')
    const siteTagBox = manualDialog.getByLabel(/手动站点标签|Manual Site Tags/)
    await siteTagBox.fill('github.com')
    await siteTagBox.press('Enter')
    await manualDialog
      .getByLabel(/手动核心含义|Manual Core Meaning/)
      .fill('Model Context Protocol，用于标准化大模型与外部工具及数据源连接。')
    await manualDialog.getByRole('button', { name: /确认并收录|Approve & Save/ }).click()
    await expect(manualDialog).toHaveCount(0)
    await kbPage.getByLabel(/检索术语库|Search glossary/).fill('MCP')
    await expect(kbPage.getByText(/Model Context Protocol/).first()).toBeVisible()
    await expect(kbPage.getByText('#协议').first()).toBeVisible()
    await expect(kbPage.getByText('@github.com').first()).toBeVisible()

    // 6. AC-02：再次划词 muse 并发起解释，验证主进程已将 [用户术语表] 注入模型提示词
    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      hooks?.emitSelection({
        id: 'sel-m4-2',
        text: 'muse',
        sourceApp: 'Safari',
        windowTitle: 'Linux.do - 新讨论',
        surface: 'external',
        bounds: { x: 260, y: 260, width: 80, height: 22 },
        capturedAt: new Date().toISOString(),
      })
    })
    await toolbarPage.getByRole('button', { name: /解释|Explain/ }).click()
    await expect(resultPage.getByText(/结合术语表回灌后的二次解释/)).toBeVisible()

    expect(capturedBodies.length).toBeGreaterThanOrEqual(3)
    // CI 的 macOS Runner 默认为英文系统，主进程按当前回答语言输出 [User Glossary] 或 [用户术语表]
    expect(capturedBodies[2]).toMatch(/\[用户术语表\]|\[User Glossary\]/)
    expect(capturedBodies[2]).toContain('muse 擅长多文件重构')
  } finally {
    await electronApp.close()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    fs.rmSync(userDataDir, { recursive: true, force: true })
    fs.rmSync(vaultDir, { recursive: true, force: true })
  }
})
