import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PermissionPort, SecretPort } from '@core/ports/index'
import type { RuntimeConfigView } from '@contracts/types'
import { createAppIpcRouter } from '@main/ipc/handlers'
import { SettingsService } from '@main/services/settings'

class FakeSecretPort implements SecretPort {
  isAvailable(): boolean {
    return true
  }

  encrypt(plaintext: string): string {
    return `enc::${Buffer.from(plaintext, 'utf8').toString('base64')}`
  }

  decrypt(ciphertext: string): string {
    if (!ciphertext.startsWith('enc::')) {
      throw new Error('Invalid ciphertext')
    }
    return Buffer.from(ciphertext.slice(5), 'base64').toString('utf8')
  }
}

class FakePermissionPort implements PermissionPort {
  getStatus() {
    return { accessibility: 'granted' as const, screen: 'denied' as const }
  }

  async request() {
    return this.getStatus()
  }
}

const tempDirs: string[] = []

function createTempUserDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glossae-m0-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('M0 集成测试：SettingsService、密钥末四位隔离与 IpcRouter', () => {
  it('AC-34: 密钥加密落盘、仅回显末四位、空串清除，非设置窗口隔离且接收 RuntimeConfigView 广播', async () => {
    const userDataDir = createTempUserDataDir()
    const broadcasts: RuntimeConfigView[] = []
    const settingsService = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
      onRuntimeConfigChanged: (cfg) => broadcasts.push(cfg),
    })

    const router = createAppIpcRouter({
      userDataDir,
      settingsService,
      permissionPort: new FakePermissionPort(),
      openSettingsWindow: () => {
        throw new Error('not expected')
      },
      writeClipboardText: () => undefined,
      openExternal: async () => undefined,
      openPath: async () => '',
      pickDirectory: async () => null,
    })

    const settingsSender = { senderId: 10, surface: 'settings' as const }
    const toolbarSender = { senderId: 20, surface: 'toolbar' as const }

    // 1. 非设置窗口调用 settings:get 必须被拒绝
    const forbidden = await router.dispatch('settings:get', undefined, toolbarSender)
    expect(forbidden.ok).toBe(false)
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('E_CONTRACT_INVALID')
    }

    // 2. settings 窗口保存模型档案与密钥
    const plainSecret = 'sk-glossae-secret-9876'
    const updateRes = await router.dispatch(
      'settings:update',
      {
        language: 'en-US',
        profiles: [
          {
            id: 'prof-1',
            name: 'Main OpenAI',
            protocol: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini',
            contextWindow: 16384,
            maxOutputTokens: 2048,
            vision: true,
            temperature: 0.7,
            jsonMode: true,
          },
        ],
        activeProfileId: 'prof-1',
        apiKeyWrites: [{ profileId: 'prof-1', apiKey: plainSecret }],
      },
      settingsSender,
    )

    expect(updateRes.ok).toBe(true)
    if (!updateRes.ok) return

    // 校验返回视图：包含末四位，绝不含明文、密文、apiKeyRef 或 secrets
    expect(updateRes.data.profiles[0]?.apiKeyLastFour).toBe('9876')
    const serializedView = JSON.stringify(updateRes.data)
    expect(serializedView).not.toContain(plainSecret)
    expect(serializedView).not.toContain('apiKeyRef')
    expect(serializedView).not.toContain('ciphertext')

    // 校验磁盘文件：绝不含明文密钥，但可通过主进程内部解密恢复
    const diskText = fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8')
    expect(diskText).not.toContain(plainSecret)
    expect(diskText).toContain('9876')
    expect(settingsService.getDecryptedApiKey('prof-1')).toBe(plainSecret)

    // 校验广播给非设置窗口的 RuntimeConfigView：不含末四位与任何密钥信息
    expect(broadcasts).toHaveLength(1)
    const runtimeFromToolbar = await router.dispatch(
      'app:getRuntimeConfig',
      undefined,
      toolbarSender,
    )
    expect(runtimeFromToolbar.ok).toBe(true)
    if (runtimeFromToolbar.ok) {
      expect(runtimeFromToolbar.data.language).toBe('en-US')
      expect(runtimeFromToolbar.data.model).toEqual({
        hasProfiles: true,
        hasActiveProfile: true,
        activeProfileVision: true,
      })
      const runtimeJson = JSON.stringify(runtimeFromToolbar.data)
      expect(runtimeJson).not.toContain('9876')
      expect(runtimeJson).not.toContain(plainSecret)
      expect(runtimeJson).not.toContain('apiKey')
    }

    // 3. 空串清除密钥后末四位变为 null
    const cleared = await router.dispatch(
      'settings:update',
      {
        apiKeyWrites: [{ profileId: 'prof-1', apiKey: '' }],
      },
      settingsSender,
    )
    expect(cleared.ok).toBe(true)
    if (cleared.ok) {
      expect(cleared.data.profiles[0]?.apiKeyLastFour).toBeNull()
    }
    expect(settingsService.getDecryptedApiKey('prof-1')).toBeNull()

    // 4. 删除当前档案时清空 activeProfileId 并同步清理对应 SecretRecord
    await router.dispatch(
      'settings:update',
      { apiKeyWrites: [{ profileId: 'prof-1', apiKey: 'sk-again-4321' }] },
      settingsSender,
    )
    const deleted = await router.dispatch('settings:update', { profiles: [] }, settingsSender)
    expect(deleted.ok).toBe(true)
    if (deleted.ok) {
      expect(deleted.data.activeProfileId).toBeNull()
      expect(deleted.data.profiles).toHaveLength(0)
    }
    const afterDeleteDisk = JSON.parse(
      fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8'),
    ) as { secrets: Record<string, unknown> }
    expect(Object.keys(afterDeleteDisk.secrets)).toHaveLength(0)
  })

  it('损坏的 settings.json 会自动备份并回退为默认设置', () => {
    const userDataDir = createTempUserDataDir()
    fs.writeFileSync(path.join(userDataDir, 'settings.json'), '{not valid json', 'utf8')

    const service = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    const view = service.getSettingsView()
    expect(view.language).toBe('system')
    expect(view.search.engines).toHaveLength(5)

    const files = fs.readdirSync(userDataDir)
    expect(files.some((name) => name.startsWith('settings.corrupt-'))).toBe(true)
  })

  it('旧版 v1 settings.json 无损迁移补齐 selectionTriggerMode 与 shortcuts.triggerToolbar', () => {
    const userDataDir = createTempUserDataDir()
    const legacySettings = {
      configVersion: 1,
      language: 'zh-CN',
      translationTargetLanguage: 'zh-CN',
      theme: 'dark',
      launchAtLogin: false,
      onboardingCompleted: true,
      profiles: [],
      activeProfileId: null,
      context: {
        budgetTokens: 1200,
        enableWindowTitle: true,
        enableSurrounding: true,
        enableUrl: true,
        enableDocument: true,
        ocrLanguages: ['chi_sim', 'eng'],
      },
      knowledge: {
        draftRetentionDays: 7,
        obsidian: {
          enabled: false,
          vaultPath: null,
          folder: 'Glossae',
          fileNameTemplate: '{{term}}.md',
        },
        sqlite: { enabled: true },
      },
      shortcuts: {
        capture: 'CommandOrControl+Shift+G',
        closePanel: 'Esc',
      },
      search: {
        engines: [],
        activeEngineId: null,
      },
      excludedApps: [],
      secrets: {},
    }
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify(legacySettings, null, 2),
      'utf8',
    )

    const service = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    const view = service.getSettingsView()
    expect(view.theme).toBe('dark')
    expect(view.onboardingCompleted).toBe(true)
    expect(view.answerLanguage).toBe('auto')
    expect(view.selectionTriggerMode).toBe('both')
    expect(view.shortcuts.triggerToolbar).toBe('CommandOrControl+Shift+E')
    const files = fs.readdirSync(userDataDir)
    expect(files.some((name) => name.startsWith('settings.corrupt-'))).toBe(false)

    // 更新回答语言并验证同步至 RuntimeConfigView；拒绝空白字符串
    const updated = service.updateSettings({ answerLanguage: 'ja-JP' })
    expect(updated.answerLanguage).toBe('ja-JP')
    expect(service.getRuntimeConfigView().answerLanguage).toBe('ja-JP')
    expect(() => service.updateSettings({ answerLanguage: '   ' })).toThrow()
  })

  it('拒绝非法模型窗口差值与 Obsidian 路径穿越', () => {
    const userDataDir = createTempUserDataDir()
    const service = new SettingsService({
      userDataDir,
      secretPort: new FakeSecretPort(),
    })

    expect(() =>
      service.updateSettings({
        profiles: [
          {
            id: 'bad-1',
            name: 'Bad',
            protocol: 'openai',
            baseUrl: 'https://api.example.com/v1',
            model: 'm',
            contextWindow: 2048,
            maxOutputTokens: 2048,
            vision: false,
            temperature: 0.7,
            jsonMode: false,
          },
        ],
      }),
    ).toThrow()

    expect(() =>
      service.updateSettings({
        knowledge: {
          draftRetentionDays: 7,
          obsidian: {
            enabled: true,
            vaultPath: '/tmp/fake-vault',
            folder: '../escape',
            fileNameTemplate: '{{term}}.md',
          },
          sqlite: { enabled: true },
        },
      }),
    ).toThrow()
  })

  it('局部更新 archive 与 search.webSearch 保留既有开关与密钥；未来版本只读保护；单字段损坏挽救 profiles 与密钥', () => {
    // 1. 局部更新不覆盖既有开关与 webSearch 密钥
    const partialDir = createTempUserDataDir()
    const svc = new SettingsService({ userDataDir: partialDir, secretPort: new FakeSecretPort() })
    svc.updateSettings({
      archive: { enabled: true, saveCaptureImages: true },
      search: {
        engines: svc.getSettingsView().search.engines,
        activeEngineId: svc.getSettingsView().search.activeEngineId,
        webSearch: {
          mode: 'builtin',
          trigger: 'auto',
          provider: 'tavily',
          searxngBaseUrl: '',
          fallbackToBuiltin: true,
          maxResults: 5,
        },
      },
      webSearchApiKeyWrite: { apiKey: 'tvly-secret-1234' },
    })

    const afterArchivePatch = svc.updateSettings({ archive: { enabled: false } })
    expect(afterArchivePatch.archive.enabled).toBe(false)
    expect(afterArchivePatch.archive.saveCaptureImages).toBe(true)

    const afterWebSearchPatch = svc.updateSettings({
      search: {
        engines: afterArchivePatch.search.engines,
        activeEngineId: afterArchivePatch.search.activeEngineId,
        webSearch: { mode: 'off' },
      },
    })
    expect(afterWebSearchPatch.search.webSearch.mode).toBe('off')
    expect(afterWebSearchPatch.search.webSearch.provider).toBe('tavily')
    expect(afterWebSearchPatch.search.webSearch.apiKeyLastFour).toBe('1234')
    expect(svc.getDecryptedWebSearchApiKey()).toBe('tvly-secret-1234')

    // 2. 未来 configVersion 拒绝覆写原文件、生成备份且运行期只读锁拒写
    const futureDir = createTempUserDataDir()
    const futurePath = path.join(futureDir, 'settings.json')
    const futureRaw = JSON.stringify({ configVersion: 999, language: 'en-US' }, null, 2)
    fs.writeFileSync(futurePath, futureRaw, 'utf8')
    const futureSvc = new SettingsService({
      userDataDir: futureDir,
      secretPort: new FakeSecretPort(),
    })
    expect(futureSvc.getSettingsView().configVersion).toBe(1)
    expect(fs.readFileSync(futurePath, 'utf8')).toBe(futureRaw)
    expect(fs.readdirSync(futureDir).some((n) => n.startsWith('settings.future-v999-'))).toBe(true)
    expect(() => futureSvc.updateSettings({ language: 'zh-CN' })).toThrow()
    expect(fs.readFileSync(futurePath, 'utf8')).toBe(futureRaw)

    // 3. 单个顶层字段损坏时挽救有效 profiles 与 secrets
    const corruptDir = createTempUserDataDir()
    const initSvc = new SettingsService({
      userDataDir: corruptDir,
      secretPort: new FakeSecretPort(),
    })
    initSvc.updateSettings({
      profiles: [
        {
          id: 'prof-salvage',
          name: 'Saved Model',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          contextWindow: 128_000,
          maxOutputTokens: 4096,
          vision: true,
          temperature: 0.7,
          jsonMode: true,
        },
      ],
      activeProfileId: 'prof-salvage',
      apiKeyWrites: [{ profileId: 'prof-salvage', apiKey: 'sk-salvage-9999' }],
    })
    const rawSaved = JSON.parse(
      fs.readFileSync(path.join(corruptDir, 'settings.json'), 'utf8'),
    ) as Record<string, unknown>
    rawSaved.language = 'invalid-locale-999'
    fs.writeFileSync(path.join(corruptDir, 'settings.json'), JSON.stringify(rawSaved), 'utf8')

    const salvagedSvc = new SettingsService({
      userDataDir: corruptDir,
      secretPort: new FakeSecretPort(),
    })
    expect(salvagedSvc.getSettingsView().profiles.some((p) => p.id === 'prof-salvage')).toBe(true)
    expect(salvagedSvc.getDecryptedApiKey('prof-salvage')).toBe('sk-salvage-9999')
  })
})
