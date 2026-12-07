import type { ModelProfile, ModelProfileInput, ModelProfileView } from '../routing/index'
import type { SearchEngine } from '../search/index'

/**
 * 设置领域模型、语言解析（AC-35）与 Obsidian 路径安全校验纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.7.6、6.8、9.4 与 15.2。
 */

export const CURRENT_CONFIG_VERSION = 1
export const DEFAULT_TRIGGER_TOOLBAR_SHORTCUT = 'CommandOrControl+Shift+E'
export const DEFAULT_ANSWER_LANGUAGE = 'auto'

export const SUPPORTED_PROMPT_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
] as const
export type PromptLocale = (typeof SUPPORTED_PROMPT_LOCALES)[number]

export type UiLanguageSetting = 'system' | 'zh-CN' | 'en-US'
export type ResolvedUiLanguage = 'zh-CN' | 'en-US'
export type ThemeSetting = 'light' | 'dark' | 'system'
export type SelectionTriggerMode = 'both' | 'hotkey' | 'auto'
export type PermissionState = 'granted' | 'denied' | 'unknown' | 'notRequired'

export type SettingsSection =
  'general' | 'model' | 'context' | 'search' | 'knowledge' | 'conversations' | 'shortcuts' | 'about'

export interface SecretRecord {
  ciphertext: string
  lastFour: string
}

export interface KnowledgeStatus {
  jsonlPath: string
  jsonlOk: boolean
  draftStoreOk: boolean
  sinkRetryOk: boolean
  sqliteEnabled: boolean
  sqlitePath: string
  indexVersion: number
  entryCount: number
  draftCount: number
  incompleteSinkCount: number
  lastRebuiltAt: string | null
}

export interface PermissionStatus {
  accessibility: PermissionState
  screen: PermissionState
}

export interface KnowledgeOpenState {
  query?: string
  domain?: string
  view?: 'entries' | 'drafts'
}

export interface ContextSettings {
  budgetTokens: number
  enableWindowTitle: boolean
  enableSurrounding: boolean
  enableUrl: boolean
  enableDocument: boolean
  ocrLanguages: string[]
}

export interface ObsidianSettings {
  enabled: boolean
  vaultPath: string | null
  folder: string
  fileNameTemplate: string
}

export interface KnowledgeSettings {
  draftRetentionDays: number
  autoApproveHighConfidence: boolean
  obsidian: ObsidianSettings
  sqlite: { enabled: boolean }
}

export interface KnowledgeSettingsInput extends Omit<
  KnowledgeSettings,
  'autoApproveHighConfidence'
> {
  autoApproveHighConfidence?: boolean
}

export interface ShortcutSettings {
  triggerToolbar: string
  capture: string
  closePanel: string
}

export type WebSearchMode = 'off' | 'builtin' | 'native'
export type WebSearchTrigger = 'manual' | 'auto'
export type WebSearchProvider = 'duckduckgo' | 'searxng' | 'tavily' | 'brave'

export interface WebSearchSettingsInput {
  mode: WebSearchMode
  trigger: WebSearchTrigger
  provider: WebSearchProvider
  searxngBaseUrl: string
  fallbackToBuiltin: boolean
  maxResults: number
}

export interface WebSearchSettings extends WebSearchSettingsInput {
  apiKeyRef: string | null
}

export interface WebSearchSettingsView extends WebSearchSettingsInput {
  apiKeyLastFour: string | null
}

export interface WebSearchRuntimeView {
  mode: WebSearchMode
  trigger: WebSearchTrigger
  provider: WebSearchProvider
  enabled: boolean
}

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
  mode: 'off',
  trigger: 'manual',
  provider: 'duckduckgo',
  searxngBaseUrl: '',
  apiKeyRef: null,
  fallbackToBuiltin: true,
  maxResults: 5,
}

export interface SearchSettings {
  engines: SearchEngine[]
  activeEngineId: string | null
  webSearch: WebSearchSettings
}

export interface SearchSettingsView {
  engines: SearchEngine[]
  activeEngineId: string | null
  webSearch: WebSearchSettingsView
}

export interface SearchSettingsInput {
  engines: SearchEngine[]
  activeEngineId: string | null
  webSearch?: Partial<WebSearchSettingsInput>
}

