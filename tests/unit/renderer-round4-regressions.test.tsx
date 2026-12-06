// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSettingsView } from '@contracts/types'
import { ConfirmDialog } from '@renderer/components/ConfirmDialog'
import { DropdownSelect } from '@renderer/components/DropdownSelect'
import { SettingsSurface } from '@renderer/surfaces/settings/SettingsSurface'

// React 19 act 环境声明
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeSettingsView(overrides?: Partial<AppSettingsView>): AppSettingsView {
  return {
    configVersion: 1,
    selectionTriggerMode: 'auto',
    language: 'zh-CN',
    theme: 'light',
    onboardingCompleted: true,
    launchAtLogin: false,
    silentLaunch: false,
    streamOutput: true,
    deepThinking: false,
    translationTargetLanguage: '简体中文',
    excludedApps: [],
    shortcuts: {
      triggerToolbar: 'CommandOrControl+Shift+G',
      capture: 'CommandOrControl+Shift+S',
      closePanel: 'Escape',
    },
    context: {
      budgetTokens: 1200,
      enableWindowTitle: true,
      enableSurrounding: true,
      enableUrl: true,
      enableDocument: true,
      ocrLanguages: ['zh', 'en'],
    },
    profiles: [],
    activeProfileId: null,
    search: {
      engines: [
        {
          id: 'bing',
          name: 'Bing',
          template: 'https://www.bing.com/search?q={query}',
          builtin: true,
          enabled: true,
          order: 10,
        },
      ],
      activeEngineId: 'bing',
      webSearch: {
        mode: 'off',
        trigger: 'manual',
        provider: 'duckduckgo',
        maxResults: 5,
        searxngBaseUrl: 'http://127.0.0.1:8080',
        fallbackToBuiltin: true,
        apiKeyLastFour: null,
      },
    },
    knowledge: {
      draftRetentionDays: 30,
      autoApproveHighConfidence: false,
      sqlite: { enabled: true },
      obsidian: {
        enabled: false,
        vaultPath: null,
        folder: 'Glossae',
        fileNameTemplate: '{{term}}',
      },
    },
    archive: {
      enabled: true,
      saveCaptureImages: false,
    },
    knowledgeStatus: {
      jsonlPath: '/tmp/glossary.jsonl',
      jsonlOk: true,
      draftStoreOk: true,
      sinkRetryOk: true,
      sqliteEnabled: true,
      sqlitePath: '/tmp/glossary.db',
      indexVersion: 1,
      entryCount: 0,
      draftCount: 0,
      incompleteSinkCount: 0,
      lastRebuiltAt: null,
    },
    ...overrides,
  }
}

let container: HTMLDivElement | null = null
let root: Root | null = null

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
})

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
    root = null
  }
  if (container) {
    container.remove()
    container = null
  }
  vi.restoreAllMocks()
})

