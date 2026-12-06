import { z } from 'zod'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '../core/context/index'
import { DEFAULT_DRAFT_RETENTION_DAYS } from '../core/review/index'
import {
  MIN_AVAILABLE_CONTEXT_WINDOW,
  MODEL_PROFILE_DEFAULTS,
  type ModelProfile,
  type ModelProfileInput,
  type ModelProfileView,
  type ModelUsageStats,
} from '../core/routing/index'
import {
  createDefaultSearchEngines,
  validateSearchTemplate,
  type SearchEngine,
} from '../core/search/index'
import {
  CURRENT_CONFIG_VERSION,
  DEFAULT_ARCHIVE_SETTINGS,
  DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
  DEFAULT_WEB_SEARCH_SETTINGS,
  isValidObsidianFileNameTemplate,
  isValidObsidianRelativeFolder,
  type AppSettings,
  type AppSettingsView,
  type ArchiveSettings,
  type KnowledgeStatus,
  type PermissionStatus,
  type PersistedSettings,
  type RuntimeConfigView,
  type SecretRecord,
  type SettingsPatch,
  type WebSearchRuntimeView,
  type WebSearchSettings,
  type WebSearchSettingsInput,
  type WebSearchSettingsView,
} from '../core/settings/index'

/**
 * 设置与配置视图 Zod schema，严格对应 PROJECT-SPEC.md 6.7.6、6.8、9.4、9.5 与 15.2。
 */

export const uiLanguageSchema = z.enum(['system', 'zh-CN', 'en-US'])
export const themeSchema = z.enum(['light', 'dark', 'system'])
export const selectionTriggerModeSchema = z.enum(['both', 'hotkey', 'auto'])
export const permissionStateSchema = z.enum(['granted', 'denied', 'unknown', 'notRequired'])
export const settingsSectionSchema = z.enum([
  'general',
  'model',
  'context',
  'search',
  'knowledge',
  'conversations',
  'shortcuts',
  'about',
])

/**
 * 校验服务基础地址：仅允许 http/https，禁止携带 userinfo、query（?）与 fragment（#），
 * 防止后续路径拼接时被 # 或 ? 截断形成任意路径 SSRF。
 */
function isCleanHttpBaseUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
    // 裸尾随 ? 或 # 在 URL 对象中 search/hash 为空串，需同步校验原文
    if (value.includes('?') || value.includes('#')) return false
    return true
  } catch {
    return false
  }
}

const httpOrHttpsUrlSchema = z.string().trim().max(2048).refine(isCleanHttpBaseUrl, {
  message: '服务基础地址仅允许不含凭据、查询参数与锚点的 http 或 https URL',
})

export const modelUsageStatsSchema: z.ZodType<ModelUsageStats> = z.object({
  profileId: z.string().trim().min(1),
  totalRequests: z.number().int().nonnegative(),
  successRequests: z.number().int().nonnegative(),
  failedRequests: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  hasEstimatedTokens: z.boolean(),
  lastUsedAt: z.string().nullable(),
})

export const modelProfileInputSchema: z.ZodType<ModelProfileInput> = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(80),
    protocol: z.enum(['openai', 'anthropic']),
    baseUrl: httpOrHttpsUrlSchema,
    model: z.string().trim().min(1).max(128),
    contextWindow: z.number().int().positive().default(MODEL_PROFILE_DEFAULTS.contextWindow),
    maxOutputTokens: z.number().int().positive().default(MODEL_PROFILE_DEFAULTS.maxOutputTokens),
    vision: z.boolean().default(MODEL_PROFILE_DEFAULTS.vision),
    temperature: z.number().min(0).max(2).default(MODEL_PROFILE_DEFAULTS.temperature),
    jsonMode: z.boolean().default(MODEL_PROFILE_DEFAULTS.jsonMode),
  })
  .superRefine((profile, ctx) => {
    if (
      profile.contextWindow <= profile.maxOutputTokens ||
      profile.contextWindow - profile.maxOutputTokens < MIN_AVAILABLE_CONTEXT_WINDOW
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contextWindow'],
        message: `contextWindow 必须大于 maxOutputTokens，且差值至少为 ${MIN_AVAILABLE_CONTEXT_WINDOW}`,
      })
    }
  })

