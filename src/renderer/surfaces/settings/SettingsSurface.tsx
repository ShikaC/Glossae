import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  aggregateModelUsage,
  buildOrderedModelFailoverChain,
  DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
  formatTokenCount,
  MODEL_PROFILE_DEFAULTS,
} from '@contracts/facade'
import type {
  AppError,
  AppSettingsView,
  ArchivedConversationSummary,
  InstalledAppInfo,
  ModelProfileInput,
  ModelProfileView,
  ModelUsageStats,
  PermissionState,
  PermissionStatus,
  SettingsPatch,
  SettingsSection,
} from '@contracts/types'
import { ConfirmDialog } from '@renderer/components/ConfirmDialog'
import { DropdownSelect } from '@renderer/components/DropdownSelect'
import { normalizeAcceleratorForCompare } from '@contracts/settings'
import { getMessages } from '@renderer/i18n/index'
import { applyDocumentTheme, getSystemPrefersDark, useDocumentTheme } from '@renderer/theme'
import { getUiErrorMessage } from '@renderer/utils/errors'
import { formatArchiveCategoryLabel } from '@renderer/utils/formatters'
import { ModelEditorModal } from './ModelEditorModal'
import {
  ANSWER_LANGUAGE_PRESETS,
  CONTEXT_BUDGET_PRESETS,
  DRAFT_RETENTION_PRESETS,
  formatAcceleratorForDisplay,
  formatKeyboardEventToAccelerator,
  OBSIDIAN_FILENAME_PRESETS,
  OCR_LANGUAGE_OPTIONS,
  TRANSLATION_LANGUAGE_PRESETS,
} from './presets'
import styles from './SettingsSurface.module.css'

/**
 * 7 分区双语设置窗口（通用 / 模型 / 语境 / 搜索 / 知识库 / 快捷键 / 关于）。
 * - 统一采用低手打交互：语言、模型服务商、token 档位、OCR 语言、保留天数、快捷键均以选择/勾选/录制为主
 * - 模型列表采用紧凑摘要行，新增与修改在独立弹窗内完成并统一校验与落盘
 * - 严格隔离 secrets：只读写 AppSettingsView 与 apiKeyWrites，不持有明文密钥副本
 */

const SECTIONS: readonly SettingsSection[] = [
  'general',
  'model',
  'context',
  'search',
  'knowledge',
  'conversations',
  'shortcuts',
  'about',
]

const OBSIDIAN_TEMPLATE_PREVIEW = `---
term: "{{term}}"
domain: "{{domain}}"
confidence: "high"
updated: "2026-12-01T00:00:00.000Z"
source_url: "https://example.com"
---

<!-- glossae:begin -->
# {{term}}

## 核心含义
...

## 证据来源
- ...
<!-- glossae:end -->`

function toProfileInput(profile: ModelProfileView): ModelProfileInput {
  const { apiKeyLastFour: _lastFour, ...input } = profile
  void _lastFour
  return input
}

function formatPermissionBadge(
  state: PermissionState,
  isZh: boolean,
): { label: string; dotClass: string; badgeClass: string } {
  switch (state) {
    case 'granted':
      return {
        label: isZh ? '已授权' : 'Granted',
        dotClass: styles.dotOk!,
        badgeClass: styles.badgeOk!,
      }
    case 'denied':
      return {
        label: isZh ? '未授权' : 'Not Granted',
        dotClass: styles.dotWarn!,
        badgeClass: styles.badgeWarn!,
      }
    case 'notRequired':
      return {
        label: isZh ? '无需授权' : 'Not Required',
        dotClass: styles.dotOk!,
        badgeClass: '',
      }
    default:
      return {
        label: isZh ? '未知' : 'Unknown',
        dotClass: styles.dotNeutral!,
        badgeClass: '',
      }
  }
}

type ShortcutField = 'triggerToolbar' | 'capture' | 'closePanel'

export interface SettingsSurfaceProps {
  requestedSection?: SettingsSection
  externalTheme?: AppSettingsView['theme']
  onSectionChange?: (section: SettingsSection) => void
  onSettingsChanged?: (view: AppSettingsView) => void
}