describe('第 4 轮 React 19 渲染层 UI 真实状态机回归测试', () => {
  it('UI-01: ConfirmDialog 阻止双击重复提交、异步完成后解锁，并拦截 Escape 透传', async () => {
    let resolveConfirm!: () => void
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve
        }),
    )
    const onCancel = vi.fn()
    const parentEscape = vi.fn()
    window.addEventListener('keydown', parentEscape)

    try {
      await act(async () => {
        root!.render(
          React.createElement(ConfirmDialog, {
            open: true,
            title: '确认删除',
            description: '此操作不可恢复',
            confirmLabel: '确认',
            cancelLabel: '取消',
            onConfirm,
            onCancel,
          }),
        )
      })

      const buttons = Array.from(container!.querySelectorAll('button'))
      const confirmBtn = buttons.find((b) => b.textContent === '确认')!
      expect(confirmBtn).toBeTruthy()

      // 连续双击同一事件循环内仅触发一次 onConfirm
      await act(async () => {
        confirmBtn.click()
        confirmBtn.click()
      })
      expect(onConfirm).toHaveBeenCalledTimes(1)

      // 异步任务完成前按 Esc 不透传给外部 window 监听器
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
      })
      expect(parentEscape).not.toHaveBeenCalled()
      expect(onCancel).toHaveBeenCalledTimes(1)

      // Promise resolve 后解除锁，允许再次触发
      await act(async () => {
        resolveConfirm()
        await Promise.resolve()
      })
      await act(async () => {
        confirmBtn.click()
      })
      expect(onConfirm).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener('keydown', parentEscape)
    }
  })

  it('UI-02: DropdownSelect 在 disabled 变更为 true 时自动收起菜单且 ArrowUp 正确选中末项', async () => {
    const onChange = vi.fn()
    const options = [
      { value: 'a', label: '选项 A' },
      { value: 'b', label: '选项 B' },
      { value: 'c', label: '选项 C' },
    ]

    await act(async () => {
      root!.render(
        React.createElement(DropdownSelect, {
          value: 'a',
          options,
          onChange,
          ariaLabel: '测试下拉',
        }),
      )
    })

    const trigger = container!.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement
    expect(trigger).toBeTruthy()

    await act(async () => {
      trigger.click()
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const listbox = document.body.querySelector('[role="listbox"]')
    expect(listbox).not.toBeNull()

    // ArrowUp 从顶部循环到末项（选项 C），按 Enter 确认选中触发 onChange('c')
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
      )
    })
    const opts = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(opts).toHaveLength(3)
    expect(opts[2]!.getAttribute('aria-selected')).toBe('false')
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })
    expect(onChange).toHaveBeenCalledWith('c')

    // 重新打开后再切换为 disabled=true，应立即收起菜单（无死循环、无残留 Portal）
    await act(async () => {
      trigger.click()
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      root!.render(
        React.createElement(DropdownSelect, {
          value: 'a',
          options,
          onChange,
          disabled: true,
          ariaLabel: '测试下拉',
        }),
      )
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })

  it('UI-03: SettingsSurface 父组件重渲染不重跑主初始化 useEffect，持久化失败同步回滚本地与父组件主题，且连续切换嵌套开关不互相覆盖', async () => {
    let serverSettings = makeSettingsView()
    let settingsGetCalls = 0
    const receivedPatches: Array<Record<string, unknown>> = []
    let failNextUpdate = false
    let releaseFirstUpdate: (() => void) | null = null

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'settings:get') {
        settingsGetCalls += 1
        return serverSettings
      }
      if (channel === 'permission:status') {
        return { accessibility: 'granted', screen: 'granted' }
      }
      if (channel === 'model:getUsage') {
        return { byProfile: {} }
      }
      if (channel === 'conversations:list') {
        return []
      }
      if (channel === 'system:listInstalledApps') {
        return []
      }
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

    ;(window as unknown as { glossae: unknown }).glossae = {
      invoke,
      on: vi.fn(() => () => undefined),
      getMeta: () => ({ platform: 'darwin', appVersion: '0.1.0' }),
    }

    const onSettingsChanged1 = vi.fn()
    const onSettingsChanged2 = vi.fn()

    await act(async () => {
      root!.render(
        <SettingsSurface
          embedded
          requestedSection="context"
          externalTheme={serverSettings.theme}
          onSettingsChanged={onSettingsChanged1}
        />,
      )
    })
    expect(settingsGetCalls).toBe(1)

    // 1. 即使父组件传入新函数引用导致重渲染，主初始化 useEffect 也不得重跑 settings:get
    await act(async () => {
      root!.render(
        <SettingsSurface
          embedded
          requestedSection="context"
          externalTheme={serverSettings.theme}
          onSettingsChanged={onSettingsChanged2}
        />,
      )
    })
    expect(settingsGetCalls).toBe(1)

    // 2. 连续快速点击两个 context 嵌套开关（第 1 笔在途期间点第 2 笔），builder 模式基于 latest 现算，互不覆盖
    const checkboxes = Array.from(
      container!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    )
    expect(checkboxes.length).toBeGreaterThanOrEqual(2)
    const cbWindowTitle = checkboxes[0]!
    const cbSurrounding = checkboxes[1]!
    expect(cbWindowTitle.checked).toBe(true)
    expect(cbSurrounding.checked).toBe(true)

    await act(async () => {
      cbWindowTitle.click()
      cbSurrounding.click()
    })
    // 放行第 1 笔更新，让串行队列消费第 2 笔
    await act(async () => {
      releaseFirstUpdate?.()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(receivedPatches.length).toBe(2)
    const secondContextPatch = receivedPatches[1]!.context as {
      enableWindowTitle: boolean
      enableSurrounding: boolean
    }
    expect(secondContextPatch.enableWindowTitle).toBe(false)
    expect(secondContextPatch.enableSurrounding).toBe(false)

    // 3. 持久化失败时，先清空历史调用计数，真实断言本地乐观态与父组件回滚通知被主动再次触发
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
})
