import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getFileIcon: vi.fn() },
  shell: { readShortcutLink: vi.fn() },
}))

import {
  classifyMacSystemUtility,
  isSelfApp,
  isUncPath,
  readMacBundleIdsBatch,
  stripAppExtension,
} from '../../src/main/platform/installed-apps'

describe('本机应用分类与 UNC 网络路径拦截', () => {
  it('正确区分 macOS 日常系统应用与低频系统工具，并过滤自身应用与 UNC/远程协议路径', () => {
    expect(stripAppExtension('Safari.app')).toBe('Safari')
    expect(isSelfApp('Glossae')).toBe(true)
    expect(isSelfApp('App', 'com.glossae.app')).toBe(true)
    expect(isSelfApp('WeChat', 'com.tencent.xinWeChat')).toBe(false)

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

    for (const remote of [
      '\\\\attacker.example\\share\\icon.ico',
      '//server/share/app.exe',
      '\\\\attacker.example/share/app.exe',
      '/\\attacker.example\\share\\app.exe',
      '\\??\\UNC\\attacker.example\\share\\app.exe',
      'file://attacker.example/share/app.exe',
      'http://attacker.example/icon.ico',
      'https://attacker.example/icon.ico',
      'ftp://attacker.example/app.exe',
      'webdav://attacker.example/app.exe',
    ]) {
      expect(isUncPath(remote), `expected ${remote} to be blocked`).toBe(true)
    }
    expect(isUncPath('C:\\Program Files\\Glossae\\Glossae.exe')).toBe(false)
  })

  it('readMacBundleIdsBatch 正常二分隔离单条坏路径，遭遇超时/系统故障或超出预算立即熔断防止子进程风暴', async () => {
    // 正常路径：含 1 条坏路径的分块通过有界二分隔离，有效应用元数据正常解析
    let normalCalls = 0
    const paths = ['/Applications/A.app', '/Applications/Bad.app', '/Applications/B.app']
    const recovered = await readMacBundleIdsBatch(paths, {
      execMdls: async (chunk) => {
        normalCalls += 1
        if (chunk.includes('/Applications/Bad.app')) {
          const err = new Error('mdls exit 1') as NodeJS.ErrnoException
          err.code = '1'
          throw err
        }
        return chunk
          .map((p) => `com.test.${stripAppExtension(p.split('/').pop()!)}\0${p}`)
          .join('\0')
      },
    })
    expect(normalCalls).toBeGreaterThan(1)
    expect(recovered.get('/Applications/A.app')?.bundleId).toBe('com.test.A')
    expect(recovered.get('/Applications/B.app')?.bundleId).toBe('com.test.B')
    expect(recovered.has('/Applications/Bad.app')).toBe(false)

    // 故障路径 1：mdls 超时（killed: true）立即触发批级熔断，仅调用 1 次不展开二分风暴
    let timeoutCalls = 0
    const manyPaths = Array.from({ length: 120 }, (_, i) => `/Applications/App${i}.app`)
    const timeoutRes = await readMacBundleIdsBatch(manyPaths, {
      execMdls: async () => {
        timeoutCalls += 1
        const err = new Error('Command timed out') as Error & { killed?: boolean; signal?: string }
        err.killed = true
        err.signal = 'SIGTERM'
        throw err
      },
    })
    expect(timeoutCalls).toBe(1)
    expect(timeoutRes.size).toBe(0)

    // 故障路径 2：非系统级错误持续失败时受 maxBisectFailures 上限封顶
    let bisectCalls = 0
    await readMacBundleIdsBatch(manyPaths, {
      maxBisectFailures: 3,
      execMdls: async () => {
        bisectCalls += 1
        throw new Error('non-zero exit')
      },
    })
    expect(bisectCalls).toBe(4)
  })
})
