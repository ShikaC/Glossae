import type { AppError } from '@contracts/types'

/**
 * 从 IPC 拒绝的 AppError 或标准 Error 中提取面向用户的错误文案。
 */
export function getUiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as AppError).message
    if (typeof msg === 'string' && msg.trim()) return msg
  }
  return fallback
}
