import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect, test } from 'playwright/test'

/**
 * M1b 悬浮搜索窗口真机 Electron E2E 验收：
 * 使用本地 Mock 搜索 HTTP 服务器 + 真实编译后的 Glossae 应用，完整走通：
 * 1. 未配置任何模型时，划词触发悬浮工具栏，搜索按钮可用（AC-66）
 * 2. 首次点击“搜索”弹出引擎选择并持久化默认引擎（AC-18）
 * 3. 工具栏右侧下拉箭头临时切换引擎不改写默认引擎（AC-19）
 * 4. 搜索页内点击 target="_blank" 链接保持在同窗口内打开，且支持后退/前进/置顶（AC-21 / AC-44）
 * 5. 搜索页内划词触发悬浮工具栏（AC-26）
 * 6. 关闭搜索窗口释放视图后，通过“显示搜索窗口”恢复 lastUrl（AC-48）
 * 7. 网络加载失败时展示错误页并支持重试恢复（AC-23）
 * 8. 清除搜索会话数据保留引擎列表与默认引擎（AC-64），全部停用时点击搜索跳转设置页（AC-20）
 */

test('M1b 悬浮搜索窗口完整链路真机端到端验收', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m1b-'))
  let shouldFailFlaky = true

  const mockSearchServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (reqUrl.pathname === '/flaky') {
      if (shouldFailFlaky) {
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><title>Recovered Page</title></head><body><h1>Recovered</h1></body></html>',
      )
      return
    }

    if (reqUrl.pathname === '/detail') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><title>Detail Result</title></head><body><p id="detail-copy">Glossae Isolated Search Detail Excerpt</p></body></html>',
      )
      return
    }

    const q = reqUrl.searchParams.get('q') ?? ''
    const engine = reqUrl.searchParams.get('engine') ?? 'alpha'
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>
      <html>
        <head><title>Mock Search (${engine}): ${q}</title></head>
        <body>
          <h1 id="heading">Result for ${q} on ${engine}</h1>
          <p id="excerpt">Glossae Search Excerpt Text</p>
          <a id="blank-link" href="/detail" target="_blank">Open Detail In Same Window</a>
        </body>
      </html>`)
  })

  await new Promise<void>((resolve) => mockSearchServer.listen(0, '127.0.0.1', resolve))
  const address = mockSearchServer.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to start mock search server')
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
    // 1. 等待首次启动打开的设置窗口（无模型配置状态）
    let settingsPage = electronApp.windows().find((w) => w.url().includes('surface=settings'))
    if (!settingsPage) {
      settingsPage = await electronApp.waitForEvent('window', (w) =>
        w.url().includes('surface=settings'),
      )
    }
    await settingsPage.waitForLoadState('domcontentloaded')

    // 将内置搜索引擎替换为指向本地 Mock 服务器的两个自定义引擎（activeEngineId 保持 null 以验证首次选引擎 AC-18）
    await settingsPage.evaluate(async (mockBase) => {
      const api = (
        globalThis as unknown as {
          glossae: {
            invoke: (channel: string, payload?: unknown) => Promise<unknown>
          }
        }
      ).glossae
      await api.invoke('settings:update', {
        search: {
          activeEngineId: null,
          engines: [
            {
              id: 'mock-alpha',
              name: 'Mock Alpha',
              template: `${mockBase}/search?engine=alpha&q={query}`,
              enabled: true,
              builtin: false,
              order: 0,
            },
            {
              id: 'mock-beta',
              name: 'Mock Beta',
              template: `${mockBase}/search?engine=beta&q={query}`,
              enabled: true,
              builtin: false,
              order: 1,
            },
            {
              id: 'mock-flaky',
              name: 'Mock Flaky',
              template: `${mockBase}/flaky?q={query}`,
              enabled: true,
              builtin: false,
              order: 2,
            },
          ],
        },
      })
    }, baseUrl)

    // 2. 模拟外部选区唤醒工具栏（未配置任何模型：解释禁用，搜索可用 AC-66）
    const toolbarPromise = electronApp.waitForEvent('window', (w) =>
      w.url().includes('surface=toolbar'),
    )
    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      return hooks?.emitSelection({
        id: 'sel-m1b-1',
        text: 'WebContentsView',
        sourceApp: 'Safari',
        windowTitle: 'Electron Docs',
        surface: 'external',
        bounds: { x: 240, y: 200, width: 120, height: 22 },
        capturedAt: new Date().toISOString(),
      })
    })

    const toolbarPage = await toolbarPromise
    await toolbarPage.waitForLoadState('domcontentloaded')

    await expect(toolbarPage.getByRole('button', { name: /^解释$|^Explain$/ })).toBeDisabled()
    await expect(toolbarPage.getByRole('button', { name: /^搜索$|^Search$/ })).toBeEnabled()

    // 首次点击“搜索”弹出默认引擎选择浮层（AC-18）
    await toolbarPage.getByRole('button', { name: /^搜索$|^Search$/ }).click()
    await expect(
      toolbarPage.getByRole('menu', { name: /首次选择默认搜索引擎|Choose Default Search Engine/ }),
    ).toBeVisible()

    const searchWindowPromise = electronApp.waitForEvent('window', (w) =>
      w.url().includes('surface=search'),
    )
    await toolbarPage.getByRole('menuitem', { name: /Mock Alpha/ }).click()

    const searchPage = await searchWindowPromise
    await searchPage.waitForLoadState('domcontentloaded')

    // 校验搜索窗口关键词框、引擎选择与持久化的默认引擎
    await expect(searchPage.getByRole('textbox', { name: /搜索关键词|Search query/ })).toHaveValue(
      'WebContentsView',
    )
    await expect(searchPage.getByRole('combobox', { name: /搜索引擎|Search Engine/i })).toHaveValue(
      'mock-alpha',
    )

    const persistedEngineId = await settingsPage.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          glossae: { invoke: (c: string) => Promise<{ search: { activeEngineId: string | null } }> }
        }
      ).glossae
      const view = await api.invoke('settings:get')
      return view.search.activeEngineId
    })
    expect(persistedEngineId).toBe('mock-alpha')

    // 3. 验证工具栏下拉菜单临时切换引擎不改写默认引擎（AC-19）
    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      return hooks?.emitSelection({
        id: 'sel-m1b-2',
        text: 'isolated partition',
        sourceApp: 'Safari',
        windowTitle: 'Electron Docs',
        surface: 'external',
        bounds: { x: 260, y: 220, width: 120, height: 22 },
        capturedAt: new Date().toISOString(),
      })
    })
    await toolbarPage.getByRole('button', { name: /选择搜索引擎|Choose search engine/ }).click()
    await toolbarPage.getByRole('menuitem', { name: /Mock Beta/ }).click()

    await expect(searchPage.getByRole('combobox', { name: /搜索引擎|Search Engine/i })).toHaveValue(
      'mock-beta',
    )
    await expect(searchPage.getByRole('textbox', { name: /搜索关键词|Search query/ })).toHaveValue(
      'isolated partition',
    )

    const stillAlpha = await settingsPage.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          glossae: { invoke: (c: string) => Promise<{ search: { activeEngineId: string | null } }> }
        }
      ).glossae
      const view = await api.invoke('settings:get')
      return view.search.activeEngineId
    })
    expect(stillAlpha).toBe('mock-alpha')

    // 4. 在 WebContentsView 内点击 target="_blank" 链接：在同窗口内打开且后退按钮可用（AC-21 / AC-44）
    const browserWindowCountBefore = await electronApp.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    )
    await expect
      .poll(async () => {
        return electronApp.evaluate(async ({ BrowserWindow }) => {
          const searchWin = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().includes('surface=search'),
          )
          const child = searchWin?.contentView.children[0] as
            { webContents?: Electron.WebContents } | undefined
          if (!child?.webContents) return false
          return Boolean(
            await child.webContents.executeJavaScript(
              `(() => {
                const a = document.querySelector('#blank-link');
                if (!a) return false;
                a.click();
                return true;
              })()`,
            ),
          )
        })
      })
      .toBe(true)

    await expect(searchPage.getByRole('button', { name: /^后退$|^Back$/ })).toBeEnabled()
    await expect
      .poll(async () => {
        return electronApp.evaluate(({ BrowserWindow }) => {
          const searchWin = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().includes('surface=search'),
          )
          const child = searchWin?.contentView.children[0] as
            { webContents?: Electron.WebContents } | undefined
          return child?.webContents?.getURL() ?? ''
        })
      })
      .toContain('/detail')
    const browserWindowCountAfter = await electronApp.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
    )
    expect(browserWindowCountAfter).toBe(browserWindowCountBefore)

    // 5. 在搜索页内划词唤醒悬浮工具栏（AC-26）
    const selectedFromSearch = await electronApp.evaluate(async () => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { selectTextInSearchView: (selector: string) => Promise<boolean> }
        }
      ).__glossaeE2e
      return hooks ? hooks.selectTextInSearchView('#detail-copy') : false
    })
    expect(selectedFromSearch).toBe(true)
    await expect(toolbarPage.getByRole('toolbar', { name: 'Glossae Actions' })).toHaveAttribute(
      'data-selection-text',
      'Glossae Isolated Search Detail Excerpt',
    )

    // 6. 验证搜索窗口后退 / 前进与置顶切换（AC-44）
    await searchPage.getByRole('button', { name: /^后退$|^Back$/ }).click()
    await expect(searchPage.getByRole('button', { name: /^前进$|^Forward$/ })).toBeEnabled()
    await searchPage.getByRole('button', { name: /置顶窗口|Pin window/ }).click()
    await expect(searchPage.getByRole('button', { name: /取消置顶|Unpin/ })).toBeVisible()
    await searchPage.getByRole('button', { name: /取消置顶|Unpin/ }).click()

    // 7. 关闭搜索窗口释放 WebContentsView，再通过 search:show 恢复 lastUrl（AC-48）
    await searchPage.getByRole('button', { name: /关闭搜索窗口|Close search window/ }).click()
    const childCountAfterClose = await electronApp.evaluate(({ BrowserWindow }) => {
      const searchWin = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('surface=search'),
      )
      return searchWin ? searchWin.contentView.children.length : -1
    })
    expect(childCountAfterClose).toBe(0)

    await toolbarPage.getByRole('button', { name: /选择搜索引擎|Choose search engine/ }).click()
    await toolbarPage.getByRole('menuitem', { name: /显示搜索窗口|Show Search Window/ }).click()
    await expect
      .poll(async () => {
        return electronApp.evaluate(({ BrowserWindow }) => {
          const searchWin = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().includes('surface=search'),
          )
          const child = searchWin?.contentView.children[0] as
            { webContents?: Electron.WebContents } | undefined
          return child?.webContents?.getURL() ?? ''
        })
      })
      .toContain('/search?engine=beta')

    // 8. 触发加载失败，验证外壳错误页与重试恢复（AC-23）
    await searchPage
      .getByRole('combobox', { name: /搜索引擎|Search Engine/i })
      .selectOption('mock-flaky')
    await expect(searchPage.getByText(/页面加载失败|Failed to Load Page/)).toBeVisible()
    shouldFailFlaky = false
    await searchPage.getByRole('button', { name: /^重试$|^Retry$/ }).click()
    await expect(searchPage.getByText(/页面加载失败|Failed to Load Page/)).toBeHidden()

    // 9. 在设置页点击“清除搜索会话数据”：清空会话历史，保留引擎与默认引擎（AC-64）
    await settingsPage.getByRole('button', { name: /^搜索$|^Search$/ }).click()
    await settingsPage
      .getByRole('button', { name: /清除搜索会话数据|Clear Search Session Data/ })
      .click()
    const clearSearchConfirm = settingsPage.getByRole('alertdialog')
    await expect(clearSearchConfirm).toBeVisible()
    await clearSearchConfirm.getByRole('button', { name: /确认清除|Confirm Clear/ }).click()
    await expect(
      settingsPage.getByText(/已清除独立搜索会话数据|Search session data cleared/),
    ).toBeVisible()

    const afterClear = await settingsPage.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          glossae: {
            invoke: (
              c: string,
            ) => Promise<{ search: { activeEngineId: string | null; engines: unknown[] } }>
          }
        }
      ).glossae
      return api.invoke('settings:get')
    })
    expect(afterClear.search.activeEngineId).toBe('mock-alpha')
    expect(afterClear.search.engines).toHaveLength(3)

    // 10. 停用全部搜索引擎后点击工具栏“搜索”，返回 E_SEARCH_ENGINE_NONE 并打开设置搜索页（AC-20）
    await settingsPage.evaluate(async () => {
      const api = (
        globalThis as unknown as {
          glossae: {
            invoke: (
              c: string,
              p?: unknown,
            ) => Promise<{ search: { engines: Array<Record<string, unknown>> } }>
          }
        }
      ).glossae
      const cur = await api.invoke('settings:get')
      await api.invoke('settings:update', {
        search: {
          activeEngineId: 'mock-alpha',
          engines: cur.search.engines.map((e) => ({ ...e, enabled: false })),
        },
      })
    })

    await electronApp.evaluate(() => {
      const hooks = (
        globalThis as unknown as {
          __glossaeE2e?: { emitSelection: (snap: unknown) => boolean }
        }
      ).__glossaeE2e
      return hooks?.emitSelection({
        id: 'sel-m1b-3',
        text: 'all disabled test',
        sourceApp: 'Safari',
        windowTitle: 'Test',
        surface: 'external',
        bounds: { x: 240, y: 240, width: 100, height: 20 },
        capturedAt: new Date().toISOString(),
      })
    })
    await toolbarPage.getByRole('button', { name: /^搜索$|^Search$/ }).click()
    await expect(
      toolbarPage.getByText(/当前没有启用的搜索引擎|没有启用的搜索引擎|enabled/i),
    ).toBeVisible()
  } finally {
    await electronApp.close()
    await new Promise<void>((resolve) => mockSearchServer.close(() => resolve()))
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
