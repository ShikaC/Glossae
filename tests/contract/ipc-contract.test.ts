import { describe, expect, it } from 'vitest'
import {
  INVOKE_CHANNELS,
  isInvokeAllowedForSurface,
  isSendAllowedForSurface,
  SEND_CHANNELS,
  SURFACE_ALLOWED_INVOKES,
  SURFACE_ALLOWED_SENDS,
  WINDOW_SURFACES,
} from '@contracts/channels'
import {
  contextSnapshotSchema,
  contextUpdatePayloadSchema,
  IPC_INVOKE_REQUEST_SCHEMAS,
  IPC_SEND_PAYLOAD_SCHEMAS,
} from '@contracts/ipc'
import {
  normalizeAcceleratorForCompare,
  settingsPatchSchema,
  shortcutSettingsSchema,
} from '@contracts/settings'
import { IpcRouter } from '@main/ipc/router'

describe('IPC 通道注册表与发送方白名单契约', () => {
  it('全部 60 个 invoke 通道与 21 个 send 通道均拥有唯一 schema', () => {
    expect(Object.keys(IPC_INVOKE_REQUEST_SCHEMAS).sort()).toEqual([...INVOKE_CHANNELS].sort())
    expect(Object.keys(IPC_SEND_PAYLOAD_SCHEMAS).sort()).toEqual([...SEND_CHANNELS].sort())
  })

  it('每个表面白名单只引用已声明通道', () => {
    for (const surface of WINDOW_SURFACES) {
      for (const ch of SURFACE_ALLOWED_INVOKES[surface]) {
        expect(INVOKE_CHANNELS).toContain(ch)
      }
      for (const ch of SURFACE_ALLOWED_SENDS[surface]) {
        expect(SEND_CHANNELS).toContain(ch)
      }
    }
  })

  it('AC-34: settings 独占 settings:get / settings:update，非设置窗口只能读 RuntimeConfigView', () => {
    expect(isInvokeAllowedForSurface('settings', 'settings:get')).toBe(true)
    expect(isInvokeAllowedForSurface('settings', 'settings:update')).toBe(true)
    expect(isInvokeAllowedForSurface('settings', 'clipboard:writeText')).toBe(true)
    expect(isInvokeAllowedForSurface('settings', 'app:getRuntimeConfig')).toBe(false)

    for (const surface of WINDOW_SURFACES) {
      if (surface === 'settings') continue
      expect(isInvokeAllowedForSurface(surface, 'settings:get')).toBe(false)
      expect(isInvokeAllowedForSurface(surface, 'settings:update')).toBe(false)
      expect(isInvokeAllowedForSurface(surface, 'app:getRuntimeConfig')).toBe(true)
      expect(isSendAllowedForSurface(surface, 'app:runtimeConfigChanged')).toBe(true)
    }
  })

  it('多显示器截图非承载层只能发送 capture:cancel 与 app:getRuntimeConfig', async () => {
    const router = new IpcRouter()
    router.register('capture:complete', () => null)
    router.register('capture:cancel', () => null)

    const nonOwnerResult = await router.dispatch(
      'capture:complete',
      {
        sessionId: 's1',
        mode: 'region',
        displayRects: [
          { displayId: 1, scaleFactor: 2, rect: { x: 0, y: 0, width: 100, height: 100 } },
        ],
      },
      { senderId: 2, surface: 'capture', isActiveCaptureOwner: false },
    )
    expect(nonOwnerResult.ok).toBe(false)
    if (!nonOwnerResult.ok) {
      expect(nonOwnerResult.error.code).toBe('E_CONTRACT_INVALID')
    }

    const cancelResult = await router.dispatch(
      'capture:cancel',
      { sessionId: 's1' },
      { senderId: 2, surface: 'capture', isActiveCaptureOwner: false },
    )
    expect(cancelResult.ok).toBe(true)

    // 省略 isActiveCaptureOwner 时按 fail-closed 拒绝，显式 true 放行
    router.register('capture:ocr', () => null)
    expect(
      (
        await router.dispatch(
          'capture:ocr',
          { sessionId: 's1' },
          { senderId: 9, surface: 'capture' },
        )
      ).ok,
    ).toBe(false)
    expect(
      (
        await router.dispatch(
          'capture:ocr',
          { sessionId: 's1' },
          { senderId: 9, surface: 'capture', isActiveCaptureOwner: true },
        )
      ).ok,
    ).toBe(true)
  })
})

