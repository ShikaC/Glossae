import { z } from 'zod'
import { MODEL_ACTION_IDS } from '../core/actions/index'
import { DRAFT_BATCH_LIMIT, DRAFT_STATUSES } from '../core/review/index'
import type {
  AiDeltaPayload,
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  AppError,
  AppSettingsView,
  ArchivedConversationRecord,
  ArchivedConversationSummary,
  ArchivedConversationTurn,
  CaptureCompletion,
  CaptureSelection,
  CaptureSession,
  ContextSnapshot,
  ContextUpdatePayload,
  DraftEntryView,
  DraftPatch,
  DraftSkipReason,
  DraftStatus,
  FollowUpInput,
  GlossaryEntry,
  InstalledAppInfo,
  KnowledgeOpenState,
  KnowledgeStatus,
  MergeMode,
  ModelActionId,
  ModelUsageStats,
  PermissionStatus,
  ProviderTestResult,
  ResultOpenPayload,
  ReviewFieldError,
  RuntimeConfigView,
  SearchState,
  SelectionSnapshot,
  SettingsPatch,
  SettingsSection,
  SinkReport,
  WorkspaceView,
} from './types'
import type { InvokeChannel, SendChannel } from './channels'
import { appErrorSchema } from './errors'
import {
  appSettingsViewSchema,
  knowledgeStatusSchema,
  permissionStatusSchema,
  runtimeConfigViewSchema,
  settingsPatchSchema,
  settingsSectionSchema,
} from './settings'

/**
 * 全部 IPC 通道（invoke + send）的唯一 Zod schema 与类型映射。
 * 严格对应 PROJECT-SPEC.md 8.5 与 9.1–9.6。
 */

const nonEmptyString = z.string().trim().min(1)
const modelActionIdSchema = z.enum(MODEL_ACTION_IDS)
const draftStatusSchema = z.enum(DRAFT_STATUSES)
const answerKindSchema = z.enum(['term', 'phrase', 'sentence', 'passage', 'document'])
const confidenceSchema = z.enum(['high', 'medium', 'low'])
const degradationReasonSchema = z.enum([
  'visionFallback',
  'contextTimeout',
  'pageFetchFailed',
  'webSearchFailed',
])

const httpOrHttpsUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      try {
        const parsed = new URL(value)
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      } catch {
        return false
      }
    },
    { message: '只允许 http 或 https 协议 URL' },
  )

export const webSourceRefSchema = z.object({
  title: z.string(),
  url: httpOrHttpsUrlSchema,
  snippet: z.string(),
  siteName: z.string().optional(),
})
const sinkTargetSchema = z.enum(['jsonl', 'obsidian', 'sqlite'])
const sinkTargetStatusSchema = z.enum(['pending', 'ok', 'failed', 'blocked'])
const sinkTargetErrorCodeSchema = z.enum(['E_SINK_WRITE_FAILED', 'E_SINK_BLOCKED'])

export const rectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
})

export const selectionSnapshotSchema: z.ZodType<SelectionSnapshot> = z.object({
  id: nonEmptyString,
  text: z.string(),
  sourceApp: z.string(),
  sourceAppId: z.string().optional(),
  sourceExecutable: z.string().optional(),
  windowTitle: z.string().optional(),
  surface: z.enum(['external', 'search']),
  bounds: rectSchema.optional(),
  capturedAt: nonEmptyString,
})

export const displayGeometrySchema = z.object({
  displayId: z.number().int(),
  bounds: rectSchema,
  workArea: rectSchema,
  dipBounds: rectSchema.optional(),
  scaleFactor: z.number().positive(),
  isPrimary: z.boolean(),
})

export const captureDisplayRectSchema = z.object({
  displayId: z.number().int(),
  rect: rectSchema,
  scaleFactor: z.number().positive(),
})

export const captureSessionSchema: z.ZodType<CaptureSession> = z.object({
  sessionId: nonEmptyString,
  displays: z.array(displayGeometrySchema).min(1).max(16),
  mode: z.enum(['region', 'fullscreen']),
  sourceApp: z.string().nullable(),
  sourceAppId: z.string().nullable(),
  sourceTitle: z.string().nullable(),
  imageRevision: z.number().int().nonnegative(),
  ocrRevision: z.number().int().nonnegative(),
  createdAt: nonEmptyString,
})

export const captureSelectionSchema: z.ZodType<CaptureSelection> = z.object({
  sessionId: nonEmptyString,
  displayRects: z.array(captureDisplayRectSchema).min(1).max(16),
  mode: z.enum(['region', 'fullscreen']),
})

export const captureCompletionSchema: z.ZodType<CaptureCompletion> = z.object({
  selection: captureSelectionSchema,
  imageRevision: z.number().int().nonnegative(),
  ocrRevision: z.number().int().nonnegative(),
})

