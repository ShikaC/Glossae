/**
 * 全局稳定错误码列表，与 PROJECT-SPEC.md 15.1 严格一致。
 * 新增或修改错误码时必须同步更新规格说明书 15.1 与错误文案映射。
 */
export const ERROR_CODES = [
  'E_PERMISSION_ACCESSIBILITY',
  'E_PERMISSION_SCREEN',
  'E_SELECTION_EMPTY',
  'E_SELECTION_UNAVAILABLE',
  'E_CLIPBOARD_RESTORE',
  'E_CAPTURE_FAILED',
  'E_CAPTURE_NOT_READY',
  'E_RENDERER_TIMEOUT',
  'E_PROVIDER_AUTH',
  'E_PROVIDER_RATE_LIMIT',
  'E_PROVIDER_TIMEOUT',
  'E_PROVIDER_BAD_REQUEST',
  'E_MODEL_PROFILE_INVALID',
  'E_OCR_FAILED',
  'E_FETCH_BLOCKED',
  'E_FETCH_FAILED',
  'E_SEARCH_EXTRACT_FAILED',
  'E_CONTEXT_TOO_LARGE',
  'E_SCHEMA_INVALID',
  'E_EVIDENCE_MISMATCH',
  'E_REQUEST_NOT_FOUND',
  'E_REQUEST_STATE',
  'E_CONTEXT_FROZEN',
  'E_CONTEXT_LAYER_LOCKED',
  'E_DRAFT_NOT_FOUND',
  'E_DRAFT_STATE',
  'E_DRAFT_STORE_FAILED',
  'E_DRAFT_LIMIT',
  'E_REVIEW_INVALID',
  'E_STORE_CORRUPT',
  'E_ENTRY_NOT_FOUND',
  'E_SINK_WRITE_FAILED',
  'E_SINK_BLOCKED',
  'E_SINK_STATE',
  'E_SINK_STORE_CORRUPT',
  'E_SEARCH_ENGINE_NONE',
  'E_SEARCH_ENGINE_INVALID',
  'E_SEARCH_TEMPLATE_INVALID',
  'E_SOURCE_WINDOW_UNAVAILABLE',
  'E_CONTRACT_INVALID',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

/**
 * 主进程返回给渲染层与日志的统一错误模型。
 */
export interface AppError {
  code: ErrorCode
  message: string
  retryable: boolean
  details?: Record<string, unknown>
}

/**
 * 各错误码的默认可重试标记，与 PROJECT-SPEC.md 15.1 表格一致。
 */
export const ERROR_RETRYABLE_MAP: Record<ErrorCode, boolean> = {
  E_PERMISSION_ACCESSIBILITY: false,
  E_PERMISSION_SCREEN: false,
  E_SELECTION_EMPTY: false,
  E_SELECTION_UNAVAILABLE: true,
  E_CLIPBOARD_RESTORE: false,
  E_CAPTURE_FAILED: true,
  E_CAPTURE_NOT_READY: true,
  E_RENDERER_TIMEOUT: true,
  E_PROVIDER_AUTH: false,
  E_PROVIDER_RATE_LIMIT: true,
  E_PROVIDER_TIMEOUT: true,
  E_PROVIDER_BAD_REQUEST: false,
  E_MODEL_PROFILE_INVALID: false,
  E_OCR_FAILED: true,
  E_FETCH_BLOCKED: false,
  E_FETCH_FAILED: true,
  E_SEARCH_EXTRACT_FAILED: true,
  E_CONTEXT_TOO_LARGE: false,
  E_SCHEMA_INVALID: true,
  E_EVIDENCE_MISMATCH: true,
  E_REQUEST_NOT_FOUND: false,
  E_REQUEST_STATE: false,
  E_CONTEXT_FROZEN: false,
  E_CONTEXT_LAYER_LOCKED: false,
  E_DRAFT_NOT_FOUND: false,
  E_DRAFT_STATE: false,
  E_DRAFT_STORE_FAILED: true,
  E_DRAFT_LIMIT: false,
  E_REVIEW_INVALID: false,
  E_STORE_CORRUPT: false,
  E_ENTRY_NOT_FOUND: false,
  E_SINK_WRITE_FAILED: true,
  E_SINK_BLOCKED: false,
  E_SINK_STATE: false,
  E_SINK_STORE_CORRUPT: false,
  E_SEARCH_ENGINE_NONE: false,
  E_SEARCH_ENGINE_INVALID: false,
  E_SEARCH_TEMPLATE_INVALID: false,
  E_SOURCE_WINDOW_UNAVAILABLE: false,
  E_CONTRACT_INVALID: false,
}

export function createAppError(
  code: ErrorCode,
  message: string,
  options?: { retryable?: boolean; details?: Record<string, unknown> },
): AppError {
  return {
    code,
    message,
    retryable: options?.retryable ?? ERROR_RETRYABLE_MAP[code],
    ...(options?.details !== undefined ? { details: options.details } : {}),
  }
}

/**
 * 主进程内部抛出的结构化异常，由 IPC 路由器捕获并映射为 AppError。
 */
export class GlossaeError extends Error {
  readonly appError: AppError

  constructor(
    code: ErrorCode,
    message: string,
    options?: { retryable?: boolean; details?: Record<string, unknown> },
  ) {
    super(message)
    this.name = 'GlossaeError'
    this.appError = createAppError(code, message, options)
  }
}

/**
 * 统一从未知异常提取可读错误消息。
 */
export function getErrorMessage(err: unknown, fallback = '未知错误'): string {
  if (err instanceof Error) return err.message || fallback
  if (typeof err === 'string') return err || fallback
  return String(err) || fallback
}

/**
 * 将任意异常收敛为统一 AppError；若已是 GlossaeError 则原样保留其结构化错误。
 */
export function toAppError(
  err: unknown,
  fallbackCode: ErrorCode,
  fallbackMessage?: string,
): AppError {
  if (err instanceof GlossaeError) {
    return err.appError
  }
  const msg = err instanceof Error && err.message ? err.message : (fallbackMessage ?? '操作失败')
  return createAppError(fallbackCode, msg)
}
