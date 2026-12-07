import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type TextareaHTMLAttributes,
} from 'react'

/**
 * 全应用统一的内容自适应多行输入框：
 * - 无右下角手动拖拽手柄，默认按单行高度起步，随文字行数或换行实时增高/回缩
 * - 超出 maxHeight 时自动启用内部平滑滚动，避免撑破父容器
 * - 通过 ResizeObserver 监听容器宽度变化，窗口缩放导致折行变化时同步重算高度
 */

export interface AutoGrowTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** 可选最大高度（像素），不传则随内容完整展开不裁剪 */
  maxHeight?: number
}

export const AutoGrowTextarea = forwardRef<HTMLTextAreaElement, AutoGrowTextareaProps>(
  function AutoGrowTextarea(
    { maxHeight, style, value, onChange, rows = 1, ...rest },
    forwardedRef,
  ) {
    const innerRef = useRef<HTMLTextAreaElement | null>(null)

    useImperativeHandle(forwardedRef, () => innerRef.current as HTMLTextAreaElement)

    const lastWidthRef = useRef<number>(0)

    const syncHeight = useCallback(() => {
      const el = innerRef.current
      if (!el) return
      // 记录最近可滚动父容器的 scrollTop，避免置 0px 测量引发页面跳动
      let scrollParent: HTMLElement | null = el.parentElement
      while (scrollParent) {
        const overflowY = window.getComputedStyle(scrollParent).overflowY
        if (
          (overflowY === 'auto' || overflowY === 'scroll') &&
          scrollParent.scrollHeight > scrollParent.clientHeight
        ) {
          break
        }
        scrollParent = scrollParent.parentElement
      }
      const savedScrollTop = scrollParent?.scrollTop ?? 0

      // 先重置为 0px 以准确测量收缩后的真实 scrollHeight
      el.style.height = '0px'
      const computed = window.getComputedStyle(el)
      const borderY =
        (Number.parseFloat(computed.borderTopWidth) || 0) +
        (Number.parseFloat(computed.borderBottomWidth) || 0)
      const contentHeight = el.scrollHeight + borderY
      if (maxHeight !== undefined && contentHeight > maxHeight) {
        el.style.height = `${maxHeight}px`
        el.style.overflowY = 'auto'
      } else {
        el.style.height = `${Math.max(1, Math.ceil(contentHeight))}px`
        el.style.overflowY = 'hidden'
      }
      if (scrollParent && scrollParent.scrollTop !== savedScrollTop) {
        scrollParent.scrollTop = savedScrollTop
      }
    }, [maxHeight])

    useLayoutEffect(() => {
      syncHeight()
    }, [value, syncHeight])

    useEffect(() => {
      const el = innerRef.current
      if (!el || typeof ResizeObserver === 'undefined') return
      lastWidthRef.current = el.getBoundingClientRect().width
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width
        // 仅在容器宽度真正变化时重算高度，避免自身改写 height 触发自激循环
        if (Math.abs(width - lastWidthRef.current) > 0.5) {
          lastWidthRef.current = width
          syncHeight()
        }
      })
      observer.observe(el)
      return () => observer.disconnect()
    }, [syncHeight])

    return (
      <textarea
        ref={innerRef}
        rows={rows}
        value={value}
        onChange={(e) => {
          onChange?.(e)
          syncHeight()
        }}
        style={{
          resize: 'none',
          overflowWrap: 'anywhere',
          ...style,
        }}
        {...rest}
      />
    )
  },
)