export const modelProfileSchema: z.ZodType<ModelProfile> = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(80),
    protocol: z.enum(['openai', 'anthropic']),
    baseUrl: httpOrHttpsUrlSchema,
    model: z.string().trim().min(1).max(128),
    apiKeyRef: z.string().trim().min(1),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    vision: z.boolean(),
    temperature: z.number().min(0).max(2),
    jsonMode: z.boolean(),
  })
  .superRefine((profile, ctx) => {
    if (
      profile.contextWindow <= profile.maxOutputTokens ||
      profile.contextWindow - profile.maxOutputTokens < MIN_AVAILABLE_CONTEXT_WINDOW
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contextWindow'],
        message: `contextWindow 必须大于 maxOutputTokens，且差值至少为 ${MIN_AVAILABLE_CONTEXT_WINDOW}`,
      })
    }
  })

export const modelProfileViewSchema: z.ZodType<ModelProfileView> = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80),
  protocol: z.enum(['openai', 'anthropic']),
  baseUrl: httpOrHttpsUrlSchema,
  model: z.string().trim().min(1).max(128),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  vision: z.boolean(),
  temperature: z.number().min(0).max(2),
  jsonMode: z.boolean(),
  apiKeyLastFour: z.string().nullable(),
})

export const secretRecordSchema: z.ZodType<SecretRecord> = z.object({
  ciphertext: z.string().min(1),
  lastFour: z.string().min(1).max(4),
})

export const searchEngineSchema: z.ZodType<SearchEngine> = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).max(24),
    template: z.string().trim().min(1),
    builtin: z.boolean(),
    enabled: z.boolean(),
    order: z.number().int(),
  })
  .superRefine((engine, ctx) => {
    const check = validateSearchTemplate(engine.template)
    if (!check.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['template'],
        message: check.error.message,
      })
    }
  })

export const contextSettingsSchema = z.object({
  budgetTokens: z.number().int().min(200).max(16000),
  enableWindowTitle: z.boolean(),
  enableSurrounding: z.boolean(),
  enableUrl: z.boolean(),
  enableDocument: z.boolean(),
  ocrLanguages: z.array(z.string().trim().min(1).max(32)).min(1).max(20),
})

export const obsidianSettingsSchema = z.object({
  enabled: z.boolean(),
  vaultPath: z.string().trim().min(1).nullable(),
  folder: z
    .string()
    .trim()
    .refine(isValidObsidianRelativeFolder, { message: 'Obsidian 子目录必须为合法相对路径' }),
  fileNameTemplate: z.string().trim().refine(isValidObsidianFileNameTemplate, {
    message: 'Obsidian 文件名模板必须包含 {{term}} 且以 .md 结尾',
  }),
})

export const knowledgeSettingsSchema = z.object({
  draftRetentionDays: z.number().int().min(1).max(365),
  autoApproveHighConfidence: z.boolean().default(false),
  obsidian: obsidianSettingsSchema,
  sqlite: z.object({
    enabled: z.boolean(),
  }),
})

export const knowledgeSettingsInputSchema = z.object({
  draftRetentionDays: z.number().int().min(1).max(365),
  autoApproveHighConfidence: z.boolean().optional(),
  obsidian: obsidianSettingsSchema,
  sqlite: z.object({
    enabled: z.boolean(),
  }),
})

export const archiveSettingsSchema: z.ZodType<ArchiveSettings> = z.object({
  enabled: z.boolean().default(DEFAULT_ARCHIVE_SETTINGS.enabled),
  saveCaptureImages: z.boolean().default(DEFAULT_ARCHIVE_SETTINGS.saveCaptureImages),
})

export const archiveSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  saveCaptureImages: z.boolean().optional(),
})

