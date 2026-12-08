import { useEffect, useMemo, useRef, useState } from 'react'
import { validateModelProfileInput } from '@contracts/facade'
import type {
  AppError,
  ModelProfileInput,
  ModelProfileView,
  ResolvedUiLanguage,
} from '@contracts/types'
import { DropdownSelect } from '@renderer/components/DropdownSelect'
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
  onModelsFetched?: (profileId: string, models: string[]) => void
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
 * - 支持填写服务地址与 API Key 后一键自动获取可用模型 ID 列表并快速筛选填入
 */
export function ModelEditorModal({
  mode,
  initialProfile,
  fetchedModels,
  locale,
  t,
  saving,
  onSave,
  onModelsFetched,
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
  const [localFetchedModels, setLocalFetchedModels] = useState<string[]>(fetchedModels)
  const [fetchingModels, setFetchingModels] = useState(false)
  const [fetchFeedback, setFetchFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)
  const [modelFilter, setModelFilter] = useState('')

  // 与主进程 mergeProfiles / model:list 策略对齐：修改既有档案协议或服务域名 origin 时旧密钥会被解绑，需提示重填
  const endpointChanged = useMemo(() => {
    if (mode !== 'edit') return false
    if (draft.protocol !== initialProfile.protocol) return true
    try {
      return new URL(draft.baseUrl.trim()).origin !== new URL(initialProfile.baseUrl.trim()).origin
    } catch {
      return draft.baseUrl.trim() !== initialProfile.baseUrl.trim()
    }
  }, [draft.baseUrl, draft.protocol, initialProfile.baseUrl, initialProfile.protocol, mode])

  const availableModels = useMemo(() => {
    const merged = new Set<string>([
      ...localFetchedModels,
      ...(endpointChanged ? [] : fetchedModels),
    ])
    return Array.from(merged)
  }, [endpointChanged, fetchedModels, localFetchedModels])

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase()
    if (!q) return availableModels
    return availableModels.filter((id) => id.toLowerCase().includes(q))
  }, [availableModels, modelFilter])

  const submittingRef = useRef(false)
  const mountedRef = useRef(true)
  const fetchSeqRef = useRef(0)

  async function handleFetchAvailableModels(): Promise<void> {
    const trimmedUrl = draft.baseUrl.trim()
    if (!trimmedUrl) {
      setFetchFeedback({
        kind: 'error',
        text: isZh ? '请先填写服务地址（Base URL）' : 'Please enter Base URL first',
      })
      return
    }
    const trimmedKey = apiKeyInput.trim()
    const canReuseStoredKey =
      mode === 'edit' &&
      !endpointChanged &&
      !clearApiKey &&
      Boolean(draft.apiKeyLastFour) &&
      !trimmedKey
    if (!trimmedKey && !canReuseStoredKey) {
      setFetchFeedback({
        kind: 'error',
        text: isZh ? '请先填写 API 密钥后再获取可用模型' : 'Please enter API Key first',
      })
      return
    }

    const reqSeq = ++fetchSeqRef.current
    const targetProfileId = draft.id
    setFetchingModels(true)
    setFetchFeedback(null)
    try {
      const models = await window.glossae.invoke('model:list', {
        protocol: draft.protocol,
        baseUrl: trimmedUrl,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(canReuseStoredKey ? { profileId: targetProfileId } : {}),
      })
      if (!mountedRef.current || fetchSeqRef.current !== reqSeq) return
      setLocalFetchedModels(models)
      setModelFilter('')
      onModelsFetched?.(targetProfileId, models)
      if (models.length === 0) {
        setFetchFeedback({
          kind: 'error',
          text: isZh
            ? '服务端返回了空模型列表，请手动输入模型 ID'
            : 'Provider returned an empty model list',
        })
      } else {
        setFetchFeedback({
          kind: 'ok',
          text: isZh
            ? `已自动发现 ${models.length} 个可用模型，可在下方下拉列表直接选择`
            : `Found ${models.length} available models below`,
        })
        setDraft((prev) => (prev.model.trim() ? prev : { ...prev, model: models[0]! }))
      }
    } catch (err) {
      if (!mountedRef.current || fetchSeqRef.current !== reqSeq) return
      const appErr = err as AppError
      setFetchFeedback({
        kind: 'error',
        text:
          appErr?.message ||
          (isZh ? '获取模型列表失败，请检查地址与密钥' : 'Failed to fetch available models'),
      })
    } finally {
      if (mountedRef.current && fetchSeqRef.current === reqSeq) {
        setFetchingModels(false)
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape' && !saving && !submittingRef.current) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, saving])

  function handleApplyProviderPreset(presetId: string): void {
    setSelectedPreset(presetId)
    const preset = PROVIDER_PRESETS.find((item) => item.id === presetId)
    if (!preset || preset.id === 'custom') return

    // 切换服务商预设时立即作废在途模型发现请求并清理旧候选列表，防止跨服务商污染 model ID
    fetchSeqRef.current += 1
    setFetchingModels(false)
    setLocalFetchedModels([])
    setFetchFeedback(null)
    setModelFilter('')

    setDraft((prev) => ({
      ...prev,
      name: mode === 'create' ? (isZh ? preset.labelZh : preset.labelEn) : prev.name,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      ...(mode === 'create' ? { model: preset.defaultModel ?? '' } : {}),
      contextWindow: preset.contextWindow,
      maxOutputTokens: preset.maxOutputTokens,
    }))
    setCustomContextWindow(!isPresetNumber(CONTEXT_WINDOW_PRESETS, preset.contextWindow))
    setCustomMaxOutput(!isPresetNumber(MAX_OUTPUT_PRESETS, preset.maxOutputTokens))
  }

  async function handleSubmit(): Promise<void> {
    if (saving || submittingRef.current) return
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

    submittingRef.current = true
    try {
      const ok = await onSave({
        profile: normalizedInput,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
      })
      if (ok && mountedRef.current) {
        onClose()
      }
    } finally {
      submittingRef.current = false
    }
  }

  const effectiveLastFour = clearApiKey || endpointChanged ? null : draft.apiKeyLastFour

  return (
    <div className={styles.modalOverlay} role="presentation">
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
            disabled={saving}
            onClick={() => {
              if (!saving && !submittingRef.current) onClose()
            }}
          >
            ×
          </button>
        </div>

        <div className={styles.modalBody}>
          {mode === 'create' && (
            <div className={styles.field}>
              <span className={styles.label}>
                {isZh ? '快速选择常见服务商' : 'Quick Provider Preset'}
              </span>
              <DropdownSelect
                ariaLabel={isZh ? '快速选择常见服务商' : 'Quick Provider Preset'}
                value={selectedPreset}
                options={PROVIDER_PRESETS.map((preset) => ({
                  value: preset.id,
                  label: isZh ? preset.labelZh : preset.labelEn,
                }))}
                onChange={(val) => handleApplyProviderPreset(val)}
              />
            </div>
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
            <div className={styles.field}>
              <span className={styles.label}>{t.model.protocol}</span>
              <DropdownSelect
                ariaLabel={t.model.protocol}
                value={draft.protocol}
                options={[
                  { value: 'openai', label: 'OpenAI Compatible' },
                  { value: 'anthropic', label: 'Anthropic Messages' },
                ]}
                onChange={(val) => {
                  fetchSeqRef.current += 1
                  setFetchingModels(false)
                  setLocalFetchedModels([])
                  setFetchFeedback(null)
                  setDraft({
                    ...draft,
                    protocol: val as ModelProfileView['protocol'],
                  })
                }}
              />
            </div>
          </div>

          <label className={styles.field}>
            <span className={styles.label}>{t.model.baseUrl}</span>
            <input
              className={styles.input}
              aria-label={t.model.baseUrl}
              value={draft.baseUrl}
              onChange={(e) => {
                fetchSeqRef.current += 1
                setFetchingModels(false)
                setLocalFetchedModels([])
                setDraft({ ...draft, baseUrl: e.target.value })
                setFetchFeedback(null)
              }}
            />
            <span className={styles.hint}>
              {draft.protocol === 'openai'
                ? t.model.baseUrlHintOpenAI
                : t.model.baseUrlHintAnthropic}
            </span>
          </label>

          <div className={styles.field}>
            <span className={styles.label}>
              {t.model.apiKey} —{' '}
              {effectiveLastFour
                ? `${t.model.apiKeyStored}${effectiveLastFour}${isZh ? '）' : ')'}`
                : endpointChanged && draft.apiKeyLastFour
                  ? isZh
                    ? '已变更协议或服务域名，请重新填写 API 密钥'
                    : 'Protocol or host changed — please re-enter API Key'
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
                  setFetchFeedback(null)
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

          <div className={styles.field}>
            <span className={styles.label}>{t.model.modelName}</span>
            <div className={styles.inlineRow}>
              <input
                className={styles.input}
                aria-label={t.model.modelName}
                placeholder={
                  isZh
                    ? '填写模型 ID，或点击右侧「查找可用模型」自动获取'
                    : 'Enter model ID or click Fetch Models'
                }
                style={{ flex: 1 }}
                value={draft.model}
                onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              />
              <button
                type="button"
                className={styles.btn}
                disabled={saving || fetchingModels || !draft.baseUrl.trim()}
                onClick={() => void handleFetchAvailableModels()}
              >
                {fetchingModels
                  ? isZh
                    ? '查找中…'
                    : 'Fetching…'
                  : isZh
                    ? '查找可用模型'
                    : 'Fetch Models'}
              </button>
            </div>
            {fetchFeedback && (
              <span
                className={styles.hint}
                style={{
                  color: fetchFeedback.kind === 'error' ? 'var(--danger)' : 'var(--success)',
                }}
              >
                {fetchFeedback.text}
              </span>
            )}
            {availableModels.length > 0 && (
              <div
                className={styles.modelPickerBox}
                aria-label={isZh ? '可用模型列表' : 'Available models'}
              >
                {availableModels.length > 5 && (
                  <div className={styles.modelPickerHeader}>
                    <input
                      type="search"
                      className={styles.modelPickerSearch}
                      aria-label={isZh ? '筛选可用模型' : 'Filter available models'}
                      placeholder={
                        isZh
                          ? '输入关键词实时筛选（如 deepseek / claude / gpt）…'
                          : 'Type keyword to filter models live…'
                      }
                      value={modelFilter}
                      onChange={(e) => setModelFilter(e.target.value)}
                    />
                    <span className={styles.modelPickerCount}>
                      {modelFilter.trim()
                        ? `${filteredModels.length} / ${availableModels.length}`
                        : isZh
                          ? `共 ${availableModels.length} 个`
                          : `${availableModels.length} total`}
                    </span>
                  </div>
                )}
                <div className={styles.modelPickerList} role="listbox">
                  {filteredModels.length === 0 ? (
                    <div className={styles.modelPickerEmpty}>
                      {isZh
                        ? `未找到包含「${modelFilter.trim()}」的模型`
                        : `No models matching "${modelFilter.trim()}"`}
                    </div>
                  ) : (
                    filteredModels.map((modelId) => {
                      const selected = draft.model.trim() === modelId
                      return (
                        <button
                          key={modelId}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={`${styles.modelPickerItem} ${selected ? styles.modelPickerItemActive : ''}`}
                          onClick={() => setDraft({ ...draft, model: modelId })}
                        >
                          <code className={styles.modelPickerCode}>{modelId}</code>
                          {selected && <span className={styles.modelPickerCheck}>✓</span>}
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <span className={styles.label}>{t.model.contextWindow}</span>
              <DropdownSelect
                ariaLabel={t.model.contextWindow}
                value={customContextWindow ? 'custom' : String(draft.contextWindow)}
                options={[
                  ...CONTEXT_WINDOW_PRESETS.map((opt) => ({
                    value: String(opt.value),
                    label: isZh ? opt.labelZh : opt.labelEn,
                  })),
                  { value: 'custom', label: isZh ? '自定义数值…' : 'Custom value…' },
                ]}
                onChange={(val) => {
                  if (val === 'custom') {
                    setCustomContextWindow(true)
                  } else {
                    setCustomContextWindow(false)
                    setDraft({ ...draft, contextWindow: Number(val) })
                  }
                }}
              />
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
              <DropdownSelect
                ariaLabel={t.model.maxOutputTokens}
                value={customMaxOutput ? 'custom' : String(draft.maxOutputTokens)}
                options={[
                  ...MAX_OUTPUT_PRESETS.map((opt) => ({
                    value: String(opt.value),
                    label: isZh ? opt.labelZh : opt.labelEn,
                  })),
                  { value: 'custom', label: isZh ? '自定义数值…' : 'Custom value…' },
                ]}
                onChange={(val) => {
                  if (val === 'custom') {
                    setCustomMaxOutput(true)
                  } else {
                    setCustomMaxOutput(false)
                    setDraft({ ...draft, maxOutputTokens: Number(val) })
                  }
                }}
              />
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
          <button
            type="button"
            className={styles.btn}
            disabled={saving}
            onClick={() => {
              if (!saving && !submittingRef.current) onClose()
            }}
          >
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
