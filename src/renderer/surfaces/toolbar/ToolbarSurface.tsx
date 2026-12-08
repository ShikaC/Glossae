import { useEffect, useMemo, useRef, useState } from 'react'
import { extractUrlFromSelection, pickEffectiveSearchEngine } from '@contracts/facade'
import type { AppError, ContextSnapshot, ModelActionId, SelectionSnapshot } from '@contracts/types'
import { useRuntimeConfig } from '@renderer/hooks/useRuntimeConfig'
import { isImeComposing } from '@renderer/utils/keyboard'
import styles from './ToolbarSurface.module.css'

type SearchMenuMode = 'first-time' | 'switch' | null

/**
 * 悬浮划词工具栏表面（M1a + M1b）：
 * - 展示解释、翻译、润色、总结、搜索（含右侧引擎切换下拉箭头）与复制；语境相关选项统一在「设置 → 语境」调整
 * - 搜索与复制在未配置任何模型时仍可独立使用（AC-03 / AC-66）
 * - 搜索按钮遵循首次选引擎并持久化（AC-18）、临时切换引擎（AC-19）、全部停用跳转设置页（AC-20）与恢复搜索窗口（AC-48）
 * - 点击外部透明区域或按 Esc 发送 toolbar:dismiss；收到 toolbar:hide 清空临时展示状态
 */