export const contextSnapshotSchema: z.ZodType<ContextSnapshot> = z
  .object({
    id: nonEmptyString,
    selection: z.string(),
    mode: z.enum(['selection', 'document', 'capture']),
    origin: z.enum(['selection', 'clipboard', 'link', 'capture', 'page']),
    sourceApp: z.string().optional(),
    sourceAppId: z.string().optional(),
    windowTitle: z.string().optional(),
    surrounding: z.string().optional(),
    pageUrl: z.string().optional(),
    documentText: z.string().optional(),
    captureSessionId: nonEmptyString.optional(),
    budgetTokens: z.number().int().positive(),
    layers: z.object({
      l1: z.boolean(),
      l2: z.boolean(),
      l3: z.boolean(),
      l4: z.boolean(),
    }),
    capturedAt: nonEmptyString,
  })
  .superRefine((snap, ctx) => {
    // 严格校验 PROJECT-SPEC.md 9.1 组合规则
    const isCaptureMode = snap.mode === 'capture'
    const isCaptureOrigin = snap.origin === 'capture'
    if (isCaptureMode !== isCaptureOrigin) {
      ctx.addIssue({
        code: 'custom',
        path: ['mode'],
        message: 'mode = capture 与 origin = capture 必须同时成立',
      })
    }
    if (isCaptureMode && !snap.captureSessionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['captureSessionId'],
        message: 'capture 模式必须携带 captureSessionId',
      })
    }
    if (!isCaptureMode && snap.captureSessionId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['captureSessionId'],
        message: 'captureSessionId 只允许出现在 capture 模式',
      })
    }
    if ((snap.origin === 'link' || snap.origin === 'page') && snap.mode !== 'document') {
      ctx.addIssue({
        code: 'custom',
        path: ['mode'],
        message: 'link 与 page 来源必须使用 document 模式',
      })
    }
    if (snap.mode === 'document' && !snap.layers.l4) {
      ctx.addIssue({
        code: 'custom',
        path: ['layers', 'l4'],
        message: 'document 模式下 layers.l4 必须为 true',
      })
    }
    if (snap.mode === 'selection' && snap.documentText !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['documentText'],
        message: 'selection 模式不携带 documentText',
      })
    }
  })

/**
 * context:update 载荷：L0 严格禁止携带 enabled 字段（8.5 规则）。
 */
export const contextUpdatePayloadSchema: z.ZodType<ContextUpdatePayload> = z.discriminatedUnion(
  'layer',
  [
    z
      .object({
        selectionId: nonEmptyString,
        layer: z.literal('l0'),
        text: z.string(),
      })
      .strict(),
    z
      .object({
        selectionId: nonEmptyString,
        layer: z.literal('l1'),
        enabled: z.boolean().optional(),
        sourceApp: z.string().optional(),
        windowTitle: z.string().optional(),
      })
      .strict(),
    z
      .object({
        selectionId: nonEmptyString,
        layer: z.literal('l2'),
        enabled: z.boolean().optional(),
        surrounding: z.string().optional(),
      })
      .strict(),
    z
      .object({
        selectionId: nonEmptyString,
        layer: z.literal('l3'),
        enabled: z.boolean().optional(),
        pageUrl: z
          .string()
          .refine(
            (val) => {
              const trimmed = val.trim()
              if (!trimmed) return true
              try {
                const parsed = new URL(trimmed)
                return parsed.protocol === 'http:' || parsed.protocol === 'https:'
              } catch {
                return false
              }
            },
            { message: 'L3 pageUrl 仅允许空值或 http/https 链接' },
          )
          .optional(),
      })
      .strict(),
    z
      .object({
        selectionId: nonEmptyString,
        layer: z.literal('l4'),
        enabled: z.boolean().optional(),
        documentText: z.string().optional(),
      })
      .strict(),
  ],
)

export const resultContextViewSchema = z.object({
  mode: z.enum(['selection', 'document', 'capture']),
  origin: z.enum(['selection', 'clipboard', 'link', 'capture', 'page']),
  sourceApp: z.string().optional(),
  windowTitle: z.string().optional(),
  pageUrl: z.string().optional(),
  captureSessionId: nonEmptyString.optional(),
  hasDocumentText: z.boolean(),
  hasOcrText: z.boolean(),
  selectionPreview: z.string().max(200),
  preparation: z.enum(['ready', 'fetching', 'degraded']),
  preparationReason: z.enum(['pageFetch', 'linkFetch', 'contextL2']).optional(),
  estimatedInputTokens: z.number().int().nonnegative().optional(),
  segmentCount: z.number().int().positive().optional(),
  ocrText: z.string().optional(),
  promptInstruction: z.string().optional(),
  capturePreviewDataUrl: z.string().optional(),
  documentText: z.string().optional(),
})

