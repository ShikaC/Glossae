/**
 * 跨进程共享 DTO 与领域类型统一出口。
 * renderer 与 preload 通过本模块消费类型，禁止直接导入 src/core。
 */
export type { ActionDefinition, ActionId, AnswerKind, ModelActionId } from '../core/actions/index'
export type {
  ActionRequest,
  AiDeltaPayload,
  AiDonePayload,
  AiErrorPayload,
  AiStartedPayload,
  AnswerPayload,
  Confidence,
  ConversationSession,
  ConversationTurn,
  DegradationReason,
  FollowUpInput,
  FollowUpRequest,
  RequestKind,
  ResultOpenPayload,
  StreamingAnswerPreview,
  WebSourceRef,
} from '../core/answer/index'
export type {
  CaptureCompletion,
  CaptureDisplayRect,
  CaptureMode,
  CaptureResult,
  CaptureSelection,
  CaptureSession,
  DisplayGeometry,
} from '../core/capture/index'
export type {
  AllocatedContextLayers,
  ContextLayerPatch,
  ContextLayers,
  ContextMode,
  ContextOrigin,
  ContextSnapshot,
  ContextUpdatePayload,
  Rect,
  ResultContextView,
  ResultPreparationReason,
  ResultPreparationState,
  SelectionSnapshot,
} from '../core/context/index'
export type {
  ArchivedConversationOrigin,
  ArchivedConversationRecord,
  ArchivedConversationSummary,
  ArchivedConversationTurn,
  WorkspaceView,
} from '../core/conversations/index'
export type { AppError, ErrorCode } from '../core/errors'
export type { GlossaryEntry, Occurrence, Revision } from '../core/glossary/index'
export type {
  ProviderDelta,
  ProviderMessage,
  ProviderRequest,
  ProviderTestResult,
} from '../core/ports/index'
export type {
  DraftEntry,
  DraftEntryView,
  DraftKind,
  DraftPatch,
  DraftReview,
  DraftSkipReason,
  DraftSkipReasonCode,
  DraftStatus,
  MergeMode,
  ReviewErrorField,
  ReviewFieldError,
  SinkErrorCode,
  SinkReport,
  SinkReportItem,
  SinkRetryRecord,
  SinkRetryTargetState,
  SinkTarget,
  SinkTargetErrorCode,
  SinkTargetStatus,
} from '../core/review/index'
export type {
  ModelProfile,
  ModelProfileInput,
  ModelProfileView,
  ModelProtocol,
  ModelUsageStats,
  TextRouteDecision,
  TextRouteStrategy,
} from '../core/routing/index'
export type { SearchEngine, SearchState } from '../core/search/index'
export type {
  ApiKeyWrite,
  AppSettings,
  AppSettingsView,
  ArchiveSettings,
  ContextSettings,
  KnowledgeOpenState,
  KnowledgeSettings,
  KnowledgeStatus,
  ObsidianSettings,
  PermissionState,
  PermissionStatus,
  PersistedSettings,
  ResolvedUiLanguage,
  RuntimeConfigView,
  SearchRuntimeView,
  SearchSettings,
  SearchSettingsInput,
  SearchSettingsView,
  SecretRecord,
  SelectionTriggerMode,
  SettingsPatch,
  SettingsSection,
  ShortcutSettings,
  ThemeSetting,
  UiLanguageSetting,
  WebSearchMode,
  WebSearchProvider,
  WebSearchRuntimeView,
  WebSearchSettings,
  WebSearchSettingsInput,
  WebSearchSettingsView,
  WebSearchTrigger,
} from '../core/settings/index'

/**
 * 本机已安装应用元数据（供“排除应用列表”图标+名称可视化选择使用）。
 */
export interface InstalledAppInfo {
  name: string
  fsName: string
  bundleId?: string
  value: string
  iconDataUrl?: string
  isSystemUtility?: boolean
}