export interface SearchRuntimeView {
  engines: SearchEngine[]
  activeEngineId: string | null
  webSearch: WebSearchRuntimeView
}

export interface ArchiveSettings {
  enabled: boolean
  saveCaptureImages: boolean
}

export const DEFAULT_ARCHIVE_SETTINGS: ArchiveSettings = {
  enabled: true,
  saveCaptureImages: false,
}

export interface AppSettings {
  configVersion: number
  language: UiLanguageSetting
  answerLanguage: string
  translationTargetLanguage: string
  theme: ThemeSetting
  launchAtLogin: boolean
  silentLaunch: boolean
  onboardingCompleted: boolean
  selectionTriggerMode: SelectionTriggerMode
  streamOutput: boolean
  deepThinking: boolean
  profiles: ModelProfile[]
  activeProfileId: string | null
  context: ContextSettings
  knowledge: KnowledgeSettings
  archive: ArchiveSettings
  shortcuts: ShortcutSettings
  search: SearchSettings
  excludedApps: string[]
}

export interface PersistedSettings extends AppSettings {
  secrets: Record<string, SecretRecord>
}

export interface AppSettingsView extends Omit<AppSettings, 'profiles' | 'search'> {
  profiles: ModelProfileView[]
  search: SearchSettingsView
  knowledgeStatus: KnowledgeStatus
}

export interface RuntimeConfigView {
  language: AppSettings['language']
  answerLanguage: string
  theme: AppSettings['theme']
  translationTargetLanguage: string
  shortcuts: AppSettings['shortcuts']
  model: {
    hasProfiles: boolean
    hasActiveProfile: boolean
    activeProfileVision: boolean
  }
  search: SearchRuntimeView
  knowledge: {
    jsonlPath: string
    obsidian: AppSettings['knowledge']['obsidian']
    sqlite: AppSettings['knowledge']['sqlite']
  }
}

export interface ApiKeyWrite {
  profileId: string
  apiKey: string
}

export type SettingsPatch = Omit<
  Partial<AppSettings>,
  'profiles' | 'search' | 'knowledge' | 'archive' | 'configVersion'
> & {
  profiles?: ModelProfileInput[]
  search?: SearchSettingsInput
  knowledge?: KnowledgeSettingsInput
  archive?: Partial<ArchiveSettings>
  apiKeyWrites?: ApiKeyWrite[]
  webSearchApiKeyWrite?: { apiKey: string }
}

/**
 * 解析渲染层最终展示语言（AC-35）：
 * - 显式 zh-CN / en-US 原样返回
 * - system 时按系统语言前缀匹配：zh* -> zh-CN，en* -> en-US，其余回退 zh-CN
 * - 解析结果只用于界面展示，不回写设置
 */
export function resolveUiLanguage(
  setting: UiLanguageSetting,
  systemLocale?: string | null,
): ResolvedUiLanguage {
  if (setting === 'zh-CN' || setting === 'en-US') {
    return setting
  }
  const normalized = (systemLocale ?? '').trim().toLowerCase()
  if (normalized.startsWith('en')) {
    return 'en-US'
  }
  if (normalized.startsWith('zh')) {
    return 'zh-CN'
  }
  return 'zh-CN'
}

/**
 * 将语言代码或常见语言名称映射到内置 8 种原生提示词语言之一；无法匹配时返回 null。
 */
