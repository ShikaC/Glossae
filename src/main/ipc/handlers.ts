import path from 'node:path'
import { type InvokeChannel } from '@contracts/channels'
import { createAppError, GlossaeError } from '@contracts/errors'
import type { SettingsSection } from '@contracts/types'
import type { PermissionPort, ProviderPort } from '@core/ports/index'
import { validateSearchTemplate } from '@core/search/index'
import type { StructuredLogger } from '../services/logger'
import type { RequestPipelineService } from '../services/requests'
import type { SelectionContextService } from '../services/selection'
import type { SettingsService } from '../services/settings'
import { IpcRouter } from './router'

/**
 * M0 + M1a 阶段全部 56 个 invoke 通道的业务路由装配（不直接依赖 Electron，便于纯 Node 集成测试）。
 */

export interface MainIpcDependencies {
  userDataDir: string
  settingsService: SettingsService
  permissionPort: PermissionPort
  providerPort?: ProviderPort
  selectionService?: SelectionContextService
  requestPipeline?: RequestPipelineService
  onAccessibilityGranted?: () => void
  setResultPinned?: (pinned: boolean) => boolean
  openSettingsWindow: (section: SettingsSection) => void
  openPath: (targetPath: string) => Promise<string>
  openExternal: (url: string) => Promise<void>
  writeClipboardText: (text: string) => void
  pickDirectory: (purpose: 'obsidianVault') => Promise<string | null>
  logger?: StructuredLogger
}

export function createAppIpcRouter(deps: MainIpcDependencies): IpcRouter {
  const router = new IpcRouter()

  // === M0 设置、配置、权限与系统工具通道 ===

  router.register('settings:get', () => deps.settingsService.getSettingsView())

  router.register('settings:update', (patch) => deps.settingsService.updateSettings(patch))

  router.register('settings:open', (payload) => {
    deps.openSettingsWindow(payload?.section ?? 'general')
    return null
  })

  router.register('app:getRuntimeConfig', () => deps.settingsService.getRuntimeConfigView())

  router.register('permission:status', () => {
    const status = deps.permissionPort.getStatus()
    if (status.accessibility === 'granted' || status.accessibility === 'notRequired') {
      deps.onAccessibilityGranted?.()
    }
    return status
  })

  router.register('permission:request', async ({ kind }) => {
    const status = await deps.permissionPort.request(kind)
    if (status.accessibility === 'granted' || status.accessibility === 'notRequired') {
      deps.onAccessibilityGranted?.()
    }
    return status
  })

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

  // === M1a 模型连接、选区语境与统一请求管线通道 ===

  router.register('model:test', async ({ profileId }) => {
    const profile = deps.settingsService.getProfileById(profileId)
    if (!profile) {
      return {
        ok: false,
        latencyMs: 0,
        error: createAppError('E_MODEL_PROFILE_INVALID', '指定的模型档案不存在'),
      }
    }
    if (!deps.providerPort) {
      return {
        ok: false,
        latencyMs: 0,
        error: createAppError('E_PROVIDER_BAD_REQUEST', '模型适配器尚未初始化'),
      }
    }
    return deps.providerPort.test(profile)
  })

  router.register('model:list', async ({ profileId }) => {
    const profile = deps.settingsService.getProfileById(profileId)
    if (!profile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '指定的模型档案不存在')
    }
    if (!deps.providerPort) {
      throw new GlossaeError('E_PROVIDER_BAD_REQUEST', '模型适配器尚未初始化')
    }
    return deps.providerPort.listModels(profile)
  })

  router.register('context:update', (payload) => {
    if (!deps.selectionService) {
      throw new GlossaeError('E_REQUEST_STATE', '选区服务尚未初始化')
    }
    deps.selectionService.updateContextLayer(payload)
    return null
  })

  router.register('toolbar:run', (payload) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.runToolbarAction(payload)
    return null
  })

  router.register('toolbar:dismiss', ({ selectionId }) => {
    deps.selectionService?.dismiss(selectionId)
    return null
  })

  router.register('result:ready', ({ requestId }) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.handleResultReady(requestId)
    return null
  })

  router.register('result:close', ({ requestId }) => {
    deps.requestPipeline?.closeResult(requestId)
    return null
  })

  router.register('result:retry', ({ requestId }) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.retryRequest(requestId)
    return null
  })

  router.register('result:followUp', (input) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.followUp(input)
    return null
  })

  router.register('result:copy', ({ requestId }) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.copyResult(requestId)
    return null
  })

  router.register('result:revealSource', async (payload) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    return deps.requestPipeline.revealSource(payload)
  })

  router.register('result:setPinned', ({ pinned }) => {
    const nextPinned = deps.setResultPinned ? deps.setResultPinned(pinned) : pinned
    return { pinned: nextPinned }
  })

  router.register('ai:cancel', ({ requestId }) => {
    deps.requestPipeline?.cancelRequest(requestId)
    return null
  })

  // === M1b–M4 预留通道（保持全部 56 通道完整注册与契约校验） ===

  const deferredChannels: Array<{
    channel: InvokeChannel
    code: 'E_REQUEST_STATE' | 'E_CAPTURE_NOT_READY' | 'E_DRAFT_STATE' | 'E_SINK_STATE'
    milestone: string
  }> = [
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

/** 兼容 M0 测试别名导出 */
export const createM0IpcRouter = createAppIpcRouter
