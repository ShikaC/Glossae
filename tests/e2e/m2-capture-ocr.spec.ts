import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect, test } from 'playwright/test'

/**
 * M2 截图与本地 OCR 真机 Electron E2E 验收：
 * 1. 非视觉模型（vision: false）：启动截图覆盖层 -> 截取整屏 -> 解释图片自动触发 OCR ->
 *    在可编辑确认框修改 OCR 文本 -> 确认并解释 -> 结果面板展示回答与可折叠“查看 OCR 文本” ->
 *    关闭结果面板验证内存 CaptureSession 释放且无图片/OCR 落盘（AC-04 / AC-31 / AC-32 / AC-62 / AC-67）。
 * 2. 视觉模型（vision: true）遇 415 拒绝图片 -> 自动降级为 OCR 文字通道重试 ->
 *    结果面板展示“已降级（OCR 文字通道）”徽标与“查看 OCR 文本”（AC-05）。
 */

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'

test('M2 截图覆盖层 -> OCR 编辑确认 -> 双通道解释与 415 自动降级真机验收', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m2-'))
  let sawVisionRequestRejected = false

  const mockServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock-m2-model' }] }))
        return
      }
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body || '{}') as {
          messages?: Array<{ content?: unknown }>
        }
        const hasImageUrl = JSON.stringify(parsed.messages ?? []).includes('image_url')
        if (hasImageUrl) {
          // 模拟上游视觉接口不支持图片，触发 AC-05 的 415 自动降级
          sawVisionRequestRejected = true
          res.writeHead(415, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'Unsupported image input' } }))
          return
        }

        const isFallback = JSON.stringify(parsed.messages ?? []).includes('Vision Fallback Term')
        const payload = isFallback
          ? JSON.stringify({
              title: 'Vision Fallback Term',
              kind: 'term',
              coreMeaning: '这是视觉接口返回 415 后自动降级为 OCR 文字通道完成的解释。',
              keyPoints: ['自动复用了本地 OCR 识别文本'],
              evidenceSpan: 'Vision Fallback Term',
              confidence: 'high',
              alternatives: [],
              domain: 'OCR',
            })
          : JSON.stringify({
              title: 'Edited OCR Concept',
              kind: 'term',
              coreMeaning: '这是用户编辑确认 OCR 文本后经文字通道生成的结构化解释。',
              keyPoints: ['确认文本已作为本次解释的权威输入'],
              evidenceSpan: 'Edited OCR Concept',
              confidence: 'high',
              alternatives: [],
              domain: 'Reading',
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

    // 1. 完成引导并配置一个非视觉模型（vision: false）
    await settingsPage.getByRole('button', { name: /完成引导|Finish Setup/ }).click()
    await settingsPage.getByRole('button', { name: /模型|Models/ }).click()
    await settingsPage.getByRole('button', { name: /新增模型|Add Model/ }).click()

    const dialog = settingsPage.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await dialog.getByLabel(/模型名称|Model Name/).fill('M2 Mock Model')
    await dialog.getByLabel(/服务地址|Base URL/).fill(mockBaseUrl)
    await dialog.getByLabel(/模型 ID|Model ID/).fill('mock-m2-model')
    await dialog.locator('input[type="password"]').fill('sk-m2-test-key')
    await dialog.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(dialog).toHaveCount(0)

    // 2. 注入 E2E 内存截图与本地 OCR 桩，启动截图会话
    const captureMeta = await electronApp.evaluate(async (_, pngUrl) => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: {
            setMockCapturePng: (url: string | null) => void
            setMockOcrResult: (opts: { text?: string | null; error?: string | null }) => void
            startCapture: () => Promise<{ sessionId: string; displayCount: number }>
          }
        }
      ).__glossaeE2e
      hooks?.setMockCapturePng(pngUrl)
      hooks?.setMockOcrResult({ text: 'Raw OCR Concept' })
      return hooks?.startCapture()
    }, TINY_PNG_DATA_URL)

    expect(captureMeta?.sessionId).toBeTruthy()
    expect(captureMeta?.displayCount).toBeGreaterThanOrEqual(1)

    // 等待截图覆盖层窗口打开
    const capturePage = await waitForSurfacePage(electronApp, 'surface=capture')
    await expect(
      capturePage.getByRole('button', { name: /截取当前屏|Capture Screen/ }),
    ).toBeVisible()

    // 3. 点击整屏抓取 -> 出现截图工具栏 -> 点击“解释图片”触发非视觉警告与 OCR 确认框
    await capturePage.getByRole('button', { name: /截取当前屏|Capture Screen/ }).click()
    await expect(capturePage.getByRole('button', { name: /解释图片|Explain Image/ })).toBeVisible()
    await capturePage.getByRole('button', { name: /解释图片|Explain Image/ }).click()

    await expect(
      capturePage.getByRole('alert').filter({ hasText: /非视觉模型|text-only/ }),
    ).toBeVisible()
    const ocrBox = capturePage.getByLabel(/OCR 可编辑文本框|Editable OCR text/)
    await expect(ocrBox).toBeVisible()
    await expect(ocrBox).toHaveValue('Raw OCR Concept')

    // 4. 修改识别文本并点击“确认并解释”（AC-32）
    await ocrBox.fill('Edited OCR Concept')
    await capturePage.getByRole('button', { name: /确认并解释|Confirm & Explain/ }).click()

    // 5. 结果面板展示原图预览（含复制/保存按钮）、结构化回答与可折叠“查看 OCR 文本”（AC-04 / AC-67）
    const resultPage = await waitForSurfacePage(electronApp, 'surface=result')
    await expect(
      resultPage.getByText('这是用户编辑确认 OCR 文本后经文字通道生成的结构化解释。'),
    ).toBeVisible({
      timeout: 15000,
    })
    await expect(resultPage.getByAltText(/截图原图|Captured image/)).toBeVisible()
    await expect(resultPage.getByRole('button', { name: /复制图片|Copy Image/ })).toBeVisible()
    await expect(resultPage.getByRole('button', { name: /保存图片|Save Image/ })).toBeVisible()
    await resultPage.getByRole('button', { name: /复制图片|Copy Image/ }).click()
    await expect(resultPage.getByText(/已复制原图|Original image copied/)).toBeVisible()
    await resultPage.getByText(/查看 OCR 文本|View OCR Text/).click()
    await expect(resultPage.locator('pre').filter({ hasText: 'Edited OCR Concept' })).toBeVisible()

    // 6. 关闭结果面板并验证内存 CaptureSession 已释放且磁盘无图片/OCR 落盘（AC-62 / AC-67）
    await resultPage.getByRole('button', { name: /关闭面板|Close panel/ }).click()
    await expect
      .poll(async () =>
        electronApp.evaluate((_, sid) => {
          const hooks = (
            globalThis as unknown as {
              __glossaeE2e?: { hasActiveCaptureSession: (id: string) => boolean }
            }
          ).__glossaeE2e
          return hooks?.hasActiveCaptureSession(sid) ?? true
        }, captureMeta!.sessionId),
      )
      .toBe(false)

    const diskFiles = fs.readdirSync(userDataDir)
    expect(diskFiles.some((f) => f.endsWith('.png') || f.toLowerCase().includes('ocr'))).toBe(false)

    // 7. 场景 2（AC-05）：开启视觉能力，触发视觉 415 -> 自动降级 OCR 文字通道
    await settingsPage
      .getByRole('button', { name: /^修改$|^Edit$/ })
      .first()
      .click()
    const editDialog = settingsPage.getByRole('dialog')
    await expect(editDialog).toBeVisible()
    await editDialog.locator('input[type="checkbox"]').first().check()
    await editDialog.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(editDialog).toHaveCount(0)

    await electronApp.evaluate(async () => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: {
            setMockOcrResult: (opts: { text?: string | null; error?: string | null }) => void
            startCapture: () => Promise<{ sessionId: string; displayCount: number }>
          }
        }
      ).__glossaeE2e
      hooks?.setMockOcrResult({ text: 'Vision Fallback Term' })
      await hooks?.startCapture()
    })

    const capturePage2 = await waitForSurfacePage(electronApp, 'surface=capture')
    await capturePage2.getByRole('button', { name: /截取当前屏|Capture Screen/ }).click()
    // 通过“提问”选项输入针对图片的问题并发送，验证 415 降级仍完整保留提问与结果展示
    await capturePage2.getByRole('button', { name: /^提问$|^Ask$/ }).click()
    const askInput = capturePage2.getByLabel(/图片提问输入框|Image question input/)
    await expect(askInput).toBeVisible()
    await askInput.fill('这张图的核心概念是什么？')
    await capturePage2.getByRole('button', { name: /^发送$|^Send$/ }).click()

    await expect(
      resultPage.getByText(/(?:问图片：|Ask Image: )这张图的核心概念是什么？/),
    ).toBeVisible({
      timeout: 15000,
    })
    await expect(
      resultPage.getByText('这是视觉接口返回 415 后自动降级为 OCR 文字通道完成的解释。'),
    ).toBeVisible({ timeout: 15000 })
    expect(sawVisionRequestRejected).toBe(true)
    await expect(resultPage.getByText(/已降级（OCR 文字通道）|Degraded \(OCR Text\)/)).toBeVisible()
  } finally {
    await electronApp.close()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})

async function waitForSurfacePage(
  electronApp: Awaited<ReturnType<typeof electron.launch>>,
  queryPart: string,
) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    for (const page of electronApp.windows()) {
      if (!page.isClosed() && page.url().includes(queryPart)) {
        await page.waitForLoadState('domcontentloaded')
        return page
      }
    }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`Timed out waiting for Electron window matching ${queryPart}`)
}
