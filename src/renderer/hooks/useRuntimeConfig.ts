import { useEffect, useMemo, useRef, useState } from 'react'
import type { ResolvedUiLanguage, RuntimeConfigView } from '@contracts/types'
import { getMessages, type Messages } from '@renderer/i18n/index'
import { useDocumentTheme } from '@renderer/theme'

export interface UseRuntimeConfigResult {
  config: RuntimeConfigView | null
  configRef: React.MutableRefObject<RuntimeConfigView | null>
  locale: ResolvedUiLanguage
  isZh: boolean
  t: Messages
}

/**
 * 统一订阅非设置窗口的只读运行时配置（app:getRuntimeConfig + app:runtimeConfigChanged），
 * 并自动同步文档主题、html[lang] 及可选透明窗口标记。
 */
export function useRuntimeConfig(options?: { transparent?: boolean }): UseRuntimeConfigResult {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const configRef = useRef<RuntimeConfigView | null>(null)
  const transparent = options?.transparent === true

  useEffect(() => {
    let alive = true
    void window.glossae
      .invoke('app:getRuntimeConfig')
      .then((view) => {
        if (!alive) return
        configRef.current = view
        setConfig(view)
      })
      .catch(() => undefined)

    const unsub = window.glossae.on('app:runtimeConfigChanged', (next) => {
      configRef.current = next
      setConfig(next)
    })

    return () => {
      alive = false
      unsub()
    }
  }, [])

  const { locale, t } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])

  useDocumentTheme(config?.theme)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    if (!transparent) return
    document.documentElement.dataset.transparent = 'true'
    return () => {
      delete document.documentElement.dataset.transparent
    }
  }, [transparent])

  return {
    config,
    configRef,
    locale,
    isZh: locale === 'zh-CN',
    t,
  }
}
