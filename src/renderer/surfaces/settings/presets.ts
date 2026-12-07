import type { ModelProtocol } from '@contracts/types'

/**
 * 设置页预设选项与快捷键录制纯辅助函数。
 * 统一减少用户手动输入：语言、模型服务商、token 档位、OCR 语言、保留天数与快捷键录制。
 */

export interface SelectPresetOption<T extends string | number = string> {
  value: T
  labelZh: string
  labelEn: string
}

export const TRANSLATION_LANGUAGE_PRESETS: readonly SelectPresetOption<string>[] = [
  { value: 'zh-CN', labelZh: '简体中文 (zh-CN)', labelEn: 'Simplified Chinese (zh-CN)' },
  { value: 'zh-TW', labelZh: '繁体中文 (zh-TW)', labelEn: 'Traditional Chinese (zh-TW)' },
  { value: 'en-US', labelZh: 'English (en-US)', labelEn: 'English (en-US)' },
  { value: 'ja-JP', labelZh: '日本語 (ja-JP)', labelEn: 'Japanese (ja-JP)' },
  { value: 'ko-KR', labelZh: '한국어 (ko-KR)', labelEn: 'Korean (ko-KR)' },
  { value: 'fr-FR', labelZh: 'Français (fr-FR)', labelEn: 'French (fr-FR)' },
  { value: 'de-DE', labelZh: 'Deutsch (de-DE)', labelEn: 'German (de-DE)' },
  { value: 'es-ES', labelZh: 'Español (es-ES)', labelEn: 'Spanish (es-ES)' },
]

export const ANSWER_LANGUAGE_PRESETS: readonly SelectPresetOption<string>[] = [
  {
    value: 'auto',
    labelZh: '跟随界面 / 系统语言（自动）',
    labelEn: 'Follow UI / System Language (Auto)',
  },
  ...TRANSLATION_LANGUAGE_PRESETS,
]

export interface ProviderPreset {
  id: string
  labelZh: string
  labelEn: string
  protocol: ModelProtocol
  baseUrl: string
  defaultModel: string
  contextWindow: number
  maxOutputTokens: number
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'openai',
    labelZh: 'OpenAI 官方',
    labelEn: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
  {
    id: 'deepseek',
    labelZh: 'DeepSeek',
    labelEn: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    contextWindow: 65536,
    maxOutputTokens: 4096,
  },
  {
    id: 'mistral',
    labelZh: 'Mistral AI',
    labelEn: 'Mistral AI',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-small-latest',
    contextWindow: 131072,
    maxOutputTokens: 4096,
  },
  {
    id: 'openrouter',
    labelZh: 'OpenRouter',
    labelEn: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    contextWindow: 128000,
    maxOutputTokens: 4096,
  },
  {
    id: 'opencode-zen',
    labelZh: 'OpenCode Zen',
    labelEn: 'OpenCode Zen',
    protocol: 'openai',
    baseUrl: 'https://opencode.ai/zen/v1',
    defaultModel: 'deepseek-v4.1-flash',
    contextWindow: 1048576,
    maxOutputTokens: 4096,
  },
  {
    id: 'anthropic',
    labelZh: 'Anthropic Claude',
    labelEn: 'Anthropic Claude',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-3-5-haiku-latest',
    contextWindow: 200000,
    maxOutputTokens: 4096,
  },
  {
    id: 'custom',
    labelZh: '自定义服务商',
    labelEn: 'Custom Endpoint',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: '',
    contextWindow: 16384,
    maxOutputTokens: 2048,
  },
]

export const CONTEXT_WINDOW_PRESETS: readonly SelectPresetOption<number>[] = [
  { value: 8192, labelZh: '8K (8,192)', labelEn: '8K (8,192)' },
  { value: 16384, labelZh: '16K (16,384)', labelEn: '16K (16,384)' },
  { value: 32768, labelZh: '32K (32,768)', labelEn: '32K (32,768)' },
  { value: 65536, labelZh: '64K (65,536)', labelEn: '64K (65,536)' },
  { value: 128000, labelZh: '128K (128,000)', labelEn: '128K (128,000)' },
  { value: 200000, labelZh: '200K (200,000)', labelEn: '200K (200,000)' },
  { value: 1048576, labelZh: '1M (1,048,576)', labelEn: '1M (1,048,576)' },
]

export const MAX_OUTPUT_PRESETS: readonly SelectPresetOption<number>[] = [
  { value: 1024, labelZh: '1,024 tokens', labelEn: '1,024 tokens' },
  { value: 2048, labelZh: '2,048 tokens（默认）', labelEn: '2,048 tokens (Default)' },
  { value: 4096, labelZh: '4,096 tokens', labelEn: '4,096 tokens' },
  { value: 8192, labelZh: '8,192 tokens', labelEn: '8,192 tokens' },
  { value: 16384, labelZh: '16,384 tokens', labelEn: '16,384 tokens' },
]

