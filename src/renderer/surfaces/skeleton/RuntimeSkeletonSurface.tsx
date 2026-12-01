import { useEffect, useMemo, useState } from 'react'
import type { WindowSurface } from '@contracts/channels'
import type { RuntimeConfigView } from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'

/**
 * 非设置窗口（toolbar / result / search / knowledge / review / capture）的 M0 骨架。
 * 严格遵循 AC-34：只通过 app:getRuntimeConfig 与 app:runtimeConfigChanged 同步只读配置，
 * 绝不请求 settings:get，也不接触任何密钥或 apiKeyLastFour。
 */
export function RuntimeSkeletonSurface(props: { surface: Exclude<WindowSurface, 'settings'> }) {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)

  useEffect(() => {
    let active = true
    void window.glossae
      .invoke('app:getRuntimeConfig')
      .then((view) => {
        if (active) setConfig(view)
      })
      .catch(() => undefined)

    const unsubscribe = window.glossae.on('app:runtimeConfigChanged', (next) => {
      setConfig(next)
    })

    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const { locale, t } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])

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

  return (
    <main style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <strong>Glossae · {props.surface}</strong>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {t.skeleton.milestoneBadge}
        </span>
      </div>
      {config && (
        <section
          style={{
            padding: 14,
            borderRadius: 8,
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            fontSize: 13,
          }}
        >
          <div>{t.skeleton.runtimeConfigTitle}</div>
          <div>
            {t.skeleton.languageLabel}: {config.language} ({locale})
          </div>
          <div>
            {t.skeleton.themeLabel}: {config.theme}
          </div>
          <div>
            {config.model.hasActiveProfile ? t.skeleton.modelReady : t.skeleton.modelUnconfigured}
          </div>
        </section>
      )}
      {props.surface !== 'capture' && (
        <div>
          <button
            type="button"
            onClick={() => void window.glossae.invoke('settings:open', { section: 'general' })}
          >
            {t.skeleton.openSettings}
          </button>
        </div>
      )}
    </main>
  )
}
