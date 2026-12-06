import { useEffect, useMemo, useRef, useState } from 'react'
import type { AppError, RuntimeConfigView, SearchState } from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import { useDocumentTheme } from '@renderer/theme'
import styles from './SearchSurface.module.css'

/**
 * 悬浮搜索窗口外壳表面（M1b）：
 * - 顶部栏承载引擎切换、关键词编辑、后退/前进/刷新/停止、M3/M4 预留占位、在浏览器中打开、置顶与关闭
 * - 快捷键：Cmd/Ctrl+L 聚焦关键词框，Cmd/Ctrl+R 刷新，Cmd/Ctrl+Shift+O 在浏览器打开，Esc 关闭
 * - 页面区承载独立 persist:search 的 WebContentsView；空白起始页与加载失败/崩溃错误页由外壳渲染
 */

const EMPTY_STATE: SearchState = {
  query: '',
  engineId: null,
  url: '',
  title: '',
  canGoBack: false,
  canGoForward: false,
  loading: false,
  failed: false,
  lastUrl: null,
}

export function SearchSurface() {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [state, setState] = useState<SearchState>(EMPTY_STATE)
  const [queryInput, setQueryInput] = useState('')
  const [pinned, setPinned] = useState(false)
  const [extracting, setExtracting] = useState(false)
  const [extractedForUrl, setExtractedForUrl] = useState<string | null>(null)
  const [extractedPreview, setExtractedPreview] = useState<{
    title: string
    url: string
    text?: string
    error?: AppError
  } | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const lastStateUrlRef = useRef<string>('')
  const lastStateQueryRef = useRef<string>('')
  const extractBusyRef = useRef(false)
  const explainBusyRef = useRef(false)

  function showToast(text: string): void {
    setToast(text)
    window.setTimeout(() => {
      setToast((prev) => (prev === text ? null : prev))
    }, 3000)
  }

  useEffect(() => {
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

    const unsubState = window.glossae.on('search:state', (next) => {
      const urlChanged = next.url !== lastStateUrlRef.current
      const queryChanged = Boolean(next.query !== lastStateQueryRef.current)
      if (urlChanged || queryChanged) {
        extractBusyRef.current = false
        setExtractedForUrl(null)
        setExtractedPreview(null)
        setExtracting(false)
      }
      lastStateUrlRef.current = next.url
      lastStateQueryRef.current = next.query
      setState(next)
      if (queryChanged) {
        setQueryInput(next.query)
      }
    })

    const unsubExtracted = window.glossae.on('search:extracted', (payload) => {
      // 校验迟到提取结果的页面归属，避免用户在抓取期间跳转至页面 B 后被页面 A 的旧结果覆盖
      if (payload.url && lastStateUrlRef.current && payload.url !== lastStateUrlRef.current) {
        return
      }
      extractBusyRef.current = false
      setExtracting(false)
      setExtractedPreview(payload)
      if (!payload.error && payload.text) {
        setExtractedForUrl(payload.url || lastStateUrlRef.current || '__extracted__')
      }
    })

    return () => {
      active = false
      unsubConfig()
      unsubState()
      unsubExtracted()
    }
  }, [])

  const { locale } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])
  const isZh = locale === 'zh-CN'

  useDocumentTheme(config?.theme)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 键盘快捷键（PROJECT-SPEC.md 7.3）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        if (extractedPreview) {
          setExtractedPreview(null)
          void window.glossae
            .invoke('search:extract', { action: 'closePreview' })
            .catch(() => undefined)
          return
        }
        void window.glossae.invoke('search:close')
        return
      }
      const mod = e.metaKey || e.ctrlKey
      if (!mod) return
      const lower = e.key.toLowerCase()
      if (lower === 'l') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
      } else if (lower === 'r') {
        e.preventDefault()
        void window.glossae.invoke('search:navigate', { action: 'reload' })
      } else if (lower === 'o' && e.shiftKey) {
        e.preventDefault()
        void window.glossae.invoke('search:openExternal').catch(() => undefined)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [extractedPreview])

  const enabledEngines = useMemo(
    () =>
      [...(config?.search.engines ?? [])]
        .filter((e) => e.enabled)
        .sort((a, b) => a.order - b.order),
    [config?.search.engines],
  )

  async function handleSubmitQuery(overrideEngineId?: string): Promise<void> {
    const trimmed = queryInput.trim()
    if (!trimmed) return
    setExtractedForUrl(null)
    setExtractedPreview(null)
    try {
      await window.glossae.invoke('search:update', {
        query: trimmed,
        ...(overrideEngineId ? { engineId: overrideEngineId } : {}),
      })
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '发起搜索失败' : 'Search failed'))
    }
  }

  async function handleEngineChange(nextEngineId: string): Promise<void> {
    if (!nextEngineId) return
    setExtractedForUrl(null)
    setExtractedPreview(null)
    try {
      await window.glossae.invoke('search:update', {
        engineId: nextEngineId,
        ...(queryInput.trim() ? { query: queryInput.trim() } : {}),
      })
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '切换搜索引擎失败' : 'Failed to switch engine'))
    }
  }

  async function handleOpenExternal(): Promise<void> {
    try {
      await window.glossae.invoke('search:openExternal')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '暂无可打开的链接' : 'No URL to open'))
    }
  }

  async function handleTogglePin(): Promise<void> {
    try {
      const res = await window.glossae.invoke('search:setPinned', { pinned: !pinned })
      setPinned(res.pinned)
    } catch {
      showToast(isZh ? '切换置顶失败' : 'Failed to toggle pin')
    }
  }

  async function handleExtractPage(): Promise<void> {
    if (extractBusyRef.current) return
    extractBusyRef.current = true
    setExtracting(true)
    try {
      await window.glossae.invoke('search:extract', { action: 'extract' })
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '正文提取失败' : 'Failed to extract page'))
    } finally {
      // 无论 search:extracted 事件是否因 URL 规范化差异被过滤，invoke 结束后都必须释放提取锁
      extractBusyRef.current = false
      setExtracting(false)
    }
  }

  function handleCloseExtractPreview(): void {
    setExtractedPreview(null)
    void window.glossae.invoke('search:extract', { action: 'closePreview' }).catch(() => undefined)
  }

  async function handleExplainPage(): Promise<void> {
    if (explainBusyRef.current) return
    explainBusyRef.current = true
    try {
      await window.glossae.invoke('search:explainPage')
    } catch (err) {
      const appErr = err as AppError
      showToast(appErr.message || (isZh ? '解释当前页面失败' : 'Failed to explain page'))
    } finally {
      explainBusyRef.current = false
    }
  }

  const effectiveEngineId = state.engineId ?? config?.search.activeEngineId ?? ''
  const isCurrentPageExtracted = Boolean(
    extractedForUrl &&
    (!state.url || extractedForUrl === state.url || extractedForUrl === '__extracted__'),
  )

  return (
    <div className={styles.shell}>
      <header className={styles.topBar}>
        <div className={styles.navGroup}>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!state.canGoBack}
            aria-label={isZh ? '后退' : 'Back'}
            title={isZh ? '后退' : 'Back'}
            onClick={() => void window.glossae.invoke('search:navigate', { action: 'back' })}
          >
            ←
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!state.canGoForward}
            aria-label={isZh ? '前进' : 'Forward'}
            title={isZh ? '前进' : 'Forward'}
            onClick={() => void window.glossae.invoke('search:navigate', { action: 'forward' })}
          >
            →
          </button>
          {state.loading ? (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={isZh ? '停止' : 'Stop'}
              title={isZh ? '停止加载' : 'Stop'}
              onClick={() => void window.glossae.invoke('search:navigate', { action: 'stop' })}
            >
              ✕
            </button>
          ) : (
            <button
              type="button"
              className={styles.iconBtn}
              disabled={!state.url && !state.lastUrl}
              aria-label={isZh ? '刷新' : 'Reload'}
              title={isZh ? '刷新 (⌘/Ctrl+R)' : 'Reload'}
              onClick={() => void window.glossae.invoke('search:navigate', { action: 'reload' })}
            >
              ↻
            </button>
          )}
        </div>

        <select
          className={styles.engineSelect}
          aria-label={isZh ? '搜索引擎' : 'Search Engine'}
          value={effectiveEngineId}
          onChange={(e) => void handleEngineChange(e.target.value)}
        >
          <option value="">{isZh ? '选择引擎' : 'Engine'}</option>
          {enabledEngines.map((engine) => (
            <option key={engine.id} value={engine.id}>
              {engine.name}
            </option>
          ))}
        </select>

        <input
          ref={inputRef}
          className={styles.queryInput}
          aria-label={isZh ? '搜索关键词' : 'Search query'}
          placeholder={isZh ? '输入关键词按 Enter 搜索…' : 'Enter query and press Enter…'}
          value={queryInput}
          onChange={(e) => setQueryInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault()
              void handleSubmitQuery()
            }
          }}
        />

        <span className={styles.divider} aria-hidden="true" />

        <button
          type="button"
          className={`${styles.iconBtn} ${isCurrentPageExtracted ? styles.pinActive : ''}`}
          disabled={extracting || (!state.url && !state.lastUrl)}
          title={
            isCurrentPageExtracted
              ? isZh
                ? '已提取当前页面干净正文（不消耗模型 Token），点击可重新查看或复制'
                : 'Page text extracted (no model tokens used); click to reopen preview'
              : isZh
                ? '只读提取当前页面干净正文供预览与复制（不消耗模型 Token）'
                : 'Extract clean page text for preview & copy (no model tokens)'
          }
          aria-label={isZh ? '抓取正文' : 'Extract Page'}
          onClick={() => void handleExtractPage()}
        >
          {extracting
            ? isZh
              ? '抓取中…'
              : 'Extracting…'
            : isCurrentPageExtracted
              ? isZh
                ? '已抓取'
                : 'Extracted'
              : isZh
                ? '抓取'
                : 'Extract'}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={(!state.url && !state.lastUrl) || !config?.model.hasActiveProfile}
          title={
            config?.model.hasActiveProfile
              ? isZh
                ? '抓取当前页面正文并交给模型解释总结'
                : 'Extract and explain current page'
              : isZh
                ? '请先在设置中配置模型'
                : 'Configure a model first'
          }
          aria-label={isZh ? '解释当前页面' : 'Explain Page'}
          onClick={() => void handleExplainPage()}
        >
          {isZh ? '解释页面' : 'Explain'}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          aria-label={isZh ? '查术语库' : 'Search Glossary'}
          title={isZh ? '在本地术语库中检索当前关键词' : 'Search local glossary'}
          onClick={() =>
            void window.glossae.invoke('knowledge:open', {
              view: 'entries',
              ...(queryInput.trim() ? { query: queryInput.trim() } : {}),
            })
          }
        >
          {isZh ? '术语库' : 'Glossary'}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={!state.url && !state.lastUrl}
          aria-label={isZh ? '在浏览器中打开' : 'Open in Browser'}
          title={isZh ? '在系统浏览器中打开 (⌘/Ctrl+Shift+O)' : 'Open in default browser'}
          onClick={() => void handleOpenExternal()}
        >
          ↗
        </button>

        <button
          type="button"
          className={`${styles.iconBtn} ${pinned ? styles.pinActive : ''}`}
          aria-pressed={pinned}
          aria-label={pinned ? (isZh ? '取消置顶' : 'Unpin') : isZh ? '置顶窗口' : 'Pin window'}
          title={pinned ? (isZh ? '取消置顶' : 'Unpin') : isZh ? '置顶' : 'Pin'}
          onClick={() => void handleTogglePin()}
        >
          {pinned ? (
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 17v5" />
              <path
                d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"
                fill="currentColor"
              />
            </svg>
          ) : (
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <g transform="rotate(42 12 12)">
                <path d="M12 17v5" />
                <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z" />
              </g>
            </svg>
          )}
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          aria-label={isZh ? '关闭搜索窗口' : 'Close search window'}
          onClick={() => void window.glossae.invoke('search:close')}
        >
          ×
        </button>
      </header>

      <div className={styles.progressTrack} aria-hidden="true">
        {state.loading && <div className={styles.progressBar} />}
      </div>

      <main className={styles.viewport}>
        {state.failed ? (
          <div className={styles.overlayCard} role="alert">
            <h3 className={styles.overlayTitle}>
              {state.reason === 'crash'
                ? isZh
                  ? '页面已停止响应'
                  : 'Page Unresponsive'
                : isZh
                  ? '页面加载失败'
                  : 'Failed to Load Page'}
            </h3>
            {state.url && <p className={styles.overlayDesc}>{state.url}</p>}
            <div className={styles.overlayActions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                onClick={() => void window.glossae.invoke('search:navigate', { action: 'reload' })}
              >
                {isZh ? '重试' : 'Retry'}
              </button>
              <button
                type="button"
                className={styles.btn}
                onClick={() => void handleOpenExternal()}
              >
                {isZh ? '在浏览器中打开' : 'Open in Browser'}
              </button>
            </div>
          </div>
        ) : !state.url && !state.loading ? (
          <div className={styles.overlayCard}>
            <h3 className={styles.overlayTitle}>
              {isZh ? '独立搜索窗口' : 'Isolated Search Window'}
            </h3>
            <p className={styles.overlayDesc}>
              {isZh
                ? '在上方输入关键词并按回车即可搜索；页面运行在独立会话分区中，不会影响系统浏览器标签页。'
                : 'Enter a query above and press Enter. Pages run in an isolated session partition.'}
            </p>
            {enabledEngines.length === 0 && (
              <div className={styles.overlayActions}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  onClick={() => void window.glossae.invoke('settings:open', { section: 'search' })}
                >
                  {isZh ? '前往设置启用搜索引擎' : 'Enable Search Engines in Settings'}
                </button>
              </div>
            )}
          </div>
        ) : null}
      </main>

      {extractedPreview && (
        <div
          className={styles.extractBanner}
          role="dialog"
          aria-label={isZh ? '页面正文预览' : 'Extracted Page Preview'}
        >
          <div className={styles.extractHeader}>
            <strong>{extractedPreview.title || extractedPreview.url}</strong>
            <div className={styles.extractActions}>
              {extractedPreview.text && (
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => {
                    void window.glossae
                      .invoke('clipboard:writeText', { text: extractedPreview.text ?? '' })
                      .then(() => showToast(isZh ? '已复制页面正文' : 'Page text copied'))
                  }}
                >
                  {isZh ? '复制正文' : 'Copy Text'}
                </button>
              )}
              <button type="button" className={styles.btn} onClick={handleCloseExtractPreview}>
                {isZh ? '关闭预览' : 'Close'}
              </button>
            </div>
          </div>
          {extractedPreview.error ? (
            <div className={styles.overlayDesc}>{extractedPreview.error.message}</div>
          ) : (
            <pre className={styles.extractPre}>{extractedPreview.text}</pre>
          )}
        </div>
      )}

      {toast && (
        <div className={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}
