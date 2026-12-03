import { useRef, useState } from 'react'
import { parseDomainTags, parseSiteTags } from '@contracts/facade'
import styles from './DomainTagInput.module.css'

/**
 * 可选且可自由输入的标签式领域/站点选择器：
 * - 输入后按 Enter 或逗号/斜杠自动转为独立标签胶囊；Backspace 可删除末尾标签
 * - 支持点选知识库已有标签或内置推荐领域标签，统一序列化为逗号分隔字符串（兼容 domain: string | null 与 80 字符上限）
 */

export { parseDomainTags }

export const DEFAULT_DOMAIN_SUGGESTIONS_ZH = [
  'AI',
  '编程',
  '前端',
  '后端',
  '系统架构',
  '产品',
  '论文',
] as const

export const DEFAULT_DOMAIN_SUGGESTIONS_EN = [
  'AI',
  'Programming',
  'Frontend',
  'Backend',
  'Architecture',
  'Product',
  'Research',
] as const

export const DEFAULT_SITE_SUGGESTIONS = [
  'github.com',
  'linux.do',
  'arxiv.org',
  'zhihu.com',
  'wikipedia.org',
] as const

export function serializeDomainTags(tags: readonly string[]): string {
  return tags.join(', ')
}

export interface DomainTagInputProps {
  value: string
  disabled?: boolean
  hasError?: boolean
  ariaLabel: string
  kind?: 'domain' | 'site'
  suggestions: readonly string[]
  isZh: boolean
  onChange: (nextDomain: string) => void
  onCommit: (nextDomain: string) => void
}

export function DomainTagInput({
  value,
  disabled,
  hasError,
  ariaLabel,
  kind = 'domain',
  suggestions,
  isZh,
  onChange,
  onCommit,
}: DomainTagInputProps) {
  const [inputText, setInputText] = useState('')
  const [limitHint, setLimitHint] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const parseTags = kind === 'site' ? parseSiteTags : parseDomainTags
  const tags = parseTags(value)

  function updateTags(nextTags: string[], shouldCommit: boolean): boolean {
    // 严格遵守 80 字符上限，超出时保留已容纳标签并提示用户而非静默丢弃
    const bounded: string[] = []
    let truncated = false
    for (const tag of nextTags) {
      const candidate = serializeDomainTags([...bounded, tag])
      if (candidate.length <= 80) {
        bounded.push(tag)
      } else {
        truncated = true
      }
    }
    setLimitHint(
      truncated
        ? isZh
          ? '标签总长度最多 80 个字符，超出部分未添加'
          : 'Tags cannot exceed 80 characters total'
        : null,
    )
    const serialized = serializeDomainTags(bounded)
    onChange(serialized)
    if (shouldCommit) {
      onCommit(serialized)
    }
    return !truncated
  }

  function addRawText(raw: string, shouldCommit: boolean): void {
    const incoming = parseTags(raw)
    if (incoming.length === 0) {
      setInputText('')
      if (shouldCommit) {
        onCommit(serializeDomainTags(tags))
      }
      return
    }
    const next = [...tags]
    const existingKeys = new Set(next.map((t) => t.toLowerCase()))
    for (const item of incoming) {
      const key = item.toLowerCase()
      if (!existingKeys.has(key)) {
        existingKeys.add(key)
        next.push(item)
      }
    }
    const allFit = updateTags(next, shouldCommit)
    if (allFit) {
      setInputText('')
    }
  }

  function removeTag(target: string): void {
    if (disabled) return
    const next = tags.filter((t) => t.toLowerCase() !== target.toLowerCase())
    updateTags(next, true)
  }

  function toggleSuggestion(tag: string): void {
    if (disabled) return
    const exists = tags.some((t) => t.toLowerCase() === tag.toLowerCase())
    if (exists) {
      removeTag(tag)
    } else {
      updateTags([...tags, tag], true)
    }
  }

  const mergedSuggestions: string[] = []
  const seenSug = new Set<string>()
  const defaults =
    kind === 'site'
      ? DEFAULT_SITE_SUGGESTIONS
      : isZh
        ? DEFAULT_DOMAIN_SUGGESTIONS_ZH
        : DEFAULT_DOMAIN_SUGGESTIONS_EN
  for (const item of [...suggestions, ...defaults]) {
    const cleaned = item.trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (!seenSug.has(key)) {
      seenSug.add(key)
      mergedSuggestions.push(cleaned)
    }
    if (mergedSuggestions.length >= 12) break
  }

  return (
    <div className={styles.wrapper}>
      <div
        className={`${styles.tagBox} ${hasError ? styles.tagBoxError : ''} ${
          disabled ? styles.tagBoxDisabled : ''
        }`}
        onClick={() => inputRef.current?.focus()}
      >
        {tags.map((tag) => (
          <span key={tag} className={styles.tagPill}>
            <span>{tag}</span>
            {!disabled && (
              <button
                type="button"
                className={styles.tagRemoveBtn}
                aria-label={isZh ? `移除标签 ${tag}` : `Remove tag ${tag}`}
                onClick={(e) => {
                  e.stopPropagation()
                  removeTag(tag)
                }}
              >
                ×
              </button>
            )}
          </span>
        ))}
        <input
          ref={inputRef}
          className={styles.inlineInput}
          aria-label={ariaLabel}
          disabled={disabled}
          placeholder={
            tags.length === 0
              ? kind === 'site'
                ? isZh
                  ? '输入站点标签后按回车（如 linux.do、github.com）…'
                  : 'Type site tag and press Enter (e.g. github.com)…'
                : isZh
                  ? '输入领域标签后按回车（如 AI、后端）…'
                  : 'Type domain tag and press Enter (e.g. AI, Backend)…'
              : isZh
                ? '继续添加标签…'
                : 'Add tag…'
          }
          value={inputText}
          onChange={(e) => {
            setInputText(e.target.value)
            if (limitHint) setLimitHint(null)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            const isSeparator =
              e.key === 'Enter' ||
              e.key === ',' ||
              e.key === '，' ||
              e.key === '、' ||
              (kind === 'domain' && e.key === '/')
            if (isSeparator) {
              e.preventDefault()
              addRawText(inputText, true)
            } else if (e.key === 'Backspace' && !inputText && tags.length > 0) {
              e.preventDefault()
              removeTag(tags[tags.length - 1]!)
            }
          }}
          onBlur={() => {
            if (inputText.trim()) {
              addRawText(inputText, true)
            }
          }}
        />
      </div>

      {limitHint && (
        <div role="status" className={styles.limitWarning}>
          {limitHint}
        </div>
      )}

      {!disabled && mergedSuggestions.length > 0 && (
        <div
          className={styles.suggestions}
          aria-label={
            kind === 'site'
              ? isZh
                ? '可选站点标签'
                : 'Site tag options'
              : isZh
                ? '可选领域标签'
                : 'Domain tag options'
          }
        >
          <span className={styles.suggestionsLabel}>{isZh ? '快速选择：' : 'Quick tags:'}</span>
          {mergedSuggestions.map((tag) => {
            const active = tags.some((t) => t.toLowerCase() === tag.toLowerCase())
            return (
              <button
                key={tag}
                type="button"
                className={`${styles.suggestionChip} ${active ? styles.suggestionChipActive : ''}`}
                aria-pressed={active}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => toggleSuggestion(tag)}
              >
                {active ? `✓ ${tag}` : `+ ${tag}`}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