export const CONTEXT_BUDGET_PRESETS: readonly SelectPresetOption<number>[] = [
  { value: 800, labelZh: '精简 · 800 tokens', labelEn: 'Compact · 800 tokens' },
  { value: 1200, labelZh: '标准 · 1,200 tokens（推荐）', labelEn: 'Standard · 1,200 tokens' },
  { value: 2400, labelZh: '充裕 · 2,400 tokens', labelEn: 'Generous · 2,400 tokens' },
  { value: 4000, labelZh: '长上下文 · 4,000 tokens', labelEn: 'Long Context · 4,000 tokens' },
]

export const OCR_LANGUAGE_OPTIONS: readonly SelectPresetOption<string>[] = [
  { value: 'chi_sim', labelZh: '简体中文', labelEn: 'Simplified Chinese' },
  { value: 'chi_tra', labelZh: '繁体中文', labelEn: 'Traditional Chinese' },
  { value: 'eng', labelZh: '英语', labelEn: 'English' },
  { value: 'jpn', labelZh: '日语', labelEn: 'Japanese' },
  { value: 'kor', labelZh: '韩语', labelEn: 'Korean' },
]

export const DRAFT_RETENTION_PRESETS: readonly SelectPresetOption<number>[] = [
  { value: 7, labelZh: '7 天（默认）', labelEn: '7 days (Default)' },
  { value: 14, labelZh: '14 天', labelEn: '14 days' },
  { value: 30, labelZh: '30 天', labelEn: '30 days' },
  { value: 90, labelZh: '90 天', labelEn: '90 days' },
  { value: 365, labelZh: '365 天', labelEn: '365 days' },
]

export const OBSIDIAN_FILENAME_PRESETS: readonly SelectPresetOption<string>[] = [
  {
    value: '{{term}}.md',
    labelZh: '按词条名称命名（推荐）',
    labelEn: 'By Term Name (Recommended)',
  },
  {
    value: '{{domain}}-{{term}}.md',
    labelZh: '按领域与词条命名',
    labelEn: 'By Domain & Term',
  },
]

const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Shift', 'Alt', 'AltGraph', 'CapsLock'])
// 不前置拦截 'Dead'：macOS 下 Option+E/I/N/U/` 派发 e.key === 'Dead'，需放行至下方物理 e.code 映射；无合法物理码的死键由末尾 return null 兜底
const IGNORED_NON_ACCELERATOR_KEYS = new Set(['Process', 'Unidentified', 'Compose'])

const PHYSICAL_CODE_KEY_MAP: Readonly<Record<string, string>> = {
  Equal: '=',
  Minus: '-',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
}

function normalizeKeyForAccelerator(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key) || IGNORED_NON_ACCELERATOR_KEYS.has(e.key)) return null
  if (e.key === 'Escape') return 'Esc'
  if (e.key === ' ') return 'Space'
  if (e.key === 'ArrowUp') return 'Up'
  if (e.key === 'ArrowDown') return 'Down'
  if (e.key === 'ArrowLeft') return 'Left'
  if (e.key === 'ArrowRight') return 'Right'
  if (e.key === '+') return 'Plus'

  // 优先用物理按键 code 处理 Shift/Option 组合键导致的符号变形（如 Option+E -> Dead、Shift+= -> +）
  if (/^Key[A-Z]$/.test(e.code)) {
    return e.code.slice(3)
  }
  if (/^Digit[0-9]$/.test(e.code)) {
    return e.code.slice(5)
  }
  if (e.code in PHYSICAL_CODE_KEY_MAP) {
    return PHYSICAL_CODE_KEY_MAP[e.code]!
  }
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) {
    return e.key
  }
  if (/^[a-zA-Z0-9]$/.test(e.key)) {
    return e.key.toUpperCase()
  }
  return null
}

/**
 * 将浏览器 KeyboardEvent 转为标准 Electron Accelerator 字符串。
 * allowSingleKey 为 true 时允许录制单键（如关闭面板键 Esc）。
 */
export function formatKeyboardEventToAccelerator(
  e: KeyboardEvent,
  options?: { allowSingleKey?: boolean; isMac?: boolean },
): string | null {
  const mainKey = normalizeKeyForAccelerator(e)
  if (!mainKey) return null

  const parts: string[] = []
  if (options?.isMac) {
    if (e.metaKey) parts.push('CommandOrControl')
    if (e.ctrlKey) parts.push('Control')
  } else if (e.metaKey || e.ctrlKey) {
    parts.push('CommandOrControl')
  }
  if (e.shiftKey) parts.push('Shift')
  if (e.altKey) parts.push('Alt')

  if (parts.length === 0 && !options?.allowSingleKey) {
    return null
  }
  parts.push(mainKey)
  return parts.join('+')
}

export function formatAcceleratorForDisplay(accelerator: string, isMac: boolean): string {
  if (!accelerator.trim()) return ''
  return accelerator
    .split('+')
    .map((part) => {
      if (part === 'CommandOrControl') return isMac ? '⌘' : 'Ctrl'
      if (part === 'Control') return isMac ? '⌃' : 'Ctrl'
      if (part === 'Shift') return isMac ? '⇧' : 'Shift'
      if (part === 'Alt') return isMac ? '⌥' : 'Alt'
      if (part === 'Plus') return '+'
      if (part === 'Esc' || part === 'Escape') return 'Esc'
      return part
    })
    .join(' + ')
}
