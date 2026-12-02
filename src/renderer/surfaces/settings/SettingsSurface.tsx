import { useEffect, useMemo, useState } from 'react'
import { MODEL_PROFILE_DEFAULTS, validateModelProfileInput } from '@contracts/facade'
import type {
  AppError,
  AppSettingsView,
  ModelProfileInput,
  ModelProfileView,
  PermissionStatus,
  SettingsPatch,
  SettingsSection,
} from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import styles from './SettingsSurface.module.css'

const OBSIDIAN_TEMPLATE_PREVIEW = `---
glossae_id: 00000000-0000-0000-0000-000000000000
term: muse
domain: linux.do
kind: term
confidence: high
source_url: https://example.com/t/123
created: 2026-11-29T10:00:00Z
updated: 2026-11-30T09:30:00Z
---

# muse

<!-- glossae:begin -->

## 核心含义

当前语境下指某个模型或工具代号。

## 要点

- 常见于模型与工具讨论
- 具体含义随版块与上下文变化

## 出现记录

- 2026-11-29 · linux.do · 「最近在用 muse 写代码……」

<!-- glossae:end -->`

const SECTIONS: readonly SettingsSection[] = [
  'general',
  'model',
  'context',
  'search',
  'knowledge',
  'shortcuts',
  'about',
]

function applyDocumentTheme(theme: AppSettingsView['theme']): void {
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const resolved = theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme
  document.documentElement.dataset.theme = resolved
}

function toProfileInput(profile: ModelProfileView): ModelProfileInput {
  const { apiKeyLastFour: _lastFour, ...input } = profile
  void _lastFour
  return input
}

