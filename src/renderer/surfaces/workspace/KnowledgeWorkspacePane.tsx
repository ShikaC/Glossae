import type { AppSettingsView } from '@contracts/types'
import { KnowledgeBrowser } from '@renderer/surfaces/knowledge/KnowledgeBrowser'

interface KnowledgeWorkspacePaneProps {
  mode: 'knowledge' | 'review'
  settings: AppSettingsView | null
  isZh: boolean
  onOpenKnowledgeSettings: () => void
  onStartChat: () => void
}

/**
 * 主窗口工作台内嵌知识库与待审核队列视图（M4 完整可用）。
 */
export function KnowledgeWorkspacePane({
  mode,
  isZh,
  onOpenKnowledgeSettings,
  onStartChat,
}: KnowledgeWorkspacePaneProps) {
  return (
    <KnowledgeBrowser
      key={mode}
      initialTab={mode === 'review' ? 'drafts' : 'entries'}
      isZh={isZh}
      onOpenKnowledgeSettings={onOpenKnowledgeSettings}
      onStartChat={onStartChat}
    />
  )
}