export function matchPromptLocale(raw?: string | null): PromptLocale | null {
  const normalized = (raw ?? '').trim().toLowerCase().replace(/_/g, '-')
  if (!normalized) return null

  if (
    normalized === 'zh-tw' ||
    normalized === 'zh-hk' ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-hant') ||
    normalized === '繁體中文' ||
    normalized === '繁体中文' ||
    normalized === 'traditional chinese'
  ) {
    return 'zh-TW'
  }
  if (
    normalized === 'zh' ||
    normalized.startsWith('zh-') ||
    normalized === '简体中文' ||
    normalized === '中文' ||
    normalized === 'simplified chinese' ||
    normalized === 'chinese'
  ) {
    return 'zh-CN'
  }
  if (
    normalized === 'en' ||
    normalized.startsWith('en-') ||
    normalized === 'english' ||
    normalized === '英语' ||
    normalized === '英文'
  ) {
    return 'en-US'
  }
  if (
    normalized === 'ja' ||
    normalized.startsWith('ja-') ||
    normalized === 'jp' ||
    normalized === '日本語' ||
    normalized === 'japanese' ||
    normalized === '日语' ||
    normalized === '日文'
  ) {
    return 'ja-JP'
  }
  if (
    normalized === 'ko' ||
    normalized.startsWith('ko-') ||
    normalized === 'kr' ||
    normalized === '한국어' ||
    normalized === 'korean' ||
    normalized === '韩语' ||
    normalized === '韩文'
  ) {
    return 'ko-KR'
  }
  if (
    normalized === 'fr' ||
    normalized.startsWith('fr-') ||
    normalized === 'français' ||
    normalized === 'francais' ||
    normalized === 'french' ||
    normalized === '法语' ||
    normalized === '法文'
  ) {
    return 'fr-FR'
  }
  if (
    normalized === 'de' ||
    normalized.startsWith('de-') ||
    normalized === 'deutsch' ||
    normalized === 'german' ||
    normalized === '德语' ||
    normalized === '德文'
  ) {
    return 'de-DE'
  }
  if (
    normalized === 'es' ||
    normalized.startsWith('es-') ||
    normalized === 'español' ||
    normalized === 'espanol' ||
    normalized === 'spanish' ||
    normalized === '西班牙语' ||
    normalized === '西语'
  ) {
    return 'es-ES'
  }
  return null
}

/**
 * 解析最终用于模型回答的目标语言标识：
 * - 显式配置（非空且非 auto）按用户配置返回
 * - auto 时跟随显式界面语言；界面语言为 system 时按系统 locale 解析（支持任意系统语言，缺失时回退 zh-CN）
 */
export function resolveAnswerLanguage(
  answerLanguage: string | null | undefined,
  uiLanguage: UiLanguageSetting,
  systemLocale?: string | null,
): string {
  const trimmed = (answerLanguage ?? '').trim()
  if (trimmed && trimmed.toLowerCase() !== 'auto') {
    return trimmed
  }
  if (uiLanguage === 'zh-CN' || uiLanguage === 'en-US') {
    return uiLanguage
  }
  const sysTrimmed = (systemLocale ?? '').trim()
  if (!sysTrimmed) {
    return 'zh-CN'
  }
  return matchPromptLocale(sysTrimmed) ?? sysTrimmed
}

/**
 * 根据目标回答语言选择提示词本地化模板语言：
 * - 命中内置 8 种语言时使用对应原生提示词模板
 * - 其他自定义语言回退至 en-US 英文约束底座，并配合显式目标语言指令输出
 */
export function resolvePromptLocale(answerLanguage?: string | null): PromptLocale {
  const trimmed = (answerLanguage ?? '').trim()
  if (!trimmed) return 'zh-CN'
  return matchPromptLocale(trimmed) ?? 'en-US'
}

/**
 * 校验 Obsidian 子目录相对路径：禁止绝对路径、盘符前缀与任何 `..` 路径穿越段。
 */
export function isValidObsidianRelativeFolder(folder: string): boolean {
  const trimmed = folder.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false
  if (/^[a-zA-Z]:/.test(trimmed)) return false
  const segments = trimmed.split(/[/\\]+/)
  return segments.every((rawSeg) => {
    const seg = rawSeg.trim()
    return seg !== '' && seg !== '.' && seg !== '..'
  })
}

/**
 * 校验 Obsidian 文件名模板：必须包含 {{term}}，扩展名固定为 .md，且不含路径分隔符。
 */
export function isValidObsidianFileNameTemplate(template: string): boolean {
  const trimmed = template.trim()
  if (!trimmed.includes('{{term}}')) return false
  if (!trimmed.endsWith('.md')) return false
  if (trimmed.includes('/') || trimmed.includes('\\')) return false
  return true
}

/**
 * 从明文密钥提取末四位（密钥长度不足 4 位时按全部字符展示，空串返回 null）。
 */
export function extractApiKeyLastFour(rawKey: string): string | null {
  const trimmed = rawKey.trim()
  if (!trimmed) return null
  return trimmed.slice(-4)
}
