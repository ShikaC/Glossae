import { useEffect, useMemo, useRef, useState } from 'react'
import styles from './DocumentAttachmentCard.module.css'

/**
 * 长文文档附件卡片与全文预览弹窗：
 * - 当输入内容超过窗口气泡舒适展示长度或处于文档模式时，以精简文档卡片替代超长气泡
 * - 支持点击预览完整正文、一键复制全文，并可选支持“粘贴原文至输入框”与移除附件（用于输入框长文本粘贴）
 */

export interface DocumentAttachmentCardProps {
  title?: string
  text: string
  isZh: boolean
  onCopied?: () => void
  onPasteIntoInput?: () => void
  onRemove?: () => void
}

function deriveDocDisplayTitle(rawTitle: string | undefined, text: string, isZh: boolean): string {
  const fromProp = (rawTitle ?? '')
    .replace(/^#+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (fromProp) return fromProp
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0)
  if (firstLine) return firstLine.slice(0, 60)
  return isZh ? '长文文档' : 'Long Document'
}

export function DocumentAttachmentCard({
  title,
  text,
  isZh,
  onCopied,
  onPasteIntoInput,
  onRemove,
}: DocumentAttachmentCardProps) {
  const [previewOpen, setPreviewOpen] = useState(false)
  const [copiedLocal, setCopiedLocal] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  const displayTitle = useMemo(() => deriveDocDisplayTitle(title, text, isZh), [title, text, isZh])
  const charCount = useMemo(() => Array.from(text).length, [text])
  const formattedCount = useMemo(() => charCount.toLocaleString(), [charCount])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!previewOpen) return
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusTimer = window.setTimeout(() => {
      const dialog = dialogRef.current
      const firstBtn = dialog?.querySelector<HTMLElement>('button, [tabindex="0"]')
      ;(firstBtn ?? dialog)?.focus()
    }, 0)

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        setPreviewOpen(false)
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusables.length === 0) return
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.clearTimeout(focusTimer)
      window.removeEventListener('keydown', onKeyDown, true)
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus()
      }
    }
  }, [previewOpen])

  async function handleCopyAll(): Promise<void> {
    try {
      await window.glossae.invoke('clipboard:writeText', { text })
      setCopiedLocal(true)
      onCopied?.()
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedLocal(false)
      }, 2000)
    } catch {
      // 忽略剪贴板瞬时异常
    }
  }

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        className={styles.card}
        aria-label={isZh ? `长文文档：${displayTitle}，点击预览全文` : `Document: ${displayTitle}`}
        onClick={() => setPreviewOpen(true)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setPreviewOpen(true)
          }
        }}
      >
        <span className={styles.iconTile} aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path
              d="M7 3.5h7.2L19.5 8.8V19a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5Z"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinejoin="round"
            />
            <path
              d="M14 3.5V9h5.5M8.5 13h7M8.5 16.5h5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>

        <div className={styles.info}>
          <span className={styles.title}>{displayTitle}</span>
          <span className={styles.metaRow}>
            <span>{isZh ? `${formattedCount} 字` : `${formattedCount} chars`}</span>
            {onPasteIntoInput ? (
              <button
                type="button"
                className={styles.inlineActionBtn}
                onClick={(e) => {
                  e.stopPropagation()
                  onPasteIntoInput()
                }}
              >
                {isZh ? '↙ 粘贴原文至输入框' : '↙ Paste into input'}
              </button>
            ) : (
              <span className={styles.actionHint}>
                {isZh ? '点击预览全文' : 'Click to preview'}
              </span>
            )}
          </span>
        </div>

        {onRemove && (
          <button
            type="button"
            className={styles.removeBtn}
            aria-label={isZh ? '移除文档附件' : 'Remove document'}
            onClick={(e) => {
              e.stopPropagation()
              onRemove()
            }}
          >
            ×
          </button>
        )}
      </div>

      {previewOpen && (
        <div
          className={styles.modalBackdrop}
          onClick={() => setPreviewOpen(false)}
          role="presentation"
        >
          <div
            ref={dialogRef}
            tabIndex={-1}
            className={styles.modalDialog}
            role="dialog"
            aria-modal="true"
            aria-label={isZh ? '文档全文预览' : 'Document Full Preview'}
            onClick={(e) => e.stopPropagation()}
          >
            <header className={styles.modalHeader}>
              <div className={styles.modalHeaderLeft}>
                <h3 className={styles.modalTitle}>{displayTitle}</h3>
                <span className={styles.modalCount}>
                  {isZh ? `共 ${formattedCount} 字` : `${formattedCount} chars`}
                </span>
              </div>
              <div className={styles.modalActions}>
                <button
                  type="button"
                  className={styles.modalBtn}
                  onClick={() => void handleCopyAll()}
                >
                  {copiedLocal ? (isZh ? '已复制' : 'Copied') : isZh ? '复制全文' : 'Copy All'}
                </button>
                <button
                  type="button"
                  className={styles.modalBtn}
                  onClick={() => setPreviewOpen(false)}
                >
                  {isZh ? '关闭' : 'Close'}
                </button>
              </div>
            </header>
            <div className={styles.modalBody}>
              <pre className={styles.modalPre}>{text}</pre>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