export const shortcutSettingsSchema = z.object({
  triggerToolbar: z.string().trim().min(1),
  capture: z.string().trim().min(1),
  closePanel: z.string().trim().min(1),
})

export const webSearchModeSchema = z.enum(['off', 'builtin', 'native'])
export const webSearchTriggerSchema = z.enum(['manual', 'auto'])
export const webSearchProviderSchema = z.enum(['duckduckgo', 'searxng', 'tavily', 'brave'])

const optionalHttpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine(
    (value) => {
      if (!value) return true
      return isCleanHttpBaseUrl(value)
    },
    { message: 'SearXNG 基础地址仅允许不含凭据、查询参数与锚点的 http 或 https URL' },
  )

export const webSearchSettingsPatchSchema: z.ZodType<Partial<WebSearchSettingsInput>> = z.object({
  mode: webSearchModeSchema.optional(),
  trigger: webSearchTriggerSchema.optional(),
  provider: webSearchProviderSchema.optional(),
  searxngBaseUrl: optionalHttpUrlSchema.optional(),
  fallbackToBuiltin: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(8).optional(),
})

export const webSearchSettingsInputSchema: z.ZodType<WebSearchSettingsInput> = z.object({
  mode: webSearchModeSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.mode),
  trigger: webSearchTriggerSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.trigger),
  provider: webSearchProviderSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.provider),
  searxngBaseUrl: optionalHttpUrlSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.searxngBaseUrl),
  fallbackToBuiltin: z.boolean().default(DEFAULT_WEB_SEARCH_SETTINGS.fallbackToBuiltin),
  maxResults: z.number().int().min(1).max(8).default(DEFAULT_WEB_SEARCH_SETTINGS.maxResults),
})

export const webSearchSettingsSchema: z.ZodType<WebSearchSettings> = z.object({
  mode: webSearchModeSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.mode),
  trigger: webSearchTriggerSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.trigger),
  provider: webSearchProviderSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.provider),
  searxngBaseUrl: optionalHttpUrlSchema.default(DEFAULT_WEB_SEARCH_SETTINGS.searxngBaseUrl),
  apiKeyRef: z.string().trim().min(1).nullable().default(null),
  fallbackToBuiltin: z.boolean().default(DEFAULT_WEB_SEARCH_SETTINGS.fallbackToBuiltin),
  maxResults: z.number().int().min(1).max(8).default(DEFAULT_WEB_SEARCH_SETTINGS.maxResults),
})

export const webSearchSettingsViewSchema: z.ZodType<WebSearchSettingsView> = z.object({
  mode: webSearchModeSchema,
  trigger: webSearchTriggerSchema,
  provider: webSearchProviderSchema,
  searxngBaseUrl: optionalHttpUrlSchema,
  apiKeyLastFour: z.string().nullable(),
  fallbackToBuiltin: z.boolean(),
  maxResults: z.number().int().min(1).max(8),
})

export const webSearchRuntimeViewSchema: z.ZodType<WebSearchRuntimeView> = z.object({
  mode: webSearchModeSchema,
  trigger: webSearchTriggerSchema,
  provider: webSearchProviderSchema,
  enabled: z.boolean(),
})

export const searchSettingsSchema = z.object({
  engines: z.array(searchEngineSchema),
  activeEngineId: z.string().trim().min(1).nullable(),
  webSearch: webSearchSettingsSchema.default({ ...DEFAULT_WEB_SEARCH_SETTINGS }),
})

export const searchSettingsInputSchema = z.object({
  engines: z.array(searchEngineSchema),
  activeEngineId: z.string().trim().min(1).nullable(),
  webSearch: webSearchSettingsPatchSchema.optional(),
})

export const searchSettingsViewSchema = z.object({
  engines: z.array(searchEngineSchema),
  activeEngineId: z.string().trim().min(1).nullable(),
  webSearch: webSearchSettingsViewSchema,
})

