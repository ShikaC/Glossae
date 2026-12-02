import { useEffect, useState } from 'react'
import { validateModelProfileInput } from '@contracts/facade'
import type { ModelProfileInput, ModelProfileView, ResolvedUiLanguage } from '@contracts/types'
import type { Messages } from '@renderer/i18n/index'
import { CONTEXT_WINDOW_PRESETS, MAX_OUTPUT_PRESETS, PROVIDER_PRESETS } from './presets'
import styles from './SettingsSurface.module.css'

export interface ModelEditorModalProps {
  mode: 'create' | 'edit'
  initialProfile: ModelProfileView
  fetchedModels: string[]
  locale: ResolvedUiLanguage
  t: Messages
  saving: boolean
  onSave: (params: {
    profile: ModelProfileInput
    apiKey?: string
    clearApiKey?: boolean
  }) => Promise<boolean>
  onClose: () => void
  onValidationError: (message: string) => void
}

function isPresetNumber(list: readonly { value: number }[], val: number): boolean {
  return list.some((item) => item.value === val)
}

/**
 * 独立模型新增/修改弹窗：
 * - 支持服务商预设一键填入协议与默认地址
 * - 上下文窗口与最大输出使用常用档位下拉（支持切换自定义数值）
 * - 采样温度使用滑块调节
 * - 保留 API 密钥密码框、自定义服务地址与模型 ID（并支持已拉取可用模型下拉一键回填）
 */
