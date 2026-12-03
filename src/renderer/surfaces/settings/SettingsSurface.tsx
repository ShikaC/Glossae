import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  createEmptyModelUsageStats,
  DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
  formatTokenCount,
  MODEL_PROFILE_DEFAULTS,
} from '@contracts/facade'
import type {
  AppError,
  AppSettingsView,
  ModelProfileInput,
  ModelProfileView,
  ModelUsageStats,
  PermissionState,
  PermissionStatus,
  SettingsPatch,
  SettingsSection,
} from '@contracts/types'
import { DropdownSelect } from '@renderer/components/DropdownSelect'
import { getMessages } from '@renderer/i18n/index'
import { ModelEditorModal } from './ModelEditorModal'
import {
  COMMON_EXCLUDED_APPS,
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

function applyDocumentTheme(theme: AppSettingsView['theme']): void {
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const resolved = theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme
  document.documentElement.dataset.theme = resolved
}

function formatPermissionBadge(
  state: PermissionState,
  isZh: boolean,
): { label: string; dotClass: string; badgeClass: string } {
  switch (state) {
    case 'granted':
      return {
        label: isZh ? '已授权' : 'Granted',
        dotClass: styles.dotOk ?? '',
        badgeClass: styles.badgeOk ?? '',
      }
    case 'denied':
      return {
        label: isZh ? '未授权' : 'Not Granted',
        dotClass: styles.dotWarn ?? '',
        badgeClass: styles.badgeWarn ?? '',
      }
    case 'notRequired':
      return {
        label: isZh ? '无需授权' : 'Not Required',
        dotClass: styles.dotOk ?? '',
        badgeClass: '',
      }
    default:
      return {
        label: isZh ? '未知' : 'Unknown',
        dotClass: styles.dotNeutral ?? '',
        badgeClass: '',
      }
  }
}

type ShortcutField = 'triggerToolbar' | 'capture' | 'closePanel'

export interface SettingsSurfaceProps {
  embedded?: boolean
  requestedSection?: SettingsSection
  onSectionChange?: (section: SettingsSection) => void
  onSettingsChanged?: (view: AppSettingsView) => void
}

export function SettingsSurface({
  embedded = false,
  requestedSection,
  onSectionChange,
  onSettingsChanged,
}: SettingsSurfaceProps = {}) {
  const [settings, setSettings] = useState<AppSettingsView | null>(null)
  const [permissions, setPermissions] = useState<PermissionStatus | null>(null)
  const [internalSection, setInternalSection] = useState<SettingsSection>(
    requestedSection ?? 'general',
  )
  const section: SettingsSection = requestedSection ?? internalSection

  const selectSection = useCallback(
    (next: SettingsSection) => {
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

  // 模型编辑弹窗与测试拉取到的可用模型 ID 缓存
  const [editingModal, setEditingModal] = useState<{
    mode: 'create' | 'edit'
    profile: ModelProfileView
  } | null>(null)
  const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({})
  const [modelUsage, setModelUsage] = useState<Record<string, ModelUsageStats>>({})

  // 低频自定义输入辅助状态
  const [customTargetLangMode, setCustomTargetLangMode] = useState(false)
  const [customExcludedApp, setCustomExcludedApp] = useState('')
  const [customBudgetMode, setCustomBudgetMode] = useState(false)
  const [customFilenameMode, setCustomFilenameMode] = useState(false)
  const [showAddEngineForm, setShowAddEngineForm] = useState(false)
  const [customEngineName, setCustomEngineName] = useState('')
  const [customEngineTemplate, setCustomEngineTemplate] = useState('')
  const [webSearchApiKeyInput, setWebSearchApiKeyInput] = useState('')
  const [testingWebSearch, setTestingWebSearch] = useState(false)
  const [recordingShortcut, setRecordingShortcut] = useState<ShortcutField | null>(null)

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
    try {
      const res = await window.glossae.invoke('model:getUsage')
      setModelUsage(res.byProfile)
    } catch {
      // 忽略用量读取瞬时异常
    }
  }, [])

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const [view, perm, usageRes] = await Promise.all([
          window.glossae.invoke('settings:get'),
          window.glossae.invoke('permission:status'),
          window.glossae.invoke('model:getUsage'),
        ])
        if (!active) return
        setSettings(view)
        setPermissions(perm)
        setModelUsage(usageRes.byProfile)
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
        applyDocumentTheme(view.theme)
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

    const onFocus = () => {
      void refreshModelUsage()
    }
    window.addEventListener('focus', onFocus)

    return () => {
      active = false
      unsubscribe()
      window.removeEventListener('focus', onFocus)
    }
  }, [showToast, refreshModelUsage, selectSection])

  useEffect(() => {
    if (section !== 'model') return
    let active = true
    void window.glossae
      .invoke('model:getUsage')
      .then((res) => {
        if (active) setModelUsage(res.byProfile)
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

  useEffect(() => {
    document.documentElement.lang = locale
    if (settings) {
      applyDocumentTheme(settings.theme)
    }
  }, [locale, settings])

  const savePatch = useCallback(
    async (patch: SettingsPatch, successMessage?: string): Promise<boolean> => {
      setSaving(true)
      try {
        const updated = await window.glossae.invoke('settings:update', patch)
        setSettings(updated)
        onSettingsChanged?.(updated)
        showToast('success', successMessage ?? t.app.saved)
        return true
      } catch (err) {
        const appErr = err as AppError
        showToast('error', `${appErr.code ?? 'ERROR'}: ${appErr.message ?? '保存失败'}`)
        return false
      } finally {
        setSaving(false)
      }
    },
    [onSettingsChanged, showToast, t.app.saved],
  )

  // 仅在快捷键页签激活时生效快捷键录制，避免切页后捕获监听继续劫持全页按键
  const activeRecordingShortcut = section === 'shortcuts' ? recordingShortcut : null

  // 快捷键按键录制监听
  useEffect(() => {
    if (!activeRecordingShortcut || !settings) return
    const field = activeRecordingShortcut

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      // 非面板关闭键模式下按单 Esc 退出录制
      if (e.key === 'Escape' && field !== 'closePanel') {
        setRecordingShortcut(null)
        return
      }

      const accel = formatKeyboardEventToAccelerator(e, {
        allowSingleKey: field === 'closePanel',
      })
      if (!accel) return

      setRecordingShortcut(null)
      const nextShortcuts = { ...settings.shortcuts, [field]: accel }
      void savePatch({ shortcuts: nextShortcuts })
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [activeRecordingShortcut, settings, savePatch])

  function handleOpenCreateModel(): void {
    const fresh: ModelProfileView = {
      id: crypto.randomUUID(),
      name: isZh ? '新模型' : 'New Model',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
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
    if (!settings || !editingModal) return false

    const isCreate = editingModal.mode === 'create'
    const nextProfiles: ModelProfileInput[] = isCreate
      ? [...settings.profiles.map(toProfileInput), params.profile]
      : settings.profiles.map((item) =>
          item.id === params.profile.id ? params.profile : toProfileInput(item),
        )

    const nextActiveId =
      isCreate && !settings.activeProfileId ? params.profile.id : settings.activeProfileId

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

    return savePatch(
      {
        profiles: nextProfiles,
        activeProfileId: nextActiveId,
        ...(apiKeyWrites.length > 0 ? { apiKeyWrites } : {}),
      },
      toastMsg,
    )
  }

  async function handleDeleteProfile(profile: ModelProfileView): Promise<void> {
    if (!settings) return
    const remaining = settings.profiles.filter((p) => p.id !== profile.id)
    const nextActive = settings.activeProfileId === profile.id ? null : settings.activeProfileId
    await savePatch(
      {
        profiles: remaining.map(toProfileInput),
        activeProfileId: nextActive,
      },
      isZh ? `已删除模型：${profile.name}` : `Deleted model: ${profile.name}`,
    )
  }

  async function handleTestProfile(profileId: string): Promise<void> {
    setStatusMessage(null)
    try {
      const result = await window.glossae.invoke('model:test', { profileId })
      if (result.ok) {
        const models = result.models ?? []
        if (models.length > 0) {
          setFetchedModels((prev) => ({ ...prev, [profileId]: models }))
        }
        const currentModel = settings?.profiles.find((p) => p.id === profileId)?.model.trim() ?? ''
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
      const appErr = err as AppError
      showToast('error', appErr.message ?? '测试连接失败')
    }
  }

  async function handleAddExcludedApp(appName: string): Promise<void> {
    if (!settings) return
    const trimmed = appName.trim()
    if (!trimmed) return
    if (settings.excludedApps.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      showToast('error', isZh ? `「${trimmed}」已在排除列表中` : `"${trimmed}" is already excluded`)
      return
    }
    const ok = await savePatch({ excludedApps: [...settings.excludedApps, trimmed] })
    if (ok) {
      setCustomExcludedApp('')
    }
  }

  async function handleRemoveExcludedApp(appName: string): Promise<void> {
    if (!settings) return
    await savePatch({
      excludedApps: settings.excludedApps.filter((item) => item !== appName),
    })
  }

  async function handleToggleOcrLanguage(langCode: string): Promise<void> {
    if (!settings) return
    const exists = settings.context.ocrLanguages.includes(langCode)
    const next = exists
      ? settings.context.ocrLanguages.filter((item) => item !== langCode)
      : [...settings.context.ocrLanguages, langCode]
    if (next.length === 0) {
      showToast('error', isZh ? '至少保留一种 OCR 识别语言' : 'Keep at least one OCR language')
      return
    }
    await savePatch({
      context: {
        ...settings.context,
        ocrLanguages: next,
      },
    })
  }

  async function handleRequestPermission(kind: 'accessibility' | 'screen'): Promise<void> {
    const next = await window.glossae.invoke('permission:request', { kind })
    setPermissions(next)
  }

  async function handleRefreshPermissions(): Promise<void> {
    const next = await window.glossae.invoke('permission:status')
    setPermissions(next)
    showToast(
      'success',
      isZh
        ? '已刷新系统权限状态（若刚勾选辅助功能未立即生效，重启应用即可）'
        : 'Permission status refreshed',
    )
  }

  async function handlePickVault(): Promise<void> {
    if (!settings) return
    const res = await window.glossae.invoke('dialog:pickDirectory', { purpose: 'obsidianVault' })
    if (res.path) {
      await savePatch({
        knowledge: {
          ...settings.knowledge,
          obsidian: { ...settings.knowledge.obsidian, vaultPath: res.path },
        },
      })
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
    const maxOrder = settings.search.engines.reduce((m, e) => Math.max(m, e.order), 0)
    const nextEngines = [
      ...settings.search.engines,
      {
        id: crypto.randomUUID(),
        name,
        template,
        builtin: false,
        enabled: true,
        order: maxOrder + 10,
      },
    ]
    const ok = await savePatch({
      search: {
        engines: nextEngines,
        activeEngineId: settings.search.activeEngineId,
      },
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

  return (
    <div className={embedded ? styles.embeddedShell : styles.shell}>
      {embedded ? (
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
      ) : (
        <aside className={styles.sidebar} aria-label="Settings Navigation">
          <div className={styles.brand}>
            <div className={styles.brandTitle}>{t.app.name}</div>
            <div className={styles.brandSub}>{t.app.tagline}</div>
          </div>
          {SECTIONS.map((item) => (
            <button
              key={item}
              type="button"
              className={`${styles.navButton} ${section === item ? styles.navButtonActive : ''}`}
              onClick={() => selectSection(item)}
            >
              {t.nav[item]}
            </button>
          ))}
        </aside>
      )}

      <main className={styles.content}>
        {!settings.onboardingCompleted && (
          <section className={styles.banner} aria-label="Onboarding">
            <h2 className={styles.bannerTitle}>{t.onboarding.title}</h2>
            <p className={styles.bannerText}>{t.onboarding.description}</p>
            <p className={styles.bannerText}>{t.onboarding.privacyNote}</p>
            {permissions && accBadge && screenBadge && (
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
            {permissions && accBadge && screenBadge && (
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
                    ? 'macOS 全局划词需要辅助功能权限；截图取字（M2）与前后文 OCR（M3）需要屏幕录制权限。'
                    : 'macOS global text selection requires Accessibility; screenshot OCR requires Screen Recording.'}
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
                        className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`}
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
                  <span className={styles.label}>{t.general.theme}</span>
                  <DropdownSelect
                    ariaLabel={t.general.theme}
                    value={settings.theme}
                    options={[
                      { value: 'system', label: t.general.themeSystem },
                      { value: 'light', label: t.general.themeLight },
                      { value: 'dark', label: t.general.themeDark },
                    ]}
                    onChange={(val) => {
                      const nextTheme = val as AppSettingsView['theme']
                      setSettings({ ...settings, theme: nextTheme })
                      applyDocumentTheme(nextTheme)
                      void savePatch({ theme: nextTheme })
                    }}
                  />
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

                <div className={styles.field}>
                  <span className={styles.label}>{t.general.singleInstance}</span>
                  <span className={styles.badge}>{t.general.singleInstanceAlwaysOn}</span>
                </div>
              </div>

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

              <div className={styles.field}>
                <span className={styles.label}>{t.general.excludedApps}</span>
                <span className={styles.hint}>{t.general.excludedAppsHint}</span>

                {settings.excludedApps.length > 0 && (
                  <div className={styles.chipGroup}>
                    {settings.excludedApps.map((appName) => (
                      <span key={appName} className={styles.chipTag}>
                        {appName}
                        <button
                          type="button"
                          className={styles.chipRemove}
                          aria-label={isZh ? `移除 ${appName}` : `Remove ${appName}`}
                          onClick={() => void handleRemoveExcludedApp(appName)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className={styles.fieldRow}>
                  <DropdownSelect
                    ariaLabel={isZh ? '快捷添加常见排除应用' : 'Quick add excluded app'}
                    value=""
                    options={[
                      {
                        value: '',
                        label: isZh ? '从常见应用中快捷添加…' : 'Quick add a common app…',
                      },
                      ...COMMON_EXCLUDED_APPS.filter(
                        (item) => !settings.excludedApps.includes(item.value),
                      ).map((item) => ({
                        value: item.value,
                        label: isZh ? item.labelZh : item.labelEn,
                      })),
                    ]}
                    onChange={(val) => {
                      if (val) {
                        void handleAddExcludedApp(val)
                      }
                    }}
                  />

                  <div className={styles.inlineRow}>
                    <input
                      className={styles.input}
                      placeholder={
                        isZh ? '或输入其他应用名 / 包名' : 'Or enter another app name / bundle ID'
                      }
                      value={customExcludedApp}
                      onChange={(e) => setCustomExcludedApp(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && customExcludedApp.trim()) {
                          e.preventDefault()
                          void handleAddExcludedApp(customExcludedApp)
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={styles.btn}
                      disabled={saving || !customExcludedApp.trim()}
                      onClick={() => void handleAddExcludedApp(customExcludedApp)}
                    >
                      {t.app.add}
                    </button>
                  </div>
                </div>
              </div>
            </section>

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
                    const nextArchive = { ...settings.archive, enabled: e.target.checked }
                    setSettings({ ...settings, archive: nextArchive })
                    void savePatch({ archive: nextArchive })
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
                    const nextArchive = {
                      ...settings.archive,
                      saveCaptureImages: e.target.checked,
                    }
                    setSettings({ ...settings, archive: nextArchive })
                    void savePatch({ archive: nextArchive })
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
                  className={`${styles.btn} ${styles.btnSm}`}
                  disabled={saving}
                  onClick={async () => {
                    try {
                      await window.glossae.invoke('conversations:clear')
                      showToast(
                        'success',
                        isZh
                          ? '已清空全部历史会话及本地截图资产'
                          : 'All archived conversations cleared',
                      )
                    } catch (err) {
                      const appErr = err as AppError
                      showToast('error', appErr.message ?? '清空失败')
                    }
                  }}
                >
                  {isZh ? '清空全部历史会话' : 'Clear All Conversations'}
                </button>
              </div>
            </section>
          </>
        )}

        {section === 'model' && (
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

            <div className={styles.field}>
              <span className={styles.label}>{t.model.activeProfile}</span>
              <DropdownSelect
                ariaLabel={t.model.activeProfile}
                value={settings.activeProfileId ?? ''}
                options={[
                  { value: '', label: t.model.noActiveProfile },
                  ...settings.profiles.map((p) => ({
                    value: p.id,
                    label: `${p.name} (${p.model})`,
                  })),
                ]}
                onChange={(val) => {
                  const nextId = val ? val : null
                  setSettings({ ...settings, activeProfileId: nextId })
                  void savePatch({ activeProfileId: nextId })
                }}
              />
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

            {(() => {
              const activeProfile = settings.profiles.find((p) => p.id === settings.activeProfileId)
              if (!activeProfile) return null
              const stats =
                modelUsage[activeProfile.id] ?? createEmptyModelUsageStats(activeProfile.id)
              const formattedLastUsed = stats.lastUsedAt
                ? new Date(stats.lastUsedAt).toLocaleString(locale, {
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                  })
                : isZh
                  ? '尚未使用'
                  : 'Not used yet'

              return (
                <div
                  className={styles.usageCard}
                  aria-label={isZh ? '当前模型使用量' : 'Active Model Usage'}
                >
                  <div className={styles.usageHeader}>
                    <div>
                      <strong className={styles.usageTitle}>
                        {isZh
                          ? `当前模型使用量 · ${activeProfile.name}`
                          : `Active Model Usage · ${activeProfile.name}`}
                      </strong>
                      <div className={styles.hint}>
                        {stats.hasEstimatedTokens
                          ? isZh
                            ? '按本地累计统计（部分网关未上报 usage 时已自动按字符估算）'
                            : 'Local cumulative stats (includes character-based estimate where gateway omits usage)'
                          : isZh
                            ? '按模型服务返回的真实 Token 与本地请求累计统计'
                            : 'Cumulative stats based on provider token usage'}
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
                        disabled={stats.totalRequests === 0}
                        onClick={async () => {
                          try {
                            const res = await window.glossae.invoke('model:resetUsage', {
                              profileId: activeProfile.id,
                            })
                            setModelUsage((prev) => ({ ...prev, [activeProfile.id]: res.stats }))
                            showToast(
                              'success',
                              isZh
                                ? `已清零「${activeProfile.name}」的使用量统计`
                                : `Usage stats reset for ${activeProfile.name}`,
                            )
                          } catch (err) {
                            const appErr = err as AppError
                            showToast('error', appErr.message ?? '清零失败')
                          }
                        }}
                      >
                        {isZh ? '清零统计' : 'Reset Stats'}
                      </button>
                    </div>
                  </div>

                  <div className={styles.usageGrid}>
                    <div className={styles.usageMetric}>
                      <span className={styles.usageLabel}>{isZh ? '请求次数' : 'Requests'}</span>
                      <strong className={styles.usageValue}>
                        {stats.totalRequests.toLocaleString('en-US')}
                      </strong>
                      <span className={styles.usageSub}>
                        {isZh
                          ? `成功 ${stats.successRequests} · 失败 ${stats.failedRequests}`
                          : `OK ${stats.successRequests} · Err ${stats.failedRequests}`}
                      </span>
                    </div>

                    <div className={styles.usageMetric}>
                      <span className={styles.usageLabel}>
                        {isZh ? '总 Token' : 'Total Tokens'}
                      </span>
                      <strong className={styles.usageValue}>
                        {formatTokenCount(stats.totalTokens)}
                      </strong>
                      <span className={styles.usageSub}>
                        {isZh
                          ? `输入 ${formatTokenCount(stats.promptTokens)} · 输出 ${formatTokenCount(stats.completionTokens)}`
                          : `In ${formatTokenCount(stats.promptTokens)} · Out ${formatTokenCount(stats.completionTokens)}`}
                      </span>
                    </div>

                    <div className={styles.usageMetric}>
                      <span className={styles.usageLabel}>{isZh ? '最近使用' : 'Last Used'}</span>
                      <strong className={styles.usageValueSm}>{formattedLastUsed}</strong>
                      <span className={styles.usageSub}>{activeProfile.model}</span>
                    </div>
                  </div>
                </div>
              )
            })()}

            {settings.profiles.length === 0 ? (
              <p className={styles.hint}>{t.model.emptyProfiles}</p>
            ) : (
              <div className={styles.modelList}>
                {settings.profiles.map((profile) => {
                  const isActive = settings.activeProfileId === profile.id
                  const rowUsage = modelUsage[profile.id]
                  return (
                    <div
                      key={profile.id}
                      className={`${styles.modelRow} ${isActive ? styles.modelRowActive : ''}`}
                    >
                      <div className={styles.modelInfo}>
                        <div className={styles.modelTitleRow}>
                          <span className={styles.modelName}>{profile.name}</span>
                          {isActive && (
                            <span className={`${styles.badge} ${styles.badgeActive}`}>
                              {isZh ? '当前使用' : 'Active'}
                            </span>
                          )}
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
                        {!isActive && (
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnSm}`}
                            disabled={saving}
                            onClick={() =>
                              void savePatch(
                                { activeProfileId: profile.id },
                                isZh
                                  ? `已切换当前模型：${profile.name}`
                                  : `Active model: ${profile.name}`,
                              )
                            }
                          >
                            {isZh ? '设为当前' : 'Use'}
                          </button>
                        )}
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
                          onClick={() => void handleDeleteProfile(profile)}
                        >
                          {t.app.delete}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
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
                    void savePatch({ context: nextContext })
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
                    onClick={() => void savePatch({ context: settings.context })}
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
                  const nextContext = { ...settings.context, enableWindowTitle: e.target.checked }
                  setSettings({ ...settings, context: nextContext })
                  void savePatch({ context: nextContext })
                }}
              />
              <span>{t.context.enableWindowTitle}</span>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableSurrounding}
                onChange={(e) => {
                  const nextContext = { ...settings.context, enableSurrounding: e.target.checked }
                  setSettings({ ...settings, context: nextContext })
                  void savePatch({ context: nextContext })
                }}
              />
              <span>{t.context.enableSurrounding}</span>
              <span className={styles.badge}>M3</span>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableUrl}
                onChange={(e) => {
                  const nextContext = { ...settings.context, enableUrl: e.target.checked }
                  setSettings({ ...settings, context: nextContext })
                  void savePatch({ context: nextContext })
                }}
              />
              <span>{t.context.enableUrl}</span>
              <span className={styles.badge}>M3</span>
            </label>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableDocument}
                onChange={(e) => {
                  const nextContext = { ...settings.context, enableDocument: e.target.checked }
                  setSettings({ ...settings, context: nextContext })
                  void savePatch({ context: nextContext })
                }}
              />
              <span>{t.context.enableDocument}</span>
              <span className={styles.badge}>M3</span>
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
                      const mode = val as 'off' | 'builtin' | 'native'
                      const { apiKeyLastFour: _last, ...restWs } = settings.search.webSearch
                      void _last
                      void savePatch({
                        search: {
                          engines: settings.search.engines,
                          activeEngineId: settings.search.activeEngineId,
                          webSearch: { ...restWs, mode },
                        },
                      })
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
                      const trigger = val as 'manual' | 'auto'
                      const { apiKeyLastFour: _last, ...restWs } = settings.search.webSearch
                      void _last
                      void savePatch({
                        search: {
                          engines: settings.search.engines,
                          activeEngineId: settings.search.activeEngineId,
                          webSearch: { ...restWs, trigger },
                        },
                      })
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
                      const { apiKeyLastFour: _last, ...restWs } = settings.search.webSearch
                      void _last
                      void savePatch({
                        search: {
                          engines: settings.search.engines,
                          activeEngineId: settings.search.activeEngineId,
                          webSearch: { ...restWs, fallbackToBuiltin: e.target.checked },
                        },
                      })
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
                          const provider = val as 'duckduckgo' | 'searxng' | 'tavily' | 'brave'
                          const { apiKeyLastFour: _last, ...restWs } = settings.search.webSearch
                          void _last
                          void savePatch({
                            search: {
                              engines: settings.search.engines,
                              activeEngineId: settings.search.activeEngineId,
                              webSearch: { ...restWs, provider },
                            },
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
                          const maxResults = Number(val)
                          const { apiKeyLastFour: _last, ...restWs } = settings.search.webSearch
                          void _last
                          void savePatch({
                            search: {
                              engines: settings.search.engines,
                              activeEngineId: settings.search.activeEngineId,
                              webSearch: { ...restWs, maxResults },
                            },
                          })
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
                          const { apiKeyLastFour: _last, ...restWs } = settings.search.webSearch
                          void _last
                          void savePatch({
                            search: {
                              engines: settings.search.engines,
                              activeEngineId: settings.search.activeEngineId,
                              webSearch: { ...restWs, searxngBaseUrl: e.target.value.trim() },
                            },
                          })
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
                            onClick={() => void savePatch({ webSearchApiKeyWrite: { apiKey: '' } })}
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
                    void savePatch({
                      search: {
                        engines: settings.search.engines,
                        activeEngineId: val ? val : null,
                      },
                    })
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
                    onChange={(e) =>
                      void savePatch({
                        search: {
                          engines: settings.search.engines.map((item) =>
                            item.id === engine.id ? { ...item, enabled: e.target.checked } : item,
                          ),
                          activeEngineId: settings.search.activeEngineId,
                        },
                      })
                    }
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
                        void savePatch({
                          search: {
                            engines: settings.search.engines.filter(
                              (item) => item.id !== engine.id,
                            ),
                            activeEngineId: settings.search.activeEngineId,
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
                  onClick={async () => {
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
                  }}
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
                    const nextKnowledge = {
                      ...settings.knowledge,
                      draftRetentionDays: Number(val),
                    }
                    setSettings({ ...settings, knowledge: nextKnowledge })
                    void savePatch({ knowledge: nextKnowledge })
                  }}
                />
              </div>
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
                    const nextKnowledge = {
                      ...settings.knowledge,
                      obsidian: { ...settings.knowledge.obsidian, enabled: e.target.checked },
                    }
                    setSettings({ ...settings, knowledge: nextKnowledge })
                    void savePatch({ knowledge: nextKnowledge })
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
                      const nextKnowledge = {
                        ...settings.knowledge,
                        obsidian: {
                          ...settings.knowledge.obsidian,
                          fileNameTemplate: val,
                        },
                      }
                      setSettings({ ...settings, knowledge: nextKnowledge })
                      void savePatch({ knowledge: nextKnowledge })
                    }
                  }}
                />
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

                  {customFilenameMode && (
                    <label className={styles.field}>
                      <span className={styles.label}>{t.knowledge.obsidianTemplate}</span>
                      <input
                        className={styles.input}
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
                    </label>
                  )}

                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      disabled={saving}
                      onClick={() => void savePatch({ knowledge: settings.knowledge })}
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
                  ? '选中文字后按快捷键即可弹出悬浮工具栏；点击下方快捷键框直接按下键盘组合键即可录制。'
                  : 'Click any shortcut field below and press a key combination to record it.'}
              </span>
            </div>

            {(
              [
                {
                  field: 'triggerToolbar' as const,
                  label: isZh ? '呼出悬浮工具栏快捷键' : 'Trigger Toolbar Shortcut',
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
                <div key={field} className={styles.field}>
                  <span className={styles.label}>{label}</span>
                  <div className={styles.recorderRow}>
                    <button
                      type="button"
                      className={`${styles.recorderBtn} ${isRecording ? styles.recorderBtnRecording : ''}`}
                      aria-label={label}
                      onClick={() => setRecordingShortcut(isRecording ? null : field)}
                    >
                      {isRecording
                        ? isZh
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
              <span className={styles.badge}>Config v{settings.configVersion}</span>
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
          onClose={() => setEditingModal(null)}
          onValidationError={(message) => showToast('error', message)}
        />
      )}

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
