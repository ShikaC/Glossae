import path from 'node:path'
import { createAppError, GlossaeError } from '@contracts/errors'
import type {
  InstalledAppInfo,
  KnowledgeOpenState,
  SettingsSection,
  WorkspaceView,
} from '@contracts/types'
import type { PermissionPort, ProviderPort, WebSearchPort } from '@core/ports/index'
import { validateSearchTemplate } from '@core/search/index'
import type { CaptureService } from '../services/capture'
import type { ConversationArchiveService } from '../services/conversations'
import type { KnowledgeService } from '../services/knowledge'
import type { StructuredLogger } from '../services/logger'
import type { RequestPipelineService } from '../services/requests'
import type { SearchService } from '../services/search'
import type { SelectionContextService } from '../services/selection'
import type { SettingsService } from '../services/settings'
import type { ModelUsageService } from '../services/usage'
import { createEmptyModelUsageStats } from '@core/routing/index'
import { IpcRouter } from './router'

/**
 * M0–M3 阶段全部 invoke 通道的业务路由装配（不直接依赖 Electron，便于纯 Node 集成测试）。
 */

export interface MainIpcDependencies {
  userDataDir: string
  settingsService: SettingsService
  permissionPort: PermissionPort
  providerPort?: ProviderPort
  webSearchPort?: WebSearchPort
  selectionService?: SelectionContextService
  requestPipeline?: RequestPipelineService
  searchService?: SearchService
  captureService?: CaptureService
  conversationArchive?: ConversationArchiveService
  knowledgeService?: KnowledgeService
  usageService?: ModelUsageService
  onAccessibilityGranted?: () => void
  setResultPinned?: (pinned: boolean) => boolean
  openSettingsWindow: (section: SettingsSection) => void
  openWorkspaceWindow?: (target?: {
    view?: WorkspaceView
    conversationId?: string
    section?: SettingsSection
  }) => void
  openReviewWindow?: (draftId: string) => void
  closeReviewWindow?: () => void
  openKnowledgeWindow?: (state?: KnowledgeOpenState) => void
  onReviewDraftFetched?: (draftId: string) => void
  onRevisionDraftUpdated?: (draftId: string) => void
  openPath: (targetPath: string) => Promise<string>
  listInstalledApps?: (options?: { forceRefresh?: boolean }) => Promise<InstalledAppInfo[]>
  openExternal: (url: string) => Promise<void>
  writeClipboardText: (text: string) => void
  pickDirectory: (purpose: 'obsidianVault') => Promise<string | null>
  logger?: StructuredLogger
}

