import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _electron as electron, expect, test } from 'playwright/test'
import { buildTrayIconPngBuffer } from '../../src/main/platform/tray-png'

/**
 * M0 真机 Electron 端到端验收测试：
 * 启动编译后的真实 Glossae 应用，逐项验证：
 * 1. 窗口启动、托盘图标有效非空 PNG、首次启动引导
 * 2. 深色主题与 Electron 原生标题栏（nativeTheme.themeSource）同步
 * 3. 长页面滚动到底部后悬浮 Toast 依然在视口内可见
 * 4. AC-35 界面语言切换与跟随系统持久化
 * 5. AC-34 模型档案校验、密钥加密落盘、末四位回显、清除密钥与删除档案联动清理
 * 6. 知识库模板复制到真实剪贴板、路径穿越拦截、搜索模板校验与脱敏日志
 */

test('M0 完整端到端真机验收', async () => {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-e2e-m0-'))
  const entryPath = path.resolve('out/main/index.js')

  const electronApp = await electron.launch({
    args: [entryPath],
    env: {
      ...process.env,
      GLOSSAE_USER_DATA_DIR: userDataDir,
      GLOSSAE_DISABLE_SELECTION_HOOK: '1',
    },
  })

  try {
    let page = electronApp.windows().find((w) => w.url().includes('surface=settings'))
    if (!page) {
      page = await electronApp.waitForEvent('window', (w) => w.url().includes('surface=settings'))
    }
    await page.waitForLoadState('domcontentloaded')

    // 1. 验证设置窗口加载、尺寸与引导横幅可见
    await expect(page.getByRole('region', { name: 'Onboarding' })).toBeVisible()
    const winBounds = await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('surface=settings'),
      )
      return win ? win.getBounds() : null
    })
    expect(winBounds).not.toBeNull()
    expect(winBounds?.width).toBeGreaterThanOrEqual(720)
    expect(winBounds?.height).toBeGreaterThanOrEqual(480)

    // 校验托盘 PNG 在 Electron nativeImage 中原生解码非空且逻辑尺寸为 16x16
    const trayPngBase64 = buildTrayIconPngBuffer(32).toString('base64')
    const trayCheck = await electronApp.evaluate(({ nativeImage }, b64) => {
      const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'), {
        width: 32,
        height: 32,
        scaleFactor: 2,
      })
      return {
        isEmpty: img.isEmpty(),
        size: img.getSize(),
      }
    }, trayPngBase64)
    expect(trayCheck.isEmpty).toBe(false)
    expect(trayCheck.size).toEqual({ width: 16, height: 16 })

    // 点击完成引导，确认横幅收起，但通用页常驻的系统权限卡片仍清晰可见
    await page.getByRole('button', { name: /完成引导|Finish Setup/ }).click()
    await expect(page.getByRole('region', { name: 'Onboarding' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'System Permissions' })).toBeVisible()
    await page.getByRole('button', { name: /刷新状态|Refresh Status/ }).click()
    await expect(page.getByRole('status')).toBeVisible()

    // 2. 验证深色模式切换：通过侧边栏设置旁的日/月图标按钮切换，内容区 + Electron 原生标题栏（nativeTheme）同步切换
    const lightSwitchBtn = page.getByRole('button', {
      name: /切换为浅色模式|Switch to Light Mode/,
    })
    if (await lightSwitchBtn.isVisible().catch(() => false)) {
      await lightSwitchBtn.click()
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    }
    await page.getByRole('button', { name: /切换为深色模式|Switch to Dark Mode/ }).click()

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(
      page.getByRole('checkbox', { name: /主题外观跟随系统|Follow system appearance/ }),
    ).not.toBeChecked()

    const nativeThemeState = await electronApp.evaluate(({ nativeTheme }) => ({
      themeSource: nativeTheme.themeSource,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    }))
    expect(nativeThemeState.themeSource).toBe('dark')
    expect(nativeThemeState.shouldUseDarkColors).toBe(true)

    // 3. AC-35：语言切换为 English 再切回 system（下拉选中即自动保存）
    const langSelect = page.getByRole('combobox', { name: /界面语言|Interface Language/ })
    await langSelect.click()
    await page.getByRole('option', { name: /English/ }).click()
    await expect(page.getByRole('button', { name: 'Models' })).toBeVisible()

    await langSelect.click()
    await page.getByRole('option', { name: /Follow System|跟随系统/ }).click()
    await expect
      .poll(() => {
        const current = JSON.parse(
          fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8'),
        ) as { language: string }
        return current.language
      })
      .toBe('system')

    // 4. AC-34：紧凑模型列表 + 独立新增/修改弹窗校验、密钥加密落盘、末四位回显、清除与删除联动
    await page.getByRole('button', { name: /模型|Models/ }).click()
    await page.getByRole('button', { name: /新增模型|Add Model/ }).click()

    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()

    // 切换上下文窗口为自定义并故意填入非法值 2048（与默认 maxOutputTokens 2048 相等），验证拦截
    await dialog.getByRole('combobox', { name: /上下文窗口|Context Window/ }).click()
    await page.getByRole('option', { name: /自定义数值|Custom value/ }).click()
    await dialog.getByLabel(/自定义上下文窗口|Custom Context Window/).fill('2048')
    await dialog.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(page.getByRole('status')).toContainText('E_MODEL_PROFILE_INVALID')

    // 修正窗口为 8K、显式填写模型 ID 并写入测试密钥
    await dialog.getByRole('combobox', { name: /^上下文窗口$|^Context Window$/ }).click()
    await page.getByRole('option', { name: /^8K/ }).click()
    await dialog.getByLabel(/模型 ID|Model ID/).fill('gpt-4o-mini')
    const testSecret = 'sk-e2e-demo-9876'
    await dialog.locator('input[type="password"]').fill(testSecret)
    await dialog.getByRole('button', { name: /保存更改|Save Changes/ }).click()

    await expect(dialog).toHaveCount(0)
    await expect(page.getByText(/••••9876/)).toBeVisible()

    // 验证真实磁盘 settings.json 绝不含明文密钥，但包含 lastFour=9876
    const diskRaw = fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8')
    expect(diskRaw).not.toContain(testSecret)
    expect(diskRaw).toContain('"lastFour": "9876"')

    // 点击“修改”进入弹窗清除密钥，保存后列表显示未配置密钥
    await page.getByRole('button', { name: /^修改$|^Edit$/ }).click()
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: /清除密钥|Clear Key/ }).click()
    await dialog.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(page.getByText(/未配置密钥|No API key set/)).toBeVisible()

    // 再次修改写入密钥后删除模型，确认 activeProfileId 与 secrets 均被清空
    await page.getByRole('button', { name: /^修改$|^Edit$/ }).click()
    await dialog.locator('input[type="password"]').fill('sk-e2e-again-4321')
    await dialog.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(page.getByText(/••••4321/)).toBeVisible()
    await page.getByRole('button', { name: /删除|Delete/ }).click()
    const deleteConfirmDialog = page.getByRole('alertdialog')
    await expect(deleteConfirmDialog).toBeVisible()
    await deleteConfirmDialog.getByRole('button', { name: /确认删除|Confirm Delete/ }).click()

    await expect
      .poll(() => {
        const current = JSON.parse(
          fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8'),
        ) as { activeProfileId: string | null; secrets: Record<string, unknown> }
        return {
          activeProfileId: current.activeProfileId,
          secretCount: Object.keys(current.secrets).length,
        }
      })
      .toEqual({ activeProfileId: null, secretCount: 0 })

    // 5. 知识库分组：去代码化展示、展开高级导出选项验证悬浮 Toast、剪贴板复制模板与路径穿越拦截
    await page.getByRole('button', { name: /知识库|Knowledge/ }).click()
    await page.getByText(/高级导出与存储选项|Advanced Export & Storage Options/).click()

    // 滚动主内容区到底部
    await page.evaluate(
      '(() => { const m = document.querySelector("main"); if (m) m.scrollTop = m.scrollHeight; })()',
    )

    // 点击底部保存，验证悬浮 Toast 出现在当前视口内
    await page.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    const toast = page.getByRole('status')
    await expect(toast).toBeVisible()
    const toastBox = await toast.boundingBox()
    const viewport = (await page.evaluate(
      '({ width: window.innerWidth, height: window.innerHeight })',
    )) as { width: number; height: number }
    expect(toastBox).not.toBeNull()
    if (toastBox) {
      expect(toastBox.y).toBeGreaterThanOrEqual(0)
      expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(viewport.height + 2)
      expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(viewport.width + 2)
    }

    // 点击复制模板并校验系统剪贴板
    await page.getByRole('button', { name: /复制模板|Copy Template/ }).click()
    const copied = await electronApp.evaluate(({ clipboard }) => clipboard.readText())
    expect(copied).toContain('<!-- glossae:begin -->')

    // 输入路径穿越 ../escape 校验拒绝
    const folderInput = page.getByLabel(/导出子目录名称|Export Subfolder Name/)
    await folderInput.fill('../escape')
    await page.getByRole('button', { name: /保存更改|Save Changes/ }).click()
    await expect(page.getByRole('status')).toContainText('E_CONTRACT_INVALID')
    await folderInput.fill('Glossae')

    // 6. 搜索分组：点击“添加自定义引擎”展开表单，校验模板拦截与成功
    await page.getByRole('button', { name: /搜索|Search/ }).click()
    await page.getByRole('button', { name: /添加自定义引擎|Add Custom Engine/ }).click()
    const customTemplateInput = page.locator('input[placeholder*="query"]')
    await customTemplateInput.fill('https://example.com/no-placeholder')
    await page.getByRole('button', { name: /校验模板|Validate Template/ }).click()
    await expect(page.getByRole('status')).toContainText('{query}')

    await customTemplateInput.fill('https://example.com/search?q={query}')
    await page.getByRole('button', { name: /校验模板|Validate Template/ }).click()
    await expect(page.getByRole('status')).toContainText('OK:')

    // 7. 校验脱敏结构化日志不含测试密钥
    const logPath = path.join(userDataDir, 'logs', 'glossae.log')
    expect(fs.existsSync(logPath)).toBe(true)
    const logLines = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean)
    expect(logLines.length).toBeGreaterThan(0)
    for (const line of logLines) {
      expect(() => JSON.parse(line)).not.toThrow()
      expect(line).not.toContain(testSecret)
      expect(line).not.toContain('sk-e2e-again-4321')
    }
  } finally {
    await electronApp.close()
  }

  // 8. 二次启动持久化校验：引导保持收起、深色主题与原生标题栏直接生效
  const secondApp = await electron.launch({
    args: [entryPath],
    env: {
      ...process.env,
      GLOSSAE_USER_DATA_DIR: userDataDir,
      GLOSSAE_DISABLE_SELECTION_HOOK: '1',
    },
  })

  try {
    let secondPage = secondApp.windows().find((w) => w.url().includes('surface=settings'))
    if (!secondPage) {
      secondPage = await secondApp.waitForEvent('window', (w) =>
        w.url().includes('surface=settings'),
      )
    }
    await secondPage.waitForLoadState('domcontentloaded')
    await expect(secondPage.getByRole('button', { name: /通用|General/ })).toBeVisible()
    await expect(secondPage.getByRole('region', { name: 'Onboarding' })).toHaveCount(0)
    await expect(secondPage.locator('html')).toHaveAttribute('data-theme', 'dark')
    const persistedNativeTheme = await secondApp.evaluate(({ nativeTheme }) => ({
      themeSource: nativeTheme.themeSource,
      shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    }))
    expect(persistedNativeTheme.themeSource).toBe('dark')
    expect(persistedNativeTheme.shouldUseDarkColors).toBe(true)
  } finally {
    await secondApp.close()
    fs.rmSync(userDataDir, { recursive: true, force: true })
  }
})
