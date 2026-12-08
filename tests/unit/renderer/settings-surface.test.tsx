// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettingsView } from '@contracts/types'
import { SettingsSurface } from '@renderer/surfaces/settings/SettingsSurface'
import {
  createMockGlossaeBridge,
  makeRuntimeConfig,
  makeSettingsView,
  setupRendererDom,
  type RendererTestHarness,
} from './_helpers'

let harness: RendererTestHarness

beforeEach(() => {
  harness = setupRendererDom()
})

afterEach(async () => {
  await harness.cleanup()
})

function makeThreeProfiles(): AppSettingsView['profiles'] {
  return [
    {
      id: 'p-a',
      name: 'Model A',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'model-a',
      vision: false,
      jsonMode: true,
      contextWindow: 16000,
      maxOutputTokens: 1024,
      temperature: 0.2,
      apiKeyLastFour: '1111',
    },
    {
      id: 'p-b',
      name: 'Model B',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'model-b',
      vision: false,
      jsonMode: true,
      contextWindow: 16000,
      maxOutputTokens: 1024,
      temperature: 0.2,
      apiKeyLastFour: '2222',
    },
    {
      id: 'p-c',
      name: 'Model C',
      protocol: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'model-c',
      vision: false,
      jsonMode: true,
      contextWindow: 16000,
      maxOutputTokens: 1024,
      temperature: 0.2,
      apiKeyLastFour: '3333',
    },
  ]
}