export function ToolbarSurface() {
  const { config, isZh } = useRuntimeConfig({ transparent: true })
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null)
  const [context, setContext] = useState<ContextSnapshot | null>(null)
  const [searchMenuMode, setSearchMenuMode] = useState<SearchMenuMode>(null)
  const [copiedNotice, setCopiedNotice] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const selectionIdRef = useRef<string | null>(null)
  const searchHoverCloseTimerRef = useRef<number | null>(null)
  const hoverOpenedMenuAtRef = useRef<number>(0)

  const cancelSearchHoverClose = () => {
    if (searchHoverCloseTimerRef.current !== null) {
      window.clearTimeout(searchHoverCloseTimerRef.current)
      searchHoverCloseTimerRef.current = null
    }
  }
  const submittingRef = useRef(false)
  const copyDismissTimerRef = useRef<number | null>(null)
  const clearCopyDismissTimer = () => {
    if (copyDismissTimerRef.current !== null) {
      window.clearTimeout(copyDismissTimerRef.current)
      copyDismissTimerRef.current = null
    }
  }

  const scheduleSearchHoverClose = () => {
    cancelSearchHoverClose()
    searchHoverCloseTimerRef.current = window.setTimeout(() => {
      searchHoverCloseTimerRef.current = null
      setSearchMenuMode(null)
    }, 220)
  }

  useEffect(() => {
    const unsubSelection = window.glossae.on('selection:changed', (snap) => {
      selectionIdRef.current = snap.id
      submittingRef.current = false
      clearCopyDismissTimer()
      setSelection(snap)
      setContext(null)
      setSearchMenuMode(null)
      setCopiedNotice(false)
      setErrorText(null)
    })

    const unsubContext = window.glossae.on('context:changed', (ctx) => {
      if (!selectionIdRef.current) return
      setContext(ctx)
    })

    const unsubHide = window.glossae.on('toolbar:hide', ({ selectionId }) => {
      if (selectionIdRef.current && selectionId !== selectionIdRef.current) {
        return
      }
      selectionIdRef.current = null
      submittingRef.current = false
      clearCopyDismissTimer()
      setSelection((prev) => (prev?.id === selectionId ? null : prev))
      setContext(null)
      setSearchMenuMode(null)
      setErrorText(null)
    })

    return () => {
      clearCopyDismissTimer()
      if (searchHoverCloseTimerRef.current !== null) {
        window.clearTimeout(searchHoverCloseTimerRef.current)
        searchHoverCloseTimerRef.current = null
      }
      unsubSelection()
      unsubContext()
      unsubHide()
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return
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
    if (!selection || !l0Ready || submittingRef.current) return
    const targetSelectionId = selection.id
    if (!hasModel) {
      await window.glossae.invoke('settings:open', { section: 'model' }).catch(() => undefined)
      return
    }
    submittingRef.current = true
    setSearchMenuMode(null)
    setErrorText(null)
    try {
      await window.glossae.invoke('toolbar:run', {
        actionId,
        selectionId: targetSelectionId,
      })
    } catch (err) {
      if (selectionIdRef.current !== targetSelectionId) return
      submittingRef.current = false
      const appErr = err as AppError
      setErrorText(appErr.message || (isZh ? '请求启动失败' : 'Failed to start request'))
    }
  }

  async function invokeSearch(engineId?: string): Promise<void> {
    if (!selection || !l0Ready || submittingRef.current) return
    const targetSelectionId = selection.id
    submittingRef.current = true
    setSearchMenuMode(null)
    setErrorText(null)
    try {
      await window.glossae.invoke('search:open', {
        query: l0Text,
        ...(engineId !== undefined ? { engineId } : {}),
        selectionId: targetSelectionId,
      })
    } catch (err) {
      if (selectionIdRef.current !== targetSelectionId) return
      submittingRef.current = false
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
      setSearchMenuMode((prev) => (prev === 'first-time' ? null : 'first-time'))
      return
    }
    await invokeSearch()
  }

  function handleSearchDropdownToggle(): void {
    cancelSearchHoverClose()
    setSearchMenuMode((prev) => {
      if (prev === null) return 'switch'
      // 鼠标刚悬停展开菜单时若用户紧接着点击小三角，保持菜单开启而不立刻误关
      if (Date.now() - hoverOpenedMenuAtRef.current < 450) {
        return prev
      }
      return null
    })
  }

  function handleSearchCaretMouseEnter(): void {
    cancelSearchHoverClose()
    setSearchMenuMode((prev) => {
      if (prev !== null) return prev
      hoverOpenedMenuAtRef.current = Date.now()
      return config && config.search.activeEngineId === null ? 'first-time' : 'switch'
    })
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
    const targetSelectionId = selection.id
    const textToCopy = context?.selection ?? selection.text
    try {
      await window.glossae.invoke('clipboard:writeText', { text: textToCopy })
      if (selectionIdRef.current !== targetSelectionId) return
      setCopiedNotice(true)
      clearCopyDismissTimer()
      copyDismissTimerRef.current = window.setTimeout(() => {
        copyDismissTimerRef.current = null
        if (selectionIdRef.current !== targetSelectionId) return
        void window.glossae
          .invoke('toolbar:dismiss', { selectionId: targetSelectionId })
          .catch(() => undefined)
      }, 450)
    } catch (err) {
      if (selectionIdRef.current !== targetSelectionId) return
      const appErr = err as AppError
      setErrorText(appErr.message || (isZh ? '复制失败' : 'Copy failed'))
    }
  }

  if (!selection) {
    return null
  }

  const isDocumentMode = context?.mode === 'document'
  const isUrlSelection = Boolean(extractUrlFromSelection(l0Text))
  const summarizeLabel = isDocumentMode
    ? isZh
      ? '总结全文'
      : 'Summarize Doc'
    : isUrlSelection
      ? isZh
        ? '总结链接'
        : 'Summarize Link'
      : isZh
        ? '总结'
        : 'Summarize'

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          void window.glossae.invoke('toolbar:dismiss', { selectionId: selection.id })
        }
      }}
    >
      <div
        className={styles.bar}
        role="toolbar"
        aria-label="Glossae Actions"
        data-selection-text={l0Text}
        data-context-mode={context?.mode ?? 'selection'}
      >
        <button
          type="button"
          className={styles.actionBtn}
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
          disabled={!l0Ready || !hasModel}
          aria-label={summarizeLabel}
          onClick={() => void handleRunAction('summarize')}
        >
          {summarizeLabel}
        </button>

        <div className={styles.splitGroup}>
          <button
            type="button"
            className={`${styles.actionBtn} ${styles.splitPrimary}`}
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
              isZh
                ? '悬停或点击切换搜索引擎 / 显示搜索窗口'
                : 'Hover or click to switch search engine or show search window'
            }
            onMouseEnter={handleSearchCaretMouseEnter}
            onMouseLeave={scheduleSearchHoverClose}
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

        {!hasModel && (
          <button
            type="button"
            className={styles.modelHint}
            title={isZh ? '点击前往「设置 → 模型」配置模型' : 'Open Model settings'}
            onClick={() => {
              void window.glossae.invoke('settings:open', { section: 'model' })
              void window.glossae.invoke('toolbar:dismiss', { selectionId: selection.id })
            }}
          >
            {isZh ? '去配置模型 →' : 'Configure model →'}
          </button>
        )}
      </div>

      {copiedNotice && <div className={styles.toast}>{isZh ? '已复制' : 'Copied'}</div>}
      {errorText && <div className={styles.errorToast}>{errorText}</div>}

      {searchMenuMode !== null && (
        <section
          className={styles.searchMenu}
          role="menu"
          onMouseEnter={cancelSearchHoverClose}
          onMouseLeave={scheduleSearchHoverClose}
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
    </div>
  )
}
