import { useEffect, useLayoutEffect, useRef } from 'react'
import styles from './ConfirmDialog.module.css'

export interface ConfirmDialogProps {
  open: boolean
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * 全局统一危险操作二次确认弹窗：
 * - 用于所有删除、永久删除、清空、清理、清零与丢弃操作，防止误触造成不可逆数据丢失
 * - 打开时自动将焦点迁入取消按钮并锁定 Tab 焦点循环，关闭后还原原焦点
 * - 弹窗期间始终拦截 Escape 键（处理中阻断传播），并通过同步 ref 锁防止双击重复提交
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const submittingRef = useRef(false)
  const busyRef = useRef(busy)
  const unlockTimerRef = useRef<number | null>(null)

  useLayoutEffect(() => {
    busyRef.current = busy
    if (!open || !busy) {
      submittingRef.current = false
    }
    if (!open && unlockTimerRef.current !== null) {
      window.clearTimeout(unlockTimerRef.current)
      unlockTimerRef.current = null
    }
  }, [open, busy])

  useEffect(() => {
    return () => {
      if (unlockTimerRef.current !== null) {
        window.clearTimeout(unlockTimerRef.current)
        unlockTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!open) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelBtnRef.current?.focus()
    return () => {
      const prev = previousFocusRef.current
      previousFocusRef.current = null
      if (prev && prev.isConnected) {
        prev.focus()
      }
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        // 打开期间始终阻止 Esc 透传至宿主窗口及同级 window 监听器；非忙碌态执行取消
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        if (!busy) {
          onCancel()
        }
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusables.length === 0) {
          e.preventDefault()
          return
        }
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        const active = document.activeElement
        if (e.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            e.preventDefault()
            last.focus()
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [busy, onCancel, open])

  if (!open) return null

  function handleConfirmClick(): void {
    if (busy || submittingRef.current) return
    submittingRef.current = true
    let ret: unknown
    try {
      ret = onConfirm()
    } catch (err) {
      submittingRef.current = false
      throw err
    }
    // 若调用方返回 Promise，保持锁直至异步任务 settle；若为同步回调则延后一帧检查 busyRef 避免 React 19 提交前提前解锁
    if (ret && typeof (ret as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(ret)
        .catch(() => undefined)
        .finally(() => {
          if (!busyRef.current) {
            submittingRef.current = false
          }
        })
    } else {
      if (unlockTimerRef.current !== null) {
        window.clearTimeout(unlockTimerRef.current)
      }
      unlockTimerRef.current = window.setTimeout(() => {
        unlockTimerRef.current = null
        if (!busyRef.current) {
          submittingRef.current = false
        }
      }, 0)
    }
  }

  return (
    <div
      className={styles.overlay}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel()
        }
      }}
    >
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className={styles.header}>
          <h3 className={styles.title}>{title}</h3>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label={cancelLabel}
            disabled={busy}
            onClick={onCancel}
          >
            ×
          </button>
        </div>
        <div className={styles.body}>
          <p className={styles.desc}>{description}</p>
        </div>
        <div className={styles.footer}>
          <button
            ref={cancelBtnRef}
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            disabled={busy}
            onClick={handleConfirmClick}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
