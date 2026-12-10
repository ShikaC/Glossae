/**
 * renderer 可用的纯领域规则重导出门面，严禁在此复制业务逻辑。
 * 遵循 PROJECT-SPEC.md 8.2 与 8.3。
 */
export {
  ACTION_IDS,
  ACTION_REGISTRY,
  getActionCapabilities,
  getActionDefinition,
  isModelActionId,
  isShortTranslationTerm,
  MODEL_ACTION_CAPABILITIES,
  MODEL_ACTION_IDS,
  type ActionCapabilities,
} from '../core/actions/index'
export {
  extractStreamingAnswerPreview,
  extractStreamingCoreMeaning,
  formatReadableAnswerText,
} from '../core/answer/index'
export {
  buildFullscreenDisplayRect,
  buildSingleDisplayRectFromDip,
  splitSelectionAcrossDisplays,
} from '../core/capture/index'
export {
  codePointLength,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  DOCUMENT_ANCHOR_LENGTH,
  estimateTokens,
  LONG_SELECTION_THRESHOLD,
} from '../core/context/index'
export {
  buildDedupeKey,
  extractSiteTagFromUrl,
  normalizeDomain,
  normalizeSite,
  normalizeTerm,
  parseDomainTags,
  parseSiteTags,
  sanitizeFileNameSegment,
} from '../core/glossary/index'
export {
  buildObsidianCandidateFileNames,
  renderNewObsidianNote,
  renderObsidianSubfolder,
} from '../core/glossary/obsidian'
export {
  canPurgeDraft,
  DEFAULT_DRAFT_RETENTION_DAYS,
  DRAFT_BATCH_LIMIT,
  DRAFT_QUEUE_LIMIT,
  DRAFT_STATUSES,
  evaluateDraftRejectability,
  validateDraftReview,
} from '../core/review/index'
export {
  aggregateModelUsage,
  buildOrderedModelFailoverChain,
  createEmptyModelUsageStats,
  decideTextRoute,
  extractUrlFromSelection,
  formatTokenCount,
  MIN_AVAILABLE_CONTEXT_WINDOW,
  MODEL_PROFILE_DEFAULTS,
  splitDocumentIntoSegments,
  validateModelProfileInput,
} from '../core/routing/index'
export {
  BUILTIN_SEARCH_ENGINES,
  createDefaultSearchEngines,
  pickEffectiveSearchEngine,
  resolveSearchUrl,
  validateSearchTemplate,
} from '../core/search/index'
export {
  CURRENT_CONFIG_VERSION,
  DEFAULT_ANSWER_LANGUAGE,
  DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
  extractApiKeyLastFour,
  isValidObsidianFileNameTemplate,
  isValidObsidianRelativeFolder,
  matchPromptLocale,
  resolveAnswerLanguage,
  resolvePromptLocale,
  resolveUiLanguage,
  SUPPORTED_PROMPT_LOCALES,
} from '../core/settings/index'
