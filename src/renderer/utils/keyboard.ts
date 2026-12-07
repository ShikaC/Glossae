import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/**
 * 判断键盘事件是否处于中文/日文/韩文等 IME 组合输入中，避免误触 Enter 发送或 Escape 关闭。
 */
export function isImeComposing(e: KeyboardEvent | ReactKeyboardEvent): boolean {
  const native = 'nativeEvent' in e ? e.nativeEvent : e
  return native.isComposing || native.keyCode === 229
}

/**
 * 判断是否为非组合态的纯 Enter 提交（排除 Shift+Enter 换行）。
 */
export function isPlainEnterSubmit(e: ReactKeyboardEvent): boolean {
  return e.key === 'Enter' && !e.shiftKey && !isImeComposing(e)
}