export function createAppIpcRouter(deps: MainIpcDependencies): IpcRouter {
  const router = new IpcRouter()

  // === M0 设置、配置、权限与系统工具通道 ===

  router.register('settings:get', () => deps.settingsService.getSettingsView())

  router.register('settings:update', (patch) => {
    const updated = deps.settingsService.updateSettings(patch)
    if (patch.profiles && deps.usageService) {
      deps.usageService.pruneUnknownProfiles(new Set(updated.profiles.map((p) => p.id)))
    }
    if (patch.knowledge !== undefined && deps.knowledgeService) {
      deps.knowledgeService.syncSqliteSetting(updated.knowledge.sqlite.enabled)
      return deps.settingsService.getSettingsView()
    }
    return updated
  })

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

  router.register('system:listInstalledApps', async (payload) => {
    if (!deps.listInstalledApps) return []
    return deps.listInstalledApps(payload)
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

  router.register('search:testWebSearch', async (payload) => {
    const startedAt = Date.now()
    if (!deps.webSearchPort) {
      return {
        ok: false,
        latencyMs: 0,
        resultCount: 0,
        error: createAppError('E_PROVIDER_TIMEOUT', '联网搜索适配器尚未初始化'),
      }
    }
    const settings = deps.settingsService.getSettingsView()
    const ws = settings.search.webSearch
    const query = payload?.query?.trim() || 'Electron desktop framework'
    try {
      const results = await deps.webSearchPort.search(query, {
        provider: ws.provider,
        maxResults: Math.min(3, ws.maxResults),
        searxngBaseUrl: ws.searxngBaseUrl,
        apiKey: deps.settingsService.getDecryptedWebSearchApiKey(),
      })
      return {
        ok: results.length > 0,
        latencyMs: Date.now() - startedAt,
        resultCount: results.length,
        ...(results.length === 0
          ? {
              error: createAppError(
                'E_PROVIDER_TIMEOUT',
                '搜索服务未返回有效结果，请检查配置或网络',
              ),
            }
          : {}),
      }
    } catch (err) {
      const appErr =
        err instanceof GlossaeError
          ? err.appError
          : createAppError(
              'E_PROVIDER_TIMEOUT',
              err instanceof Error ? err.message : '联网测试失败',
            )
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resultCount: 0,
        error: appErr,
      }
    }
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

  router.register('model:list', async (payload) => {
    if (!deps.providerPort) {
      throw new GlossaeError('E_PROVIDER_BAD_REQUEST', '模型适配器尚未初始化')
    }
    if ('baseUrl' in payload) {
      let parsedUrl: URL
      try {
        parsedUrl = new URL(payload.baseUrl.trim())
      } catch {
        throw new GlossaeError(
          'E_MODEL_PROFILE_INVALID',
          '服务地址格式无效，请填写完整的 http/https URL',
        )
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new GlossaeError('E_MODEL_PROFILE_INVALID', '服务地址仅支持 http 或 https 协议')
      }
      const hostLower = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      if (
        hostLower === 'metadata.google.internal' ||
        hostLower.startsWith('169.254.') ||
        /^fe[89ab][0-9a-f]:/i.test(hostLower)
      ) {
        throw new GlossaeError('E_MODEL_PROFILE_INVALID', '禁止指向云元数据或链路本地地址')
      }

      let apiKey = payload.apiKey?.trim() ?? ''
      if (!apiKey && payload.profileId) {
        const saved = deps.settingsService.getProfileById(payload.profileId)
        if (saved && saved.protocol === payload.protocol) {
          try {
            const savedOrigin = new URL(saved.baseUrl).origin
            if (savedOrigin === parsedUrl.origin) {
              apiKey = deps.settingsService.getDecryptedApiKey(saved.id)?.trim() ?? ''
            }
          } catch (err) {
            // 密钥解密失败直接透传 E_PROVIDER_AUTH 提示重新输入；仅忽略历史地址格式非法
            if (err instanceof GlossaeError) throw err
          }
        }
      }
      if (!apiKey) {
        throw new GlossaeError('E_PROVIDER_AUTH', '请先填写 API 密钥后再获取可用模型')
      }

      const tempProfile = {
        id: payload.profileId ?? '__draft__',
        name: 'Draft Discovery',
        protocol: payload.protocol,
        baseUrl: payload.baseUrl.trim(),
        model: '__discovery__',
        contextWindow: 16384,
        maxOutputTokens: 2048,
        vision: false,
        jsonMode: false,
        temperature: 0.2,
        apiKeyRef: '',
        apiKeyLastFour: null,
      }
      return deps.providerPort.listModels(tempProfile, apiKey)
    }

    const profile = deps.settingsService.getProfileById(payload.profileId)
    if (!profile) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '指定的模型档案不存在')
    }
    return deps.providerPort.listModels(profile)
  })

  router.register('model:getUsage', () => {
    return {
      byProfile: deps.usageService ? deps.usageService.getAll() : {},
    }
  })

  router.register('model:resetUsage', (payload) => {
    const profileId = payload?.profileId
    if (!profileId) {
      const stats = deps.usageService
        ? deps.usageService.resetAll()
        : createEmptyModelUsageStats('__global__')
      return { stats }
    }
    const stats = deps.usageService
      ? deps.usageService.resetProfile(profileId)
      : createEmptyModelUsageStats(profileId)
    return { stats }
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

  router.register('result:retry', (payload) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.retryRequest(payload)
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

  router.register('result:copyImage', ({ requestId }) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    deps.requestPipeline.copyCaptureImage(requestId)
    return null
  })

  router.register('result:saveImage', async ({ requestId }) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    return deps.requestPipeline.saveCaptureImage(requestId)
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

  // === M1b 搜索窗口与隔离会话通道 ===

  router.register('search:open', async (payload) => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    return deps.searchService.openSearch(payload)
  })

  router.register('search:show', async () => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    await deps.searchService.showSearch()
    return null
  })

  router.register('search:update', async (payload) => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    await deps.searchService.updateSearch(payload)
    return null
  })

  router.register('search:navigate', ({ action }) => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    deps.searchService.navigateSearch(action)
    return null
  })

  router.register('search:openExternal', async () => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    await deps.searchService.openExternal()
    return null
  })

  router.register('search:close', () => {
    deps.searchService?.closeSearch()
    return null
  })

  router.register('search:clearData', async () => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    await deps.searchService.clearSearchData()
    return null
  })

  router.register('search:setPinned', ({ pinned }) => {
    const nextPinned = deps.searchService ? deps.searchService.setPinned(pinned) : pinned
    return { pinned: nextPinned }
  })

  router.register('search:extract', async (payload) => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    await deps.searchService.extractCurrentPage(payload?.action)
    return null
  })

  router.register('search:explainPage', () => {
    if (!deps.searchService) {
      throw new GlossaeError('E_REQUEST_STATE', '搜索服务尚未初始化')
    }
    deps.searchService.explainCurrentPage()
    return null
  })

  // === M2 截图与本地 OCR 通道 ===

  router.register('capture:complete', async (selection, ctx) => {
    if (!deps.captureService) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '截图服务尚未初始化')
    }
    await deps.captureService.completeCapture(selection, ctx.senderId)
    return null
  })

  router.register('capture:cancel', ({ sessionId }) => {
    deps.captureService?.cancelCapture(sessionId)
    return null
  })

  router.register('capture:ocr', async ({ sessionId }, ctx) => {
    if (!deps.captureService) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '截图服务尚未初始化')
    }
    await deps.captureService.runOcr(sessionId, ctx.senderId)
    return null
  })

  router.register('capture:explain', async (payload, ctx) => {
    if (!deps.captureService) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '截图服务尚未初始化')
    }
    await deps.captureService.explainCapture(payload, ctx.senderId)
    return null
  })

  router.register('capture:copyImage', ({ sessionId }) => {
    if (!deps.captureService) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '截图服务尚未初始化')
    }
    deps.captureService.copyImage(sessionId)
    return null
  })

  router.register('capture:copyText', ({ sessionId, text }) => {
    if (!deps.captureService) {
      throw new GlossaeError('E_CAPTURE_NOT_READY', '截图服务尚未初始化')
    }
    deps.captureService.copyText(sessionId, text)
    return null
  })

  // === 本地会话留档与主窗口工作台通道 ===

  router.register('conversations:list', (payload) => {
    return deps.conversationArchive?.listSummaries(payload) ?? []
  })

  router.register('conversations:get', ({ conversationId }) => {
    return { conversation: deps.conversationArchive?.getById(conversationId) ?? null }
  })

  router.register('conversations:create', (payload) => {
    if (!deps.conversationArchive) {
      throw new GlossaeError('E_REQUEST_STATE', '会话留档服务尚未初始化')
    }
    return { conversation: deps.conversationArchive.createChat(payload?.title) }
  })

  router.register('conversations:archive', ({ conversationId }) => {
    deps.requestPipeline?.cancelWorkspaceChat(conversationId)
    deps.conversationArchive?.archiveConversation(conversationId)
    return null
  })

  router.register('conversations:restore', ({ conversationId }) => {
    deps.conversationArchive?.restoreConversation(conversationId)
    return null
  })

  router.register('conversations:delete', ({ conversationId }) => {
    deps.requestPipeline?.cancelWorkspaceChat(conversationId)
    deps.conversationArchive?.deleteConversation(conversationId)
    return null
  })

  router.register('conversations:clear', (payload) => {
    const scope = payload?.scope ?? 'active'
    if (scope === 'archived') {
      const archivedIds = (deps.conversationArchive?.listSummaries({ archived: true }) ?? []).map(
        (item) => item.id,
      )
      for (const convId of archivedIds) {
        deps.requestPipeline?.cancelWorkspaceChat(convId)
      }
    } else {
      deps.requestPipeline?.cancelWorkspaceChat()
    }
    deps.conversationArchive?.clearAll(scope)
    return null
  })

  router.register('conversations:sendMessage', (payload) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    return deps.requestPipeline.runWorkspaceChatTurn(payload)
  })

  router.register('conversations:cancelMessage', ({ requestId }) => {
    deps.requestPipeline?.cancelWorkspaceChatTurn(requestId)
    return null
  })

  router.register('workspace:open', (payload) => {
    if (deps.openWorkspaceWindow) {
      deps.openWorkspaceWindow(payload)
    } else {
      deps.openSettingsWindow(payload?.section ?? 'general')
    }
    return null
  })

  // === M4 知识库、待审核草稿与多目标持久化通道 ===

  const requireKnowledge = (): KnowledgeService => {
    if (!deps.knowledgeService) {
      throw new GlossaeError('E_SINK_STATE', '知识库服务尚未初始化')
    }
    return deps.knowledgeService
  }

  router.register('draft:list', (payload) => {
    return requireKnowledge().listDrafts(payload?.status)
  })

  router.register('draft:get', ({ draftId }, ctx) => {
    const draft = requireKnowledge().getDraft(draftId)
    if (ctx.surface === 'review') {
      deps.onReviewDraftFetched?.(draftId)
    }
    return draft
  })

  router.register('draft:update', ({ draftId, patch }) => {
    return requireKnowledge().updateDraft(draftId, patch)
  })

  router.register('draft:reject', ({ draftId }) => {
    return requireKnowledge().rejectDraft(draftId)
  })

  router.register('draft:createFromEntry', ({ entryId }) => {
    const { draftId } = requireKnowledge().createDraftFromEntry(entryId)
    return { draftId }
  })

  router.register('draft:createRevision', ({ requestId }) => {
    if (!deps.requestPipeline) {
      throw new GlossaeError('E_REQUEST_STATE', '请求管线尚未初始化')
    }
    const { draftId } = deps.requestPipeline.createRevisionDraft(requestId)
    deps.onRevisionDraftUpdated?.(draftId)
    return { draftId }
  })

  router.register('draft:createManual', (payload) => {
    return requireKnowledge().createManualDraft(payload)
  })

  router.register('draft:purge', ({ draftIds }) => {
    return requireKnowledge().purgeDrafts(draftIds)
  })

  router.register('draft:open', ({ draftId }) => {
    const kb = requireKnowledge()
    if (!kb.hasDraft(draftId)) {
      throw new GlossaeError('E_DRAFT_NOT_FOUND', `未找到指定草稿：${draftId}`)
    }
    deps.openReviewWindow?.(draftId)
    return null
  })

  router.register('review:close', () => {
    deps.closeReviewWindow?.()
    return null
  })

  router.register('knowledge:approve', ({ draftIds }) => {
    return requireKnowledge().approveDrafts(draftIds)
  })

  router.register('knowledge:open', (state) => {
    if (deps.openKnowledgeWindow) {
      deps.openKnowledgeWindow(state)
    } else if (deps.openWorkspaceWindow) {
      deps.openWorkspaceWindow({ view: state?.view === 'drafts' ? 'review' : 'knowledge' })
    }
    return null
  })

  router.register('knowledge:search', ({ query, domain }) => {
    return requireKnowledge().searchEntries(query, domain)
  })

  router.register('knowledge:list', (params) => {
    return requireKnowledge().listEntries(params)
  })

  router.register('knowledge:getEntry', ({ entryId }) => {
    return requireKnowledge().getEntry(entryId)
  })

  router.register('knowledge:reject', ({ draftIds }) => {
    return requireKnowledge().rejectDraftsBatch(draftIds)
  })

  router.register('knowledge:retrySink', ({ entryId }) => {
    return requireKnowledge().retrySink(entryId)
  })

  router.register('knowledge:stopRetry', ({ entryId }) => {
    return requireKnowledge().stopRetry(entryId)
  })

  router.register('knowledge:getSinkStatus', ({ draftId }) => {
    return requireKnowledge().getSinkStatus(draftId)
  })

  router.register('knowledge:rebuild', () => {
    return requireKnowledge().rebuildIndex()
  })

  return router
}

/** 兼容 M0 测试别名导出 */
export const createM0IpcRouter = createAppIpcRouter