export function SettingsSurface({
  requestedSection,
  externalTheme,
  onSectionChange,
  onSettingsChanged,
}: SettingsSurfaceProps = {}) {
  const [settings, setSettings] = useState<AppSettingsView | null>(null)
  const [permissions, setPermissions] = useState<PermissionStatus | null>(null)
  const [internalSection, setInternalSection] = useState<SettingsSection>(
    requestedSection ?? 'general',
  )
  const [recordingShortcut, setRecordingShortcut] = useState<ShortcutField | null>(null)
  const section: SettingsSection = requestedSection ?? internalSection

  const selectSection = useCallback(
    (next: SettingsSection) => {
      setRecordingShortcut(null)
      setInternalSection(next)
      onSectionChange?.(next)
    },
    [onSectionChange],
  )
  const [statusMessage, setStatusMessage] = useState<{
    id: number
    kind: 'success' | 'error'
    text: string
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const savingCountRef = useRef(0)
  const syncEpochRef = useRef(0)
  const testSeqRef = useRef(0)
  const usageSeqRef = useRef(0)
  const archivedSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  /** 仅保存最后一份经服务端确认持久化的设置快照，确保失败回滚与串行补丁不受未保存草稿或乐观态污染 */
  const settingsRef = useRef<AppSettingsView | null>(null)
  const onSettingsChangedRef = useRef(onSettingsChanged)
  useEffect(() => {
    onSettingsChangedRef.current = onSettingsChanged
  }, [onSettingsChanged])

  // 模型编辑弹窗与测试拉取到的可用模型 ID 缓存
  const [editingModal, setEditingModal] = useState<{
    mode: 'create' | 'edit'
    profile: ModelProfileView
  } | null>(null)
  const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({})
  const [modelUsage, setModelUsage] = useState<Record<string, ModelUsageStats>>({})
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string
    description: string
    confirmLabel: string
    onConfirm: () => Promise<void>
  } | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [archivedSearch, setArchivedSearch] = useState('')
  const [draggingProfileId, setDraggingProfileId] = useState<string | null>(null)
  const [dragOverProfileId, setDragOverProfileId] = useState<string | null>(null)
  const [archivedConversations, setArchivedConversations] = useState<ArchivedConversationSummary[]>(
    [],
  )

  // 低频自定义输入与本机已安装应用筛选状态
  const [customAnswerLangMode, setCustomAnswerLangMode] = useState(false)
  const [customTargetLangMode, setCustomTargetLangMode] = useState(false)
  const [installedApps, setInstalledApps] = useState<InstalledAppInfo[]>([])
  const [loadingInstalledApps, setLoadingInstalledApps] = useState(false)
  const [installedAppsLoaded, setInstalledAppsLoaded] = useState(false)
  const [excludedAppQuery, setExcludedAppQuery] = useState('')
  const [showSystemUtilities, setShowSystemUtilities] = useState(false)
  const [customBudgetMode, setCustomBudgetMode] = useState(false)
  const [customFilenameMode, setCustomFilenameMode] = useState(false)
  const [showAddEngineForm, setShowAddEngineForm] = useState(false)
  const [customEngineName, setCustomEngineName] = useState('')
  const [customEngineTemplate, setCustomEngineTemplate] = useState('')
  const [webSearchApiKeyInput, setWebSearchApiKeyInput] = useState('')
  const [testingWebSearch, setTestingWebSearch] = useState(false)

  const isMac = window.glossae.getMeta().platform === 'darwin'

  const showToast = useCallback((kind: 'success' | 'error', text: string): void => {
    setStatusMessage({ id: Date.now(), kind, text })
  }, [])

  useEffect(() => {
    if (!statusMessage) return
    const timer = window.setTimeout(() => {
      setStatusMessage((prev) => (prev?.id === statusMessage.id ? null : prev))
    }, 4500)
    return () => window.clearTimeout(timer)
  }, [statusMessage])

  const refreshModelUsage = useCallback(async () => {
    const seq = ++usageSeqRef.current
    try {
      const res = await window.glossae.invoke('model:getUsage')
      if (!mountedRef.current || usageSeqRef.current !== seq) return
      setModelUsage(res.byProfile)
    } catch {
      // 忽略用量读取瞬时异常
    }
  }, [])

  const refreshArchivedConversations = useCallback(async () => {
    const seq = ++archivedSeqRef.current
    try {
      const list = await window.glossae.invoke('conversations:list', { archived: true })
      if (!mountedRef.current || archivedSeqRef.current !== seq) return
      setArchivedConversations(list)
    } catch {
      // 忽略归档列表瞬时读取异常
    }
  }, [])

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const [view, perm, usageRes, archivedList] = await Promise.all([
          window.glossae.invoke('settings:get'),
          window.glossae.invoke('permission:status'),
          window.glossae.invoke('model:getUsage'),
          window.glossae.invoke('conversations:list', { archived: true }),
        ])
        if (!active) return
        settingsRef.current = view
        setSettings(view)
        setPermissions(perm)
        setModelUsage(usageRes.byProfile)
        setArchivedConversations(archivedList)
        setCustomAnswerLangMode(
          !ANSWER_LANGUAGE_PRESETS.some((p) => p.value === view.answerLanguage),
        )
        setCustomTargetLangMode(
          !TRANSLATION_LANGUAGE_PRESETS.some((p) => p.value === view.translationTargetLanguage),
        )
        setCustomBudgetMode(
          !CONTEXT_BUDGET_PRESETS.some((p) => p.value === view.context.budgetTokens),
        )
        setCustomFilenameMode(
          !OBSIDIAN_FILENAME_PRESETS.some(
            (p) => p.value === view.knowledge.obsidian.fileNameTemplate,
          ),
        )
      } catch (err) {
        if (!active) return
        const appErr = err as AppError
        showToast('error', appErr.message || '加载设置失败')
      }
    }
    void load()

    const unsubscribe = window.glossae.on('settings:navigate', ({ section: nextSection }) => {
      selectSection(nextSection)
    })

    const unsubscribeConversations = window.glossae.on('conversations:changed', () => {
      void refreshArchivedConversations()
    })

    // 跨窗口运行时配置变更时（如搜索窗首次选定默认引擎、侧边栏切换主题）刷新最新设置快照，
    // 通过单调 syncEpochRef 与同步队列深度 savingCountRef 防止慢返回的旧快照回滚刚落盘的设置
    const unsubscribeRuntimeConfig = window.glossae.on('app:runtimeConfigChanged', () => {
      if (savingCountRef.current > 0) return
      const reqEpoch = ++syncEpochRef.current
      void window.glossae
        .invoke('settings:get')
        .then((fresh) => {
          if (!active || savingCountRef.current > 0 || syncEpochRef.current !== reqEpoch) return
          settingsRef.current = fresh
          setSettings(fresh)
          setCustomAnswerLangMode(
            !ANSWER_LANGUAGE_PRESETS.some((p) => p.value === fresh.answerLanguage),
          )
          setCustomTargetLangMode(
            !TRANSLATION_LANGUAGE_PRESETS.some((p) => p.value === fresh.translationTargetLanguage),
          )
          onSettingsChangedRef.current?.(fresh)
        })
        .catch(() => undefined)
    })

    const onFocus = () => {
      void refreshModelUsage()
      void refreshArchivedConversations()
    }
    window.addEventListener('focus', onFocus)

    return () => {
      active = false
      unsubscribe()
      unsubscribeConversations()
      unsubscribeRuntimeConfig()
      window.removeEventListener('focus', onFocus)
    }
  }, [showToast, refreshModelUsage, refreshArchivedConversations, selectSection])

  useEffect(() => {
    let active = true
    if (section === 'conversations') {
      const seq = ++archivedSeqRef.current
      void window.glossae
        .invoke('conversations:list', { archived: true })
        .then((list) => {
          if (active && archivedSeqRef.current === seq) setArchivedConversations(list)
        })
        .catch(() => undefined)
      return () => {
        active = false
      }
    }
    if (section !== 'model') return
    const seq = ++usageSeqRef.current
    void window.glossae
      .invoke('model:getUsage')
      .then((res) => {
        if (active && usageSeqRef.current === seq) setModelUsage(res.byProfile)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [section])

  const { locale, t } = useMemo(
    () => getMessages(settings?.language ?? 'system'),
    [settings?.language],
  )
  const isZh = locale === 'zh-CN'

  const refreshInstalledApps = useCallback(async (forceRefresh = false) => {
    setLoadingInstalledApps(true)
    try {
      const list = await window.glossae.invoke(
        'system:listInstalledApps',
        forceRefresh ? { forceRefresh: true } : undefined,
      )
      setInstalledApps(list)
      setInstalledAppsLoaded(true)
    } catch {
      setInstalledAppsLoaded(true)
    } finally {
      setLoadingInstalledApps(false)
    }
  }, [])

  useEffect(() => {
    if (section !== 'general' || installedAppsLoaded) return
    let active = true
    void window.glossae
      .invoke('system:listInstalledApps')
      .then((list) => {
        if (!active) return
        setInstalledApps(list)
        setInstalledAppsLoaded(true)
      })
      .catch(() => {
        if (active) setInstalledAppsLoaded(true)
      })
    return () => {
      active = false
    }
  }, [section, installedAppsLoaded])

  const currentTheme: AppSettingsView['theme'] = externalTheme ?? settings?.theme ?? 'system'
  useDocumentTheme(settings ? currentTheme : undefined)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  const savePatch = useCallback(
    (
      patchOrBuilder: SettingsPatch | ((latest: AppSettingsView) => SettingsPatch | null),
      successMessage?: string,
    ): Promise<boolean> => {
      // 入队时立即递增队列深度与同步纪元，彻底消除连续 patch 间隙 savingCountRef 归零及在途 settings:get 回滚窗口
      savingCountRef.current += 1
      syncEpochRef.current += 1
      setSaving(true)

      const run = async (): Promise<boolean> => {
        try {
          const latest = settingsRef.current
          const patch =
            typeof patchOrBuilder === 'function'
              ? latest
                ? patchOrBuilder(latest)
                : null
              : patchOrBuilder
          if (!patch) return false
          const updated = await window.glossae.invoke('settings:update', patch)
          syncEpochRef.current += 1
          settingsRef.current = updated
          setSettings(updated)
          onSettingsChangedRef.current?.(updated)
          showToast('success', successMessage ?? t.app.saved)
          return true
        } catch (err) {
          // 持久化失败时将本地乐观 UI 状态、文档主题与嵌入父组件外部主题一并回滚至最后一份服务端确认快照
          if (settingsRef.current) {
            setSettings(settingsRef.current)
            applyDocumentTheme(settingsRef.current.theme)
            onSettingsChangedRef.current?.(settingsRef.current)
          }
          const appErr = err as AppError
          showToast('error', `${appErr.code ?? 'ERROR'}: ${appErr.message ?? '保存失败'}`)
          return false
        } finally {
          savingCountRef.current = Math.max(0, savingCountRef.current - 1)
          if (savingCountRef.current === 0) {
            setSaving(false)
          }
        }
      }
      // 串行化设置补丁请求，并在每笔任务轮到执行时基于最新 settingsRef.current 现算 patch，杜绝陈旧闭包覆盖与 API Key 误清
      const chained = saveQueueRef.current.then(run, run)
      saveQueueRef.current = chained.catch(() => false)
      return chained
    },
    [showToast, t.app.saved],
  )

  // 仅在快捷键页签激活时生效快捷键录制，避免切页后捕获监听继续劫持全页按键
  const activeRecordingShortcut = section === 'shortcuts' ? recordingShortcut : null

  // 快捷键按键录制监听
  useEffect(() => {
    if (!activeRecordingShortcut) return
    const field = activeRecordingShortcut

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      // Tab 焦点迁移或焦点已落在非当前录制按钮的其他交互控件上时，自动退出录制并放行原生键盘交互
      const target = e.target as HTMLElement | null
      const onOtherInteractive =
        target !== null &&
        !target.closest('[data-shortcut-recorder]') &&
        Boolean(
          target.closest(
            'button, a, input, textarea, select, [role="combobox"], [role="listbox"], [role="option"], [role="button"]',
          ),
        )
      if (e.key === 'Tab' || onOtherInteractive) {
        setRecordingShortcut(null)
        return
      }
      e.preventDefault()
      e.stopPropagation()

      // 非面板关闭键模式下按单 Esc 退出录制
      if (e.key === 'Escape' && field !== 'closePanel') {
        setRecordingShortcut(null)
        return
      }

      const accel = formatKeyboardEventToAccelerator(e, {
        allowSingleKey: field === 'closePanel',
        isMac,
      })
      if (!accel) return

      // 前置检测全局快捷键冲突（triggerToolbar 与 capture 必须互异），阻止落盘后互相覆盖
      const latestShortcuts = settingsRef.current?.shortcuts
      if (latestShortcuts && (field === 'triggerToolbar' || field === 'capture')) {
        const otherField = field === 'triggerToolbar' ? 'capture' : 'triggerToolbar'
        if (
          normalizeAcceleratorForCompare(accel) ===
          normalizeAcceleratorForCompare(latestShortcuts[otherField])
        ) {
          showToast(
            'error',
            isZh
              ? '该组合键已被另一项全局快捷键占用，请更换其他组合键'
              : 'This shortcut conflicts with another global shortcut',
          )
          return
        }
      }

      setRecordingShortcut(null)
      void savePatch((latest) => ({ shortcuts: { ...latest.shortcuts, [field]: accel } }))
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeRecordingShortcut, isMac, isZh, savePatch, showToast])

  function handleOpenCreateModel(): void {
    const fresh: ModelProfileView = {
      id: crypto.randomUUID(),
      name: isZh ? '新模型' : 'New Model',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: '',
      contextWindow: MODEL_PROFILE_DEFAULTS.contextWindow,
      maxOutputTokens: MODEL_PROFILE_DEFAULTS.maxOutputTokens,
      vision: MODEL_PROFILE_DEFAULTS.vision,
      temperature: MODEL_PROFILE_DEFAULTS.temperature,
      jsonMode: MODEL_PROFILE_DEFAULTS.jsonMode,
      apiKeyLastFour: null,
    }
    setEditingModal({ mode: 'create', profile: fresh })
  }

  function handleOpenEditModel(profile: ModelProfileView): void {
    setEditingModal({ mode: 'edit', profile: { ...profile } })
  }

  async function handleSaveModelModal(params: {
    profile: ModelProfileInput
    apiKey?: string
    clearApiKey?: boolean
  }): Promise<boolean> {
    if (!editingModal) return false

    const isCreate = editingModal.mode === 'create'
    const apiKeyWrites =
      params.clearApiKey === true
        ? [{ profileId: params.profile.id, apiKey: '' }]
        : params.apiKey
          ? [{ profileId: params.profile.id, apiKey: params.apiKey }]
          : []

    const toastMsg = isCreate
      ? isZh
        ? `已新增模型：${params.profile.name}`
        : `Added model: ${params.profile.name}`
      : isZh
        ? `已更新模型：${params.profile.name}`
        : `Updated model: ${params.profile.name}`

    return savePatch((latest) => {
      const nextProfiles: ModelProfileInput[] = isCreate
        ? [...latest.profiles.map(toProfileInput), params.profile]
        : latest.profiles.map((item) =>
            item.id === params.profile.id ? params.profile : toProfileInput(item),
          )
      const nextActiveId =
        isCreate && !latest.activeProfileId ? params.profile.id : latest.activeProfileId
      return {
        profiles: nextProfiles,
        activeProfileId: nextActiveId,
        ...(apiKeyWrites.length > 0 ? { apiKeyWrites } : {}),
      }
    }, toastMsg)
  }

  async function handleDeleteProfile(profile: ModelProfileView): Promise<void> {
    await savePatch(
      (latest) => {
        const orderedRemaining = buildOrderedModelFailoverChain(
          latest.profiles.filter((p) => p.id !== profile.id),
          latest.activeProfileId,
        )
        return {
          profiles: orderedRemaining.map(toProfileInput),
          activeProfileId: orderedRemaining[0]?.id ?? null,
        }
      },
      isZh ? `已删除模型：${profile.name}` : `Deleted model: ${profile.name}`,
    )
  }

  async function handleTestProfile(profileId: string): Promise<void> {
    const seq = ++testSeqRef.current
    setStatusMessage(null)
    try {
      const result = await window.glossae.invoke('model:test', { profileId })
      if (!mountedRef.current || testSeqRef.current !== seq) return
      if (result.ok) {
        const models = result.models ?? []
        if (models.length > 0) {
          setFetchedModels((prev) => ({ ...prev, [profileId]: models }))
        }
        const currentModel =
          settingsRef.current?.profiles.find((p) => p.id === profileId)?.model.trim() ?? ''
        const modelMatched =
          models.length === 0 || (currentModel.length > 0 && models.includes(currentModel))

        if (modelMatched) {
          const countHint =
            models.length > 0
              ? isZh
                ? `，已验证模型可用（共 ${models.length} 个模型）`
                : `, model verified (${models.length} available)`
              : ''
          showToast('success', `OK (${result.latencyMs}ms${countHint})`)
        } else {
          showToast(
            'error',
            isZh
              ? `连接正常（${result.latencyMs}ms），但当前模型 ID「${currentModel}」未出现在服务端可用列表中，请点击“修改”从下拉列表选用正确 ID`
              : `Connected (${result.latencyMs}ms), but model ID "${currentModel}" was not found. Click Edit to pick an available model ID.`,
          )
        }
      } else {
        showToast('error', result.error?.message ?? '测试连接失败')
      }
    } catch (err) {
      if (!mountedRef.current || testSeqRef.current !== seq) return
      const appErr = err as AppError
      showToast('error', appErr.message ?? '测试连接失败')
    }
  }

  function matchesExcludedEntry(appItem: InstalledAppInfo, entry: string): boolean {
    const norm = entry.trim().toLowerCase()
    if (!norm) return false
    return (
      norm === appItem.value.toLowerCase() ||
      norm === appItem.name.toLowerCase() ||
      norm === appItem.fsName.toLowerCase() ||
      (appItem.bundleId ? norm === appItem.bundleId.toLowerCase() : false)
    )
  }

  function isInstalledAppExcluded(appItem: InstalledAppInfo): boolean {
    if (!settings) return false
    return settings.excludedApps.some((entry) => matchesExcludedEntry(appItem, entry))
  }

  async function handleToggleInstalledApp(appItem: InstalledAppInfo): Promise<void> {
    await savePatch((latest) => {
      const excluded = latest.excludedApps.some((entry) => matchesExcludedEntry(appItem, entry))
      const nextList = excluded
        ? latest.excludedApps.filter((entry) => !matchesExcludedEntry(appItem, entry))
        : [...latest.excludedApps, appItem.value]
      return { excludedApps: nextList }
    })
  }

  async function handleAddCustomExcludedFromQuery(raw: string): Promise<void> {
    const trimmed = raw.trim()
    if (!trimmed) return
    let duplicate = false
    const ok = await savePatch((latest) => {
      if (latest.excludedApps.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
        duplicate = true
        return null
      }
      return { excludedApps: [...latest.excludedApps, trimmed] }
    })
    if (duplicate) {
      showToast('error', isZh ? `「${trimmed}」已在排除列表中` : `"${trimmed}" is already excluded`)
      return
    }
    if (ok) {
      setExcludedAppQuery('')
    }
  }

  async function handleRemoveExcludedApp(appName: string): Promise<void> {
    await savePatch((latest) => ({
      excludedApps: latest.excludedApps.filter((item) => item !== appName),
    }))
  }

  async function handleToggleOcrLanguage(langCode: string): Promise<void> {
    let emptyBlocked = false
    await savePatch((latest) => {
      const exists = latest.context.ocrLanguages.includes(langCode)
      const next = exists
        ? latest.context.ocrLanguages.filter((item) => item !== langCode)
        : [...latest.context.ocrLanguages, langCode]
      if (next.length === 0) {
        emptyBlocked = true
        return null
      }
      return {
        context: {
          ...latest.context,
          ocrLanguages: next,
        },
      }
    })
    if (emptyBlocked) {
      showToast('error', isZh ? '至少保留一种 OCR 识别语言' : 'Keep at least one OCR language')
    }
  }

  async function handleRequestPermission(kind: 'accessibility' | 'screen'): Promise<void> {
    try {
      const next = await window.glossae.invoke('permission:request', { kind })
      setPermissions(next)
    } catch {
      // ignore permission request errors
    }
  }

  async function handleRefreshPermissions(): Promise<void> {
    try {
      const next = await window.glossae.invoke('permission:status')
      setPermissions(next)
      showToast(
        'success',
        isZh
          ? '已刷新系统权限状态（若刚勾选辅助功能未立即生效，重启应用即可）'
          : 'Permission status refreshed',
      )
    } catch (err) {
      showToast(
        'error',
        getUiErrorMessage(err, isZh ? '刷新系统权限状态失败' : 'Failed to refresh permissions'),
      )
    }
  }

  async function handlePickVault(): Promise<void> {
    try {
      const res = await window.glossae.invoke('dialog:pickDirectory', { purpose: 'obsidianVault' })
      if (res.path) {
        const pickedPath = res.path
        await savePatch((latest) => ({
          knowledge: {
            ...latest.knowledge,
            obsidian: { ...latest.knowledge.obsidian, vaultPath: pickedPath },
          },
        }))
      }
    } catch (err) {
      showToast('error', getUiErrorMessage(err, isZh ? '选择目录失败' : 'Failed to pick directory'))
    }
  }

  async function handleCopyObsidianTemplate(): Promise<void> {
    await window.glossae.invoke('clipboard:writeText', { text: OBSIDIAN_TEMPLATE_PREVIEW })
    showToast('success', t.app.copied)
  }

  async function handleTestSearchTemplate(): Promise<void> {
    const res = await window.glossae.invoke('search:test', { template: customEngineTemplate })
    if (res.ok) {
      showToast('success', `OK: ${res.resolvedUrl ?? ''}`)
    } else {
      showToast('error', res.error?.message ?? '模板校验失败')
    }
  }

  async function handleAddCustomEngine(): Promise<void> {
    if (!settings) return
    const name = customEngineName.trim()
    const template = customEngineTemplate.trim()
    const check = await window.glossae.invoke('search:test', { template })
    if (!check.ok || !name) {
      showToast('error', !name ? '引擎名称不能为空' : (check.error?.message ?? '模板无效'))
      return
    }
    const newEngineId = crypto.randomUUID()
    const ok = await savePatch((latest) => {
      const maxOrder = latest.search.engines.reduce((m, e) => Math.max(m, e.order), 0)
      return {
        search: {
          engines: [
            ...latest.search.engines,
            {
              id: newEngineId,
              name,
              template,
              builtin: false,
              enabled: true,
              order: maxOrder + 10,
            },
          ],
          activeEngineId: latest.search.activeEngineId,
        },
      }
    })
    if (ok) {
      setCustomEngineName('')
      setCustomEngineTemplate('')
      setShowAddEngineForm(false)
    }
  }

  if (!settings) {
    return (
      <main className={styles.content}>
        <p>{t.app.loading}</p>
      </main>
    )
  }

  const accBadge = permissions ? formatPermissionBadge(permissions.accessibility, isZh) : null
  const screenBadge = permissions ? formatPermissionBadge(permissions.screen, isZh) : null
  const needsSystemPermissions = Boolean(
    permissions &&
    (isMac || permissions.accessibility !== 'notRequired' || permissions.screen !== 'notRequired'),
  )

  const saveWebSearchPatch = (
    patch: Partial<Omit<AppSettingsView['search']['webSearch'], 'apiKeyLastFour'>>,
  ) => {
    void savePatch((latest) => {
      const { apiKeyLastFour: _last, ...restWs } = latest.search.webSearch
      void _last
      return {
        search: {
          engines: latest.search.engines,
          activeEngineId: latest.search.activeEngineId,
          webSearch: { ...restWs, ...patch },
        },
      }
    })
  }

  return (
    <div className={styles.embeddedShell}>
      <header className={styles.embeddedHeader} aria-label="Settings Navigation">
        <div className={styles.embeddedTitleRow}>
          <h1 className={styles.embeddedTitle}>{isZh ? '应用设置' : 'Settings'}</h1>
        </div>
        <nav className={styles.embeddedTabs}>
          {SECTIONS.map((item) => (
            <button
              key={item}
              type="button"
              className={`${styles.embeddedTabBtn} ${section === item ? styles.embeddedTabBtnActive : ''}`}
              onClick={() => selectSection(item)}
            >
              {t.nav[item]}
            </button>
          ))}
        </nav>
      </header>

      <main className={styles.content}>
        {!settings.onboardingCompleted && (
          <section className={styles.banner} aria-label="Onboarding">
            <h2 className={styles.bannerTitle}>{t.onboarding.title}</h2>
            <p className={styles.bannerText}>
              {needsSystemPermissions
                ? t.onboarding.description
                : t.onboarding.descriptionNoPermissions}
            </p>
            <p className={styles.bannerText}>{t.onboarding.privacyNote}</p>
            {needsSystemPermissions && permissions && accBadge && screenBadge && (
              <div className={styles.actions}>
                <span className={`${styles.badge} ${accBadge.badgeClass}`}>
                  <span className={`${styles.dot} ${accBadge.dotClass}`} />
                  {t.onboarding.accessibility}：{accBadge.label}
                </span>
                {permissions.accessibility !== 'granted' &&
                  permissions.accessibility !== 'notRequired' && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm}`}
                      onClick={() => void handleRequestPermission('accessibility')}
                    >
                      {t.onboarding.requestPermission}
                    </button>
                  )}
                <span className={`${styles.badge} ${screenBadge.badgeClass}`}>
                  <span className={`${styles.dot} ${screenBadge.dotClass}`} />
                  {t.onboarding.screenRecording}：{screenBadge.label}
                </span>
                {permissions.screen !== 'granted' && permissions.screen !== 'notRequired' && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    onClick={() => void handleRequestPermission('screen')}
                  >
                    {t.onboarding.requestPermission}
                  </button>
                )}
              </div>
            )}
            <div className={styles.actions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={saving}
                onClick={() => void savePatch({ onboardingCompleted: true })}
              >
                {t.onboarding.complete}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={saving}
                onClick={() => void savePatch({ onboardingCompleted: true })}
              >
                {t.onboarding.skip}
              </button>
            </div>
          </section>
        )}

        {section === 'general' && (
          <>
            {needsSystemPermissions && permissions && accBadge && screenBadge && (
              <section className={styles.card} aria-label="System Permissions">
                <div className={styles.profileHeader}>
                  <h2 className={styles.sectionTitle}>
                    {isZh ? '系统权限' : 'System Permissions'}
                  </h2>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    onClick={() => void handleRefreshPermissions()}
                  >
                    {isZh ? '刷新状态' : 'Refresh Status'}
                  </button>
                </div>
                <span className={styles.hint}>
                  {isZh
                    ? 'macOS 全局划词需要辅助功能权限；截图识字与选区前后文识别需要屏幕录制权限。'
                    : 'macOS global text selection requires Accessibility; screenshot and surrounding context OCR require Screen Recording.'}
                </span>
                <div className={styles.actions}>
                  <span className={`${styles.badge} ${accBadge.badgeClass}`}>
                    <span className={`${styles.dot} ${accBadge.dotClass}`} />
                    {t.onboarding.accessibility}：{accBadge.label}
                  </span>
                  {permissions.accessibility !== 'granted' &&
                    permissions.accessibility !== 'notRequired' && (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSm}`}
                        onClick={() => void handleRequestPermission('accessibility')}
                      >
                        {t.onboarding.requestPermission}
                      </button>
                    )}
                  <span className={`${styles.badge} ${screenBadge.badgeClass}`}>
                    <span className={`${styles.dot} ${screenBadge.dotClass}`} />
                    {t.onboarding.screenRecording}：{screenBadge.label}
                  </span>
                  {permissions.screen !== 'granted' && permissions.screen !== 'notRequired' && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm}`}
                      onClick={() => void handleRequestPermission('screen')}
                    >
                      {t.onboarding.requestPermission}
                    </button>
                  )}
                </div>
              </section>
            )}

            <section className={styles.card}>
              <h2 className={styles.sectionTitle}>{t.nav.general}</h2>

              <div className={styles.fieldRow}>
                <div className={styles.field}>
                  <span className={styles.label}>{t.general.language}</span>
                  <DropdownSelect
                    ariaLabel={t.general.language}
                    value={settings.language}
                    options={[
                      { value: 'system', label: t.general.languageSystem },
                      { value: 'zh-CN', label: t.general.languageZh },
                      { value: 'en-US', label: t.general.languageEn },
                    ]}
                    onChange={(val) => {
                      const nextLang = val as AppSettingsView['language']
                      setSettings({ ...settings, language: nextLang })
                      void savePatch({ language: nextLang })
                    }}
                  />
                </div>

                <div className={styles.field}>
                  <span className={styles.label}>{t.general.answerLanguage}</span>
                  <DropdownSelect
                    ariaLabel={t.general.answerLanguage}
                    value={customAnswerLangMode ? 'custom' : settings.answerLanguage}
                    options={[
                      ...ANSWER_LANGUAGE_PRESETS.map((opt) => ({
                        value: opt.value,
                        label: isZh ? opt.labelZh : opt.labelEn,
                      })),
                      {
                        value: 'custom',
                        label: isZh ? '其他语言代码…' : 'Custom language code…',
                      },
                    ]}
                    onChange={(val) => {
                      if (val === 'custom') {
                        setCustomAnswerLangMode(true)
                      } else {
                        setCustomAnswerLangMode(false)
                        setSettings({ ...settings, answerLanguage: val })
                        void savePatch({ answerLanguage: val })
                      }
                    }}
                  />
                  {customAnswerLangMode && (
                    <div className={styles.inlineRow}>
                      <input
                        className={styles.input}
                        placeholder="e.g. pt-BR"
                        value={settings.answerLanguage}
                        onChange={(e) =>
                          setSettings({ ...settings, answerLanguage: e.target.value })
                        }
                      />
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSm}`}
                        disabled={saving}
                        onClick={() =>
                          void savePatch({
                            answerLanguage: settings.answerLanguage.trim() || 'auto',
                          })
                        }
                      >
                        {t.app.save}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className={styles.fieldRow}>
                <div className={styles.field}>
                  <span className={styles.label}>{t.general.translationTarget}</span>
                  <DropdownSelect
                    ariaLabel={t.general.translationTarget}
                    value={customTargetLangMode ? 'custom' : settings.translationTargetLanguage}
                    options={[
                      ...TRANSLATION_LANGUAGE_PRESETS.map((opt) => ({
                        value: opt.value,
                        label: isZh ? opt.labelZh : opt.labelEn,
                      })),
                      {
                        value: 'custom',
                        label: isZh ? '其他语言代码…' : 'Custom language code…',
                      },
                    ]}
                    onChange={(val) => {
                      if (val === 'custom') {
                        setCustomTargetLangMode(true)
                      } else {
                        setCustomTargetLangMode(false)
                        setSettings({ ...settings, translationTargetLanguage: val })
                        void savePatch({ translationTargetLanguage: val })
                      }
                    }}
                  />
                  {customTargetLangMode && (
                    <div className={styles.inlineRow}>
                      <input
                        className={styles.input}
                        placeholder="e.g. pt-BR"
                        value={settings.translationTargetLanguage}
                        onChange={(e) =>
                          setSettings({ ...settings, translationTargetLanguage: e.target.value })
                        }
                      />
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSm}`}
                        disabled={saving}
                        onClick={() =>
                          void savePatch({
                            translationTargetLanguage:
                              settings.translationTargetLanguage.trim() || 'zh-CN',
                          })
                        }
                      >
                        {t.app.save}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className={styles.checkboxGroupRow}>
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={currentTheme === 'system'}
                    onChange={(e) => {
                      const followSystem = e.target.checked
                      const nextTheme: AppSettingsView['theme'] = followSystem
                        ? 'system'
                        : getSystemPrefersDark()
                          ? 'dark'
                          : 'light'
                      setSettings({ ...settings, theme: nextTheme })
                      onSettingsChanged?.({ ...settings, theme: nextTheme })
                      applyDocumentTheme(nextTheme)
                      void savePatch({ theme: nextTheme })
                    }}
                  />
                  <span>{isZh ? '主题外观跟随系统' : 'Follow system appearance'}</span>
                </label>

                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={settings.launchAtLogin}
                    onChange={(e) => {
                      const nextVal = e.target.checked
                      setSettings({ ...settings, launchAtLogin: nextVal })
                      void savePatch({ launchAtLogin: nextVal })
                    }}
                  />
                  <span>{t.general.launchAtLogin}</span>
                </label>

                <label
                  className={styles.checkboxRow}
                  title={
                    isZh
                      ? '启动后仅驻留菜单栏 / 系统托盘'
                      : 'Start minimized in menu bar / system tray'
                  }
                >
                  <input
                    type="checkbox"
                    checked={settings.silentLaunch}
                    onChange={(e) => {
                      const nextVal = e.target.checked
                      setSettings({ ...settings, silentLaunch: nextVal })
                      void savePatch({ silentLaunch: nextVal })
                    }}
                  />
                  <span>{t.general.silentLaunch}</span>
                </label>
              </div>

              <div className={styles.field}>
                <span className={styles.label}>{t.general.excludedApps}</span>
                <span className={styles.hint}>{t.general.excludedAppsHint}</span>

                {settings.excludedApps.length > 0 && (
                  <div className={styles.chipGroup}>
                    {settings.excludedApps.map((entry) => {
                      const matched = installedApps.find((item) =>
                        matchesExcludedEntry(item, entry),
                      )
                      const displayName = matched?.name ?? entry
                      return (
                        <span key={entry} className={styles.chipTag}>
                          {matched?.iconDataUrl && (
                            <img
                              src={matched.iconDataUrl}
                              alt=""
                              className={styles.chipIcon}
                              aria-hidden="true"
                            />
                          )}
                          <span>{displayName}</span>
                          <button
                            type="button"
                            className={styles.chipRemove}
                            disabled={saving}
                            aria-label={isZh ? `移除 ${displayName}` : `Remove ${displayName}`}
                            onClick={() => void handleRemoveExcludedApp(entry)}
                          >
                            ×
                          </button>
                        </span>
                      )
                    })}
                  </div>
                )}

                <div className={styles.appPickerBox}>
                  <div className={styles.appPickerSearchRow}>
                    <input
                      className={styles.input}
                      aria-label={isZh ? '搜索本机应用' : 'Search installed apps'}
                      placeholder={
                        isZh ? '搜索本机应用名称或包名…' : 'Search installed app name or bundle ID…'
                      }
                      value={excludedAppQuery}
                      onChange={(e) => setExcludedAppQuery(e.target.value)}
                    />
                    <label className={styles.appPickerFilterToggle}>
                      <input
                        type="checkbox"
                        checked={showSystemUtilities}
                        onChange={(e) => setShowSystemUtilities(e.target.checked)}
                      />
                      <span>{isZh ? '显示系统工具' : 'System utilities'}</span>
                    </label>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm}`}
                      disabled={loadingInstalledApps}
                      onClick={() => void refreshInstalledApps(true)}
                    >
                      {loadingInstalledApps
                        ? isZh
                          ? '扫描中…'
                          : 'Scanning…'
                        : isZh
                          ? '刷新列表'
                          : 'Refresh'}
                    </button>
                  </div>

                  {(() => {
                    const q = excludedAppQuery.trim().toLowerCase()
                    const filteredApps = q
                      ? installedApps.filter(
                          (item) =>
                            item.name.toLowerCase().includes(q) ||
                            item.fsName.toLowerCase().includes(q) ||
                            (item.bundleId?.toLowerCase().includes(q) ?? false),
                        )
                      : installedApps.filter(
                          (item) =>
                            showSystemUtilities ||
                            !item.isSystemUtility ||
                            isInstalledAppExcluded(item),
                        )

                    if (!installedAppsLoaded && installedApps.length === 0) {
                      return (
                        <div className={styles.appPickerEmpty}>
                          {isZh ? '正在识别本机已安装应用…' : 'Scanning installed applications…'}
                        </div>
                      )
                    }

                    if (filteredApps.length === 0) {
                      return (
                        <div className={styles.appPickerEmpty}>
                          <span>
                            {q
                              ? isZh
                                ? `未在本机应用列表中找到「${excludedAppQuery.trim()}」`
                                : `No installed app matching "${excludedAppQuery.trim()}"`
                              : isZh
                                ? '暂未识别到本机应用'
                                : 'No installed applications detected'}
                          </span>
                          {q && (
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm}`}
                              disabled={saving}
                              onClick={() =>
                                void handleAddCustomExcludedFromQuery(excludedAppQuery)
                              }
                            >
                              {isZh
                                ? `+ 按名称 / 包名排除「${excludedAppQuery.trim()}」`
                                : `+ Exclude "${excludedAppQuery.trim()}"`}
                            </button>
                          )}
                        </div>
                      )
                    }

                    const hasExactMatch =
                      q.length > 0 &&
                      installedApps.some(
                        (item) =>
                          item.name.toLowerCase() === q ||
                          item.fsName.toLowerCase() === q ||
                          item.value.toLowerCase() === q ||
                          item.bundleId?.toLowerCase() === q,
                      )

                    // 按当前可见应用名称长度（75 分位估算像素宽）结合容器宽度动态适配 2～3 列
                    const estimatedWidths = filteredApps
                      .map((item) => {
                        let px = 0
                        for (const ch of item.name) {
                          px += ch.charCodeAt(0) > 255 ? 13 : 7.5
                        }
                        return px + 68
                      })
                      .sort((a, b) => a - b)
                    const p75Width =
                      estimatedWidths[Math.floor((estimatedWidths.length - 1) * 0.75)] ?? 190
                    const adaptiveColMinPx = Math.max(176, Math.min(252, Math.round(p75Width)))

                    return (
                      <>
                        <div
                          className={styles.appPickerList}
                          style={
                            {
                              '--app-picker-col-min': `${adaptiveColMinPx}px`,
                            } as CSSProperties
                          }
                          role="listbox"
                          aria-multiselectable="true"
                          aria-label={t.general.excludedApps}
                        >
                          {filteredApps.map((appItem) => {
                            const excluded = isInstalledAppExcluded(appItem)
                            const showFsSub =
                              appItem.fsName.toLowerCase() !== appItem.name.toLowerCase()
                            return (
                              <button
                                key={`${appItem.value}:${appItem.fsName}`}
                                type="button"
                                role="option"
                                aria-selected={excluded}
                                disabled={saving}
                                title={
                                  showFsSub ? `${appItem.name} (${appItem.fsName})` : appItem.name
                                }
                                className={`${styles.appPickerItem} ${
                                  excluded ? styles.appPickerItemSelected : ''
                                }`}
                                onClick={() => void handleToggleInstalledApp(appItem)}
                              >
                                <span className={styles.appPickerLeft}>
                                  {appItem.iconDataUrl ? (
                                    <img
                                      src={appItem.iconDataUrl}
                                      alt=""
                                      className={styles.appPickerIcon}
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <span
                                      className={styles.appPickerIconFallback}
                                      aria-hidden="true"
                                    >
                                      {appItem.name.slice(0, 1).toUpperCase()}
                                    </span>
                                  )}
                                  <span className={styles.appPickerNames}>
                                    <span className={styles.appPickerTitle}>{appItem.name}</span>
                                  </span>
                                </span>
                                {excluded && (
                                  <span
                                    className={styles.appPickerStatus}
                                    aria-label={isZh ? '已排除' : 'Excluded'}
                                  >
                                    ✓
                                  </span>
                                )}
                              </button>
                            )
                          })}
                        </div>
                        {q && !hasExactMatch && (
                          <div className={styles.appPickerCustomRow}>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm}`}
                              disabled={saving}
                              onClick={() =>
                                void handleAddCustomExcludedFromQuery(excludedAppQuery)
                              }
                            >
                              {isZh
                                ? `+ 按名称 / 包名排除「${excludedAppQuery.trim()}」`
                                : `+ Exclude "${excludedAppQuery.trim()}"`}
                            </button>
                          </div>
                        )}
                      </>
                    )
                  })()}
                </div>
              </div>
            </section>
          </>
        )}

        {section === 'model' && (
          <>
            {(() => {
              const globalStats = aggregateModelUsage(modelUsage)
              const lastUsedProfile = globalStats.lastUsedProfileId
                ? settings.profiles.find((p) => p.id === globalStats.lastUsedProfileId)
                : null
              const formattedLastUsed = globalStats.lastUsedAt
                ? new Date(globalStats.lastUsedAt).toLocaleString(locale, {
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : isZh
                  ? '尚未使用'
                  : 'Not used yet'

              return (
                <section
                  className={styles.card}
                  aria-label={isZh ? '全局模型使用量' : 'Global Model Usage'}
                >
                  <div className={styles.usageHeader}>
                    <div>
                      <h2 className={styles.sectionTitle}>
                        {isZh ? '全局模型使用量' : 'Global Model Usage'}
                      </h2>
                      <div className={styles.hint}>
                        {globalStats.hasEstimatedTokens
                          ? isZh
                            ? '汇总所有模型的本地累计统计（部分网关未上报 usage 时已自动估算）'
                            : 'Cumulative stats across all models (includes estimates where gateway omits usage)'
                          : isZh
                            ? '汇总所有模型返回的真实 Token 与本地请求累计统计'
                            : 'Cumulative token & request stats across all configured models'}
                      </div>
                    </div>
                    <div className={styles.actions}>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSm}`}
                        onClick={() => void refreshModelUsage()}
                      >
                        {isZh ? '刷新' : 'Refresh'}
                      </button>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSm}`}
                        disabled={globalStats.totalRequests === 0 || confirmBusy}
                        onClick={() =>
                          setPendingConfirm({
                            title: isZh
                              ? '确认清零全局使用量统计？'
                              : 'Reset Global Usage Statistics?',
                            description: isZh
                              ? '此操作将永久清空所有模型已累计的请求次数、成功/失败计数与 Token 消耗记录，且无法恢复。'
                              : 'This permanently clears cumulative requests, success/failure counts, and token usage across all models.',
                            confirmLabel: isZh ? '确认清零' : 'Confirm Reset',
                            onConfirm: async () => {
                              try {
                                usageSeqRef.current += 1
                                await window.glossae.invoke('model:resetUsage', {})
                                setModelUsage({})
                                showToast(
                                  'success',
                                  isZh ? '已清零全局使用量统计' : 'Global usage statistics reset',
                                )
                              } catch (err) {
                                const appErr = err as AppError
                                showToast(
                                  'error',
                                  appErr.message ?? (isZh ? '清零失败' : 'Reset failed'),
                                )
                              }
                            },
                          })
                        }
                      >
                        {isZh ? '清零统计' : 'Reset Stats'}
                      </button>
                    </div>
                  </div>

                  <div className={styles.usageGrid}>
                    <div className={styles.usageMetric}>
                      <span className={styles.usageLabel}>{isZh ? '请求次数' : 'Requests'}</span>
                      <strong className={styles.usageValue}>
                        {globalStats.totalRequests.toLocaleString('en-US')}
                      </strong>
                      <span className={styles.usageSub}>
                        {isZh
                          ? `成功 ${globalStats.successRequests} · 失败 ${globalStats.failedRequests}`
                          : `OK ${globalStats.successRequests} · Err ${globalStats.failedRequests}`}
                      </span>
                    </div>

                    <div className={styles.usageMetric}>
                      <span className={styles.usageLabel}>
                        {isZh ? '总 Token' : 'Total Tokens'}
                      </span>
                      <strong className={styles.usageValue}>
                        {formatTokenCount(globalStats.totalTokens)}
                      </strong>
                      <span className={styles.usageSub}>
                        {isZh
                          ? `输入 ${formatTokenCount(globalStats.promptTokens)} · 输出 ${formatTokenCount(globalStats.completionTokens)}`
                          : `In ${formatTokenCount(globalStats.promptTokens)} · Out ${formatTokenCount(globalStats.completionTokens)}`}
                      </span>
                    </div>

                    <div className={styles.usageMetric}>
                      <span className={styles.usageLabel}>{isZh ? '最近使用' : 'Last Used'}</span>
                      <strong className={styles.usageValueSm}>{formattedLastUsed}</strong>
                      <span className={styles.usageSub}>
                        {lastUsedProfile
                          ? `${lastUsedProfile.name} (${lastUsedProfile.model})`
                          : isZh
                            ? `已配置 ${settings.profiles.length} 个模型`
                            : `${settings.profiles.length} configured`}
                      </span>
                    </div>
                  </div>
                </section>
              )
            })()}

            <section className={styles.card}>
              <div className={styles.profileHeader}>
                <h2 className={styles.sectionTitle}>{t.model.profilesTitle}</h2>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={handleOpenCreateModel}
                >
                  {t.model.addProfile}
                </button>
              </div>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={settings.streamOutput}
                  onChange={(e) => {
                    const nextStream = e.target.checked
                    setSettings({ ...settings, streamOutput: nextStream })
                    void savePatch({ streamOutput: nextStream })
                  }}
                />
                <span>
                  {isZh
                    ? '流式输出（生成过程中逐字实时展示回答；关闭后等待整段完成后一次显示）'
                    : 'Streaming output (display answer incrementally while generating)'}
                </span>
              </label>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={settings.deepThinking}
                  onChange={(e) => {
                    const nextThinking = e.target.checked
                    setSettings({ ...settings, deepThinking: nextThinking })
                    void savePatch({ deepThinking: nextThinking })
                  }}
                />
                <span>
                  {isZh
                    ? '深度思考模式（关闭后向 DeepSeek 等支持思考切换的模型请求快速直出答案；开启后展示完整思考过程）'
                    : 'Deep thinking mode (disable for faster direct answers on thinking-capable models like DeepSeek)'}
                </span>
              </label>

              <p className={styles.hint} style={{ margin: 0 }}>
                {isZh
                  ? '默认按列表顺序从 #1 开始依次向下尝试，当前模型失败时自动尝试下一个模型；拖动模型卡片可调整调用顺序。'
                  : 'Models are tried sequentially starting from #1 downward; drag cards to reorder.'}
              </p>

              {settings.profiles.length === 0 ? (
                <p className={styles.hint}>{t.model.emptyProfiles}</p>
              ) : (
                <div className={styles.modelList}>
                  {buildOrderedModelFailoverChain(settings.profiles, settings.activeProfileId).map(
                    (profile, idx, ordered) => {
                      const isFirst = idx === 0
                      const rowUsage = modelUsage[profile.id]
                      const isDragging = draggingProfileId === profile.id
                      const isDragOver =
                        dragOverProfileId === profile.id && draggingProfileId !== profile.id
                      const canDrag = ordered.length > 1 && !saving

                      const commitReorder = (fromId: string, toId: string) => {
                        if (fromId === toId) return
                        const fromIdx = ordered.findIndex((p) => p.id === fromId)
                        const toIdx = ordered.findIndex((p) => p.id === toId)
                        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
                        const nextOrdered = [...ordered]
                        const [moved] = nextOrdered.splice(fromIdx, 1)
                        if (!moved) return
                        nextOrdered.splice(toIdx, 0, moved)

                        const nextActiveId = nextOrdered[0]?.id ?? null
                        setSettings({
                          ...settings,
                          profiles: nextOrdered,
                          activeProfileId: nextActiveId,
                        })
                        void savePatch(
                          (latest) => {
                            const latestOrdered = buildOrderedModelFailoverChain(
                              latest.profiles,
                              latest.activeProfileId,
                            )
                            const lFromIdx = latestOrdered.findIndex((p) => p.id === fromId)
                            const lToIdx = latestOrdered.findIndex((p) => p.id === toId)
                            if (lFromIdx < 0 || lToIdx < 0 || lFromIdx === lToIdx) return null
                            const [lMoved] = latestOrdered.splice(lFromIdx, 1)
                            if (!lMoved) return null
                            latestOrdered.splice(lToIdx, 0, lMoved)
                            const latestInputs: ModelProfileInput[] =
                              latestOrdered.map(toProfileInput)
                            return {
                              profiles: latestInputs,
                              activeProfileId: latestInputs[0]?.id ?? null,
                            }
                          },
                          isZh ? '已更新模型调用顺序' : 'Model order updated',
                        )
                      }

                      return (
                        <div
                          key={profile.id}
                          draggable={canDrag}
                          onDragStart={(e) => {
                            if (!canDrag) return
                            setDraggingProfileId(profile.id)
                            e.dataTransfer.effectAllowed = 'move'
                            e.dataTransfer.setData('text/plain', profile.id)
                          }}
                          onDragOver={(e) => {
                            if (!draggingProfileId || draggingProfileId === profile.id) return
                            e.preventDefault()
                            e.dataTransfer.dropEffect = 'move'
                            if (dragOverProfileId !== profile.id) {
                              setDragOverProfileId(profile.id)
                            }
                          }}
                          onDragLeave={(e) => {
                            if (
                              dragOverProfileId === profile.id &&
                              !e.currentTarget.contains(e.relatedTarget as Node | null)
                            ) {
                              setDragOverProfileId(null)
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault()
                            const sourceId =
                              draggingProfileId || e.dataTransfer.getData('text/plain')
                            setDraggingProfileId(null)
                            setDragOverProfileId(null)
                            if (sourceId) {
                              commitReorder(sourceId, profile.id)
                            }
                          }}
                          onDragEnd={() => {
                            setDraggingProfileId(null)
                            setDragOverProfileId(null)
                          }}
                          className={`${styles.modelRow} ${isFirst ? styles.modelRowActive : ''} ${canDrag ? styles.modelRowDraggable : ''} ${isDragging ? styles.modelRowDragging : ''} ${isDragOver ? styles.modelRowDragOver : ''}`}
                        >
                          {ordered.length > 1 && (
                            <span
                              className={styles.dragHandle}
                              title={isZh ? '拖动调整调用顺序' : 'Drag to reorder'}
                              aria-hidden="true"
                            >
                              <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor">
                                <circle cx="3.5" cy="3.5" r="1.2" />
                                <circle cx="8.5" cy="3.5" r="1.2" />
                                <circle cx="3.5" cy="8" r="1.2" />
                                <circle cx="8.5" cy="8" r="1.2" />
                                <circle cx="3.5" cy="12.5" r="1.2" />
                                <circle cx="8.5" cy="12.5" r="1.2" />
                              </svg>
                            </span>
                          )}
                          <div className={styles.modelInfo}>
                            <div className={styles.modelTitleRow}>
                              <span
                                className={`${styles.badge} ${isFirst ? styles.badgeActive : ''}`}
                              >
                                #{idx + 1}
                              </span>
                              <span className={styles.modelName}>{profile.name}</span>
                              <span className={styles.badge}>
                                {profile.protocol === 'openai' ? 'OpenAI' : 'Anthropic'}
                              </span>
                              <span
                                className={`${styles.badge} ${profile.apiKeyLastFour ? styles.badgeOk : styles.badgeWarn}`}
                              >
                                {profile.apiKeyLastFour
                                  ? `••••${profile.apiKeyLastFour}`
                                  : t.model.apiKeyNotSet}
                              </span>
                            </div>
                            <div className={styles.modelMeta}>
                              <code className={styles.modelIdCode}>{profile.model}</code>
                              <span>·</span>
                              <span>{Math.round(profile.contextWindow / 1024)}K ctx</span>
                              {rowUsage && rowUsage.totalRequests > 0 && (
                                <>
                                  <span>·</span>
                                  <span>
                                    {isZh
                                      ? `${rowUsage.totalRequests} 次请求 · ${formatTokenCount(rowUsage.totalTokens)} tok`
                                      : `${rowUsage.totalRequests} req · ${formatTokenCount(rowUsage.totalTokens)} tok`}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className={styles.actions}>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm}`}
                              onClick={() => void handleTestProfile(profile.id)}
                            >
                              {t.model.testConnection}
                            </button>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm}`}
                              onClick={() => handleOpenEditModel(profile)}
                            >
                              {isZh ? '修改' : 'Edit'}
                            </button>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm} ${styles.btnDanger}`}
                              disabled={saving}
                              onClick={() =>
                                setPendingConfirm({
                                  title: isZh
                                    ? `确认删除模型「${profile.name}」？`
                                    : `Delete "${profile.name}"?`,
                                  description: isZh
                                    ? `将移除模型配置「${profile.name}」（${profile.model}）及其本地加密保存的 API 密钥，且无法恢复。`
                                    : `Removes model "${profile.name}" (${profile.model}) and its locally encrypted API key.`,
                                  confirmLabel: isZh ? '确认删除' : 'Confirm Delete',
                                  onConfirm: async () => {
                                    await handleDeleteProfile(profile)
                                  },
                                })
                              }
                            >
                              {t.app.delete}
                            </button>
                          </div>
                        </div>
                      )
                    },
                  )}
                </div>
              )}
            </section>
          </>
        )}

        {section === 'context' && (
          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>{t.nav.context}</h2>

            <div className={styles.field}>
              <span className={styles.label}>{t.context.budgetTokens}</span>
              <DropdownSelect
                ariaLabel={t.context.budgetTokens}
                value={customBudgetMode ? 'custom' : String(settings.context.budgetTokens)}
                options={[
                  ...CONTEXT_BUDGET_PRESETS.map((opt) => ({
                    value: String(opt.value),
                    label: isZh ? opt.labelZh : opt.labelEn,
                  })),
                  { value: 'custom', label: isZh ? '自定义数值…' : 'Custom value…' },
                ]}
                onChange={(val) => {
                  if (val === 'custom') {
                    setCustomBudgetMode(true)
                  } else {
                    setCustomBudgetMode(false)
                    const nextBudget = Number(val)
                    const nextContext = { ...settings.context, budgetTokens: nextBudget }
                    setSettings({ ...settings, context: nextContext })
                    void savePatch((latest) => ({
                      context: { ...latest.context, budgetTokens: nextBudget },
                    }))
                  }
                }}
              />
              {customBudgetMode && (
                <div className={styles.inlineRow}>
                  <input
                    type="number"
                    min="200"
                    className={styles.input}
                    value={settings.context.budgetTokens}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        context: { ...settings.context, budgetTokens: Number(e.target.value) },
                      })
                    }
                  />
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    disabled={saving}
                    onClick={() => {
                      const targetBudget = settings.context.budgetTokens
                      void savePatch((latest) => ({
                        context: { ...latest.context, budgetTokens: targetBudget },
                      }))
                    }}
                  >
                    {t.app.save}
                  </button>
                </div>
              )}
            </div>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableWindowTitle}
                onChange={(e) => {
                  const checked = e.target.checked
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableWindowTitle: checked },
                  })
                  void savePatch((latest) => ({
                    context: { ...latest.context, enableWindowTitle: checked },
                  }))
                }}
              />
              <span>{t.context.enableWindowTitle}</span>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableSurrounding}
                onChange={(e) => {
                  const checked = e.target.checked
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableSurrounding: checked },
                  })
                  void savePatch((latest) => ({
                    context: { ...latest.context, enableSurrounding: checked },
                  }))
                }}
              />
              <span>{t.context.enableSurrounding}</span>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableUrl}
                onChange={(e) => {
                  const checked = e.target.checked
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableUrl: checked },
                  })
                  void savePatch((latest) => ({
                    context: { ...latest.context, enableUrl: checked },
                  }))
                }}
              />
              <span>{t.context.enableUrl}</span>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableDocument}
                onChange={(e) => {
                  const checked = e.target.checked
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableDocument: checked },
                  })
                  void savePatch((latest) => ({
                    context: { ...latest.context, enableDocument: checked },
                  }))
                }}
              />
              <span>{t.context.enableDocument}</span>
            </label>

            <div className={styles.field}>
              <span className={styles.label}>{isZh ? 'OCR 识别语言' : 'OCR Languages'}</span>
              <div className={styles.chipGroup}>
                {OCR_LANGUAGE_OPTIONS.map((opt) => {
                  const selected = settings.context.ocrLanguages.includes(opt.value)
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={selected}
                      className={`${styles.chip} ${selected ? styles.chipActive : ''}`}
                      onClick={() => void handleToggleOcrLanguage(opt.value)}
                    >
                      {selected ? '✓ ' : ''}
                      {isZh ? opt.labelZh : opt.labelEn}
                    </button>
                  )
                })}
              </div>
            </div>
          </section>
        )}

        {section === 'search' && (
          <>
            <section className={styles.card}>
              <div className={styles.profileHeader}>
                <h2 className={styles.sectionTitle}>
                  {isZh ? 'AI 联网搜索增强（混合模式）' : 'AI Web Search (Hybrid)'}
                </h2>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  disabled={testingWebSearch || settings.search.webSearch.mode === 'off'}
                  onClick={async () => {
                    setTestingWebSearch(true)
                    try {
                      // 先等待在途设置补丁落盘（如刚修改的 SearXNG 地址 onBlur），避免按旧地址测试联网搜索
                      await saveQueueRef.current.catch(() => undefined)
                      const res = await window.glossae.invoke('search:testWebSearch', {})
                      if (res.ok) {
                        showToast(
                          'success',
                          isZh
                            ? `联网搜索正常（${res.resultCount} 条结果 · ${res.latencyMs}ms）`
                            : `Web search OK (${res.resultCount} results · ${res.latencyMs}ms)`,
                        )
                      } else {
                        showToast(
                          'error',
                          res.error?.message || (isZh ? '联网搜索测试失败' : 'Web search failed'),
                        )
                      }
                    } catch (err) {
                      const appErr = err as AppError
                      showToast('error', appErr.message || (isZh ? '联网测试失败' : 'Test failed'))
                    } finally {
                      setTestingWebSearch(false)
                    }
                  }}
                >
                  {testingWebSearch
                    ? isZh
                      ? '测试中…'
                      : 'Testing…'
                    : isZh
                      ? '测试联网搜索'
                      : 'Test Web Search'}
                </button>
              </div>
              <span className={styles.hint}>
                {isZh
                  ? '为大模型补充实时网页与官网检索能力，适用于陌生网站截图、新开源项目与报错排查。'
                  : 'Augments AI answers with live web search and official site snippets.'}
              </span>

              <div className={styles.fieldRow}>
                <div className={styles.field}>
                  <span className={styles.label}>{isZh ? '联网方式' : 'Web Search Mode'}</span>
                  <DropdownSelect
                    ariaLabel={isZh ? '联网方式' : 'Web Search Mode'}
                    value={settings.search.webSearch.mode}
                    options={[
                      {
                        value: 'off',
                        label: isZh ? '关闭（纯本地语境）' : 'Off (Local Context Only)',
                      },
                      {
                        value: 'builtin',
                        label: isZh
                          ? '内置搜索服务（全模型通用，推荐）'
                          : 'Built-in Search (All Models, Recommended)',
                      },
                      {
                        value: 'native',
                        label: isZh
                          ? '模型原生联网（Provider Native）'
                          : 'Provider Native Web Search',
                      },
                    ]}
                    onChange={(val) => {
                      saveWebSearchPatch({ mode: val as 'off' | 'builtin' | 'native' })
                    }}
                  />
                </div>

                <div className={styles.field}>
                  <span className={styles.label}>{isZh ? '触发时机' : 'Trigger Policy'}</span>
                  <DropdownSelect
                    ariaLabel={isZh ? '触发时机' : 'Trigger Policy'}
                    disabled={settings.search.webSearch.mode === 'off'}
                    value={settings.search.webSearch.trigger}
                    options={[
                      {
                        value: 'manual',
                        label: isZh
                          ? '手动按需（联网开关 / 联网查证）'
                          : 'Manual (Toggle / Verify Button)',
                      },
                      {
                        value: 'auto',
                        label: isZh ? '自动联网（每次解释与提问）' : 'Automatic on Every Request',
                      },
                    ]}
                    onChange={(val) => {
                      saveWebSearchPatch({ trigger: val as 'manual' | 'auto' })
                    }}
                  />
                </div>
              </div>

              {settings.search.webSearch.mode === 'native' && (
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={settings.search.webSearch.fallbackToBuiltin}
                    onChange={(e) => {
                      saveWebSearchPatch({ fallbackToBuiltin: e.target.checked })
                    }}
                  />
                  <span>
                    {isZh
                      ? '上游端点不支持原生联网参数时，自动回退至下方内置搜索服务'
                      : 'Automatically fall back to built-in search if provider rejects native web search'}
                  </span>
                </label>
              )}

              {(settings.search.webSearch.mode === 'builtin' ||
                (settings.search.webSearch.mode === 'native' &&
                  settings.search.webSearch.fallbackToBuiltin)) && (
                <>
                  <div className={styles.fieldRow}>
                    <div className={styles.field}>
                      <span className={styles.label}>
                        {isZh ? '内置搜索源' : 'Search Provider'}
                      </span>
                      <DropdownSelect
                        ariaLabel={isZh ? '内置搜索源' : 'Search Provider'}
                        value={settings.search.webSearch.provider}
                        options={[
                          {
                            value: 'duckduckgo',
                            label: isZh
                              ? 'DuckDuckGo（免 API Key，开箱即用）'
                              : 'DuckDuckGo (No API Key)',
                          },
                          {
                            value: 'searxng',
                            label: isZh ? 'SearXNG（自建实例）' : 'SearXNG (Self-hosted)',
                          },
                          {
                            value: 'tavily',
                            label: isZh
                              ? 'Tavily Search API（自带密钥，高稳定）'
                              : 'Tavily Search API (BYOK)',
                          },
                          {
                            value: 'brave',
                            label: isZh
                              ? 'Brave Search API（自带密钥）'
                              : 'Brave Search API (BYOK)',
                          },
                        ]}
                        onChange={(val) => {
                          saveWebSearchPatch({
                            provider: val as 'duckduckgo' | 'searxng' | 'tavily' | 'brave',
                          })
                        }}
                      />
                    </div>

                    <div className={styles.field}>
                      <span className={styles.label}>{isZh ? '参考来源条数' : 'Max Results'}</span>
                      <DropdownSelect
                        ariaLabel={isZh ? '参考来源条数' : 'Max Results'}
                        value={String(settings.search.webSearch.maxResults)}
                        options={[
                          { value: '3', label: '3' },
                          { value: '5', label: '5' },
                          { value: '8', label: '8' },
                        ]}
                        onChange={(val) => {
                          saveWebSearchPatch({ maxResults: Number(val) })
                        }}
                      />
                    </div>
                  </div>

                  {settings.search.webSearch.provider === 'searxng' && (
                    <label className={styles.field}>
                      <span className={styles.label}>
                        {isZh ? 'SearXNG 实例地址' : 'SearXNG Instance URL'}
                      </span>
                      <input
                        className={styles.input}
                        placeholder="https://searx.example.com"
                        value={settings.search.webSearch.searxngBaseUrl}
                        onChange={(e) => {
                          setSettings({
                            ...settings,
                            search: {
                              ...settings.search,
                              webSearch: {
                                ...settings.search.webSearch,
                                searxngBaseUrl: e.target.value,
                              },
                            },
                          })
                        }}
                        onBlur={(e) => {
                          saveWebSearchPatch({ searxngBaseUrl: e.target.value.trim() })
                        }}
                      />
                    </label>
                  )}

                  {(settings.search.webSearch.provider === 'tavily' ||
                    settings.search.webSearch.provider === 'brave') && (
                    <div className={styles.field}>
                      <span className={styles.label}>
                        {isZh ? '搜索服务 API Key' : 'Search API Key'}{' '}
                        {settings.search.webSearch.apiKeyLastFour && (
                          <span className={styles.badge}>
                            ••••{settings.search.webSearch.apiKeyLastFour}
                          </span>
                        )}
                      </span>
                      <div className={styles.inlineRow}>
                        <input
                          type="password"
                          className={styles.input}
                          placeholder={
                            settings.search.webSearch.apiKeyLastFour
                              ? isZh
                                ? '输入新密钥覆盖，或点击右侧清除'
                                : 'Enter new key to replace'
                              : isZh
                                ? '请输入 API Key（本地加密存储）'
                                : 'Enter API Key (encrypted locally)'
                          }
                          value={webSearchApiKeyInput}
                          onChange={(e) => setWebSearchApiKeyInput(e.target.value)}
                        />
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`}
                          disabled={saving || !webSearchApiKeyInput.trim()}
                          onClick={async () => {
                            const ok = await savePatch({
                              webSearchApiKeyWrite: { apiKey: webSearchApiKeyInput.trim() },
                            })
                            if (ok) {
                              setWebSearchApiKeyInput('')
                            }
                          }}
                        >
                          {t.app.save}
                        </button>
                        {settings.search.webSearch.apiKeyLastFour && (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSm}`}
                            disabled={saving}
                            onClick={() =>
                              setPendingConfirm({
                                title: isZh ? '确认清除联网搜索密钥？' : 'Clear Web Search Key?',
                                description: isZh
                                  ? '清除后当前联网搜索服务商的 API 密钥将从本机移除，需重新填写后方可继续使用需鉴权的检索服务。'
                                  : 'Removes the saved web search API key from local storage.',
                                confirmLabel: isZh ? '确认清除' : 'Confirm Clear',
                                onConfirm: async () => {
                                  await savePatch({ webSearchApiKeyWrite: { apiKey: '' } })
                                },
                              })
                            }
                          >
                            {isZh ? '清除密钥' : 'Clear Key'}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>

            <section className={styles.card}>
              <div className={styles.profileHeader}>
                <h2 className={styles.sectionTitle}>{t.search.enginesTitle}</h2>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={() => setShowAddEngineForm((prev) => !prev)}
                >
                  {showAddEngineForm ? t.app.cancel : t.search.addEngine}
                </button>
              </div>

              <div className={styles.field}>
                <span className={styles.label}>{t.search.defaultEngine}</span>
                <DropdownSelect
                  ariaLabel={t.search.defaultEngine}
                  value={settings.search.activeEngineId ?? ''}
                  options={[
                    { value: '', label: t.search.unsetDefault },
                    ...settings.search.engines.map((engine) => ({
                      value: engine.id,
                      label: engine.name,
                    })),
                  ]}
                  onChange={(val) =>
                    void savePatch((latest) => ({
                      search: {
                        engines: latest.search.engines,
                        activeEngineId: val ? val : null,
                      },
                    }))
                  }
                />
              </div>

              {showAddEngineForm && (
                <div className={styles.subCard}>
                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.search.customName}</span>
                      <input
                        className={styles.input}
                        value={customEngineName}
                        onChange={(e) => setCustomEngineName(e.target.value)}
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.search.customTemplate}</span>
                      <input
                        className={styles.input}
                        placeholder="https://example.com/search?q={query}"
                        value={customEngineTemplate}
                        onChange={(e) => setCustomEngineTemplate(e.target.value)}
                      />
                    </label>
                  </div>

                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm}`}
                      onClick={() => void handleTestSearchTemplate()}
                    >
                      {t.search.testTemplate}
                    </button>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`}
                      disabled={saving}
                      onClick={() => void handleAddCustomEngine()}
                    >
                      {t.app.add}
                    </button>
                  </div>
                </div>
              )}

              {settings.search.engines.map((engine) => (
                <div key={engine.id} className={styles.engineRow}>
                  <input
                    type="checkbox"
                    checked={engine.enabled}
                    aria-label={engine.name}
                    onChange={(e) => {
                      const checked = e.target.checked
                      void savePatch((latest) => ({
                        search: {
                          engines: latest.search.engines.map((item) =>
                            item.id === engine.id ? { ...item, enabled: checked } : item,
                          ),
                          activeEngineId: latest.search.activeEngineId,
                        },
                      }))
                    }}
                  />
                  <div>
                    <strong>{engine.name}</strong>
                    <div className={styles.hint}>{engine.template}</div>
                  </div>
                  <span className={styles.badge}>#{engine.order}</span>
                  {!engine.builtin && (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm} ${styles.btnDanger}`}
                      onClick={() =>
                        setPendingConfirm({
                          title: isZh
                            ? `确认删除搜索引擎「${engine.name}」？`
                            : `Delete Search Engine "${engine.name}"?`,
                          description: isZh
                            ? `将从自定义引擎列表中永久移除「${engine.name}」（${engine.template}）。`
                            : `Permanently removes "${engine.name}" (${engine.template}) from your search engines.`,
                          confirmLabel: isZh ? '确认删除' : 'Confirm Delete',
                          onConfirm: async () => {
                            await savePatch((latest) => ({
                              search: {
                                engines: latest.search.engines.filter(
                                  (item) => item.id !== engine.id,
                                ),
                                activeEngineId:
                                  latest.search.activeEngineId === engine.id
                                    ? null
                                    : latest.search.activeEngineId,
                              },
                            }))
                          },
                        })
                      }
                    >
                      {t.app.delete}
                    </button>
                  )}
                </div>
              ))}

              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.btn}
                  disabled={saving}
                  onClick={() =>
                    setPendingConfirm({
                      title: isZh ? '确认清除搜索会话数据？' : 'Clear Search Session Data?',
                      description: isZh
                        ? '将清除悬浮搜索窗口内的 Cookie、登录状态与页面缓存；搜索引擎列表与默认引擎配置会保留。'
                        : 'Clears cookies, login state, and cache in the floating search window while keeping your search engines.',
                      confirmLabel: isZh ? '确认清除' : 'Confirm Clear',
                      onConfirm: async () => {
                        try {
                          await window.glossae.invoke('search:clearData')
                          showToast(
                            'success',
                            isZh
                              ? '已清除独立搜索会话数据（保留引擎列表与默认引擎）'
                              : 'Search session data cleared',
                          )
                        } catch (err) {
                          const appErr = err as AppError
                          showToast('error', appErr.message ?? '清除失败')
                        }
                      },
                    })
                  }
                >
                  {t.search.clearData}
                </button>
              </div>
            </section>
          </>
        )}

        {section === 'knowledge' && (
          <>
            <section className={styles.card}>
              <div className={styles.profileHeader}>
                <h2 className={styles.sectionTitle}>{t.nav.knowledge}</h2>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={() =>
                    void window.glossae.invoke('workspace:open', { view: 'knowledge' })
                  }
                >
                  {isZh ? '在应用内查看词条' : 'Browse Entries'}
                </button>
              </div>
              <span className={styles.hint}>
                {isZh
                  ? '每次解释或翻译后会生成待审核词条，审核确认后收录进应用内知识库供随时查看与检索。'
                  : 'Explanations generate pending drafts; approved entries are stored in the built-in knowledge base for browsing and search.'}
              </span>

              <div className={styles.statGrid}>
                <div className={styles.statCard}>
                  <span className={styles.statValue}>{settings.knowledgeStatus.entryCount}</span>
                  <span className={styles.statLabel}>{t.knowledge.entriesCount}</span>
                </div>
                <div className={styles.statCard}>
                  <span className={styles.statValue}>{settings.knowledgeStatus.draftCount}</span>
                  <span className={styles.statLabel}>{t.knowledge.draftsCount}</span>
                </div>
              </div>

              <div className={styles.field}>
                <span className={styles.label}>
                  {isZh ? '待审核词条保留时长' : t.knowledge.draftRetentionDays}
                </span>
                <DropdownSelect
                  ariaLabel={isZh ? '待审核词条保留时长' : t.knowledge.draftRetentionDays}
                  value={String(settings.knowledge.draftRetentionDays)}
                  options={DRAFT_RETENTION_PRESETS.map((opt) => ({
                    value: String(opt.value),
                    label: isZh ? opt.labelZh : opt.labelEn,
                  }))}
                  onChange={(val) => {
                    const nextDays = Number(val)
                    setSettings({
                      ...settings,
                      knowledge: { ...settings.knowledge, draftRetentionDays: nextDays },
                    })
                    void savePatch((latest) => ({
                      knowledge: { ...latest.knowledge, draftRetentionDays: nextDays },
                    }))
                  }}
                />
              </div>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={settings.knowledge.autoApproveHighConfidence}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setSettings({
                      ...settings,
                      knowledge: { ...settings.knowledge, autoApproveHighConfidence: checked },
                    })
                    void savePatch((latest) => ({
                      knowledge: { ...latest.knowledge, autoApproveHighConfidence: checked },
                    }))
                  }}
                />
                <span>
                  {isZh
                    ? '高置信度词条自动写入术语库'
                    : 'Auto-save high-confidence entries to glossary'}
                </span>
              </label>
              <span className={styles.hint}>
                {isZh
                  ? '开启后，模型判定置信度为 high 且通过原文依据校验的词条将自动收录进术语库（同步写入已启用的 Obsidian）；medium 与 low 仍进入待审核队列。'
                  : 'When enabled, entries rated high confidence with verified evidence are written directly to the glossary (and Obsidian if enabled); medium and low entries stay in the review queue.'}
              </span>
            </section>

            <section className={styles.card}>
              <div className={styles.profileHeader}>
                <h2 className={styles.sectionTitle}>
                  {isZh ? '导出到 Obsidian' : 'Export to Obsidian'}
                </h2>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  disabled={saving}
                  onClick={async () => {
                    try {
                      const rebuilt = await window.glossae.invoke('knowledge:rebuild')
                      if (settingsRef.current) {
                        settingsRef.current = {
                          ...settingsRef.current,
                          knowledgeStatus: rebuilt,
                        }
                      }
                      setSettings((prev) => (prev ? { ...prev, knowledgeStatus: rebuilt } : prev))
                      showToast(
                        'success',
                        isZh
                          ? `检索索引已重建（共 ${rebuilt.entryCount} 条词条）`
                          : `Index rebuilt (${rebuilt.entryCount} entries)`,
                      )
                    } catch (err) {
                      const appErr = err as AppError
                      showToast('error', appErr.message ?? '重建索引失败')
                    }
                  }}
                >
                  {isZh ? '重建检索索引' : 'Rebuild Index'}
                </button>
              </div>
              <span className={styles.hint}>
                {isZh
                  ? '日常查看与检索完全在应用内完成；如需同步到 Obsidian 笔记库，可选择仓库目录并按需开启自动同步。'
                  : 'Browse and search directly inside Glossae; optionally export or auto-sync approved entries to an Obsidian vault.'}
              </span>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={settings.knowledge.obsidian.enabled}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setSettings({
                      ...settings,
                      knowledge: {
                        ...settings.knowledge,
                        obsidian: { ...settings.knowledge.obsidian, enabled: checked },
                      },
                    })
                    void savePatch((latest) => ({
                      knowledge: {
                        ...latest.knowledge,
                        obsidian: { ...latest.knowledge.obsidian, enabled: checked },
                      },
                    }))
                  }}
                />
                <span>
                  {isZh
                    ? '确认收录词条时自动同步到 Obsidian'
                    : 'Auto-sync approved entries to Obsidian'}
                </span>
              </label>

              <div className={styles.field}>
                <span className={styles.label}>
                  {isZh ? 'Obsidian 仓库目录' : t.knowledge.obsidianVault}
                </span>
                <div className={styles.inlineRow}>
                  <input
                    className={styles.input}
                    style={{ flex: 1 }}
                    readOnly
                    placeholder={isZh ? '点击右侧按钮选择 Obsidian 目录' : 'Click Choose Folder'}
                    value={settings.knowledge.obsidian.vaultPath ?? ''}
                  />
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => void handlePickVault()}
                  >
                    {t.knowledge.pickVault}
                  </button>
                </div>
              </div>

              <div className={styles.field}>
                <span className={styles.label}>
                  {isZh ? '导出笔记命名方式' : 'Export Note Naming'}
                </span>
                <DropdownSelect
                  ariaLabel={isZh ? '导出笔记命名方式' : 'Export Note Naming'}
                  value={
                    customFilenameMode ? 'custom' : settings.knowledge.obsidian.fileNameTemplate
                  }
                  options={[
                    ...OBSIDIAN_FILENAME_PRESETS.map((opt) => ({
                      value: opt.value,
                      label: isZh ? opt.labelZh : opt.labelEn,
                    })),
                    { value: 'custom', label: isZh ? '自定义命名规则…' : 'Custom naming rule…' },
                  ]}
                  onChange={(val) => {
                    if (val === 'custom') {
                      setCustomFilenameMode(true)
                    } else {
                      setCustomFilenameMode(false)
                      setSettings({
                        ...settings,
                        knowledge: {
                          ...settings.knowledge,
                          obsidian: {
                            ...settings.knowledge.obsidian,
                            fileNameTemplate: val,
                          },
                        },
                      })
                      void savePatch((latest) => ({
                        knowledge: {
                          ...latest.knowledge,
                          obsidian: {
                            ...latest.knowledge.obsidian,
                            fileNameTemplate: val,
                          },
                        },
                      }))
                    }
                  }}
                />
                {customFilenameMode && (
                  <div className={styles.inlineRow}>
                    <input
                      className={styles.input}
                      aria-label={t.knowledge.obsidianTemplate}
                      value={settings.knowledge.obsidian.fileNameTemplate}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          knowledge: {
                            ...settings.knowledge,
                            obsidian: {
                              ...settings.knowledge.obsidian,
                              fileNameTemplate: e.target.value,
                            },
                          },
                        })
                      }
                    />
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnSm}`}
                      disabled={saving}
                      onClick={() => {
                        const targetTemplate = settings.knowledge.obsidian.fileNameTemplate
                        void savePatch((latest) => ({
                          knowledge: {
                            ...latest.knowledge,
                            obsidian: {
                              ...latest.knowledge.obsidian,
                              fileNameTemplate: targetTemplate,
                            },
                          },
                        }))
                      }}
                    >
                      {t.app.save}
                    </button>
                  </div>
                )}
              </div>

              <details className={styles.detailsBox}>
                <summary className={styles.detailsSummary}>
                  {isZh ? '高级导出与存储选项' : 'Advanced Export & Storage Options'}
                </summary>
                <div className={styles.detailsBody}>
                  <label className={styles.field}>
                    <span className={styles.label}>
                      {isZh ? '导出子目录名称' : 'Export Subfolder Name'}
                    </span>
                    <input
                      className={styles.input}
                      aria-label={isZh ? '导出子目录名称' : 'Export Subfolder Name'}
                      value={settings.knowledge.obsidian.folder}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          knowledge: {
                            ...settings.knowledge,
                            obsidian: { ...settings.knowledge.obsidian, folder: e.target.value },
                          },
                        })
                      }
                    />
                  </label>

                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      disabled={saving}
                      onClick={() => {
                        const targetFolder = settings.knowledge.obsidian.folder
                        void savePatch((latest) => ({
                          knowledge: {
                            ...latest.knowledge,
                            obsidian: { ...latest.knowledge.obsidian, folder: targetFolder },
                          },
                        }))
                      }}
                    >
                      {t.app.save}
                    </button>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void handleCopyObsidianTemplate()}
                    >
                      {t.knowledge.copyTemplate}
                    </button>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() =>
                        void window.glossae.invoke('system:openPath', { kind: 'userData' })
                      }
                    >
                      {t.about.openUserData}
                    </button>
                  </div>

                  <details className={styles.detailsBox}>
                    <summary className={styles.detailsSummary}>
                      {isZh ? '查看导出笔记格式示例' : 'Preview Export Format'}
                    </summary>
                    <pre className={styles.codePreview} style={{ marginTop: 10 }}>
                      {OBSIDIAN_TEMPLATE_PREVIEW}
                    </pre>
                  </details>
                </div>
              </details>
            </section>
          </>
        )}

        {section === 'conversations' && (
          <>
            <section className={styles.card}>
              <h2 className={styles.sectionTitle}>
                {isZh ? '会话留档与本地历史' : 'Conversation Archive'}
              </h2>
              <span className={styles.hint}>
                {isZh
                  ? '自动将悬浮窗中的划词解释、截图提问与页面解读保存到主窗口左侧历史列表，所有数据仅存于本地应用目录。'
                  : 'Automatically archive floating inquiries to the main workspace sidebar. Stored strictly on your local machine.'}
              </span>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={settings.archive.enabled}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setSettings({
                      ...settings,
                      archive: { ...settings.archive, enabled: checked },
                    })
                    void savePatch((latest) => ({
                      archive: { ...latest.archive, enabled: checked },
                    }))
                  }}
                />
                <span>
                  {isZh
                    ? '自动留档每次悬浮窗询问到历史会话列表'
                    : 'Auto-archive floating inquiries to conversation history'}
                </span>
              </label>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  disabled={!settings.archive.enabled}
                  checked={settings.archive.saveCaptureImages}
                  onChange={(e) => {
                    const checked = e.target.checked
                    setSettings({
                      ...settings,
                      archive: { ...settings.archive, saveCaptureImages: checked },
                    })
                    void savePatch((latest) => ({
                      archive: { ...latest.archive, saveCaptureImages: checked },
                    }))
                  }}
                />
                <span>
                  {isZh
                    ? '留档时保存截图图片至本地（删除会话或清空历史时同步删除）'
                    : 'Save captured screenshots locally (deleted when conversation is removed)'}
                </span>
              </label>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm} ${styles.btnDanger}`}
                  disabled={saving}
                  onClick={() =>
                    setPendingConfirm({
                      title: isZh ? '确认清空全部历史会话？' : 'Clear Active History?',
                      description: isZh
                        ? '此操作将永久删除左侧列表中的全部未归档历史会话及对应本地截图资产，且无法恢复；下方已归档会话会完整保留。'
                        : 'This permanently deletes all unarchived conversation history and local screenshot assets. Archived conversations below remain intact.',
                      confirmLabel: isZh ? '确认清空' : 'Confirm Clear',
                      onConfirm: async () => {
                        try {
                          await window.glossae.invoke('conversations:clear', { scope: 'active' })
                          showToast(
                            'success',
                            isZh
                              ? '已清空未归档的历史会话（已归档会话已保留）'
                              : 'Active conversation history cleared (archived kept)',
                          )
                        } catch (err) {
                          const appErr = err as AppError
                          showToast('error', appErr.message ?? '清空失败')
                        }
                      },
                    })
                  }
                >
                  {isZh ? '清空全部历史会话' : 'Clear All Conversations'}
                </button>
              </div>
            </section>

            <section className={styles.card}>
              <div className={styles.profileHeader}>
                <h2 className={styles.sectionTitle}>
                  {isZh
                    ? `已归档会话 (${archivedConversations.length})`
                    : `Archived Conversations (${archivedConversations.length})`}
                </h2>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm} ${styles.btnDanger}`}
                  disabled={archivedConversations.length === 0 || saving}
                  onClick={() =>
                    setPendingConfirm({
                      title: isZh ? '确认清空全部已归档会话？' : 'Delete All Archived?',
                      description: isZh
                        ? `此操作将永久删除全部 ${archivedConversations.length} 条已归档会话及其截图资产，且无法恢复；左侧活跃历史会话会完整保留。`
                        : `Permanently deletes all ${archivedConversations.length} archived conversations and their local screenshots. Active conversations remain untouched.`,
                      confirmLabel: isZh ? '确认全部删除' : 'Delete All Archived',
                      onConfirm: async () => {
                        try {
                          archivedSeqRef.current += 1
                          await window.glossae.invoke('conversations:clear', {
                            scope: 'archived',
                          })
                          setArchivedConversations([])
                          showToast(
                            'success',
                            isZh
                              ? '已清空全部已归档会话'
                              : 'All archived conversations permanently deleted',
                          )
                        } catch (err) {
                          const appErr = err as AppError
                          showToast('error', appErr.message ?? '删除失败')
                        }
                      },
                    })
                  }
                >
                  {isZh ? '全部删除' : 'Delete All'}
                </button>
              </div>
              <span className={styles.hint}>
                {isZh
                  ? '在主工作台归档的会话会保留在此处，可随时恢复至左侧列表，或永久删除单条与全部归档记录。'
                  : 'Conversations archived from the workspace are stored here. Restore them anytime or permanently delete them.'}
              </span>

              {archivedConversations.length > 0 && (
                <input
                  type="search"
                  className={styles.input}
                  aria-label={isZh ? '搜索已归档会话' : 'Search archived conversations'}
                  placeholder={
                    isZh ? '按标题或来源筛选已归档会话…' : 'Filter archived by title or app…'
                  }
                  value={archivedSearch}
                  onChange={(e) => setArchivedSearch(e.target.value)}
                />
              )}

              {(() => {
                const q = archivedSearch.trim().toLowerCase()
                const filtered = q
                  ? archivedConversations.filter(
                      (c) =>
                        c.title.toLowerCase().includes(q) ||
                        (c.sourceApp ?? '').toLowerCase().includes(q),
                    )
                  : archivedConversations

                if (archivedConversations.length === 0) {
                  return (
                    <div className={styles.archivedEmpty}>
                      {isZh ? '暂无已归档会话' : 'No archived conversations'}
                    </div>
                  )
                }
                if (filtered.length === 0) {
                  return (
                    <div className={styles.archivedEmpty}>
                      {isZh ? '未找到匹配的已归档会话' : 'No matching archived conversations'}
                    </div>
                  )
                }
                return (
                  <div className={styles.archivedList}>
                    {filtered.map((item) => {
                      const archivedTime = item.archivedAt
                        ? new Date(item.archivedAt).toLocaleString(locale, {
                            month: '2-digit',
                            day: '2-digit',
                            hour: '2-digit',
                            minute: '2-digit',
                          })
                        : ''
                      return (
                        <div key={item.id} className={styles.archivedRow}>
                          <div className={styles.archivedInfo}>
                            <div className={styles.archivedTitleRow}>
                              <span className={styles.archivedTitle}>{item.title}</span>
                              <span className={styles.badge}>
                                {formatArchiveCategoryLabel(item, isZh)}
                              </span>
                            </div>
                            <div className={styles.archivedMeta}>
                              <span>
                                {isZh ? `${item.turnCount} 轮对话` : `${item.turnCount} turns`}
                              </span>
                              {item.sourceApp && (
                                <>
                                  <span>·</span>
                                  <span>{item.sourceApp}</span>
                                </>
                              )}
                              {archivedTime && (
                                <>
                                  <span>·</span>
                                  <span>
                                    {isZh ? `归档于 ${archivedTime}` : `Archived ${archivedTime}`}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                          <div className={styles.actions}>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm}`}
                              disabled={saving}
                              onClick={async () => {
                                try {
                                  await window.glossae.invoke('conversations:restore', {
                                    conversationId: item.id,
                                  })
                                  setArchivedConversations((prev) =>
                                    prev.filter((c) => c.id !== item.id),
                                  )
                                  showToast(
                                    'success',
                                    isZh
                                      ? `已恢复会话：${item.title}`
                                      : `Restored conversation: ${item.title}`,
                                  )
                                } catch (err) {
                                  const appErr = err as AppError
                                  showToast('error', appErr.message ?? '恢复失败')
                                }
                              }}
                            >
                              {isZh ? '恢复' : 'Restore'}
                            </button>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnSm} ${styles.btnDanger}`}
                              disabled={saving}
                              onClick={() =>
                                setPendingConfirm({
                                  title: isZh ? '确认永久删除该会话？' : 'Delete Conversation?',
                                  description: isZh
                                    ? `将永久删除已归档会话「${item.title}」及其关联截图资产，且无法恢复。`
                                    : `Permanently deletes "${item.title}" and any saved screenshots.`,
                                  confirmLabel: isZh ? '确认删除' : 'Confirm Delete',
                                  onConfirm: async () => {
                                    try {
                                      await window.glossae.invoke('conversations:delete', {
                                        conversationId: item.id,
                                      })
                                      setArchivedConversations((prev) =>
                                        prev.filter((c) => c.id !== item.id),
                                      )
                                      showToast(
                                        'success',
                                        isZh
                                          ? `已永久删除会话：${item.title}`
                                          : `Permanently deleted: ${item.title}`,
                                      )
                                    } catch (err) {
                                      const appErr = err as AppError
                                      showToast('error', appErr.message ?? '删除失败')
                                    }
                                  },
                                })
                              }
                            >
                              {isZh ? '永久删除' : 'Delete Permanently'}
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
            </section>
          </>
        )}

        {section === 'shortcuts' && (
          <section className={styles.card}>
            <div className={styles.profileHeader}>
              <h2 className={styles.sectionTitle}>{t.nav.shortcuts}</h2>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSm}`}
                disabled={saving}
                onClick={() =>
                  void savePatch({
                    selectionTriggerMode: 'both',
                    shortcuts: {
                      triggerToolbar: DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
                      capture: 'CommandOrControl+Shift+G',
                      closePanel: 'Esc',
                    },
                  })
                }
              >
                {isZh ? '恢复默认' : 'Reset Defaults'}
              </button>
            </div>

            <div className={styles.field}>
              <span className={styles.label}>
                {isZh ? '悬浮工具栏触发方式' : 'Toolbar Trigger Mode'}
              </span>
              <DropdownSelect
                ariaLabel={isZh ? '悬浮工具栏触发方式' : 'Toolbar Trigger Mode'}
                value={settings.selectionTriggerMode}
                options={[
                  {
                    value: 'both',
                    label: isZh
                      ? '自动划词 + 快捷键同时启用（推荐）'
                      : 'Auto on selection + Global shortcut (Recommended)',
                  },
                  {
                    value: 'hotkey',
                    label: isZh ? '仅快捷键呼出（不自动弹出）' : 'Global shortcut only',
                  },
                  {
                    value: 'auto',
                    label: isZh ? '仅自动划词弹出' : 'Auto on selection only',
                  },
                ]}
                onChange={(val) => {
                  const nextMode = val as AppSettingsView['selectionTriggerMode']
                  setSettings({ ...settings, selectionTriggerMode: nextMode })
                  void savePatch({ selectionTriggerMode: nextMode })
                }}
              />
              <span className={styles.hint}>
                {isZh
                  ? '选中文字后按快捷键即可弹出悬浮工具栏；点击右侧按键框直接按下键盘组合键即可录制。'
                  : 'Click any key box on the right and press a key combination to record it.'}
              </span>
            </div>

            <div className={styles.shortcutList}>
              {(
                [
                  {
                    field: 'triggerToolbar' as const,
                    label: isZh ? '呼出悬浮工具栏' : 'Trigger Toolbar',
                  },
                  {
                    field: 'capture' as const,
                    label: t.shortcuts.capture,
                  },
                  {
                    field: 'closePanel' as const,
                    label: t.shortcuts.closePanel,
                  },
                ] as const
              ).map(({ field, label }) => {
                const isRecording = recordingShortcut === field
                const currentValue = settings.shortcuts[field]
                return (
                  <div key={field} className={styles.shortcutRow}>
                    <span className={styles.shortcutLabel}>{label}</span>
                    <div className={styles.recorderRow}>
                      <button
                        type="button"
                        data-shortcut-recorder={isRecording ? field : undefined}
                        className={`${styles.recorderBtn} ${isRecording ? styles.recorderBtnRecording : ''}`}
                        aria-label={label}
                        onClick={() => setRecordingShortcut(isRecording ? null : field)}
                      >
                        {isRecording
                          ? field === 'closePanel'
                            ? isZh
                              ? '请按下按键录制…（点击右侧取消）'
                              : 'Press a key to record… (click Cancel to abort)'
                            : isZh
                              ? '请直接按下组合键…（按 Esc 取消）'
                              : 'Press key combination… (Esc to cancel)'
                          : formatAcceleratorForDisplay(currentValue, isMac)}
                      </button>
                      {isRecording && (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnSm}`}
                          onClick={() => setRecordingShortcut(null)}
                        >
                          {t.app.cancel}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {section === 'about' && (
          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>{t.nav.about}</h2>
            <div className={styles.actions}>
              <span className={styles.badge}>
                {t.about.version}: {window.glossae.getMeta().appVersion}
              </span>
              <span className={styles.badge}>{t.about.license}: MIT</span>
              <span className={styles.badge}>
                {t.general.singleInstance}: {t.general.singleInstanceAlwaysOn}
              </span>
            </div>
            <div className={styles.actions}>
              <button
                type="button"
                className={styles.btn}
                onClick={() => void window.glossae.invoke('system:openPath', { kind: 'userData' })}
              >
                {t.about.openUserData}
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={() => void window.glossae.invoke('system:openPath', { kind: 'logs' })}
              >
                {t.about.openLogs}
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={() =>
                  void window.glossae.invoke('shell:openExternal', {
                    url: 'https://github.com/ShikaC/Glossae',
                  })
                }
              >
                {t.about.openRepository}
              </button>
            </div>
          </section>
        )}
      </main>

      {editingModal && (
        <ModelEditorModal
          mode={editingModal.mode}
          initialProfile={editingModal.profile}
          fetchedModels={fetchedModels[editingModal.profile.id] ?? []}
          locale={locale}
          t={t}
          saving={saving}
          onSave={handleSaveModelModal}
          onModelsFetched={(profileId, models) =>
            setFetchedModels((prev) => ({ ...prev, [profileId]: models }))
          }
          onClose={() => setEditingModal(null)}
          onValidationError={(message) => showToast('error', message)}
        />
      )}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description ?? ''}
        confirmLabel={
          confirmBusy
            ? isZh
              ? '处理中…'
              : 'Working…'
            : (pendingConfirm?.confirmLabel ?? t.app.delete)
        }
        cancelLabel={t.app.cancel}
        busy={confirmBusy}
        onCancel={() => {
          if (!confirmBusy) setPendingConfirm(null)
        }}
        onConfirm={() => {
          if (!pendingConfirm || confirmBusy) return
          const action = pendingConfirm.onConfirm
          setConfirmBusy(true)
          void action().finally(() => {
            setConfirmBusy(false)
            setPendingConfirm(null)
          })
        }}
      />

      {statusMessage && (
        <div className={styles.toastContainer}>
          <div
            role="status"
            className={`${styles.statusBar} ${
              statusMessage.kind === 'success' ? styles.statusSuccess : styles.statusError
            }`}
          >
            <span>{statusMessage.text}</span>
            <button
              type="button"
              className={styles.toastClose}
              aria-label={t.app.close}
              onClick={() => setStatusMessage(null)}
            >
              ×
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
