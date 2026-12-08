import { z } from 'zod'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '../core/context/index'
import { DEFAULT_DRAFT_RETENTION_DAYS } from '../core/review/index'
import {
  isCleanHttpBaseUrl,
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
  DEFAULT_ANSWER_LANGUAGE,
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

const modelProfileBaseFields = {
  id: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(80),
  protocol: z.enum(['openai', 'anthropic']),
  baseUrl: httpOrHttpsUrlSchema,
  model: z.string().trim().min(1).max(128),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  vision: z.boolean(),
  temperature: z.number().min(0).max(2),
  jsonMode: z.boolean(),
}

function refineModelContextWindow(
  profile: { contextWindow: number; maxOutputTokens: number },
  ctx: z.RefinementCtx,
): void {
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
}

export const modelProfileInputSchema: z.ZodType<ModelProfileInput> = z
  .object({
    ...modelProfileBaseFields,
    contextWindow: modelProfileBaseFields.contextWindow.default(
      MODEL_PROFILE_DEFAULTS.contextWindow,
    ),
    maxOutputTokens: modelProfileBaseFields.maxOutputTokens.default(
      MODEL_PROFILE_DEFAULTS.maxOutputTokens,
    ),
    vision: modelProfileBaseFields.vision.default(MODEL_PROFILE_DEFAULTS.vision),
    temperature: modelProfileBaseFields.temperature.default(MODEL_PROFILE_DEFAULTS.temperature),
    jsonMode: modelProfileBaseFields.jsonMode.default(MODEL_PROFILE_DEFAULTS.jsonMode),
  })
  .superRefine(refineModelContextWindow)

export const modelProfileSchema: z.ZodType<ModelProfile> = z
  .object({
    ...modelProfileBaseFields,
    apiKeyRef: z.string().trim().min(1),
  })
  .superRefine(refineModelContextWindow)

export const modelProfileViewSchema: z.ZodType<ModelProfileView> = z.object({
  ...modelProfileBaseFields,
  apiKeyLastFour: z.string().nullable(),
})

export const secretRecordSchema: z.ZodType<SecretRecord> = z.object({
  ciphertext: z.string().min(1),
  lastFour: z.string().min(1).max(4),
})

export const searchEngineSchema: z.ZodType<SearchEngine> = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(24),
    template: z.string().trim().min(1).max(2048),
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

const VALID_ACCELERATOR_MODIFIERS = new Set([
  'Command',
  'Cmd',
  'Control',
  'Ctrl',
  'CommandOrControl',
  'CmdOrCtrl',
  'Alt',
  'Option',
  'AltGr',
  'Shift',
  'Super',
  'Meta',
])

const VALID_ACCELERATOR_NAMED_KEYS = new Set([
  'Plus',
  'Space',
  'Tab',
  'Capslock',
  'Numlock',
  'Scrolllock',
  'Backspace',
  'Delete',
  'Insert',
  'Return',
  'Enter',
  'Up',
  'Down',
  'Left',
  'Right',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Escape',
  'Esc',
  'PrintScreen',
])

const VALID_ACCELERATOR_PUNCTUATION = new Set([
  '-',
  '=',
  '[',
  ']',
  '\\',
  ';',
  "'",
  ',',
  '.',
  '/',
  '`',
  '~',
  '!',
  '@',
  '#',
  '$',
  '%',
  '^',
  '&',
  '*',
  '(',
  ')',
  '_',
  '{',
  '}',
  '|',
  ':',
  '"',
  '<',
  '>',
  '?',
])

const SINGLE_KEY_GLOBAL_ALLOWED_RE = /^F([1-9]|1[0-9]|2[0-4])$/

function detectRuntimePlatform(): string {
  // contracts 同时被主进程与渲染进程引入，经 globalThis 安全探测 process.platform，避免在浏览器 tsconfig 下依赖 @types/node
  const runtimeProcess = (globalThis as { process?: { platform?: unknown } }).process
  if (typeof runtimeProcess?.platform === 'string') {
    return runtimeProcess.platform
  }
  if (typeof navigator !== 'undefined' && typeof navigator.platform === 'string') {
    return /mac/i.test(navigator.platform) ? 'darwin' : 'linux'
  }
  return 'linux'
}

function canonicalizeModifier(mod: string, platform?: string): string {
  if (mod === 'Cmd' || mod === 'Command') return 'Command'
  if (mod === 'Ctrl' || mod === 'Control') return 'Control'
  if (mod === 'CmdOrCtrl' || mod === 'CommandOrControl') {
    if (!platform) return 'CommandOrControl'
    return platform === 'darwin' ? 'Command' : 'Control'
  }
  if (mod === 'Super' || mod === 'Meta') {
    if (!platform) return mod
    return platform === 'darwin' ? 'Command' : 'Super'
  }
  if (mod === 'Option') return 'Alt'
  return mod
}

export function isValidElectronAccelerator(raw: string, allowSingleKey = false): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64 || /\s/.test(trimmed)) return false
  if (trimmed.includes('++') || trimmed.startsWith('+') || trimmed.endsWith('+')) return false
  const parts = trimmed.split('+')
  if (parts.length === 0) return false
  const mainKey = parts[parts.length - 1]!
  const modifiers = parts.slice(0, -1)
  const isStandaloneFunctionKey =
    SINGLE_KEY_GLOBAL_ALLOWED_RE.test(mainKey) || mainKey === 'PrintScreen'
  if (!allowSingleKey && modifiers.length === 0 && !isStandaloneFunctionKey) return false

  const seenMods = new Set<string>()
  for (const mod of modifiers) {
    if (!VALID_ACCELERATOR_MODIFIERS.has(mod)) return false
    const canonical = canonicalizeModifier(mod)
    if (seenMods.has(canonical)) return false
    seenMods.add(canonical)
  }

  if (VALID_ACCELERATOR_MODIFIERS.has(mainKey)) return false
  if (/^[A-Z0-9]$/.test(mainKey)) return true
  if (SINGLE_KEY_GLOBAL_ALLOWED_RE.test(mainKey)) return true
  if (VALID_ACCELERATOR_NAMED_KEYS.has(mainKey)) return true
  if (VALID_ACCELERATOR_PUNCTUATION.has(mainKey)) return true
  return false
}

