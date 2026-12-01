import { useEffect, useMemo, useState } from 'react'
import type {
  AppError,
  ContextSnapshot,
  ModelActionId,
  RuntimeConfigView,
  SelectionSnapshot,
} from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import styles from './ToolbarSurface.module.css'

/**
 * 悬浮划词工具栏表面（M1a）：
 * - 展示解释、翻译、润色、复制；总结（M3）与搜索（M1b）在当前里程碑显示未启用
 * - 未配置模型或未选择档案时保留复制并展示“配置模型后可用”引导（AC-03）
 * - 可展开语境卡片（AC-65）：L0 始终启用且可编辑，L1 可开关与编辑，L2–L4 显示 M3 可用
 * - 点击外部透明区域或按 Esc 发送 toolbar:dismiss；收到 toolbar:hide 清空临时展示状态
 */
export function ToolbarSurface() {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [selection, setSelection] = useState<SelectionSnapshot | null>(null)
  const [context, setContext] = useState<ContextSnapshot | null>(null)
  const [contextExpanded, setContextExpanded] = useState(false)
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
  const l0Ready = Boolean(context?.selection.trim())

  async function handleRunAction(actionId: ModelActionId): Promise<void> {
    if (!selection || !l0Ready) return
    if (!hasModel) {
      await window.glossae.invoke('settings:open', { section: 'model' })
      return
    }
    setErrorText(null)
    try {
      await window.glossae.invoke('toolbar:run', {
        actionId,
        selectionId: selection.id,
      })
    } catch (err) {
      const appErr = err as AppError
      setErrorText(appErr.message || '请求启动失败')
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

        <button
          type="button"
          className={styles.actionBtn}
          disabled
          title={isZh ? 'M1b 启用' : 'Available in M1b'}
          aria-label={isZh ? '搜索' : 'Search'}
        >
          {isZh ? '搜索' : 'Search'}
        </button>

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
          onClick={() => setContextExpanded((prev) => !prev)}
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
      {errorText && <div className={styles.toast}>{errorText}</div>}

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
