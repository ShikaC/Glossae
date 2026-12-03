import type { AppSettingsView } from '@contracts/types'
import styles from './WorkspaceSurface.module.css'

interface KnowledgeWorkspacePaneProps {
  mode: 'knowledge' | 'review'
  settings: AppSettingsView | null
  isZh: boolean
  onOpenKnowledgeSettings: () => void
  onStartChat: () => void
}

export function KnowledgeWorkspacePane({
  mode,
  settings,
  isZh,
  onOpenKnowledgeSettings,
  onStartChat,
}: KnowledgeWorkspacePaneProps) {
  const status = settings?.knowledgeStatus
  const obsidianEnabled = Boolean(settings?.knowledge.obsidian.enabled)

  return (
    <div className={styles.kbPane}>
      <div className={styles.kbInner}>
        <section className={styles.kbCard}>
          <h1 className={styles.kbTitle}>
            {mode === 'knowledge'
              ? isZh
                ? '知识库（术语与卡片沉淀）'
                : 'Knowledge Base'
              : isZh
                ? '待审核词条队列'
                : 'Review Queue'}
          </h1>
          <p className={styles.kbSub}>
            {mode === 'knowledge'
              ? isZh
                ? '在这里统一浏览、检索和管理已确认收录的术语与概念卡片，并可随时同步导出到 Obsidian 仓库。完整的知识库检索、编辑与同步能力将在 M4 里程碑开放。'
                : 'Browse, search, and manage approved glossary cards and Obsidian sync here. Full CRUD and search arrives in M4.'
              : isZh
                ? '所有自动生成与手动创建的待审核词条将汇总于此，供你审核、合并修订并一键入库。完整审核工作流将在 M4 里程碑开放。'
                : 'Pending glossary drafts land here for review, deduplication, and approval in M4.'}
          </p>

          <div className={styles.statGrid}>
            <div className={styles.statCard}>
              <span className={styles.statValue}>{status?.entryCount ?? 0}</span>
              <span className={styles.statLabel}>{isZh ? '已收录词条' : 'Approved Entries'}</span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statValue}>{status?.draftCount ?? 0}</span>
              <span className={styles.statLabel}>{isZh ? '待审核词条' : 'Pending Drafts'}</span>
            </div>
            <div className={styles.statCard}>
              <span className={styles.statValue}>
                {obsidianEnabled ? (isZh ? '已开启' : 'On') : isZh ? '未开启' : 'Off'}
              </span>
              <span className={styles.statLabel}>
                {isZh ? 'Obsidian 自动同步' : 'Obsidian Sync'}
              </span>
            </div>
          </div>

          <div className={styles.composerToolsLeft}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              onClick={onOpenKnowledgeSettings}
            >
              {isZh ? '配置知识库与 Obsidian 导出' : 'Configure Knowledge & Obsidian'}
            </button>
            <button type="button" className={styles.btn} onClick={onStartChat}>
              {isZh ? '返回会话工作台' : 'Back to Conversations'}
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}