export const resultOpenPayloadSchema: z.ZodType<ResultOpenPayload> = z.object({
  requestId: nonEmptyString,
  baseRequestId: nonEmptyString.optional(),
  requestKind: z.enum(['first', 'followUp']),
  actionId: modelActionIdSchema,
  selectionId: nonEmptyString.nullable(),
  view: resultContextViewSchema,
})

export const answerPayloadSchema = z.object({
  title: z.string(),
  kind: answerKindSchema,
  coreMeaning: z.string(),
  keyPoints: z.array(z.string()),
  evidenceSpan: z.string(),
  confidence: confidenceSchema,
  alternatives: z.array(z.string()),
  domain: z.string().nullable(),
  site: z.string().nullable().optional(),
  degraded: z.boolean().optional(),
  degradedReasons: z.array(degradationReasonSchema).optional(),
  evidenceUnverified: z.boolean().optional(),
  interrupted: z.boolean().optional(),
  ocrText: z.string().optional(),
  webSources: z.array(webSourceRefSchema).optional(),
})

export const aiStartedPayloadSchema: z.ZodType<AiStartedPayload> = z.object({
  requestId: nonEmptyString,
  actionId: modelActionIdSchema,
  estimatedInputTokens: z.number().int().nonnegative(),
  segmentCount: z.number().int().positive().optional(),
  degradedReasons: z.array(degradationReasonSchema),
  documentText: z.string().optional(),
  documentTitle: z.string().optional(),
})

export const aiDeltaPayloadSchema: z.ZodType<AiDeltaPayload> = z.discriminatedUnion('type', [
  z.object({
    requestId: nonEmptyString,
    type: z.literal('text'),
    text: z.string(),
  }),
  z.object({
    requestId: nonEmptyString,
    type: z.literal('reasoning'),
    text: z.string(),
  }),
  z.object({
    requestId: nonEmptyString,
    type: z.literal('progress'),
    completed: z.number().int().nonnegative(),
    total: z.number().int().positive(),
  }),
])

export const aiDonePayloadSchema: z.ZodType<AiDonePayload> = z.object({
  requestId: nonEmptyString,
  answer: answerPayloadSchema,
  durationMs: z.number().int().nonnegative().optional(),
  reasoningDurationMs: z.number().int().nonnegative().optional(),
})

export const aiErrorPayloadSchema: z.ZodType<AiErrorPayload> = z.object({
  requestId: nonEmptyString,
  error: appErrorSchema,
})

export const draftReviewSchema = z.object({
  term: z.string(),
  domain: z.string().nullable(),
  site: z.string().nullable().optional(),
  coreMeaning: z.string(),
  keyPoints: z.array(z.string()),
  evidenceQuote: z.string(),
})

export const draftPatchSchema: z.ZodType<DraftPatch> = z
  .object({
    term: z.string().max(200).optional(),
    domain: z.string().max(200).nullable().optional(),
    site: z.string().max(200).nullable().optional(),
    coreMeaning: z.string().max(4000).optional(),
    keyPoints: z.array(z.string().max(500)).max(12).optional(),
    evidenceQuote: z.string().max(2000).optional(),
    mergeMode: z.enum(['merge', 'create']).optional(),
  })
  .strict()

export const draftEntryViewSchema: z.ZodType<DraftEntryView> = z.object({
  id: nonEmptyString,
  status: draftStatusSchema,
  draftKind: z.enum(['auto', 'revision']),
  baseRequestId: nonEmptyString.nullable(),
  sourceRequestId: nonEmptyString.nullable(),
  action: modelActionIdSchema,
  answer: answerPayloadSchema.omit({ ocrText: true }),
  review: draftReviewSchema,
  sinkTargets: z.array(sinkTargetSchema),
  sourceApp: z.string().nullable(),
  sourceTitle: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  capturedAt: nonEmptyString,
  createdAt: nonEmptyString,
  updatedAt: nonEmptyString,
  model: z.string(),
  duplicateOf: nonEmptyString.nullable(),
  editingEntryId: nonEmptyString.nullable().optional(),
  autoApproved: z.boolean().optional(),
  mergeMode: z.enum(['merge', 'create']),
  reviewedAt: nonEmptyString.nullable(),
})

export const sinkReportSchema: z.ZodType<SinkReport> = z.object({
  entryId: nonEmptyString,
  draftId: nonEmptyString,
  results: z.array(
    z.object({
      sink: sinkTargetSchema,
      status: sinkTargetStatusSchema,
      code: sinkTargetErrorCodeSchema.optional(),
      attempts: z.number().int().nonnegative(),
      updatedAt: nonEmptyString,
      retryQueued: z.boolean(),
    }),
  ),
  updatedAt: nonEmptyString,
  autoApproved: z.boolean().optional(),
})