export function SettingsSurface() {
  const [settings, setSettings] = useState<AppSettingsView | null>(null)
  const [permissions, setPermissions] = useState<PermissionStatus | null>(null)
  const [section, setSection] = useState<SettingsSection>('general')
  const [statusMessage, setStatusMessage] = useState<{
    id: number
    kind: 'success' | 'error'
    text: string
  } | null>(null)
  const [saving, setSaving] = useState(false)

  function showToast(kind: 'success' | 'error', text: string): void {
    setStatusMessage({ id: Date.now(), kind, text })
  }

  useEffect(() => {
    if (!statusMessage) return
    const timer = window.setTimeout(() => {
      setStatusMessage((prev) => (prev?.id === statusMessage.id ? null : prev))
    }, 4500)
    return () => window.clearTimeout(timer)
  }, [statusMessage])

  // 模型密钥暂存编辑态：仅在用户点击保存时经 apiKeyWrites 传入主进程，不写回持久化视图
  const [pendingApiKeys, setPendingApiKeys] = useState<Record<string, string>>({})
  const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({})
  const [excludedAppsText, setExcludedAppsText] = useState('')
  const [ocrLanguagesText, setOcrLanguagesText] = useState('')
  const [customEngineName, setCustomEngineName] = useState('')
  const [customEngineTemplate, setCustomEngineTemplate] = useState('')

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const [view, perm] = await Promise.all([
          window.glossae.invoke('settings:get'),
          window.glossae.invoke('permission:status'),
        ])
        if (!active) return
        setSettings(view)
        setPermissions(perm)
        setExcludedAppsText(view.excludedApps.join('\n'))
        setOcrLanguagesText(view.context.ocrLanguages.join(', '))
        applyDocumentTheme(view.theme)
      } catch (err) {
        if (!active) return
        const appErr = err as AppError
        showToast('error', appErr.message || '加载设置失败')
      }
    }
    void load()

    const unsubscribe = window.glossae.on('settings:navigate', (payload) => {
      setSection(payload.section)
    })

    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const { locale, t } = useMemo(
    () => getMessages(settings?.language ?? 'system'),
    [settings?.language],
  )

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    if (settings) {
      applyDocumentTheme(settings.theme)
    }
  }, [settings])

  async function savePatch(patch: SettingsPatch, successText?: string): Promise<void> {
    setSaving(true)
    setStatusMessage(null)
    try {
      const updated = await window.glossae.invoke('settings:update', patch)
      setSettings(updated)
      setExcludedAppsText(updated.excludedApps.join('\n'))
      setOcrLanguagesText(updated.context.ocrLanguages.join(', '))
      setPendingApiKeys({})
      showToast('success', successText ?? t.app.saved)
    } catch (err) {
      const appErr = err as AppError
      showToast('error', `${appErr.code ?? 'ERROR'}: ${appErr.message ?? '保存失败'}`)
    } finally {
      setSaving(false)
    }
  }

  function handleAddProfile(): void {
    if (!settings) return
    const id = crypto.randomUUID()
    const newProfile: ModelProfileView = {
      id,
      name: `Model ${settings.profiles.length + 1}`,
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
    setSettings({
      ...settings,
      profiles: [...settings.profiles, newProfile],
      activeProfileId: settings.activeProfileId ?? id,
    })
  }

  function handleUpdateProfileField<K extends keyof ModelProfileView>(
    profileId: string,
    key: K,
    value: ModelProfileView[K],
  ): void {
    if (!settings) return
    setSettings({
      ...settings,
      profiles: settings.profiles.map((p) => (p.id === profileId ? { ...p, [key]: value } : p)),
    })
  }

  function handleDeleteProfile(profileId: string): void {
    if (!settings) return
    const remaining = settings.profiles.filter((p) => p.id !== profileId)
    const nextActive = settings.activeProfileId === profileId ? null : settings.activeProfileId
    const nextPending = { ...pendingApiKeys }
    delete nextPending[profileId]
    setPendingApiKeys(nextPending)
    void savePatch({
      profiles: remaining.map(toProfileInput),
      activeProfileId: nextActive,
    })
  }

  async function handleSaveModels(): Promise<void> {
    if (!settings) return
    const inputs = settings.profiles.map(toProfileInput)
    for (const input of inputs) {
      const err = validateModelProfileInput(input)
      if (err) {
        showToast('error', `${err.code}: ${err.message}`)
        return
      }
    }
    const apiKeyWrites = Object.entries(pendingApiKeys).map(([profileId, apiKey]) => ({
      profileId,
      apiKey,
    }))
    await savePatch({
      profiles: inputs,
      activeProfileId: settings.activeProfileId,
      streamOutput: settings.streamOutput,
      ...(apiKeyWrites.length > 0 ? { apiKeyWrites } : {}),
    })
  }

  async function handleClearApiKey(profileId: string): Promise<void> {
    if (!settings) return
    await savePatch({
      apiKeyWrites: [{ profileId, apiKey: '' }],
    })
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
              ? locale === 'en-US'
                ? `, model verified (${models.length} available)`
                : `，已验证模型可用（共 ${models.length} 个模型）`
              : ''
          showToast('success', `OK (${result.latencyMs}ms${countHint})`)
        } else {
          showToast(
            'error',
            locale === 'en-US'
              ? `Connected (${result.latencyMs}ms), but model ID "${currentModel}" was not found in the provider list. Select an available model below and save.`
              : `连接正常（${result.latencyMs}ms），但当前模型 ID「${currentModel}」未出现在服务端可用列表中，请在下方选择正确 ID 后保存`,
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

  async function handleRequestPermission(kind: 'accessibility' | 'screen'): Promise<void> {
    const next = await window.glossae.invoke('permission:request', { kind })
    setPermissions(next)
  }

  async function handleRefreshPermissions(): Promise<void> {
    const next = await window.glossae.invoke('permission:status')
    setPermissions(next)
    showToast(
      'success',
      locale === 'en-US'
        ? 'Permission status refreshed'
        : '已刷新系统权限状态（若刚勾选辅助功能未立即生效，重启应用即可）',
    )
  }

  async function handlePickVault(): Promise<void> {
    if (!settings) return
    const res = await window.glossae.invoke('dialog:pickDirectory', { purpose: 'obsidianVault' })
    if (res.path) {
      setSettings({
        ...settings,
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
    await savePatch({
      search: {
        ...settings.search,
        engines: nextEngines,
      },
    })
    setCustomEngineName('')
    setCustomEngineTemplate('')
  }

  if (!settings) {
    return (
      <main className={styles.content}>
        <p>{t.app.loading}</p>
      </main>
    )
  }

  return (
    <div className={styles.shell}>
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
            onClick={() => setSection(item)}
          >
            {t.nav[item]}
          </button>
        ))}
      </aside>

      <main className={styles.content}>
        {!settings.onboardingCompleted && (
          <section className={styles.banner} aria-label="Onboarding">
            <h2 className={styles.bannerTitle}>{t.onboarding.title}</h2>
            <p className={styles.bannerText}>{t.onboarding.description}</p>
            <p className={styles.bannerText}>{t.onboarding.privacyNote}</p>
            {permissions && (
              <div className={styles.actions}>
                <span className={styles.badge}>
                  {t.onboarding.accessibility}: {permissions.accessibility}
                </span>
                {permissions.accessibility !== 'granted' &&
                  permissions.accessibility !== 'notRequired' && (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void handleRequestPermission('accessibility')}
                    >
                      {t.onboarding.requestPermission}
                    </button>
                  )}
                <span className={styles.badge}>
                  {t.onboarding.screenRecording}: {permissions.screen}
                </span>
                {permissions.screen !== 'granted' && permissions.screen !== 'notRequired' && (
                  <button
                    type="button"
                    className={styles.btn}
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
            {permissions && (
              <section className={styles.card} aria-label="System Permissions">
                <div className={styles.profileHeader}>
                  <h2 className={styles.sectionTitle}>
                    {locale === 'en-US' ? 'System Permissions' : '系统权限'}
                  </h2>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => void handleRefreshPermissions()}
                  >
                    {locale === 'en-US' ? 'Refresh Status' : '刷新状态'}
                  </button>
                </div>
                <div className={styles.hint}>
                  {locale === 'en-US'
                    ? 'macOS requires Accessibility permission for global text selection monitoring, and Screen Recording permission for screenshot / L2 context.'
                    : 'macOS 全局划词监听需要“辅助功能”权限，截图与 L2 前后文需要“屏幕录制”权限；授权后点击刷新状态，如系统要求生效可重启一次应用。'}
                </div>
                <div className={styles.actions}>
                  <span className={styles.badge}>
                    {t.onboarding.accessibility}: {permissions.accessibility}
                  </span>
                  {permissions.accessibility !== 'notRequired' && (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void handleRequestPermission('accessibility')}
                    >
                      {t.onboarding.requestPermission}
                    </button>
                  )}
                  <span className={styles.badge}>
                    {t.onboarding.screenRecording}: {permissions.screen}
                  </span>
                  {permissions.screen !== 'notRequired' && (
                    <button
                      type="button"
                      className={styles.btn}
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
                <label className={styles.field}>
                  <span className={styles.label}>{t.general.language}</span>
                  <select
                    className={styles.select}
                    value={settings.language}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        language: e.target.value as AppSettingsView['language'],
                      })
                    }
                  >
                    <option value="system">{t.general.languageSystem}</option>
                    <option value="zh-CN">{t.general.languageZh}</option>
                    <option value="en-US">{t.general.languageEn}</option>
                  </select>
                </label>

                <label className={styles.field}>
                  <span className={styles.label}>{t.general.theme}</span>
                  <select
                    className={styles.select}
                    value={settings.theme}
                    onChange={(e) => {
                      const nextTheme = e.target.value as AppSettingsView['theme']
                      setSettings({
                        ...settings,
                        theme: nextTheme,
                      })
                      // 立即同步原生窗口主题（macOS/Windows 标题栏），避免内容区与标题栏割裂
                      void savePatch({ theme: nextTheme })
                    }}
                  >
                    <option value="system">{t.general.themeSystem}</option>
                    <option value="light">{t.general.themeLight}</option>
                    <option value="dark">{t.general.themeDark}</option>
                  </select>
                </label>
              </div>

              <div className={styles.fieldRow}>
                <label className={styles.field}>
                  <span className={styles.label}>{t.general.translationTarget}</span>
                  <input
                    className={styles.input}
                    value={settings.translationTargetLanguage}
                    onChange={(e) =>
                      setSettings({ ...settings, translationTargetLanguage: e.target.value })
                    }
                  />
                </label>

                <div className={styles.field}>
                  <span className={styles.label}>{t.general.singleInstance}</span>
                  <span className={styles.badge}>{t.general.singleInstanceAlwaysOn}</span>
                </div>
              </div>

              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={settings.launchAtLogin}
                  onChange={(e) => setSettings({ ...settings, launchAtLogin: e.target.checked })}
                />
                <span>{t.general.launchAtLogin}</span>
              </label>

              <label className={styles.field}>
                <span className={styles.label}>{t.general.excludedApps}</span>
                <span className={styles.hint}>{t.general.excludedAppsHint}</span>
                <textarea
                  className={styles.textarea}
                  value={excludedAppsText}
                  onChange={(e) => setExcludedAppsText(e.target.value)}
                />
              </label>

              <div className={styles.actions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={saving}
                  onClick={() =>
                    void savePatch({
                      language: settings.language,
                      theme: settings.theme,
                      translationTargetLanguage:
                        settings.translationTargetLanguage.trim() || 'zh-CN',
                      launchAtLogin: settings.launchAtLogin,
                      excludedApps: excludedAppsText
                        .split(/\r?\n/)
                        .map((item) => item.trim())
                        .filter(Boolean),
                    })
                  }
                >
                  {t.app.save}
                </button>
              </div>
            </section>
          </>
        )}

        {section === 'model' && (
          <section className={styles.card}>
            <div className={styles.profileHeader}>
              <h2 className={styles.sectionTitle}>{t.model.profilesTitle}</h2>
              <button type="button" className={styles.btn} onClick={handleAddProfile}>
                {t.model.addProfile}
              </button>
            </div>

            <label className={styles.field}>
              <span className={styles.label}>{t.model.activeProfile}</span>
              <select
                className={styles.select}
                value={settings.activeProfileId ?? ''}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    activeProfileId: e.target.value ? e.target.value : null,
                  })
                }
              >
                <option value="">{t.model.noActiveProfile}</option>
                {settings.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.model})
                  </option>
                ))}
              </select>
            </label>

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
                {locale === 'en-US'
                  ? 'Streaming output (display answer incrementally while generating)'
                  : '流式输出（生成过程中逐字实时展示回答；关闭后等待整段完成后一次显示）'}
              </span>
            </label>

            {settings.profiles.length === 0 ? (
              <p className={styles.hint}>{t.model.emptyProfiles}</p>
            ) : (
              settings.profiles.map((profile) => (
                <div key={profile.id} className={styles.profileCard}>
                  <div className={styles.profileHeader}>
                    <strong>{profile.name}</strong>
                    <div className={styles.actions}>
                      <button
                        type="button"
                        className={styles.btn}
                        onClick={() => void handleTestProfile(profile.id)}
                      >
                        {t.model.testConnection}
                      </button>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnDanger}`}
                        onClick={() => handleDeleteProfile(profile.id)}
                      >
                        {t.app.delete}
                      </button>
                    </div>
                  </div>

                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.name}</span>
                      <input
                        className={styles.input}
                        value={profile.name}
                        onChange={(e) =>
                          handleUpdateProfileField(profile.id, 'name', e.target.value)
                        }
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.protocol}</span>
                      <select
                        className={styles.select}
                        value={profile.protocol}
                        onChange={(e) =>
                          handleUpdateProfileField(
                            profile.id,
                            'protocol',
                            e.target.value as ModelProfileView['protocol'],
                          )
                        }
                      >
                        <option value="openai">OpenAI Compatible</option>
                        <option value="anthropic">Anthropic Messages</option>
                      </select>
                    </label>
                  </div>

                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.baseUrl}</span>
                      <input
                        className={styles.input}
                        value={profile.baseUrl}
                        onChange={(e) =>
                          handleUpdateProfileField(profile.id, 'baseUrl', e.target.value)
                        }
                      />
                      <span className={styles.hint}>
                        {profile.protocol === 'openai'
                          ? t.model.baseUrlHintOpenAI
                          : t.model.baseUrlHintAnthropic}
                      </span>
                    </label>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.modelName}</span>
                      <input
                        className={styles.input}
                        value={profile.model}
                        onChange={(e) =>
                          handleUpdateProfileField(profile.id, 'model', e.target.value)
                        }
                      />
                      {(fetchedModels[profile.id]?.length ?? 0) > 0 && (
                        <select
                          className={styles.select}
                          aria-label={
                            locale === 'en-US' ? 'Select available model ID' : '选择可用模型 ID'
                          }
                          value={
                            fetchedModels[profile.id]?.includes(profile.model.trim())
                              ? profile.model.trim()
                              : ''
                          }
                          onChange={(e) => {
                            if (e.target.value) {
                              handleUpdateProfileField(profile.id, 'model', e.target.value)
                            }
                          }}
                        >
                          <option value="">
                            {locale === 'en-US'
                              ? `Choose from ${fetchedModels[profile.id]?.length ?? 0} fetched models…`
                              : `从已获取的 ${fetchedModels[profile.id]?.length ?? 0} 个模型 ID 中选择…`}
                          </option>
                          {fetchedModels[profile.id]?.map((modelId) => (
                            <option key={modelId} value={modelId}>
                              {modelId}
                            </option>
                          ))}
                        </select>
                      )}
                    </label>
                  </div>

                  <div className={styles.field}>
                    <span className={styles.label}>
                      {t.model.apiKey} —{' '}
                      {profile.apiKeyLastFour
                        ? `${t.model.apiKeyStored}${profile.apiKeyLastFour}）`
                        : t.model.apiKeyNotSet}
                    </span>
                    <div className={styles.actions}>
                      <input
                        type="password"
                        className={styles.input}
                        style={{ flex: 1 }}
                        placeholder={t.model.apiKeyPlaceholder}
                        value={pendingApiKeys[profile.id] ?? ''}
                        onChange={(e) =>
                          setPendingApiKeys({ ...pendingApiKeys, [profile.id]: e.target.value })
                        }
                      />
                      {profile.apiKeyLastFour && (
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={saving}
                          onClick={() => void handleClearApiKey(profile.id)}
                        >
                          {t.model.clearApiKey}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.contextWindow}</span>
                      <input
                        type="number"
                        className={styles.input}
                        value={profile.contextWindow}
                        onChange={(e) =>
                          handleUpdateProfileField(
                            profile.id,
                            'contextWindow',
                            Number(e.target.value),
                          )
                        }
                      />
                    </label>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.maxOutputTokens}</span>
                      <input
                        type="number"
                        className={styles.input}
                        value={profile.maxOutputTokens}
                        onChange={(e) =>
                          handleUpdateProfileField(
                            profile.id,
                            'maxOutputTokens',
                            Number(e.target.value),
                          )
                        }
                      />
                    </label>
                  </div>

                  <div className={styles.fieldRow}>
                    <label className={styles.field}>
                      <span className={styles.label}>{t.model.temperature}</span>
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        max="2"
                        className={styles.input}
                        value={profile.temperature}
                        onChange={(e) =>
                          handleUpdateProfileField(
                            profile.id,
                            'temperature',
                            Number(e.target.value),
                          )
                        }
                      />
                    </label>
                    <div className={styles.field} style={{ justifyContent: 'center' }}>
                      <label className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={profile.vision}
                          onChange={(e) =>
                            handleUpdateProfileField(profile.id, 'vision', e.target.checked)
                          }
                        />
                        <span>{t.model.vision}</span>
                      </label>
                      <label className={styles.checkboxRow}>
                        <input
                          type="checkbox"
                          checked={profile.jsonMode}
                          onChange={(e) =>
                            handleUpdateProfileField(profile.id, 'jsonMode', e.target.checked)
                          }
                        />
                        <span>{t.model.jsonMode}</span>
                      </label>
                    </div>
                  </div>
                </div>
              ))
            )}

            <div className={styles.actions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={saving}
                onClick={() => void handleSaveModels()}
              >
                {t.app.save}
              </button>
              <span className={styles.hint}>{t.model.saveFirstToTest}</span>
            </div>
          </section>
        )}

        {section === 'context' && (
          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>{t.nav.context}</h2>
            <label className={styles.field}>
              <span className={styles.label}>{t.context.budgetTokens}</span>
              <input
                type="number"
                className={styles.input}
                value={settings.context.budgetTokens}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    context: { ...settings.context, budgetTokens: Number(e.target.value) },
                  })
                }
              />
            </label>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableWindowTitle}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableWindowTitle: e.target.checked },
                  })
                }
              />
              <span>{t.context.enableWindowTitle}</span>
            </label>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableSurrounding}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableSurrounding: e.target.checked },
                  })
                }
              />
              <span>{t.context.enableSurrounding}</span>
            </label>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableUrl}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableUrl: e.target.checked },
                  })
                }
              />
              <span>{t.context.enableUrl}</span>
            </label>
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.context.enableDocument}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    context: { ...settings.context, enableDocument: e.target.checked },
                  })
                }
              />
              <span>{t.context.enableDocument}</span>
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{t.context.ocrLanguages}</span>
              <input
                className={styles.input}
                value={ocrLanguagesText}
                onChange={(e) => setOcrLanguagesText(e.target.value)}
              />
            </label>
            <div className={styles.actions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={saving}
                onClick={() =>
                  void savePatch({
                    context: {
                      ...settings.context,
                      ocrLanguages: ocrLanguagesText
                        .split(',')
                        .map((item) => item.trim())
                        .filter(Boolean),
                    },
                  })
                }
              >
                {t.app.save}
              </button>
            </div>
          </section>
        )}

        {section === 'search' && (
          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>{t.search.enginesTitle}</h2>

            <label className={styles.field}>
              <span className={styles.label}>{t.search.defaultEngine}</span>
              <select
                className={styles.select}
                value={settings.search.activeEngineId ?? ''}
                onChange={(e) =>
                  void savePatch({
                    search: {
                      ...settings.search,
                      activeEngineId: e.target.value ? e.target.value : null,
                    },
                  })
                }
              >
                <option value="">{t.search.unsetDefault}</option>
                {settings.search.engines.map((engine) => (
                  <option key={engine.id} value={engine.id}>
                    {engine.name}
                  </option>
                ))}
              </select>
            </label>

            {settings.search.engines.map((engine) => (
              <div key={engine.id} className={styles.engineRow}>
                <input
                  type="checkbox"
                  checked={engine.enabled}
                  aria-label={engine.name}
                  onChange={(e) =>
                    void savePatch({
                      search: {
                        ...settings.search,
                        engines: settings.search.engines.map((item) =>
                          item.id === engine.id ? { ...item, enabled: e.target.checked } : item,
                        ),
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
                    className={`${styles.btn} ${styles.btnDanger}`}
                    onClick={() =>
                      void savePatch({
                        search: {
                          ...settings.search,
                          engines: settings.search.engines.filter((item) => item.id !== engine.id),
                        },
                      })
                    }
                  >
                    {t.app.delete}
                  </button>
                )}
              </div>
            ))}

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
                className={styles.btn}
                onClick={() => void handleTestSearchTemplate()}
              >
                {t.search.testTemplate}
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={saving}
                onClick={() => void handleAddCustomEngine()}
              >
                {t.search.addEngine}
              </button>
            </div>
          </section>
        )}

        {section === 'knowledge' && (
          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>{t.nav.knowledge}</h2>

            <div className={styles.actions}>
              <span className={styles.badge}>
                {t.knowledge.entriesCount}: {settings.knowledgeStatus.entryCount}
              </span>
              <span className={styles.badge}>
                {t.knowledge.draftsCount}: {settings.knowledgeStatus.draftCount}
              </span>
              <span className={styles.badge}>
                {t.knowledge.sqliteStatus}: {settings.knowledgeStatus.sqliteEnabled ? 'ON' : 'OFF'}
              </span>
            </div>

            <div className={styles.field}>
              <span className={styles.label}>{t.knowledge.jsonlPath}</span>
              <code className={styles.codePreview}>{settings.knowledgeStatus.jsonlPath}</code>
            </div>

            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={settings.knowledge.obsidian.enabled}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    knowledge: {
                      ...settings.knowledge,
                      obsidian: { ...settings.knowledge.obsidian, enabled: e.target.checked },
                    },
                  })
                }
              />
              <span>{t.knowledge.obsidianEnabled}</span>
            </label>

            <div className={styles.field}>
              <span className={styles.label}>{t.knowledge.obsidianVault}</span>
              <div className={styles.actions}>
                <input
                  className={styles.input}
                  style={{ flex: 1 }}
                  readOnly
                  value={settings.knowledge.obsidian.vaultPath ?? ''}
                />
                <button type="button" className={styles.btn} onClick={() => void handlePickVault()}>
                  {t.knowledge.pickVault}
                </button>
              </div>
            </div>

            <div className={styles.fieldRow}>
              <label className={styles.field}>
                <span className={styles.label}>{t.knowledge.obsidianFolder}</span>
                <input
                  className={styles.input}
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
            </div>

            <label className={styles.field}>
              <span className={styles.label}>{t.knowledge.draftRetentionDays}</span>
              <input
                type="number"
                min="1"
                max="365"
                className={styles.input}
                value={settings.knowledge.draftRetentionDays}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    knowledge: {
                      ...settings.knowledge,
                      draftRetentionDays: Number(e.target.value),
                    },
                  })
                }
              />
            </label>

            <div className={styles.field}>
              <div className={styles.profileHeader}>
                <span className={styles.label}>{t.knowledge.templatePreview}</span>
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => void handleCopyObsidianTemplate()}
                >
                  {t.knowledge.copyTemplate}
                </button>
              </div>
              <pre className={styles.codePreview}>{OBSIDIAN_TEMPLATE_PREVIEW}</pre>
            </div>

            <div className={styles.actions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={saving}
                onClick={() => void savePatch({ knowledge: settings.knowledge })}
              >
                {t.app.save}
              </button>
            </div>
          </section>
        )}

        {section === 'shortcuts' && (
          <section className={styles.card}>
            <h2 className={styles.sectionTitle}>{t.nav.shortcuts}</h2>

            <label className={styles.field}>
              <span className={styles.label}>
                {locale === 'en-US' ? 'Toolbar Trigger Mode' : '悬浮工具栏触发方式'}
              </span>
              <select
                className={styles.select}
                value={settings.selectionTriggerMode}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    selectionTriggerMode: e.target.value as AppSettingsView['selectionTriggerMode'],
                  })
                }
              >
                <option value="both">
                  {locale === 'en-US'
                    ? 'Auto on selection + Global shortcut (Recommended)'
                    : '自动划词 + 快捷键同时启用（推荐）'}
                </option>
                <option value="hotkey">
                  {locale === 'en-US' ? 'Global shortcut only' : '仅快捷键呼出（不自动弹出）'}
                </option>
                <option value="auto">
                  {locale === 'en-US' ? 'Auto on selection only' : '仅自动划词弹出'}
                </option>
              </select>
              <span className={styles.hint}>
                {locale === 'en-US'
                  ? 'Press the toolbar shortcut after selecting text in any app (supports clipboard fallback with auto-restore).'
                  : '在任意应用中选中文字后按下快捷键即可弹出悬浮工具栏（读取不到时自动通过模拟复制兜底并恢复原剪贴板）。'}
              </span>
            </label>

            <div className={styles.fieldRow}>
              <label className={styles.field}>
                <span className={styles.label}>
                  {locale === 'en-US' ? 'Trigger Toolbar Shortcut' : '呼出悬浮工具栏快捷键'}
                </span>
                <input
                  className={styles.input}
                  value={settings.shortcuts.triggerToolbar}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      shortcuts: { ...settings.shortcuts, triggerToolbar: e.target.value },
                    })
                  }
                />
              </label>
              <label className={styles.field}>
                <span className={styles.label}>{t.shortcuts.capture}</span>
                <input
                  className={styles.input}
                  value={settings.shortcuts.capture}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      shortcuts: { ...settings.shortcuts, capture: e.target.value },
                    })
                  }
                />
              </label>
            </div>

            <div className={styles.fieldRow}>
              <label className={styles.field}>
                <span className={styles.label}>{t.shortcuts.closePanel}</span>
                <input
                  className={styles.input}
                  value={settings.shortcuts.closePanel}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      shortcuts: { ...settings.shortcuts, closePanel: e.target.value },
                    })
                  }
                />
              </label>
            </div>

            <div className={styles.actions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={saving}
                onClick={() =>
                  void savePatch({
                    selectionTriggerMode: settings.selectionTriggerMode,
                    shortcuts: settings.shortcuts,
                  })
                }
              >
                {t.app.save}
              </button>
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

      {statusMessage && (
        <div className={styles.toastContainer} aria-live="polite">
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
