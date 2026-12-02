import { useEffect, useMemo, useState } from 'react'
import { pickEffectiveSearchEngine } from '@contracts/facade'
import type {
  AppError,
  ContextSnapshot,
  ModelActionId,
  RuntimeConfigView,
  SelectionSnapshot,
} from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import styles from './ToolbarSurface.module.css'

type SearchMenuMode = 'first-time' | 'switch' | null

/**
 * 悬浮划词工具栏表面（M1a + M1b）：
 * - 展示解释、翻译、润色、搜索（含右侧引擎切换下拉箭头）、复制与语境预览；总结将在 M3 启用
 * - 搜索与复制在未配置任何模型时仍可独立使用（AC-03 / AC-66）
 * - 搜索按钮遵循首次选引擎并持久化（AC-18）、临时切换引擎（AC-19）、全部停用跳转设置页（AC-20）与恢复搜索窗口（AC-48）
 * - 点击外部透明区域或按 Esc 发送 toolbar:dismiss；收到 toolbar:hide 清空临时展示状态
 */
export function ToolbarSurface() {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null)
  const [context, setContext] = useState<ContextSnapshot | null>(null)
  const [contextExpanded, setContextExpanded] = useState(false)
  const [searchMenuMode, setSearchMenuMode] = useState<SearchMenuMode>(null)
  const [copiedNotice, setCopiedNotice] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  useEffect(() => {
    document.documentElement.dataset.transparent = 'true'
    let active = true

    void window.glossae
      .invoke('app:getRuntimeConfig')
      .then((view) => {
        if (active) setConfig(view)
      })
      .catch(() => undefined)

    const unsubConfig = window.glossae.on('app:runtimeConfigChanged', (next) => {
      setConfig(next)
    })

    const unsubSelection = window.glossae.on('selection:changed', (snap) => {
      setSelection(snap)
      setContextExpanded(false)
      setSearchMenuMode(null)
      setCopiedNotice(false)
      setErrorText(null)
    })

    const unsubContext = window.glossae.on('context:changed', (ctx) => {
      setContext(ctx)
    })

    const unsubHide = window.glossae.on('toolbar:hide', ({ selectionId }) => {
      setSelection((prev) => (prev?.id === selectionId ? null : prev))
      setContext(null)
      setContextExpanded(false)
      setSearchMenuMode(null)
      setErrorText(null)
    })

    return () => {
      active = false
      delete document.documentElement.dataset.transparent
      unsubConfig()
      unsubSelection()
      unsubContext()
      unsubHide()
    }
  }, [])

  const { locale } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])
  const isZh = locale === 'zh-CN'

  useEffect(() => {
    document.documentElement.lang = locale
    if (config) {
      const prefersDark =
        typeof window !== 'undefined' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.dataset.theme =
        config.theme === 'system' ? (prefersDark ? 'dark' : 'light') : config.theme
    }
  }, [locale, config])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selection) {
        void window.glossae.invoke('toolbar:dismiss', { selectionId: selection.id })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selection])

  const hasModel = Boolean(config?.model.hasActiveProfile)
  const l0Text = (context?.selection ?? selection?.text ?? '').trim()
  const l0Ready = l0Text.length > 0

  const enabledEngines = useMemo(
    () => (config?.search.engines ?? []).filter((engine) => engine.enabled),
    [config?.search.engines],
  )

  const effectiveDefaultEngineId = useMemo(() => {
    if (!config) return null
    const picked = pickEffectiveSearchEngine({
      engines: config.search.engines,
      activeEngineId: config.search.activeEngineId,
    })
    return picked.ok ? picked.engine.id : null
  }, [config])

  async function handleRunAction(actionId: ModelActionId): Promise<void> {
    if (!selection || !l0Ready) return
    if (!hasModel) {
      await window.glossae.invoke('settings:open', { section: 'model' })
      return
    }
    setSearchMenuMode(null)
    setErrorText(null)
    try {
      await window.glossae.invoke('toolbar:run', {
        actionId,
        selectionId: selection.id,
      })
    } catch (err) {
      const appErr = err as AppError
      setErrorText(appErr.message || (isZh ? '请求启动失败' : 'Failed to start request'))
    }
  }

  async function invokeSearch(engineId?: string): Promise<void> {
    if (!selection || !l0Ready) return
    setSearchMenuMode(null)
    setErrorText(null)
    try {
      await window.glossae.invoke('search:open', {
        query: l0Text,
        ...(engineId !== undefined ? { engineId } : {}),
        selectionId: selection.id,
      })
    } catch (err) {
      const appErr = err as AppError
      setErrorText(appErr.message || (isZh ? '搜索启动失败' : 'Failed to open search'))
    }
  }

  async function handleSearchPrimaryClick(): Promise<void> {
    if (!selection || !l0Ready) return
    // 所有搜索引擎停用时直接交由主进程跳转设置页并返回明确错误（AC-20）
    if (enabledEngines.length === 0) {
      await invokeSearch()
      return
    }
    // 尚未选择过默认引擎时先展开首次选择浮层（AC-18）
    if (config && config.search.activeEngineId === null) {
      setContextExpanded(false)
      setSearchMenuMode((prev) => (prev === 'first-time' ? null : 'first-time'))
      return
    }
    await invokeSearch()
  }

  function handleSearchDropdownToggle(): void {
    setContextExpanded(false)
    setSearchMenuMode((prev) => (prev === 'switch' ? null : 'switch'))
  }

  async function handleShowSearchWindow(): Promise<void> {
    if (!selection) return
    setSearchMenuMode(null)
    setErrorText(null)
    try {
      await window.glossae.invoke('search:show')
      await window.glossae.invoke('toolbar:dismiss', { selectionId: selection.id })
    } catch (err) {
      const appErr = err as AppError
      setErrorText(appErr.message || (isZh ? '打开搜索窗口失败' : 'Failed to show search window'))
    }
  }

  async function handleCopy(): Promise<void> {
    if (!selection) return
    const textToCopy = context?.selection ?? selection.text
    await window.glossae.invoke('clipboard:writeText', { text: textToCopy })
    setCopiedNotice(true)
    window.setTimeout(() => {
      void window.glossae.invoke('toolbar:dismiss', { selectionId: selection.id })
    }, 450)
  }

  async function handleUpdateL0(nextText: string): Promise<void> {
    if (!selection || !context) return
    setContext({ ...context, selection: nextText })
    try {
      await window.glossae.invoke('context:update', {
        selectionId: selection.id,
        layer: 'l0',
        text: nextText,
      })
    } catch (err) {
      const appErr = err as AppError
      setErrorText(appErr.message)
    }
  }

  async function handleUpdateL1(patch: { enabled?: boolean; windowTitle?: string }): Promise<void> {
    if (!selection || !context) return
    setContext({
      ...context,
      ...(patch.windowTitle !== undefined ? { windowTitle: patch.windowTitle } : {}),
      layers: {
        ...context.layers,
        ...(patch.enabled !== undefined ? { l1: patch.enabled } : {}),
      },
    })
    try {
      await window.glossae.invoke('context:update', {
        selectionId: selection.id,
        layer: 'l1',
        ...patch,
      })
    } catch (err) {
      const appErr = err as AppError
      setErrorText(appErr.message)
    }
  }

  if (!selection) {
    return null
  }

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          void window.glossae.invoke('toolbar:dismiss', { selectionId: selection.id })
        }
      }}
    >
      <div className={styles.bar} role="toolbar" aria-label="Glossae Actions">
        <button
          type="button"
          className={`${styles.actionBtn} ${hasModel ? styles.actionBtnPrimary : ''}`}
          disabled={!l0Ready || !hasModel}
          aria-label={isZh ? '解释' : 'Explain'}
          onClick={() => void handleRunAction('explain')}
        >
          {isZh ? '解释' : 'Explain'}
        </button>

        <button
          type="button"
          className={styles.actionBtn}
          disabled={!l0Ready || !hasModel}
          aria-label={isZh ? '翻译' : 'Translate'}
          onClick={() => void handleRunAction('translate')}
        >
          {isZh ? '翻译' : 'Translate'}
        </button>

        <button
          type="button"
          className={styles.actionBtn}
          disabled={!l0Ready || !hasModel}
          aria-label={isZh ? '润色' : 'Polish'}
          onClick={() => void handleRunAction('polish')}
        >
          {isZh ? '润色' : 'Polish'}
        </button>

        <button
          type="button"
          className={styles.actionBtn}
          disabled
          title={isZh ? 'M3 启用' : 'Available in M3'}
          aria-label={isZh ? '总结' : 'Summarize'}
        >
          {isZh ? '总结' : 'Summarize'}
        </button>

        <div className={styles.splitGroup}>
          <button
            type="button"
            className={`${styles.actionBtn} ${styles.splitPrimary} ${
              !hasModel ? styles.actionBtnPrimary : ''
            }`}
            disabled={!l0Ready}
            aria-label={isZh ? '搜索' : 'Search'}
            onClick={() => void handleSearchPrimaryClick()}
          >
            {isZh ? '搜索' : 'Search'}
          </button>
          <button
            type="button"
            className={`${styles.actionBtn} ${styles.splitCaret}`}
            aria-haspopup="menu"
            aria-expanded={searchMenuMode !== null}
            aria-label={isZh ? '选择搜索引擎' : 'Choose search engine'}
            title={
              isZh ? '切换搜索引擎或显示搜索窗口' : 'Switch search engine or show search window'
            }
            onClick={handleSearchDropdownToggle}
          >
            ▾
          </button>
        </div>

        <span className={styles.divider} aria-hidden="true" />

        <button
          type="button"
          className={styles.actionBtn}
          aria-label={isZh ? '复制' : 'Copy'}
          onClick={() => void handleCopy()}
        >
          {isZh ? '复制' : 'Copy'}
        </button>

        <button
          type="button"
          className={styles.actionBtn}
          aria-expanded={contextExpanded}
          aria-label={isZh ? '语境' : 'Context'}
          onClick={() => {
            setSearchMenuMode(null)
            setContextExpanded((prev) => !prev)
          }}
        >
          {isZh ? '语境' : 'Context'}
        </button>

        {!hasModel && (
          <button
            type="button"
            className={styles.modelHint}
            onClick={() => void window.glossae.invoke('settings:open', { section: 'model' })}
          >
            {isZh ? '配置模型后可用' : 'Configure model'}
          </button>
        )}
      </div>

      {copiedNotice && <div className={styles.toast}>{isZh ? '已复制' : 'Copied'}</div>}
      {errorText && <div className={styles.errorToast}>{errorText}</div>}

      {searchMenuMode !== null && (
        <section
          className={styles.searchMenu}
          role="menu"
          aria-label={
            searchMenuMode === 'first-time'
              ? isZh
                ? '首次选择默认搜索引擎'
                : 'Choose Default Search Engine'
              : isZh
                ? '切换搜索引擎'
                : 'Switch Search Engine'
          }
        >
          <div className={styles.searchMenuHeader}>
            {searchMenuMode === 'first-time'
              ? isZh
                ? '首次搜索：请选择默认搜索引擎'
                : 'First search: choose default engine'
              : isZh
                ? '本次临时使用搜索引擎'
                : 'Search once with engine'}
          </div>

          {enabledEngines.length === 0 ? (
            <button
              type="button"
              role="menuitem"
              className={styles.searchMenuItem}
              onClick={() => {
                setSearchMenuMode(null)
                void window.glossae.invoke('settings:open', { section: 'search' })
              }}
            >
              {isZh
                ? '所有引擎已停用，前往搜索设置启用'
                : 'All engines disabled — open Search settings'}
            </button>
          ) : (
            <div className={styles.searchMenuList}>
              {enabledEngines.map((engine) => {
                const isDefault =
                  config?.search.activeEngineId !== null && engine.id === effectiveDefaultEngineId
                return (
                  <button
                    key={engine.id}
                    type="button"
                    role="menuitem"
                    className={styles.searchMenuItem}
                    disabled={!l0Ready}
                    onClick={() => void invokeSearch(engine.id)}
                  >
                    <span>{engine.name}</span>
                    {isDefault && (
                      <span className={styles.defaultBadge}>{isZh ? '默认' : 'Default'}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          {searchMenuMode === 'switch' && (
            <>
              <div className={styles.searchMenuDivider} />
              <button
                type="button"
                role="menuitem"
                className={styles.searchMenuItem}
                onClick={() => void handleShowSearchWindow()}
              >
                {isZh ? '显示搜索窗口' : 'Show Search Window'}
              </button>
            </>
          )}
        </section>
      )}

      {contextExpanded && context && (
        <section className={styles.contextCard} aria-label={isZh ? '语境卡片' : 'Context Preview'}>
          <div className={styles.layerBlock}>
            <div className={styles.layerHeader}>
              <span>{isZh ? 'L0 选区主文本（始终启用）' : 'L0 Selection (Always On)'}</span>
            </div>
            <textarea
              className={styles.textarea}
              aria-label="L0"
              value={context.selection}
              onChange={(e) => void handleUpdateL0(e.target.value)}
            />
          </div>

          <div className={styles.layerBlock}>
            <label className={styles.layerHeader}>
              <span>
                <input
                  type="checkbox"
                  checked={context.layers.l1}
                  onChange={(e) => void handleUpdateL1({ enabled: e.target.checked })}
                />{' '}
                {isZh ? 'L1 来源应用与窗口标题' : 'L1 Source App & Window Title'}
              </span>
              <span>{context.sourceApp ?? ''}</span>
            </label>
            <input
              className={styles.input}
              aria-label="L1 Window Title"
              disabled={!context.layers.l1}
              value={context.windowTitle ?? ''}
              onChange={(e) => void handleUpdateL1({ windowTitle: e.target.value })}
            />
          </div>

          <div className={styles.mutedRow}>
            {isZh
              ? 'L2 选区前后文 / L3 页面链接 / L4 正文将在 M3 里程碑启用'
              : 'L2 Surrounding / L3 URL / L4 Document will be enabled in M3'}
          </div>
        </section>
      )}
    </div>
  )
}
