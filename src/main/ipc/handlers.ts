import path from 'node:path'
import { type InvokeChannel } from '@contracts/channels'
import { createAppError, GlossaeError } from '@contracts/errors'
import type { PermissionPort } from '@core/ports/index'
import { validateSearchTemplate } from '@core/search/index'
import type { SettingsSection } from '@contracts/types'
import type { StructuredLogger } from '../services/logger'
import type { SettingsService } from '../services/settings'
import { IpcRouter } from './router'

/**
 * M0 阶段全部 56 个 invoke 通道的业务路由装配（不直接依赖 Electron，便于纯 Node 集成测试）。
 */

export interface MainIpcDependencies {
  userDataDir: string
  settingsService: SettingsService
  permissionPort: PermissionPort
  openSettingsWindow: (section: SettingsSection) => void
  openPath: (targetPath: string) => Promise<string>
  openExternal: (url: string) => Promise<void>
  writeClipboardText: (text: string) => void
  pickDirectory: (purpose: 'obsidianVault') => Promise<string | null>
  logger?: StructuredLogger
}

export function createM0IpcRouter(deps: MainIpcDependencies): IpcRouter {
  const router = new IpcRouter()

  // === M0 已完整实现的通道 ===

  router.register('settings:get', () => deps.settingsService.getSettingsView())

  router.register('settings:update', (patch) => deps.settingsService.updateSettings(patch))

  router.register('settings:open', (payload) => {
    deps.openSettingsWindow(payload?.section ?? 'general')
    return null
  })

  router.register('app:getRuntimeConfig', () => deps.settingsService.getRuntimeConfigView())

  router.register('permission:status', () => deps.permissionPort.getStatus())

  router.register('permission:request', ({ kind }) => deps.permissionPort.request(kind))

  router.register('dialog:pickDirectory', async ({ purpose }) => {
    const selected = await deps.pickDirectory(purpose)
    return { path: selected }
  })

  router.register('system:openPath', async ({ kind }) => {
    const target =
      kind === 'logs'
        ? path.join(deps.userDataDir, 'logs')
        : kind === 'glossary'
          ? path.join(deps.userDataDir, 'glossary.jsonl')
          : deps.userDataDir
    await deps.openPath(target)
    return null
  })

  router.register('shell:openExternal', async ({ url }) => {
    await deps.openExternal(url)
    return null
  })

  router.register('clipboard:writeText', ({ text }) => {
    deps.writeClipboardText(text)
    return null
  })

  router.register('search:test', ({ template }) => {
    const check = validateSearchTemplate(template)
    if (!check.ok) {
      return { ok: false, error: check.error }
    }
    return { ok: true, resolvedUrl: check.resolvedUrl }
  })

  router.register('model:test', ({ profileId }) => {
    const view = deps.settingsService.getSettingsView()
    const profile = view.profiles.find((p) => p.id === profileId)
    if (!profile) {
      return {
        ok: false,
        latencyMs: 0,
        error: createAppError('E_MODEL_PROFILE_INVALID', '指定的模型档案不存在'),
      }
    }
    return {
      ok: false,
      latencyMs: 0,
      error: createAppError('E_PROVIDER_BAD_REQUEST', '模型连接测试将在 M1a 里程碑接入'),
    }
  })

  router.register('model:list', ({ profileId }) => {
    const view = deps.settingsService.getSettingsView()
    const profile = view.profiles.find((p) => p.id === profileId)
    if (!profile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '指定的模型档案不存在')
    }
    throw new GlossaeError('E_PROVIDER_BAD_REQUEST', '模型列表拉取将在 M1a 里程碑接入')
  })

  // === M1–M4 预留通道（保持全部 56 通道完整注册与契约校验） ===

  const deferredChannels: Array<{
    channel: InvokeChannel
    code: 'E_REQUEST_STATE' | 'E_CAPTURE_NOT_READY' | 'E_DRAFT_STATE' | 'E_SINK_STATE'
    milestone: string
  }> = [
    { channel: 'context:update', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'toolbar:run', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'toolbar:dismiss', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'ai:cancel', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'result:ready', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'result:close', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'result:retry', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'result:followUp', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'result:copy', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'result:revealSource', code: 'E_REQUEST_STATE', milestone: 'M1a' },
    { channel: 'search:open', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'search:show', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'search:update', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'search:navigate', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'search:openExternal', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'search:extract', code: 'E_REQUEST_STATE', milestone: 'M3' },
    { channel: 'search:explainPage', code: 'E_REQUEST_STATE', milestone: 'M3' },
    { channel: 'search:close', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'search:clearData', code: 'E_REQUEST_STATE', milestone: 'M1b' },
    { channel: 'capture:complete', code: 'E_CAPTURE_NOT_READY', milestone: 'M2' },
    { channel: 'capture:cancel', code: 'E_CAPTURE_NOT_READY', milestone: 'M2' },
    { channel: 'capture:ocr', code: 'E_CAPTURE_NOT_READY', milestone: 'M2' },
    { channel: 'capture:explain', code: 'E_CAPTURE_NOT_READY', milestone: 'M2' },
    { channel: 'capture:copyImage', code: 'E_CAPTURE_NOT_READY', milestone: 'M2' },
    { channel: 'capture:copyText', code: 'E_CAPTURE_NOT_READY', milestone: 'M2' },
    { channel: 'draft:list', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:get', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:update', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:reject', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:createFromEntry', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:createRevision', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:purge', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'draft:open', code: 'E_DRAFT_STATE', milestone: 'M4' },
    { channel: 'knowledge:approve', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:open', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:search', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:list', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:getEntry', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:reject', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:retrySink', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:stopRetry', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:getSinkStatus', code: 'E_SINK_STATE', milestone: 'M4' },
    { channel: 'knowledge:rebuild', code: 'E_SINK_STATE', milestone: 'M4' },
  ]

  for (const item of deferredChannels) {
    router.register(item.channel, () => {
      throw new GlossaeError(item.code, `通道 ${item.channel} 将在 ${item.milestone} 里程碑启用`)
    })
  }

  return router
}
