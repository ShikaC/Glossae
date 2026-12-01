import {
  CAPTURE_TOOLBAR_ONLY_INVOKES,
  isInvokeAllowedForSurface,
  type InvokeChannel,
  type WindowSurface,
} from '@contracts/channels'
import { createAppError, GlossaeError, type AppError } from '@contracts/errors'
import { IPC_INVOKE_REQUEST_SCHEMAS, type IpcInvokeMap } from '@contracts/ipc'

/**
 * 主进程 IPC 统一路由器：
 * 1. 按 sender 窗口表面执行白名单校验
 * 2. 对 capture 覆盖层进一步区分工具栏承载层（owner）权限
 * 3. 使用单一 Zod schema 校验请求载荷
 * 4. 捕获业务与系统错误，统一序列化为 AppError
 * 可在无 Electron 的单元测试与契约测试中直接验证。
 */

export interface IpcSenderContext {
  senderId: number
  surface: WindowSurface
  /** 仅当 surface === 'capture' 时有效：是否当前允许发送截图命令的承载层/owner */
  isActiveCaptureOwner?: boolean
}

export type IpcInvokeHandler<C extends InvokeChannel> = (
  payload: IpcInvokeMap[C]['req'],
  ctx: IpcSenderContext,
) => Promise<IpcInvokeMap[C]['res']> | IpcInvokeMap[C]['res']

/**
 * 用于跨越 Electron IPC 边界无损传递 AppError 的序列化信封。
 */
export interface IpcErrorEnvelope {
  __glossaeIpcError: true
  error: AppError
}

export type IpcWireResult<T> = { ok: true; data: T } | { ok: false; error: AppError }

type ErasedIpcHandler = (payload: unknown, ctx: IpcSenderContext) => Promise<unknown> | unknown

export class IpcRouter {
  private readonly handlers = new Map<InvokeChannel, ErasedIpcHandler>()

  register<C extends InvokeChannel>(channel: C, handler: IpcInvokeHandler<C>): void {
    if (this.handlers.has(channel)) {
      throw new Error(`IPC 通道重复注册: ${channel}`)
    }
    this.handlers.set(channel, (payload, ctx) => handler(payload as IpcInvokeMap[C]['req'], ctx))
  }

  has(channel: InvokeChannel): boolean {
    return this.handlers.has(channel)
  }

  listRegisteredChannels(): InvokeChannel[] {
    return Array.from(this.handlers.keys())
  }

  /**
   * 校验 sender 权限与载荷后执行处理器，始终返回标准化 IpcWireResult，
   * 避免 Electron 原生 invoke 丢失自定义错误字段。
   */
  async dispatch<C extends InvokeChannel>(
    channel: C,
    rawPayload: unknown,
    sender: IpcSenderContext | null,
  ): Promise<IpcWireResult<IpcInvokeMap[C]['res']>> {
    if (!sender) {
      return {
        ok: false,
        error: createAppError('E_CONTRACT_INVALID', `未注册的窗口发送方拒绝调用 ${channel}`),
      }
    }

    if (!isInvokeAllowedForSurface(sender.surface, channel)) {
      return {
        ok: false,
        error: createAppError(
          'E_CONTRACT_INVALID',
          `窗口表面 ${sender.surface} 无权调用通道 ${channel}`,
        ),
      }
    }

    if (
      sender.surface === 'capture' &&
      CAPTURE_TOOLBAR_ONLY_INVOKES.includes(channel) &&
      sender.isActiveCaptureOwner === false
    ) {
      return {
        ok: false,
        error: createAppError('E_CONTRACT_INVALID', `非承载工具栏的截图覆盖层无权调用 ${channel}`),
      }
    }

    const schema = IPC_INVOKE_REQUEST_SCHEMAS[channel]
    const parsed = schema.safeParse(rawPayload)
    if (!parsed.success) {
      return {
        ok: false,
        error: createAppError(
          'E_CONTRACT_INVALID',
          parsed.error.issues[0]?.message ?? `通道 ${channel} 载荷校验失败`,
          { details: { channel } },
        ),
      }
    }

    const handler = this.handlers.get(channel)
    if (!handler) {
      return {
        ok: false,
        error: createAppError('E_CONTRACT_INVALID', `通道 ${channel} 尚未注册处理器`),
      }
    }

    try {
      const data = await handler(parsed.data as IpcInvokeMap[C]['req'], sender)
      return { ok: true, data: data as IpcInvokeMap[C]['res'] }
    } catch (err) {
      if (err instanceof GlossaeError) {
        return { ok: false, error: err.appError }
      }
      const message = err instanceof Error ? err.message : '主进程内部处理失败'
      return {
        ok: false,
        error: createAppError('E_CONTRACT_INVALID', message),
      }
    }
  }
}