export const searchRuntimeViewSchema = z.object({
  engines: z.array(searchEngineSchema),
  activeEngineId: z.string().trim().min(1).nullable(),
  webSearch: webSearchRuntimeViewSchema,
})

export const knowledgeStatusSchema: z.ZodType<KnowledgeStatus> = z.object({
  jsonlPath: z.string(),
  jsonlOk: z.boolean(),
  draftStoreOk: z.boolean(),
  sinkRetryOk: z.boolean(),
  sqliteEnabled: z.boolean(),
  sqlitePath: z.string(),
  indexVersion: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  draftCount: z.number().int().nonnegative(),
  incompleteSinkCount: z.number().int().nonnegative(),
  lastRebuiltAt: z.string().nullable(),
})

export const permissionStatusSchema: z.ZodType<PermissionStatus> = z.object({
  accessibility: permissionStateSchema,
  screen: permissionStateSchema,
})

export const appSettingsSchema: z.ZodType<AppSettings> = z.object({
  configVersion: z.number().int().positive(),
  language: uiLanguageSchema,
  translationTargetLanguage: z.string().trim().min(1),
  theme: themeSchema,
  launchAtLogin: z.boolean(),
  silentLaunch: z.boolean().default(false),
  onboardingCompleted: z.boolean(),
  selectionTriggerMode: selectionTriggerModeSchema,
  streamOutput: z.boolean(),
  deepThinking: z.boolean().default(false),
  profiles: z.array(modelProfileSchema),
  activeProfileId: z.string().trim().min(1).nullable(),
  context: contextSettingsSchema,
  knowledge: knowledgeSettingsSchema,
  archive: archiveSettingsSchema.default({ ...DEFAULT_ARCHIVE_SETTINGS }),
  shortcuts: shortcutSettingsSchema,
  search: searchSettingsSchema,
  excludedApps: z.array(z.string().trim().min(1)),
})

export const persistedSettingsSchema: z.ZodType<PersistedSettings> = z.object({
  configVersion: z.number().int().positive(),
  language: uiLanguageSchema,
  translationTargetLanguage: z.string().trim().min(1),
  theme: themeSchema,
  launchAtLogin: z.boolean(),
  silentLaunch: z.boolean().default(false),
  onboardingCompleted: z.boolean(),
  selectionTriggerMode: selectionTriggerModeSchema,
  streamOutput: z.boolean(),
  deepThinking: z.boolean().default(false),
  profiles: z.array(modelProfileSchema),
  activeProfileId: z.string().trim().min(1).nullable(),
  context: contextSettingsSchema,
  knowledge: knowledgeSettingsSchema,
  archive: archiveSettingsSchema.default({ ...DEFAULT_ARCHIVE_SETTINGS }),
  shortcuts: shortcutSettingsSchema,
  search: searchSettingsSchema,
  excludedApps: z.array(z.string().trim().min(1)),
  secrets: z.record(z.string(), secretRecordSchema),
})

export const appSettingsViewSchema: z.ZodType<AppSettingsView> = z.object({
  configVersion: z.number().int().positive(),
  language: uiLanguageSchema,
  translationTargetLanguage: z.string().trim().min(1),
  theme: themeSchema,
  launchAtLogin: z.boolean(),
  silentLaunch: z.boolean().default(false),
  onboardingCompleted: z.boolean(),
  selectionTriggerMode: selectionTriggerModeSchema,
  streamOutput: z.boolean(),
  deepThinking: z.boolean().default(false),
  profiles: z.array(modelProfileViewSchema),
  activeProfileId: z.string().trim().min(1).nullable(),
  context: contextSettingsSchema,
  knowledge: knowledgeSettingsSchema,
  archive: archiveSettingsSchema.default({ ...DEFAULT_ARCHIVE_SETTINGS }),
  shortcuts: shortcutSettingsSchema,
  search: searchSettingsViewSchema,
  excludedApps: z.array(z.string().trim().min(1)),
  knowledgeStatus: knowledgeStatusSchema,
})

