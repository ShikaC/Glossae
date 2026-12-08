import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 轻量临时提示消息 Hook：自动取消前序定时器并在卸载时清理，避免状态泄漏。
 */
export function useToast(defaultDurationMs = 3000) {
  const [toast, setToast] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearToast = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setToast(null)
  }, [])

  const showToast = useCallback(
    (message: string, durationMs = defaultDurationMs) => {
      setToast(message)
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
      timerRef.current = setTimeout(() => {
        setToast(null)
        timerRef.current = null
      }, durationMs)
    },
    [defaultDurationMs],
  )

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])

  return { toast, showToast, clearToast }
}
