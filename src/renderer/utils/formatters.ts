import type { ArchivedConversationOrigin, DraftEntryView } from '@contracts/types'

/**
 * 统一的「联网查证」默认追问提示词（结果面板与主工作台共用）。
 */
export const VERIFY_ON_WEB_PROMPT = {
  zh: '请联网搜索并核验上述内容，严格结合上一轮提问所属的领域与场景，只聚焦最吻合的含义并补充准确背景与参考来源，过滤无关同名义项。',
  en: 'Please search the web to verify the above within the exact domain of the previous context, focusing only on the matching meaning and filtering out unrelated homonyms.',
} as const

export function formatDurationMs(ms: number): string {
  if (ms < 60_000) {
    return `${Math.max(0.1, ms / 1000).toFixed(1)}s`
  }
  const totalSec = Math.round(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

export function formatIsoDateTime(iso: string): string {
  return iso.slice(0, 19).replace('T', ' ')
}

export function formatArchiveOriginLabel(
  origin: ArchivedConversationOrigin,
  isZh: boolean,
): string {
  switch (origin) {
    case 'capture':
      return isZh ? '截图' : 'Capture'
    case 'link':
      return isZh ? '链接' : 'Link'
    case 'page':
      return isZh ? '页面' : 'Page'
    case 'chat':
      return isZh ? '对话' : 'Chat'
    case 'selection':
      return isZh ? '划词' : 'Selection'
  }
}

export function formatDraftStatusLabel(status: DraftEntryView['status'], isZh: boolean): string {
  switch (status) {
    case 'draft':
      return isZh ? '待审核' : 'Pending Review'
    case 'approved':
      return isZh ? '已确认（写入中）' : 'Approved'
    case 'written':
      return isZh ? '已收录' : 'Written'
    case 'partial':
      return isZh ? '部分目标待重试' : 'Partial Retry'
    case 'failed':
      return isZh ? '写入失败' : 'Write Failed'
    case 'rejected':
      return isZh ? '已丢弃' : 'Rejected'
  }
}
