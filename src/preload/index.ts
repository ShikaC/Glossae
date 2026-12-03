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
 *
 * 架构保护：内置状态事件前置缓冲（bufferedBeforeSubscribe），
 * 根治主进程 did-finish-load 推送早于 React useEffect 订阅导致的首次事件丢失问题。
 */

declare const __GLOSSAE_APP_VERSION__: string | undefined

interface WireResult<T> {
  ok: boolean
  data?: T
  error?: AppError
}

const allowedInvokeSet = new Set<string>(INVOKE_CHANNELS)
const allowedSendSet = new Set<string>(SEND_CHANNELS)

/** 需要在窗口首次挂载前保留最新快照的状态类通道 */
const REPLAYABLE_STATE_CHANNELS = new Set<SendChannel>([
  'selection:changed',
  'context:changed',
  'result:open',
  'settings:navigate',
  'workspace:navigate',
  'draft:init',
  'knowledge:init',
  'search:state',
  'capture:start',
  'capture:activate',
  'app:runtimeConfigChanged',
])

const activeListeners = new Map<SendChannel, Set<(payload: unknown) => void>>()
const bufferedBeforeSubscribe = new Map<SendChannel, unknown>()

for (const channel of SEND_CHANNELS) {
  ipcRenderer.on(channel, (_event: IpcRendererEvent, payload: unknown) => {
    const listeners = activeListeners.get(channel)
    if (listeners && listeners.size > 0) {
      for (const fn of listeners) {
        fn(payload)
      }
      return
    }
    if (REPLAYABLE_STATE_CHANNELS.has(channel)) {
      bufferedBeforeSubscribe.set(channel, payload)
    }
  })
}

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
    let set = activeListeners.get(channel)
    if (!set) {
      set = new Set()
      activeListeners.set(channel, set)
    }
    const typedListener = listener as (payload: unknown) => void
    set.add(typedListener)

    // 若主进程在组件挂载前已推送过状态事件，延后至微任务确认监听器仍存活后再投递并清理，
    // 防止 React 18/19 StrictMode 双挂载首次 cleanup 丢弃预缓冲状态事件。
    if (bufferedBeforeSubscribe.has(channel)) {
      const pending = bufferedBeforeSubscribe.get(channel) as IpcSendMap[C]
      queueMicrotask(() => {
        if (set?.has(typedListener)) {
          if (bufferedBeforeSubscribe.get(channel) === pending) {
            bufferedBeforeSubscribe.delete(channel)
          }
          listener(pending)
        }
      })
    }

    return () => {
      set?.delete(typedListener)
    }
  },

  getMeta() {
    return {
      platform: process.platform,
      appVersion:
        typeof __GLOSSAE_APP_VERSION__ === 'string' && __GLOSSAE_APP_VERSION__.length > 0
          ? __GLOSSAE_APP_VERSION__
          : '0.1.0',
    }
  },
}

contextBridge.exposeInMainWorld('glossae', glossaeApi)
