// @vitest-environment jsdom
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmDialog } from '@renderer/components/ConfirmDialog'
import { DropdownSelect } from '@renderer/components/DropdownSelect'
import { formatKeyboardEventToAccelerator } from '@renderer/surfaces/settings/presets'
import { setupRendererDom, type RendererTestHarness } from './_helpers'

let harness: RendererTestHarness

beforeEach(() => {
  harness = setupRendererDom()
})

afterEach(async () => {
  await harness.cleanup()
})

describe('渲染层通用组件与快捷键录制', () => {
  it('ConfirmDialog 阻止双击重复提交、异步完成后解锁，并拦截 Escape 透传', async () => {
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
        harness.root.render(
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

      const confirmBtn = Array.from(harness.container.querySelectorAll('button')).find(
        (b) => b.textContent === '确认',
      )!
      expect(confirmBtn).toBeTruthy()

      await act(async () => {
        confirmBtn.click()
        confirmBtn.click()
      })
      expect(onConfirm).toHaveBeenCalledTimes(1)

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
      })
      expect(parentEscape).not.toHaveBeenCalled()
      expect(onCancel).toHaveBeenCalledTimes(1)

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

  it('DropdownSelect 在 disabled 变更为 true 时自动收起菜单且 ArrowUp 正确选中末项', async () => {
    const onChange = vi.fn()
    const options = [
      { value: 'a', label: '选项 A' },
      { value: 'b', label: '选项 B' },
      { value: 'c', label: '选项 C' },
    ]

    await act(async () => {
      harness.root.render(
        React.createElement(DropdownSelect, {
          value: 'a',
          options,
          onChange,
          ariaLabel: '测试下拉',
        }),
      )
    })

    const trigger = harness.container.querySelector(
      'button[aria-haspopup="listbox"]',
    ) as HTMLButtonElement
    expect(trigger).toBeTruthy()

    await act(async () => {
      trigger.click()
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()

    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
      )
    })
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })
    expect(onChange).toHaveBeenCalledWith('c')

    await act(async () => {
      trigger.click()
    })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      harness.root.render(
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

  it('formatKeyboardEventToAccelerator 正确处理 macOS Option 死键与 Cmd+=/+', () => {
    const optE = new KeyboardEvent('keydown', { key: 'Dead', code: 'KeyE', altKey: true })
    expect(formatKeyboardEventToAccelerator(optE, { isMac: true })).toBe('Alt+E')

    const cmdEq = new KeyboardEvent('keydown', { key: '=', code: 'Equal', metaKey: true })
    expect(formatKeyboardEventToAccelerator(cmdEq, { isMac: true })).toBe('CommandOrControl+=')

    const cmdShiftPlus = new KeyboardEvent('keydown', {
      key: '+',
      code: 'Equal',
      metaKey: true,
      shiftKey: true,
    })
    expect(formatKeyboardEventToAccelerator(cmdShiftPlus, { isMac: true })).toBe(
      'CommandOrControl+Shift+Plus',
    )
  })
})