export function ModelEditorModal({
  mode,
  initialProfile,
  fetchedModels,
  locale,
  t,
  saving,
  onSave,
  onClose,
  onValidationError,
}: ModelEditorModalProps) {
  const isZh = locale === 'zh-CN'
  const [draft, setDraft] = useState<ModelProfileView>(initialProfile)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [selectedPreset, setSelectedPreset] = useState('custom')
  const [customContextWindow, setCustomContextWindow] = useState(
    !isPresetNumber(CONTEXT_WINDOW_PRESETS, initialProfile.contextWindow),
  )
  const [customMaxOutput, setCustomMaxOutput] = useState(
    !isPresetNumber(MAX_OUTPUT_PRESETS, initialProfile.maxOutputTokens),
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  function handleApplyProviderPreset(presetId: string): void {
    setSelectedPreset(presetId)
    const preset = PROVIDER_PRESETS.find((item) => item.id === presetId)
    if (!preset || preset.id === 'custom') return

    setDraft((prev) => ({
      ...prev,
      name: mode === 'create' ? (isZh ? preset.labelZh : preset.labelEn) : prev.name,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel || prev.model,
      contextWindow: preset.contextWindow,
      maxOutputTokens: preset.maxOutputTokens,
    }))
    setCustomContextWindow(!isPresetNumber(CONTEXT_WINDOW_PRESETS, preset.contextWindow))
    setCustomMaxOutput(!isPresetNumber(MAX_OUTPUT_PRESETS, preset.maxOutputTokens))
  }

  async function handleSubmit(): Promise<void> {
    const { apiKeyLastFour: _lastFour, ...input } = draft
    void _lastFour

    const normalizedInput: ModelProfileInput = {
      ...input,
      name: input.name.trim(),
      baseUrl: input.baseUrl.trim(),
      model: input.model.trim(),
    }

    const err = validateModelProfileInput(normalizedInput)
    if (err) {
      onValidationError(`${err.code}: ${err.message}`)
      return
    }

    const ok = await onSave({
      profile: normalizedInput,
      ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      ...(clearApiKey ? { clearApiKey: true } : {}),
    })
    if (ok) {
      onClose()
    }
  }

  const effectiveLastFour = clearApiKey ? null : draft.apiKeyLastFour

  return (
    <div
      className={styles.modalOverlay}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className={styles.modalDialog}
        role="dialog"
        aria-modal="true"
        aria-label={
          mode === 'create' ? (isZh ? '新增模型' : 'Add Model') : isZh ? '修改模型' : 'Edit Model'
        }
      >
        <div className={styles.modalHeader}>
          <h3 className={styles.modalTitle}>
            {mode === 'create'
              ? isZh
                ? '新增模型'
                : 'Add Model'
              : isZh
                ? `修改模型 · ${initialProfile.name}`
                : `Edit Model · ${initialProfile.name}`}
          </h3>
          <button
            type="button"
            className={styles.modalClose}
            aria-label={t.app.close}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className={styles.modalBody}>
          {mode === 'create' && (
            <label className={styles.field}>
              <span className={styles.label}>
                {isZh ? '快速选择常见服务商' : 'Quick Provider Preset'}
              </span>
              <select
                className={styles.select}
                aria-label={isZh ? '快速选择常见服务商' : 'Quick Provider Preset'}
                value={selectedPreset}
                onChange={(e) => handleApplyProviderPreset(e.target.value)}
              >
                {PROVIDER_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {isZh ? preset.labelZh : preset.labelEn}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className={styles.fieldRow}>
            <label className={styles.field}>
              <span className={styles.label}>{t.model.name}</span>
              <input
                className={styles.input}
                aria-label={t.model.name}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.label}>{t.model.protocol}</span>
              <select
                className={styles.select}
                aria-label={t.model.protocol}
                value={draft.protocol}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    protocol: e.target.value as ModelProfileView['protocol'],
                  })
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
                aria-label={t.model.baseUrl}
                value={draft.baseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
              />
              <span className={styles.hint}>
                {draft.protocol === 'openai'
                  ? t.model.baseUrlHintOpenAI
                  : t.model.baseUrlHintAnthropic}
              </span>
            </label>

            <label className={styles.field}>
              <span className={styles.label}>{t.model.modelName}</span>
              <input
                className={styles.input}
                aria-label={t.model.modelName}
                value={draft.model}
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              />
              {fetchedModels.length > 0 && (
                <select
                  className={styles.select}
                  aria-label={isZh ? '选择可用模型 ID' : 'Select available model ID'}
                  value={fetchedModels.includes(draft.model.trim()) ? draft.model.trim() : ''}
                  onChange={(e) => {
                    if (e.target.value) {
                      setDraft({ ...draft, model: e.target.value })
                    }
                  }}
                >
                  <option value="">
                    {isZh
                      ? `从已获取的 ${fetchedModels.length} 个模型 ID 中选择…`
                      : `Choose from ${fetchedModels.length} fetched models…`}
                  </option>
                  {fetchedModels.map((modelId) => (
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
              {effectiveLastFour
                ? `${t.model.apiKeyStored}${effectiveLastFour}）`
                : t.model.apiKeyNotSet}
            </span>
            <div className={styles.inlineRow}>
              <input
                type="password"
                className={styles.input}
                aria-label={t.model.apiKey}
                style={{ flex: 1 }}
                placeholder={t.model.apiKeyPlaceholder}
                value={apiKeyInput}
                onChange={(e) => {
                  setApiKeyInput(e.target.value)
                  if (e.target.value.trim()) setClearApiKey(false)
                }}
              />
              {effectiveLastFour && (
                <button
                  type="button"
                  className={styles.btn}
                  disabled={saving}
                  onClick={() => {
                    setClearApiKey(true)
                    setApiKeyInput('')
                  }}
                >
                  {t.model.clearApiKey}
                </button>
              )}
            </div>
          </div>

          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <span className={styles.label}>{t.model.contextWindow}</span>
              <select
                className={styles.select}
                aria-label={t.model.contextWindow}
                value={customContextWindow ? 'custom' : String(draft.contextWindow)}
                onChange={(e) => {
                  if (e.target.value === 'custom') {
                    setCustomContextWindow(true)
                  } else {
                    setCustomContextWindow(false)
                    setDraft({ ...draft, contextWindow: Number(e.target.value) })
                  }
                }}
              >
                {CONTEXT_WINDOW_PRESETS.map((opt) => (
                  <option key={opt.value} value={String(opt.value)}>
                    {isZh ? opt.labelZh : opt.labelEn}
                  </option>
                ))}
                <option value="custom">{isZh ? '自定义数值…' : 'Custom value…'}</option>
              </select>
              {customContextWindow && (
                <input
                  type="number"
                  className={styles.input}
                  aria-label={isZh ? '自定义上下文窗口' : 'Custom Context Window'}
                  value={draft.contextWindow}
                  onChange={(e) => setDraft({ ...draft, contextWindow: Number(e.target.value) })}
                />
              )}
            </div>

            <div className={styles.field}>
              <span className={styles.label}>{t.model.maxOutputTokens}</span>
              <select
                className={styles.select}
                aria-label={t.model.maxOutputTokens}
                value={customMaxOutput ? 'custom' : String(draft.maxOutputTokens)}
                onChange={(e) => {
                  if (e.target.value === 'custom') {
                    setCustomMaxOutput(true)
                  } else {
                    setCustomMaxOutput(false)
                    setDraft({ ...draft, maxOutputTokens: Number(e.target.value) })
                  }
                }}
              >
                {MAX_OUTPUT_PRESETS.map((opt) => (
                  <option key={opt.value} value={String(opt.value)}>
                    {isZh ? opt.labelZh : opt.labelEn}
                  </option>
                ))}
                <option value="custom">{isZh ? '自定义数值…' : 'Custom value…'}</option>
              </select>
              {customMaxOutput && (
                <input
                  type="number"
                  className={styles.input}
                  aria-label={isZh ? '自定义最大输出' : 'Custom Max Output'}
                  value={draft.maxOutputTokens}
                  onChange={(e) => setDraft({ ...draft, maxOutputTokens: Number(e.target.value) })}
                />
              )}
            </div>
          </div>

          <div className={styles.fieldRow}>
            <label className={styles.field}>
              <span className={styles.label}>{t.model.temperature}</span>
              <div className={styles.sliderRow}>
                <input
                  type="range"
                  min="0"
                  max="2"
                  step="0.1"
                  className={styles.slider}
                  aria-label={t.model.temperature}
                  value={draft.temperature}
                  onChange={(e) => setDraft({ ...draft, temperature: Number(e.target.value) })}
                />
                <span className={styles.sliderValue}>{draft.temperature.toFixed(1)}</span>
              </div>
            </label>

            <div className={styles.field} style={{ justifyContent: 'center' }}>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={draft.vision}
                  onChange={(e) => setDraft({ ...draft, vision: e.target.checked })}
                />
                <span>{t.model.vision}</span>
              </label>
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={draft.jsonMode}
                  onChange={(e) => setDraft({ ...draft, jsonMode: e.target.checked })}
                />
                <span>{t.model.jsonMode}</span>
              </label>
            </div>
          </div>
        </div>

        <div className={styles.modalFooter}>
          <button type="button" className={styles.btn} onClick={onClose}>
            {t.app.cancel}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={saving}
            onClick={() => void handleSubmit()}
          >
            {t.app.save}
          </button>
        </div>
      </div>
    </div>
  )
}