export const searchStateSchema: z.ZodType<SearchState> = z.object({
  query: z.string(),
  engineId: nonEmptyString.nullable(),
  url: z.string(),
  title: z.string(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  loading: z.boolean(),
  failed: z.boolean(),
  reason: z.enum(['load', 'crash']).optional(),
  lastUrl: z.string().nullable(),
})

export const knowledgeOpenStateSchema: z.ZodType<KnowledgeOpenState> = z
  .object({
    query: z.string().max(500).optional(),
    domain: z.string().max(200).optional(),
    view: z.enum(['entries', 'drafts']).optional(),
  })
  .strict()

const voidPayloadSchema = z.undefined()
const draftIdsSchema = z.array(nonEmptyString).max(DRAFT_BATCH_LIMIT)

/**
 * 全部 56 个 renderer -> main invoke 通道的请求载荷校验 schema。
 */
export const IPC_INVOKE_REQUEST_SCHEMAS: Readonly<Record<InvokeChannel, z.ZodTypeAny>> = {
  'context:update': contextUpdatePayloadSchema,
  'toolbar:run': z
    .object({
      actionId: modelActionIdSchema,
      selectionId: nonEmptyString,
      enableWebSearch: z.boolean().optional(),
    })
    .strict(),
  'toolbar:dismiss': z.object({ selectionId: nonEmptyString }).strict(),
  'capture:complete': captureSelectionSchema,
  'capture:cancel': z.object({ sessionId: nonEmptyString }).strict(),
  'capture:ocr': z.object({ sessionId: nonEmptyString }).strict(),
  'capture:explain': z
    .object({
      sessionId: nonEmptyString,
      ocrText: z.string().optional(),
      instruction: z.string().optional(),
      enableWebSearch: z.boolean().optional(),
    })
    .strict(),
  'capture:copyImage': z.object({ sessionId: nonEmptyString }).strict(),
  'capture:copyText': z.object({ sessionId: nonEmptyString, text: z.string() }).strict(),
  'search:open': z
    .object({
      query: z.string(),
      engineId: nonEmptyString.optional(),
      selectionId: nonEmptyString.optional(),
    })
    .strict(),
  'search:show': voidPayloadSchema,
  'search:update': z
    .object({
      query: z.string().optional(),
      engineId: nonEmptyString.optional(),
    })
    .strict(),
  'search:navigate': z.object({ action: z.enum(['back', 'forward', 'reload', 'stop']) }).strict(),
  'search:openExternal': voidPayloadSchema,
  'search:extract': z
    .object({ action: z.enum(['extract', 'closePreview']).optional() })
    .strict()
    .optional(),
  'search:explainPage': voidPayloadSchema,
  'search:close': voidPayloadSchema,
  'search:setPinned': z.object({ pinned: z.boolean() }).strict(),
  'search:test': z.object({ template: z.string() }).strict(),
  'search:testWebSearch': z.object({ query: z.string().optional() }).strict().optional(),
  'search:clearData': voidPayloadSchema,
  'clipboard:writeText': z.object({ text: z.string() }).strict(),
  'ai:cancel': z.object({ requestId: nonEmptyString }).strict(),
  'result:ready': z.object({ requestId: nonEmptyString }).strict(),
  'result:close': z.object({ requestId: nonEmptyString }).strict(),
  'result:retry': z
    .object({
      requestId: nonEmptyString,
      enableWebSearch: z.boolean().optional(),
    })
    .strict(),
  'result:followUp': z
    .object({
      baseRequestId: nonEmptyString,
      instruction: z.string().optional(),
      includeDocumentText: z.boolean().optional(),
      includeImage: z.boolean().optional(),
      enableWebSearch: z.boolean().optional(),
    })
    .strict(),
  'result:copy': z.object({ requestId: nonEmptyString }).strict(),
  'result:copyImage': z.object({ requestId: nonEmptyString }).strict(),
  'result:saveImage': z.object({ requestId: nonEmptyString }).strict(),
  'result:revealSource': z
    .object({
      requestId: nonEmptyString,
      mode: z.enum(['activate', 'copyEvidence', 'openOriginal']),
      locateInPage: z.boolean().optional(),
    })
    .strict(),
  'result:setPinned': z.object({ pinned: z.boolean() }).strict(),
  'settings:open': z.object({ section: settingsSectionSchema.optional() }).strict().optional(),
  'settings:get': voidPayloadSchema,
  'settings:update': settingsPatchSchema,
  'model:test': z.object({ profileId: nonEmptyString }).strict(),
  'model:list': z.union([
    z.object({ profileId: nonEmptyString }).strict(),
    z
      .object({
        protocol: z.enum(['openai', 'anthropic']),
        baseUrl: nonEmptyString,
        apiKey: z.string().optional(),
        profileId: nonEmptyString.optional(),
      })
      .strict(),
  ]),
  'model:getUsage': voidPayloadSchema,
  'model:resetUsage': z.object({ profileId: nonEmptyString.optional() }).strict().optional(),
  'draft:list': z.object({ status: draftStatusSchema.optional() }).strict().optional(),
  'draft:get': z.object({ draftId: nonEmptyString }).strict(),
  'draft:update': z.object({ draftId: nonEmptyString, patch: draftPatchSchema }).strict(),
  'draft:reject': z.object({ draftId: nonEmptyString }).strict(),
  'draft:createFromEntry': z.object({ entryId: nonEmptyString }).strict(),
  'draft:createRevision': z.object({ requestId: nonEmptyString }).strict(),
  'draft:createManual': z
    .object({
      term: z.string().max(80),
      domain: z.string().max(80).nullable().optional(),
      site: z.string().max(80).nullable().optional(),
      coreMeaning: z.string().max(4000),
      keyPoints: z.array(z.string().max(500)).max(12).optional(),
      evidenceQuote: z.string().max(2000).optional(),
      mergeMode: z.enum(['merge', 'create']).optional(),
    })
    .strict(),
  'draft:purge': z.object({ draftIds: draftIdsSchema }).strict(),
  'draft:open': z.object({ draftId: nonEmptyString }).strict(),
  'review:close': voidPayloadSchema,
  'knowledge:approve': z.object({ draftIds: draftIdsSchema }).strict(),
  'knowledge:open': knowledgeOpenStateSchema.optional(),
  'knowledge:search': z.object({ query: z.string(), domain: z.string().optional() }).strict(),
  'knowledge:list': z
    .object({
      query: z.string().optional(),
      domain: z.string().optional(),
      limit: z.number().int().min(1).max(500),
      offset: z.number().int().nonnegative(),
    })
    .strict(),
  'knowledge:getEntry': z.object({ entryId: nonEmptyString }).strict(),
  'knowledge:reject': z.object({ draftIds: draftIdsSchema }).strict(),
  'knowledge:retrySink': z.object({ entryId: nonEmptyString }).strict(),
  'knowledge:stopRetry': z.object({ entryId: nonEmptyString }).strict(),
  'knowledge:getSinkStatus': z.object({ draftId: nonEmptyString }).strict(),
  'knowledge:rebuild': voidPayloadSchema,
  'permission:status': voidPayloadSchema,
  'permission:request': z.object({ kind: z.enum(['accessibility', 'screen']) }).strict(),
  'dialog:pickDirectory': z.object({ purpose: z.literal('obsidianVault') }).strict(),
  'system:openPath': z.object({ kind: z.enum(['userData', 'logs', 'glossary']) }).strict(),
  'system:listInstalledApps': z
    .object({ forceRefresh: z.boolean().optional() })
    .strict()
    .optional(),
  'shell:openExternal': z.object({ url: httpOrHttpsUrlSchema }).strict(),
  'app:getRuntimeConfig': voidPayloadSchema,
  'conversations:list': z.object({ archived: z.boolean().optional() }).strict().optional(),
  'conversations:get': z.object({ conversationId: nonEmptyString }).strict(),
  'conversations:create': z
    .object({ title: z.string().trim().max(80).optional() })
    .strict()
    .optional(),
  'conversations:archive': z.object({ conversationId: nonEmptyString }).strict(),
  'conversations:restore': z.object({ conversationId: nonEmptyString }).strict(),
  'conversations:delete': z.object({ conversationId: nonEmptyString }).strict(),
  'conversations:clear': z
    .object({ scope: z.enum(['active', 'archived', 'all']).optional() })
    .strict()
    .optional(),
  'conversations:sendMessage': z
    .object({
      conversationId: nonEmptyString,
      instruction: nonEmptyString,
      enableWebSearch: z.boolean().optional(),
    })
    .strict(),
  'conversations:cancelMessage': z.object({ requestId: nonEmptyString }).strict(),
  'workspace:open': z
    .object({
      view: z.enum(['conversations', 'knowledge', 'review', 'settings']).optional(),
      conversationId: nonEmptyString.optional(),
      section: settingsSectionSchema.optional(),
    })
    .strict()
    .optional(),
}

/**
 * 全部 21 个 main -> renderer send 通道的事件载荷校验 schema。
 */
export const IPC_SEND_PAYLOAD_SCHEMAS: Readonly<Record<SendChannel, z.ZodTypeAny>> = {
  'selection:changed': selectionSnapshotSchema,
  'context:changed': contextSnapshotSchema,
  'toolbar:hide': z.object({ selectionId: nonEmptyString }).strict(),
  'capture:start': z.object({ session: captureSessionSchema }).strict(),
  'capture:activate': z.object({ sessionId: nonEmptyString, displayId: z.number().int() }).strict(),
  'capture:completed': captureCompletionSchema,
  'capture:ocrResult': z
    .object({
      sessionId: nonEmptyString,
      imageRevision: z.number().int().nonnegative(),
      ocrRevision: z.number().int().nonnegative(),
      text: z.string().optional(),
      error: appErrorSchema.optional(),
    })
    .strict(),
  'search:state': searchStateSchema,
  'search:extracted': z
    .object({
      title: z.string(),
      url: z.string(),
      text: z.string().optional(),
      error: appErrorSchema.optional(),
    })
    .strict(),
  'ai:started': aiStartedPayloadSchema,
  'ai:delta': aiDeltaPayloadSchema,
  'ai:done': aiDonePayloadSchema,
  'ai:error': aiErrorPayloadSchema,
  'result:open': resultOpenPayloadSchema,
  'settings:navigate': z.object({ section: settingsSectionSchema }).strict(),
  'draft:create': z.union([
    z.object({ requestId: nonEmptyString, draft: draftEntryViewSchema }).strict(),
    z.object({ requestId: nonEmptyString, error: appErrorSchema }).strict(),
  ]),
  'draft:init': z.object({ draftId: nonEmptyString }).strict(),
  'knowledge:init': knowledgeOpenStateSchema,
  'knowledge:sinkStatus': sinkReportSchema,
  'knowledge:indexStatus': knowledgeStatusSchema,
  'app:runtimeConfigChanged': runtimeConfigViewSchema,
  'conversations:changed': z.array(
    z.object({
      id: nonEmptyString,
      title: z.string(),
      origin: z.enum(['selection', 'capture', 'link', 'page', 'chat']),
      sourceApp: z.string().optional(),
      windowTitle: z.string().optional(),
      pageUrl: z.string().optional(),
      turnCount: z.number().int().nonnegative(),
      hasCaptureImage: z.boolean(),
      createdAt: z.string(),
      updatedAt: z.string(),
      archivedAt: z.string().optional(),
    }),
  ),
  'workspace:navigate': z
    .object({
      view: z.enum(['conversations', 'knowledge', 'review', 'settings']),
      conversationId: nonEmptyString.optional(),
      section: settingsSectionSchema.optional(),
    })
    .strict(),
  'workspace:aiStarted': z
    .object({
      conversationId: nonEmptyString,
      requestId: nonEmptyString,
    })
    .strict(),
  'workspace:aiDelta': z
    .object({
      conversationId: nonEmptyString,
      requestId: nonEmptyString,
      type: z.enum(['text', 'reasoning']),
      text: z.string(),
    })
    .strict(),
  'workspace:aiDone': z
    .object({
      conversationId: nonEmptyString,
      requestId: nonEmptyString,
      turn: z.object({
        requestId: nonEmptyString,
        requestKind: z.enum(['first', 'followUp']),
        actionId: modelActionIdSchema,
        promptText: z.string(),
        answer: answerPayloadSchema.optional(),
        error: appErrorSchema.optional(),
        enableWebSearch: z.boolean().optional(),
        durationMs: z.number().int().nonnegative().optional(),
        reasoningDurationMs: z.number().int().nonnegative().optional(),
        createdAt: z.string(),
      }),
      conversation: z.object({
        id: nonEmptyString,
        title: z.string(),
        origin: z.enum(['selection', 'capture', 'link', 'page', 'chat']),
        sourceApp: z.string().optional(),
        windowTitle: z.string().optional(),
        pageUrl: z.string().optional(),
        turnCount: z.number().int().nonnegative(),
        hasCaptureImage: z.boolean(),
        createdAt: z.string(),
        updatedAt: z.string(),
        archivedAt: z.string().optional(),
        selectionText: z.string().optional(),
        documentText: z.string().optional(),
        ocrText: z.string().optional(),
        captureImageAsset: z.string().optional(),
        captureImageDataUrl: z.string().optional(),
        turns: z.array(z.any()),
      }),
    })
    .strict(),
  'workspace:aiError': z
    .object({
      conversationId: nonEmptyString,
      requestId: nonEmptyString,
      error: appErrorSchema,
    })
    .strict(),
}

/**
 * 强类型 IPC invoke 请求与响应映射，驱动主进程处理器与 preload 窄桥接。
 */
export interface IpcInvokeMap {
  'context:update': { req: ContextUpdatePayload; res: null }
  'toolbar:run': {
    req: { actionId: ModelActionId; selectionId: string; enableWebSearch?: boolean }
    res: null
  }
  'toolbar:dismiss': { req: { selectionId: string }; res: null }
  'capture:complete': { req: CaptureSelection; res: null }
  'capture:cancel': { req: { sessionId: string }; res: null }
  'capture:ocr': { req: { sessionId: string }; res: null }
  'capture:explain': {
    req: { sessionId: string; ocrText?: string; instruction?: string; enableWebSearch?: boolean }
    res: null
  }
  'capture:copyImage': { req: { sessionId: string }; res: null }
  'capture:copyText': { req: { sessionId: string; text: string }; res: null }
  'search:open': {
    req: { query: string; engineId?: string; selectionId?: string }
    res: { engineId: string }
  }
  'search:show': { req: undefined; res: null }
  'search:update': { req: { query?: string; engineId?: string }; res: null }
  'search:navigate': { req: { action: 'back' | 'forward' | 'reload' | 'stop' }; res: null }
  'search:openExternal': { req: undefined; res: null }
  'search:extract': { req: { action?: 'extract' | 'closePreview' } | undefined; res: null }
  'search:explainPage': { req: undefined; res: null }
  'search:close': { req: undefined; res: null }
  'search:setPinned': { req: { pinned: boolean }; res: { pinned: boolean } }
  'search:test': {
    req: { template: string }
    res: { ok: boolean; resolvedUrl?: string; error?: AppError }
  }
  'search:testWebSearch': {
    req: { query?: string } | undefined
    res: { ok: boolean; latencyMs: number; resultCount: number; error?: AppError }
  }
  'search:clearData': { req: undefined; res: null }
  'clipboard:writeText': { req: { text: string }; res: null }
  'ai:cancel': { req: { requestId: string }; res: null }
  'result:ready': { req: { requestId: string }; res: null }
  'result:close': { req: { requestId: string }; res: null }
  'result:retry': { req: { requestId: string; enableWebSearch?: boolean }; res: null }
  'result:followUp': { req: FollowUpInput; res: null }
  'result:copy': { req: { requestId: string }; res: null }
  'result:copyImage': { req: { requestId: string }; res: null }
  'result:saveImage': { req: { requestId: string }; res: { saved: boolean; filePath?: string } }
  'result:revealSource': {
    req: {
      requestId: string
      mode: 'activate' | 'copyEvidence' | 'openOriginal'
      locateInPage?: boolean
    }
    res: { target: 'window' | 'clipboard' | 'browser' }
  }
  'result:setPinned': { req: { pinned: boolean }; res: { pinned: boolean } }
  'settings:open': { req: { section?: SettingsSection } | undefined; res: null }
  'settings:get': { req: undefined; res: AppSettingsView }
  'settings:update': { req: SettingsPatch; res: AppSettingsView }
  'model:test': { req: { profileId: string }; res: ProviderTestResult }
  'model:list': {
    req:
      | { profileId: string }
      | {
          protocol: 'openai' | 'anthropic'
          baseUrl: string
          apiKey?: string
          profileId?: string
        }
    res: string[]
  }
  'model:getUsage': { req: undefined; res: { byProfile: Record<string, ModelUsageStats> } }
  'model:resetUsage': { req: { profileId?: string } | undefined; res: { stats: ModelUsageStats } }
  'draft:list': { req: { status?: DraftStatus } | undefined; res: DraftEntryView[] }
  'draft:get': { req: { draftId: string }; res: DraftEntryView }
  'draft:update': { req: { draftId: string; patch: DraftPatch }; res: DraftEntryView }
  'draft:reject': { req: { draftId: string }; res: DraftEntryView }
  'draft:createFromEntry': { req: { entryId: string }; res: { draftId: string } }
  'draft:createRevision': { req: { requestId: string }; res: { draftId: string } }
  'draft:createManual': {
    req: {
      term: string
      domain?: string | null
      site?: string | null
      coreMeaning: string
      keyPoints?: string[]
      evidenceQuote?: string
      mergeMode?: MergeMode
    }
    res: { draftId: string; draft: DraftEntryView }
  }
  'draft:purge': {
    req: { draftIds: string[] }
    res: { purged: number; skipped: number; skips: DraftSkipReason[] }
  }
  'draft:open': { req: { draftId: string }; res: null }
  'review:close': { req: undefined; res: null }
  'knowledge:approve': {
    req: { draftIds: string[] }
    res: { reports: SinkReport[]; skipped: number; invalid: ReviewFieldError[] }
  }
  'knowledge:open': { req: KnowledgeOpenState | undefined; res: null }
  'knowledge:search': { req: { query: string; domain?: string }; res: GlossaryEntry[] }
  'knowledge:list': {
    req: { query?: string; domain?: string; limit: number; offset: number }
    res: GlossaryEntry[]
  }
  'knowledge:getEntry': { req: { entryId: string }; res: GlossaryEntry }
  'knowledge:reject': {
    req: { draftIds: string[] }
    res: { rejected: number; skipped: number; skips: DraftSkipReason[] }
  }
  'knowledge:retrySink': { req: { entryId: string }; res: SinkReport }
  'knowledge:stopRetry': { req: { entryId: string }; res: SinkReport }
  'knowledge:getSinkStatus': { req: { draftId: string }; res: SinkReport | null }
  'knowledge:rebuild': { req: undefined; res: KnowledgeStatus }
  'permission:status': { req: undefined; res: PermissionStatus }
  'permission:request': { req: { kind: 'accessibility' | 'screen' }; res: PermissionStatus }
  'dialog:pickDirectory': { req: { purpose: 'obsidianVault' }; res: { path: string | null } }
  'system:openPath': { req: { kind: 'userData' | 'logs' | 'glossary' }; res: null }
  'system:listInstalledApps': {
    req: { forceRefresh?: boolean } | undefined
    res: InstalledAppInfo[]
  }
  'shell:openExternal': { req: { url: string }; res: null }
  'app:getRuntimeConfig': { req: undefined; res: RuntimeConfigView }
  'conversations:list': {
    req: { archived?: boolean } | undefined
    res: ArchivedConversationSummary[]
  }
  'conversations:get': {
    req: { conversationId: string }
    res: { conversation: ArchivedConversationRecord | null }
  }
  'conversations:create': {
    req: { title?: string } | undefined
    res: { conversation: ArchivedConversationRecord }
  }
  'conversations:archive': { req: { conversationId: string }; res: null }
  'conversations:restore': { req: { conversationId: string }; res: null }
  'conversations:delete': { req: { conversationId: string }; res: null }
  'conversations:clear': {
    req: { scope?: 'active' | 'archived' | 'all' } | undefined
    res: null
  }
  'conversations:sendMessage': {
    req: { conversationId: string; instruction: string; enableWebSearch?: boolean }
    res: { conversationId: string; requestId: string }
  }
  'conversations:cancelMessage': { req: { requestId: string }; res: null }
  'workspace:open': {
    req: { view?: WorkspaceView; conversationId?: string; section?: SettingsSection } | undefined
    res: null
  }
}

/**
 * 强类型 IPC send 事件载荷映射。
 */
export interface IpcSendMap {
  'selection:changed': SelectionSnapshot
  'context:changed': ContextSnapshot
  'toolbar:hide': { selectionId: string }
  'capture:start': { session: CaptureSession }
  'capture:activate': { sessionId: string; displayId: number }
  'capture:completed': CaptureCompletion
  'capture:ocrResult': {
    sessionId: string
    imageRevision: number
    ocrRevision: number
    text?: string
    error?: AppError
  }
  'search:state': SearchState
  'search:extracted': { title: string; url: string; text?: string; error?: AppError }
  'ai:started': AiStartedPayload
  'ai:delta': AiDeltaPayload
  'ai:done': AiDonePayload
  'ai:error': AiErrorPayload
  'result:open': ResultOpenPayload
  'settings:navigate': { section: SettingsSection }
  'draft:create':
    { requestId: string; draft: DraftEntryView } | { requestId: string; error: AppError }
  'draft:init': { draftId: string }
  'knowledge:init': KnowledgeOpenState
  'knowledge:sinkStatus': SinkReport
  'knowledge:indexStatus': KnowledgeStatus
  'app:runtimeConfigChanged': RuntimeConfigView
  'conversations:changed': ArchivedConversationSummary[]
  'workspace:navigate': {
    view: WorkspaceView
    conversationId?: string
    section?: SettingsSection
  }
  'workspace:aiStarted': { conversationId: string; requestId: string }
  'workspace:aiDelta': {
    conversationId: string
    requestId: string
    type: 'text' | 'reasoning'
    text: string
  }
  'workspace:aiDone': {
    conversationId: string
    requestId: string
    turn: ArchivedConversationTurn
    conversation: ArchivedConversationRecord
  }
  'workspace:aiError': {
    conversationId: string
    requestId: string
    error: AppError
  }
}

/**
 * 暴露在 window.glossae 上的窄桥接接口类型（不暴露 ipcRenderer）。
 */
export interface GlossaeBridgeApi {
  invoke<C extends InvokeChannel>(
    channel: C,
    ...args: undefined extends IpcInvokeMap[C]['req']
      ? [payload?: IpcInvokeMap[C]['req']]
      : [payload: IpcInvokeMap[C]['req']]
  ): Promise<IpcInvokeMap[C]['res']>
  on<C extends SendChannel>(channel: C, listener: (payload: IpcSendMap[C]) => void): () => void
  getMeta(): {
    platform: string
    appVersion: string
  }
}

export {
  appSettingsViewSchema,
  knowledgeStatusSchema,
  permissionStatusSchema,
  runtimeConfigViewSchema,
}
