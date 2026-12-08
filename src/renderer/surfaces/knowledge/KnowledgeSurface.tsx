import { useEffect, useState } from 'react'
import type { KnowledgeOpenState } from '@contracts/types'
import { useRuntimeConfig } from '@renderer/hooks/useRuntimeConfig'
import { KnowledgeBrowser } from './KnowledgeBrowser'

/**
 * 独立术语库窗口表面（960 × 640 单实例）：
 * 监听 knowledge:init { query?, domain?, view? } 与 app:runtimeConfigChanged。
 */
export function KnowledgeSurface() {
  const { isZh } = useRuntimeConfig()
  const [initState, setInitState] = useState<KnowledgeOpenState>({ view: 'entries' })
  const [initVersion, setInitVersion] = useState(0)

  useEffect(() => {
    return window.glossae.on('knowledge:init', (state) => {
      setInitState(state)
      setInitVersion((v) => v + 1)
    })
  }, [])

  return (
    <div style={{ height: '100vh' }}>
      <KnowledgeBrowser
        initVersion={initVersion}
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
