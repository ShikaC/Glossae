import { describe, expect, it, vi } from 'vitest'
import { parseModelAnswerJson } from '@core/answer/parser'
import { normalizeSite, parseSiteTags } from '@core/glossary/index'
import { migrateSettingsObject } from '../../src/main/services/settings'

vi.mock('electron', () => ({
  app: { getFileIcon: vi.fn() },
  shell: { readShortcutLink: vi.fn() },
}))

import {
  classifyMacSystemUtility,
  isSelfApp,
  isUncPath,
  stripAppExtension,
} from '../../src/main/platform/installed-apps'

describe('本机应用分类、站点解析与静默启动迁移回归测试', () => {
  it('正确区分 macOS 日常系统应用与低频系统工具，并过滤自身应用与 UNC 网络路径', () => {
    expect(stripAppExtension('Safari.app')).toBe('Safari')
    expect(isSelfApp('Glossae')).toBe(true)
    expect(isSelfApp('App', 'com.glossae.app')).toBe(true)
    expect(isSelfApp('WeChat', 'com.tencent.xinWeChat')).toBe(false)

    // 日常应用与用户安装应用不被归类为系统工具
    expect(
      classifyMacSystemUtility('/Applications/WeChat.app', 'WeChat', 'com.tencent.xinWeChat'),
    ).toBe(false)
    expect(
      classifyMacSystemUtility('/System/Applications/Safari.app', 'Safari', 'com.apple.Safari'),
    ).toBe(false)
    expect(
      classifyMacSystemUtility(
        '/System/Applications/Utilities/Terminal.app',
        'Terminal',
        'com.apple.Terminal',
      ),
    ).toBe(false)

    // 低频系统工具与 Helper/Uninstaller 自动归类为系统工具
    expect(
      classifyMacSystemUtility(
        '/System/Applications/Utilities/AirPort Utility.app',
        'AirPort Utility',
        'com.apple.airport.airportutility',
      ),
    ).toBe(true)
    expect(
      classifyMacSystemUtility('/System/Applications/Apps.app', 'Apps', 'com.apple.apps'),
    ).toBe(true)
    expect(classifyMacSystemUtility('/Applications/Foo Uninstaller.app', 'Foo Uninstaller')).toBe(
      true,
    )

    // UNC 网络路径识别
    expect(isUncPath('\\\\attacker.example\\share\\icon.ico')).toBe(true)
    expect(isUncPath('//server/share/app.exe')).toBe(true)
    expect(isUncPath('C:\\Program Files\\App\\app.exe')).toBe(false)
  })

  it('站点标签规范化支持别名、无协议 www. 域名与大小写去重，并过滤模型输出的字符串 null', () => {
    expect(parseSiteTags('LINUX DO, www.linux.do, 知乎, Medium.com')).toEqual([
      'linux.do',
      'zhihu.com',
      'medium.com',
    ])
    expect(normalizeSite('https://www.github.com/org/repo, GitHub')).toBe('github.com')

    const parsed = parseModelAnswerJson(
      JSON.stringify({
        title: 'Demo',
        kind: 'term',
        coreMeaning: '测试释义',
        keyPoints: [],
        evidenceSpan: 'Demo',
        confidence: 'high',
        alternatives: [],
        domain: 'null',
        site: 'N/A',
      }),
      'explain',
      'Demo',
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.answer.domain).toBeNull()
      expect(parsed.answer.site).toBeUndefined()
    }
  })

  it('migrateSettingsObject 为缺失或非布尔的 silentLaunch 兜底为 false', () => {
    const migratedMissing = migrateSettingsObject({ configVersion: 1 }) as {
      silentLaunch: unknown
    }
    expect(migratedMissing.silentLaunch).toBe(false)

    const migratedDirty = migrateSettingsObject({
      configVersion: 1,
      silentLaunch: 'yes',
    }) as { silentLaunch: unknown }
    expect(migratedDirty.silentLaunch).toBe(false)

    const migratedTrue = migrateSettingsObject({
      configVersion: 1,
      silentLaunch: true,
    }) as { silentLaunch: unknown }
    expect(migratedTrue.silentLaunch).toBe(true)
  })
})