describe('关键载荷 Zod 组合契约校验', () => {
  it('context:update 拒绝 L0 携带 enabled 字段', () => {
    expect(
      contextUpdatePayloadSchema.safeParse({
        selectionId: 'sel-1',
        layer: 'l0',
        text: 'hello',
      }).success,
    ).toBe(true)

    expect(
      contextUpdatePayloadSchema.safeParse({
        selectionId: 'sel-1',
        layer: 'l0',
        text: 'hello',
        enabled: false,
      }).success,
    ).toBe(false)
  })

  it('ContextSnapshot 校验 capture/document/selection 组合约束', () => {
    const validCapture = contextSnapshotSchema.safeParse({
      id: 'c1',
      selection: '',
      mode: 'capture',
      origin: 'capture',
      captureSessionId: 'cap-1',
      budgetTokens: 1200,
      layers: { l1: true, l2: false, l3: false, l4: false },
      capturedAt: '2026-12-01T00:00:00Z',
    })
    expect(validCapture.success).toBe(true)

    const invalidDocL4Off = contextSnapshotSchema.safeParse({
      id: 'c2',
      selection: 'Title',
      mode: 'document',
      origin: 'page',
      documentText: 'body',
      budgetTokens: 1200,
      layers: { l1: true, l2: false, l3: true, l4: false },
      capturedAt: '2026-12-01T00:00:00Z',
    })
    expect(invalidDocL4Off.success).toBe(false)
  })

  it('SettingsPatch 拒绝 configVersion，shell:openExternal 拒绝非 http/https', () => {
    expect(settingsPatchSchema.safeParse({ configVersion: 2 }).success).toBe(false)
    expect(
      IPC_INVOKE_REQUEST_SCHEMAS['shell:openExternal'].safeParse({
        url: 'https://github.com/ShikaC/Glossae',
      }).success,
    ).toBe(true)
    expect(
      IPC_INVOKE_REQUEST_SCHEMAS['shell:openExternal'].safeParse({
        url: 'file:///etc/passwd',
      }).success,
    ).toBe(false)
  })

  it('draft:purge 限制最多 500 条，shortcutSettingsSchema 拒绝冲突与非法快捷键并放行单键功能键', () => {
    const tooMany = Array.from({ length: 501 }, (_, i) => `d-${i}`)
    expect(IPC_INVOKE_REQUEST_SCHEMAS['draft:purge'].safeParse({ draftIds: tooMany }).success).toBe(
      false,
    )

    expect(
      shortcutSettingsSchema.safeParse({
        triggerToolbar: 'CommandOrControl+Shift+E',
        capture: 'CommandOrControl+Shift+S',
        closePanel: 'Esc',
      }).success,
    ).toBe(true)
    expect(
      shortcutSettingsSchema.safeParse({
        triggerToolbar: 'F12',
        capture: 'PrintScreen',
        closePanel: 'Esc',
      }).success,
    ).toBe(true)
    expect(
      shortcutSettingsSchema.safeParse({
        triggerToolbar: 'CommandOrControl+Shift+E',
        capture: 'CmdOrCtrl+Shift+E',
        closePanel: 'Esc',
      }).success,
    ).toBe(false)
    expect(
      shortcutSettingsSchema.safeParse({
        triggerToolbar: 'Shift++',
        capture: 'CommandOrControl+Shift+S',
        closePanel: 'Esc',
      }).success,
    ).toBe(false)
    expect(
      shortcutSettingsSchema.safeParse({
        triggerToolbar: 'Alt+Dead',
        capture: 'CommandOrControl+Shift+S',
        closePanel: 'Esc',
      }).success,
    ).toBe(false)
    expect(normalizeAcceleratorForCompare('CommandOrControl+Shift+G', 'darwin')).toBe(
      normalizeAcceleratorForCompare('Command+Shift+G', 'darwin'),
    )
    expect(normalizeAcceleratorForCompare('CommandOrControl+Shift+G', 'win32')).toBe(
      normalizeAcceleratorForCompare('Control+Shift+G', 'win32'),
    )
  })
})
