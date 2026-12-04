import { useEffect, useMemo, useState } from 'react'
import type { KnowledgeOpenState, RuntimeConfigView } from '@contracts/types'
import { getMessages } from '@renderer/i18n/index'
import { useDocumentTheme } from '@renderer/theme'
import { KnowledgeBrowser } from './KnowledgeBrowser'

/**
 * 独立术语库窗口表面（960 × 640 单实例，PROJECT-SPEC.md 6.7.8 / AC-16）：
 * 监听 knowledge:init { query?, domain?, view? } 与 app:runtimeConfigChanged。
 */
export function KnowledgeSurface() {
  const [config, setConfig] = useState<RuntimeConfigView | null>(null)
  const [initState, setInitState] = useState<KnowledgeOpenState>({ view: 'entries' })
  const [initVersion, setInitVersion] = useState(0)

  const { locale } = useMemo(() => getMessages(config?.language ?? 'system'), [config?.language])
  const isZh = locale === 'zh-CN'

  useEffect(() => {
    let alive = true
    void window.glossae
      .invoke('app:getRuntimeConfig')
      .then((cfg) => {
        if (alive) setConfig(cfg)
      })
      .catch(() => undefined)

    const unsubCfg = window.glossae.on('app:runtimeConfigChanged', (next) => {
      setConfig(next)
    })
    const unsubInit = window.glossae.on('knowledge:init', (state) => {
      setInitState(state)
      setInitVersion((v) => v + 1)
    })
    return () => {
      alive = false
      unsubCfg()
      unsubInit()
    }
  }, [])

  useDocumentTheme(config?.theme)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  return (
    <div style={{ height: '100vh' }}>
      <KnowledgeBrowser
        key={initVersion}
        initialTab={initState.view === 'drafts' ? 'drafts' : 'entries'}
        initialQuery={initState.query ?? ''}
        initialDomain={initState.domain ?? ''}
        isZh={isZh}
        onOpenKnowledgeSettings={() =>
          void window.glossae.invoke('settings:open', { section: 'knowledge' })
        }
      />
    </div>
  )
}