describe('SettingsSurface 状态同步与持久化回归', () => {
  it('父组件重渲染不重跑初始化、串行队列避免嵌套开关覆盖、失败时同步回滚本地与父组件状态', async () => {
    let serverSettings = makeSettingsView({ selectionTriggerMode: 'auto' })
    let settingsGetCalls = 0
    const receivedPatches: Array<Record<string, unknown>> = []
    let failNextUpdate = false
    let releaseFirstUpdate: (() => void) | null = null

    createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'settings:get') {
        settingsGetCalls += 1
        return serverSettings
      }
      if (channel === 'permission:status') return { accessibility: 'granted', screen: 'granted' }
      if (channel === 'model:getUsage') return { byProfile: {} }
      if (channel === 'conversations:list') return []
      if (channel === 'system:listInstalledApps') return []
      if (channel === 'settings:update') {
        const patch = payload as Record<string, unknown>
        receivedPatches.push(patch)
        if (releaseFirstUpdate === null && receivedPatches.length === 1 && !failNextUpdate) {
          await new Promise<void>((resolve) => {
            releaseFirstUpdate = resolve
          })
        }
        if (failNextUpdate) {
          failNextUpdate = false
          throw { code: 'E_STORE_CORRUPT', message: '写入失败', retryable: false }
        }
        serverSettings = {
          ...serverSettings,
          ...patch,
          ...(patch.context
            ? {
                context: {
                  ...serverSettings.context,
                  ...(patch.context as Record<string, unknown>),
                },
              }
            : {}),
        }
        return serverSettings
      }
      return undefined
    })

    const onSettingsChanged1 = vi.fn()
    const onSettingsChanged2 = vi.fn()

    await act(async () => {
      harness.root.render(
        <SettingsSurface
          requestedSection="context"
          externalTheme={serverSettings.theme}
          onSettingsChanged={onSettingsChanged1}
        />,
      )
    })
    expect(settingsGetCalls).toBe(1)

    await act(async () => {
      harness.root.render(
        <SettingsSurface
          requestedSection="context"
          externalTheme={serverSettings.theme}
          onSettingsChanged={onSettingsChanged2}
        />,
      )
    })
    expect(settingsGetCalls).toBe(1)

    const checkboxes = Array.from(
      harness.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    )
    expect(checkboxes.length).toBeGreaterThanOrEqual(2)
    const cbWindowTitle = checkboxes[0]!
    const cbSurrounding = checkboxes[1]!

    await act(async () => {
      cbWindowTitle.click()
      cbSurrounding.click()
    })
    await act(async () => {
      releaseFirstUpdate?.()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(receivedPatches).toHaveLength(2)
    const secondContextPatch = receivedPatches[1]!.context as {
      enableWindowTitle: boolean
      enableSurrounding: boolean
    }
    expect(secondContextPatch.enableWindowTitle).toBe(false)
    expect(secondContextPatch.enableSurrounding).toBe(false)

    onSettingsChanged2.mockClear()
    failNextUpdate = true
    await act(async () => {
      cbWindowTitle.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(cbWindowTitle.checked).toBe(false)
    expect(onSettingsChanged2).toHaveBeenCalledTimes(1)
    expect(onSettingsChanged2).toHaveBeenLastCalledWith(
      expect.objectContaining({
        theme: 'light',
        context: expect.objectContaining({ enableWindowTitle: false }),
      }),
    )
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('慢返回 settings:get 不回滚新设置，且模型列表按 failover 顺序展示并支持拖拽重排', async () => {
    const initial = makeSettingsView({
      streamOutput: true,
      profiles: makeThreeProfiles(),
      activeProfileId: 'p-c',
    })
    let serverState = { ...initial }
    let resolveSlowGet!: (val: AppSettingsView) => void
    let getCalls = 0
    const receivedPatches: Array<Record<string, unknown>> = []

    const { emit } = createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'settings:get') {
        getCalls += 1
        if (getCalls === 1) return serverState
        return new Promise<AppSettingsView>((res) => {
          resolveSlowGet = res
        })
      }
      if (channel === 'permission:status') return { accessibility: 'granted', screen: 'granted' }
      if (channel === 'model:getUsage') return { byProfile: {} }
      if (channel === 'conversations:list') return []
      if (channel === 'system:listInstalledApps') return []
      if (channel === 'settings:update') {
        const patch = payload as Record<string, unknown>
        receivedPatches.push(patch)
        serverState = { ...serverState, ...(patch as Partial<AppSettingsView>) }
        return serverState
      }
      return null
    })

    await act(async () => {
      harness.root.render(<SettingsSurface requestedSection="model" />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const draggables = Array.from(harness.container.querySelectorAll('[draggable="true"]'))
    expect(draggables).toHaveLength(3)
    expect(draggables[0]!.textContent).toContain('Model C')
    expect(draggables[1]!.textContent).toContain('Model A')
    expect(draggables[2]!.textContent).toContain('Model B')

    // 真实触发拖拽：将 Model B 拖到第一位 Model C 上
    const dragStartEvent = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(dragStartEvent, 'dataTransfer', {
      value: { effectAllowed: '', setData: vi.fn() },
    })
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { getData: () => 'p-b' },
    })
    await act(async () => {
      draggables[2]!.dispatchEvent(dragStartEvent)
      draggables[0]!.dispatchEvent(dropEvent)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(receivedPatches).toHaveLength(1)
    expect(receivedPatches[0]!.activeProfileId).toBe('p-b')
    expect((receivedPatches[0]!.profiles as Array<{ id: string }>).map((p) => p.id)).toEqual([
      'p-b',
      'p-c',
      'p-a',
    ])

    // 跨窗口广播触发慢返回 settings:get，同时用户关闭流式输出
    act(() => {
      emit('app:runtimeConfigChanged', makeRuntimeConfig())
    })
    const streamLabel = Array.from(harness.container.querySelectorAll('label')).find((l) =>
      l.textContent?.includes('流式输出'),
    )
    const streamToggle = streamLabel?.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement | null
    expect(streamToggle).not.toBeNull()
    await act(async () => {
      streamToggle!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(receivedPatches[receivedPatches.length - 1]).toEqual(
      expect.objectContaining({ streamOutput: false }),
    )

    // 慢返回旧快照抵达，被 syncEpochRef 拦截
    await act(async () => {
      resolveSlowGet(initial)
      await Promise.resolve()
    })
    expect(streamToggle!.checked).toBe(false)
  })

  it('通用设置支持切换预设回答语言及自定义回答语言代码保存', async () => {
    let serverSettings = makeSettingsView({ answerLanguage: 'auto' })
    const receivedPatches: Array<Record<string, unknown>> = []

    createMockGlossaeBridge(async (channel, payload) => {
      if (channel === 'settings:get') return serverSettings
      if (channel === 'permission:status') return { accessibility: 'granted', screen: 'granted' }
      if (channel === 'model:getUsage') return { byProfile: {} }
      if (channel === 'conversations:list') return []
      if (channel === 'system:listInstalledApps') return []
      if (channel === 'settings:update') {
        const patch = payload as Record<string, unknown>
        receivedPatches.push(patch)
        serverSettings = { ...serverSettings, ...patch }
        return serverSettings
      }
      return undefined
    })

    await act(async () => {
      harness.root.render(<SettingsSurface requestedSection="general" />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const answerLangTrigger = harness.container.querySelector(
      'button[aria-label="回答语言"]',
    ) as HTMLButtonElement | null
    expect(answerLangTrigger).not.toBeNull()
    expect(harness.container.textContent).not.toContain('自动同步对应语言的提示词约束')
    expect(harness.container.textContent).not.toMatch(/\bM[0-5]\b|（M[0-5]）|\bL[1-4]\b/)

    // 1. 切换为预设 English (en-US)
    await act(async () => {
      answerLangTrigger!.click()
      await Promise.resolve()
    })
    const enOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('en-US'),
    ) as HTMLElement | undefined
    expect(enOption).toBeDefined()
    await act(async () => {
      enOption!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(receivedPatches[0]).toEqual({ answerLanguage: 'en-US' })

    // 2. 切换为自定义语言代码并保存 pt-BR
    await act(async () => {
      answerLangTrigger!.click()
      await Promise.resolve()
    })
    const customOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('其他语言代码'),
    ) as HTMLElement | undefined
    expect(customOption).toBeDefined()
    await act(async () => {
      customOption!.click()
      await Promise.resolve()
    })

    const customInput = harness.container.querySelector(
      'input[placeholder="e.g. pt-BR"]',
    ) as HTMLInputElement | null
    expect(customInput).not.toBeNull()
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      valueSetter?.call(customInput, 'pt-BR')
      customInput!.dispatchEvent(new Event('input', { bubbles: true }))
      customInput!.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    const saveBtn = customInput!.parentElement?.querySelector('button') as HTMLButtonElement | null
    expect(saveBtn).not.toBeNull()
    await act(async () => {
      saveBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(receivedPatches[receivedPatches.length - 1]).toEqual({ answerLanguage: 'pt-BR' })
  })

  it('Windows（权限均为 notRequired 且非 macOS）隐藏冗余的系统权限卡片与引导授权徽标', async () => {
    const serverSettings = makeSettingsView({ onboardingCompleted: false })
    createMockGlossaeBridge(async (channel) => {
      if (channel === 'settings:get') return serverSettings
      if (channel === 'permission:status') {
        return { accessibility: 'notRequired', screen: 'notRequired' }
      }
      if (channel === 'model:getUsage') return { byProfile: {} }
      if (channel === 'conversations:list') return []
      if (channel === 'system:listInstalledApps') return []
      return undefined
    })
    window.glossae.getMeta = () => ({ platform: 'win32', appVersion: '0.1.0' })

    await act(async () => {
      harness.root.render(
        <SettingsSurface requestedSection="general" externalTheme={serverSettings.theme} />,
      )
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(harness.container.querySelector('[aria-label="System Permissions"]')).toBeNull()
    const onboarding = harness.container.querySelector('[aria-label="Onboarding"]')
    expect(onboarding).not.toBeNull()
    expect(onboarding!.textContent).not.toContain('无需授权')
    expect(onboarding!.textContent).not.toContain('检查系统权限')
  })
})
