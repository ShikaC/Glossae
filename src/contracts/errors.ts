import { z } from 'zod'
import {
  createAppError,
  ERROR_CODES,
  ERROR_RETRYABLE_MAP,
  GlossaeError,
  type AppError,
  type ErrorCode,
} from '../core/errors'

export { createAppError, ERROR_CODES, ERROR_RETRYABLE_MAP, GlossaeError }
export type { AppError, ErrorCode }

export const errorCodeSchema = z.enum(ERROR_CODES)

export const appErrorSchema: z.ZodType<AppError> = z.object({
  code: errorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
})

export function isAppError(value: unknown): value is AppError {
  return appErrorSchema.safeParse(value).success
}