export const runtimeConfigViewSchema: z.ZodType<RuntimeConfigView> = z.object({
  language: uiLanguageSchema,
  theme: themeSchema,
  translationTargetLanguage: z.string().trim().min(1),
  shortcuts: shortcutSettingsSchema,
  model: z.object({
    hasProfiles: z.boolean(),
    hasActiveProfile: z.boolean(),
    activeProfileVision: z.boolean(),
  }),
  search: searchRuntimeViewSchema,
  knowledge: z.object({
    jsonlPath: z.string(),
    obsidian: obsidianSettingsSchema,
    sqlite: z.object({ enabled: z.boolean() }),
  }),
})

export const apiKeyWriteSchema = z.object({
  profileId: z.string().trim().min(1),
  apiKey: z.string(),
})

/**
 * SettingsPatch 严格禁止提交 configVersion；profiles 使用不含 apiKeyRef 的 ModelProfileInput[]。
 */
export const settingsPatchSchema: z.ZodType<SettingsPatch> = z
  .object({
    language: uiLanguageSchema.optional(),
    translationTargetLanguage: z.string().trim().min(1).optional(),
    theme: themeSchema.optional(),
    launchAtLogin: z.boolean().optional(),
    silentLaunch: z.boolean().optional(),
    onboardingCompleted: z.boolean().optional(),
    selectionTriggerMode: selectionTriggerModeSchema.optional(),
    streamOutput: z.boolean().optional(),
    deepThinking: z.boolean().optional(),
    profiles: z.array(modelProfileInputSchema).max(50).optional(),
    activeProfileId: z.string().trim().min(1).max(128).nullable().optional(),
    context: contextSettingsSchema.optional(),
    knowledge: knowledgeSettingsInputSchema.optional(),
    archive: archiveSettingsPatchSchema.optional(),
    shortcuts: shortcutSettingsSchema.optional(),
    search: searchSettingsInputSchema.optional(),
    excludedApps: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
    apiKeyWrites: z.array(apiKeyWriteSchema).max(50).optional(),
    webSearchApiKeyWrite: z.object({ apiKey: z.string().max(4096) }).optional(),
  })
  .strict()

/**
 * 创建与 PROJECT-SPEC.md 15.2 完全一致的默认持久化设置。
 */
export function createDefaultPersistedSettings(): PersistedSettings {
  return {
    configVersion: CURRENT_CONFIG_VERSION,
    language: 'system',
    translationTargetLanguage: 'zh-CN',
    theme: 'system',
    launchAtLogin: false,
    silentLaunch: false,
    onboardingCompleted: false,
    selectionTriggerMode: 'both',
    streamOutput: true,
    deepThinking: false,
    profiles: [],
    activeProfileId: null,
    context: {
      budgetTokens: DEFAULT_CONTEXT_BUDGET_TOKENS,
      enableWindowTitle: true,
      enableSurrounding: true,
      enableUrl: true,
      enableDocument: true,
      ocrLanguages: ['chi_sim', 'eng'],
    },
    knowledge: {
      draftRetentionDays: DEFAULT_DRAFT_RETENTION_DAYS,
      autoApproveHighConfidence: false,
      obsidian: {
        enabled: false,
        vaultPath: null,
        folder: 'Glossae',
        fileNameTemplate: '{{term}}.md',
      },
      sqlite: {
        enabled: true,
      },
    },
    archive: { ...DEFAULT_ARCHIVE_SETTINGS },
    shortcuts: {
      triggerToolbar: DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
      capture: 'CommandOrControl+Shift+G',
      closePanel: 'Esc',
    },
    search: {
      engines: createDefaultSearchEngines(),
      activeEngineId: null,
      webSearch: { ...DEFAULT_WEB_SEARCH_SETTINGS },
    },
    excludedApps: [],
    secrets: {},
  }
}

export function createDefaultAppSettings(): AppSettings {
  const persisted = createDefaultPersistedSettings()
  const { secrets: _secrets, ...appSettings } = persisted
  void _secrets
  return appSettings
}
