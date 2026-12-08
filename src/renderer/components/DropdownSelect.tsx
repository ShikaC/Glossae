import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import styles from './DropdownSelect.module.css'

/**
 * 全应用统一真下拉菜单组件（DropdownSelect）：
 * - 始终在触发按钮正下方展开浮层列表（仅在窗口底部空间不足时自动向上翻转），绝不覆盖原按钮或窗体
 * - 内置键盘导航（ArrowDown / ArrowUp / Enter / Escape）、外部点击关闭与选中勾选态
 * - 使用标准 combobox + listbox/option ARIA 语义，兼顾无障碍与自动化测试
 */

export interface DropdownOption {
  value: string
  label: string
  disabled?: boolean
}

export interface DropdownSelectProps {
  value: string
  options: readonly DropdownOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  placeholder?: string
  disabled?: boolean
  compact?: boolean
  className?: string
}

interface MenuCoords {
  left: number
  top?: number
  bottom?: number
  minWidth: number
  maxWidth: number
  maxHeight: number
}

export function DropdownSelect({
  value,
  options,
  onChange,
  ariaLabel,
  placeholder = '',
  disabled = false,
  compact = false,
  className,
}: DropdownSelectProps) {
  const [open, setOpen] = useState(false)
  const [prevDisabled, setPrevDisabled] = useState(disabled)
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled)
    if (disabled && open) {
      setOpen(false)
    }
  }
  const [highlightIndex, setHighlightIndex] = useState(-1)
  const [coords, setCoords] = useState<MenuCoords | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const listboxId = useId()

  const selectedOption = options.find((opt) => opt.value === value)
  const displayLabel = selectedOption?.label ?? placeholder

  const computeCoords = useCallback((): MenuCoords | null => {
    const trigger = triggerRef.current
    if (!trigger) return null
    const rect = trigger.getBoundingClientRect()
    const gap = 4
    const viewportW = window.innerWidth
    const viewportH = window.innerHeight
    const spaceBelow = viewportH - rect.bottom - gap - 8
    const spaceAbove = rect.top - gap - 8
    const minWidth = Math.max(Math.round(rect.width), 132)
    const maxWidth = Math.max(minWidth, viewportW - 16)
    const desiredWidth = Math.min(Math.max(minWidth, 240), maxWidth)
    const left = Math.max(8, Math.min(rect.left, viewportW - desiredWidth - 8))

    const openUpward = spaceBelow < 150 && spaceAbove > spaceBelow
    if (openUpward) {
      return {
        left,
        bottom: Math.round(viewportH - rect.top + gap),
        minWidth,
        maxWidth: Math.max(minWidth, viewportW - left - 8),
        maxHeight: Math.max(120, Math.min(280, Math.floor(spaceAbove))),
      }
    }
    return {
      left,
      top: Math.round(rect.bottom + gap),
      minWidth,
      maxWidth: Math.max(minWidth, viewportW - left - 8),
      maxHeight: Math.max(120, Math.min(280, Math.floor(spaceBelow))),
    }
  }, [])

  const isOpen = open && !disabled

  useEffect(() => {
    if (!isOpen) return

    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target)) return
      if (menuRef.current?.contains(target)) return
      setOpen(false)
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        setOpen(false)
        triggerRef.current?.focus()
      } else if (e.key === 'Tab') {
        setOpen(false)
      }
    }

    const handleReposition = (e: Event) => {
      if (e.type === 'scroll' && menuRef.current && e.target instanceof Node) {
        if (menuRef.current.contains(e.target)) return
      }
      const trigger = triggerRef.current
      if (trigger) {
        const r = trigger.getBoundingClientRect()
        if (
          r.bottom < 0 ||
          r.top > window.innerHeight ||
          r.right < 0 ||
          r.left > window.innerWidth
        ) {
          setOpen(false)
          return
        }
      }
      const next = computeCoords()
      if (next) setCoords(next)
    }

    window.addEventListener('mousedown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [isOpen, computeCoords])

  useEffect(() => {
    if (!isOpen || highlightIndex < 0 || !menuRef.current) return
    const items = menuRef.current.querySelectorAll<HTMLButtonElement>('[role="option"]')
    items[highlightIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, highlightIndex])

  function openMenu(): void {
    if (disabled) return
    const nextCoords = computeCoords()
    if (nextCoords) setCoords(nextCoords)
    const currentIdx = options.findIndex((opt) => opt.value === value && !opt.disabled)
    setHighlightIndex(currentIdx >= 0 ? currentIdx : options.findIndex((o) => !o.disabled))
    setOpen(true)
  }

  function handleSelect(opt: DropdownOption): void {
    if (disabled || opt.disabled) return
    setOpen(false)
    if (opt.value !== value) {
      onChange(opt.value)
    }
    triggerRef.current?.focus()
  }

  // 派生有效高亮下标，当外部 options 长度缩减或禁用状态变更时自动钳位，无需在 effect 内同步 setState
  const effectiveHighlightIndex =
    highlightIndex >= 0 && highlightIndex < options.length && !options[highlightIndex]?.disabled
      ? highlightIndex
      : options.findIndex((opt) => !opt.disabled)

  function moveHighlight(delta: 1 | -1): void {
    if (options.length === 0) return
    let idx =
      effectiveHighlightIndex === -1 ? (delta === 1 ? -1 : options.length) : effectiveHighlightIndex
    for (let step = 0; step < options.length; step += 1) {
      idx = (idx + delta + options.length) % options.length
      if (!options[idx]?.disabled) {
        setHighlightIndex(idx)
        return
      }
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={ariaLabel}
        data-value={value}
        disabled={disabled}
        className={`${styles.trigger} ${compact ? styles.triggerCompact : ''} ${
          isOpen ? styles.triggerOpen : ''
        } ${className ?? ''}`}
        onClick={() => {
          if (isOpen) setOpen(false)
          else openMenu()
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (!isOpen) openMenu()
            else moveHighlight(1)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (!isOpen) openMenu()
            else moveHighlight(-1)
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            if (!isOpen) {
              openMenu()
            } else if (effectiveHighlightIndex >= 0 && options[effectiveHighlightIndex]) {
              handleSelect(options[effectiveHighlightIndex]!)
            }
          }
        }}
      >
        <span className={styles.triggerText}>{displayLabel}</span>
        <svg
          className={`${styles.chevron} ${isOpen ? styles.chevronOpen : ''}`}
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M2.5 4.25L6 7.75L9.5 4.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {isOpen &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={styles.menu}
            style={{
              left: coords.left,
              ...(coords.top !== undefined ? { top: coords.top } : {}),
              ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
              minWidth: coords.minWidth,
              maxWidth: coords.maxWidth,
              maxHeight: coords.maxHeight,
            }}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value
              const isActive = idx === effectiveHighlightIndex
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  data-value={opt.value}
                  disabled={opt.disabled}
                  className={`${styles.option} ${isActive ? styles.optionActive : ''} ${
                    isSelected ? styles.optionSelected : ''
                  }`}
                  onMouseDown={(e) => {
                    // 阻止 Portal 内选项夺走 trigger 焦点，确保方向键与回车导航持续生效
                    e.preventDefault()
                  }}
                  onMouseEnter={() => setHighlightIndex(idx)}
                  onClick={() => handleSelect(opt)}
                >
                  <span className={styles.optionLabel}>{opt.label}</span>
                  {isSelected && (
                    <span className={styles.checkIcon} aria-hidden="true">
                      ✓
                    </span>
                  )}
                </button>
              )
            })}
          </div>,
          document.body,
        )}
    </>
  )
}
