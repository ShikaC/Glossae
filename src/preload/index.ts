import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import {
  INVOKE_CHANNELS,
  SEND_CHANNELS,
  type InvokeChannel,
  type SendChannel,
} from '@contracts/channels'
import type { AppError } from '@contracts/errors'
import type { GlossaeBridgeApi, IpcInvokeMap, IpcSendMap } from '@contracts/ipc'

/**
 * 窄桥接预加载脚本（运行在 sandbox: true 隔离上下文）。
 * 严禁暴露 ipcRenderer；仅允许调用声明在 INVOKE_CHANNELS / SEND_CHANNELS 中的通道。
 */

interface WireResult<T> {
  ok: boolean
  data?: T
  error?: AppError
}

const allowedInvokeSet = new Set<string>(INVOKE_CHANNELS)
const allowedSendSet = new Set<string>(SEND_CHANNELS)

const glossaeApi: GlossaeBridgeApi = {
  async invoke<C extends InvokeChannel>(
    channel: C,
    ...args: IpcInvokeMap[C]['req'] extends undefined
      ? [payload?: IpcInvokeMap[C]['req']]
      : [payload: IpcInvokeMap[C]['req']]
  ): Promise<IpcInvokeMap[C]['res']> {
    if (!allowedInvokeSet.has(channel)) {
      const error: AppError = {
        code: 'E_CONTRACT_INVALID',
        message: `未声明的 IPC 通道: ${channel}`,
        retryable: false,
      }
      return Promise.reject(error)
    }

    const payload = args[0]
    const wire = (await ipcRenderer.invoke(channel, payload)) as WireResult<IpcInvokeMap[C]['res']>
    if (!wire || typeof wire !== 'object' || !wire.ok) {
      const appError: AppError = wire?.error ?? {
        code: 'E_CONTRACT_INVALID',
        message: `IPC 调用失败: ${channel}`,
        retryable: false,
      }
      return Promise.reject(appError)
    }

    return wire.data as IpcInvokeMap[C]['res']
  },

  on<C extends SendChannel>(channel: C, listener: (payload: IpcSendMap[C]) => void): () => void {
    if (!allowedSendSet.has(channel)) {
      return () => undefined
    }
    const wrapped = (_event: IpcRendererEvent, payload: IpcSendMap[C]) => {
      listener(payload)
    }
    ipcRenderer.on(channel, wrapped)
    return () => {
      ipcRenderer.removeListener(channel, wrapped)
    }
  },

  getMeta() {
    return {
      platform: process.platform,
      appVersion: '0.1.0',
    }
  },
}

contextBridge.exposeInMainWorld('glossae', glossaeApi)
