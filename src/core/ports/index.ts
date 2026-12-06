import type { WebSourceRef } from '../answer/index'
import type { CaptureDisplayRect, CaptureSession, DisplayGeometry } from '../capture/index'
import type { Rect, SelectionSnapshot } from '../context/index'
import type { AppError } from '../errors'
import type { GlossaryEntry } from '../glossary/index'
import type { ModelProfile } from '../routing/index'
import type { PermissionStatus, WebSearchProvider } from '../settings/index'

/**
 * 平台与外部依赖端口接口集合（12 个端口），对应 PROJECT-SPEC.md 8.2、8.6、8.7、8.8。
 * core 层只依赖这些抽象端口，由 main/platform、main/providers、main/sinks、main/windows 实现。
 */

export interface WindowInfo {
  appName: string
  appId?: string
  /** Windows 进程可执行文件名（如 Code.exe / 1Password.exe），用于排除列表与自身进程精确比对 */
  executableName?: string
  windowTitle?: string
  bounds?: Rect
  /** 平台原始窗口句柄，只在主进程内存流转，不进入 IPC 或持久化。 */
  handle?: unknown
}

export interface SelectionPort {
  start(onSelection: (snapshot: SelectionSnapshot, handle?: unknown) => void): void
  stop(): void
  setExcludedApps?(apps: readonly string[]): void
}

export interface WindowPort {
  getActiveWindow(): Promise<WindowInfo | null>
  activateWindow(handle: unknown): Promise<boolean>
  locateInActiveWindow?(text: string): Promise<boolean>
}

export interface CapturePort {
  getDisplays(): DisplayGeometry[]
  captureAndCompose(session: CaptureSession, displayRects: CaptureDisplayRect[]): Promise<string>
}

export interface ClipboardPort {
  readText(): string
  writeText(text: string): void
  writeImageDataUrl(dataUrl: string): void
  readWithFallbackCopy(): Promise<{ text: string; restored: boolean }>
}

export interface OcrPort {
  recognize(imageDataUrl: string, languages: readonly string[]): Promise<string>
}

export interface ProviderMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ProviderRequest {
  profile: ModelProfile
  system: string
  messages: ProviderMessage[]
  imageDataUrl?: string
  maxOutputTokens: number
  temperature: number
  jsonMode: boolean
  stream?: boolean
  /** 是否允许支持深度思考的模型输出思考过程（false 时对兼容端点传 thinking: { type: 'disabled' }） */
  deepThinking?: boolean
  /** M3 混合联网：仅当用户选择 native 模式时向支持原生联网的模型端点透传搜索工具声明 */
  enableNativeWebSearch?: boolean
  /** 稳定会话标识（baseRequestId / conversationId），供支持会话亲和路由的网关（如 OpenCode）使用 */
  sessionId?: string
}

export interface ProviderTestResult {
  ok: boolean
  latencyMs: number
  models?: string[]
  error?: AppError
}

export type ProviderDelta =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number; totalTokens?: number }
  | { type: 'done' }

export interface ProviderPort {
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderDelta>
  listModels(profile: ModelProfile, apiKeyOverride?: string): Promise<string[]>
  test(profile: ModelProfile): Promise<ProviderTestResult>
}

export interface SinkPort {
  readonly name: 'jsonl' | 'obsidian' | 'sqlite'
  write(entry: GlossaryEntry): Promise<void>
}

export interface HotkeyPort {
  register(accelerator: string, handler: () => void): boolean
  unregister(accelerator: string): void
  unregisterAll(): void
}

export interface PanelPort {
  showInactive(): void
  hide(): void
  focus(): void
}

export interface SearchPort {
  open(url: string): Promise<void>
  navigate(action: 'back' | 'forward' | 'reload' | 'stop'): void
  extractHtml(): Promise<string>
  clearData(): Promise<void>
}

export interface SecretPort {
  isAvailable(): boolean
  encrypt(plaintext: string): string
  decrypt(ciphertext: string): string
}

export interface PermissionPort {
  getStatus(): PermissionStatus
  request(kind: 'accessibility' | 'screen'): Promise<PermissionStatus>
}

export interface WebPageExtractResult {
  title: string
  url: string
  text: string
  siteName?: string
}

export interface PageFetchPort {
  fetchUrl(url: string, signal?: AbortSignal): Promise<WebPageExtractResult>
  extractFromHtml(html: string, url: string, fallbackTitle?: string): WebPageExtractResult
}

export interface WebSearchOptions {
  provider: WebSearchProvider
  maxResults: number
  searxngBaseUrl?: string
  apiKey?: string | null
  signal?: AbortSignal
}

export interface WebSearchPort {
  search(query: string, options: WebSearchOptions): Promise<WebSourceRef[]>
}