export function normalizeAcceleratorForCompare(
  raw: string,
  platform: string = detectRuntimePlatform(),
): string {
  const parts = raw.trim().split('+')
  const mainKey = parts[parts.length - 1] ?? ''
  const mods = Array.from(
    new Set(parts.slice(0, -1).map((mod) => canonicalizeModifier(mod, platform))),
  ).sort()
  const normKey = mainKey === 'Escape' ? 'Esc' : mainKey === 'Return' ? 'Enter' : mainKey
  return [...mods, normKey].join('+').toLowerCase()
}

export const shortcutSettingsSchema = z
  .object({
    triggerToolbar: z
      .string()
      .trim()
      .min(1)
      .refine((v) => isValidElectronAccelerator(v, false), {
        message: '工具栏呼出快捷键格式无效，请使用包含修饰键的合法组合键',
      }),
    capture: z
      .string()
      .trim()
      .min(1)
      .refine((v) => isValidElectronAccelerator(v, false), {
        message: '截图快捷键格式无效，请使用包含修饰键的合法组合键',
      }),
    closePanel: z
      .string()
      .trim()
      .min(1)
      .refine((v) => isValidElectronAccelerator(v, true), {
        message: '关闭面板快捷键格式无效',
      }),
  })
  .superRefine((val, ctx) => {
    if (
      normalizeAcceleratorForCompare(val.triggerToolbar) ===
      normalizeAcceleratorForCompare(val.capture)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['capture'],
        message: '工具栏快捷键与截图快捷键不能相同',
      })
    }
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
  engines: z.array(searchEngineSchema).max(50),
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

const commonSettingsBaseFields = {
  configVersion: z.number().int().positive(),
  language: uiLanguageSchema,
  answerLanguage: z.string().trim().min(1).max(64).default(DEFAULT_ANSWER_LANGUAGE),
  translationTargetLanguage: z.string().trim().min(1),
  theme: themeSchema,
  launchAtLogin: z.boolean(),
  silentLaunch: z.boolean().default(false),
  onboardingCompleted: z.boolean(),
  selectionTriggerMode: selectionTriggerModeSchema,
  streamOutput: z.boolean(),
  deepThinking: z.boolean().default(false),
  activeProfileId: z.string().trim().min(1).nullable(),
  context: contextSettingsSchema,
  knowledge: knowledgeSettingsSchema,
  archive: archiveSettingsSchema.default({ ...DEFAULT_ARCHIVE_SETTINGS }),
  shortcuts: shortcutSettingsSchema,
  excludedApps: z.array(z.string().trim().min(1)),
}

export const appSettingsSchema: z.ZodType<AppSettings> = z.object({
  ...commonSettingsBaseFields,
  profiles: z.array(modelProfileSchema),
  search: searchSettingsSchema,
})

export const persistedSettingsSchema: z.ZodType<PersistedSettings> = z.object({
  ...commonSettingsBaseFields,
  profiles: z.array(modelProfileSchema),
  search: searchSettingsSchema,
  secrets: z.record(z.string(), secretRecordSchema),
})

export const appSettingsViewSchema: z.ZodType<AppSettingsView> = z.object({
  ...commonSettingsBaseFields,
  profiles: z.array(modelProfileViewSchema),
  search: searchSettingsViewSchema,
  knowledgeStatus: knowledgeStatusSchema,
})

export const runtimeConfigViewSchema: z.ZodType<RuntimeConfigView> = z.object({
  language: uiLanguageSchema,
  answerLanguage: z.string().trim().min(1).max(64),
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
  profileId: z.string().trim().min(1).max(128),
  apiKey: z.string().max(4096),
})

/**
 * SettingsPatch 严格禁止提交 configVersion；profiles 使用不含 apiKeyRef 的 ModelProfileInput[]。
 */
export const settingsPatchSchema: z.ZodType<SettingsPatch> = z
  .object({
    language: uiLanguageSchema.optional(),
    answerLanguage: z.string().trim().min(1).max(64).optional(),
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
    answerLanguage: DEFAULT_ANSWER_LANGUAGE,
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
