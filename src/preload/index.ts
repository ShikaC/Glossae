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
const bufferedBeforeSubscribe = new Map<
  SendChannel,
  { payload: unknown; gen: number; delivered: boolean; bufferedAt: number }
>()
const pendingReplayCleanupGen = new Map<SendChannel, number>()
const PRELOAD_BUFFER_TTL_MS = 15_000
let nextBufferGen = 1

for (const channel of SEND_CHANNELS) {
  ipcRenderer.on(channel, (_event: IpcRendererEvent, payload: unknown) => {
    // 关联控制事件抵达时立即作废已过期的冷加载预缓冲状态，防止组件挂载后误重放已隐藏的旧选区
    if (channel === 'toolbar:hide') {
      bufferedBeforeSubscribe.delete('selection:changed')
      bufferedBeforeSubscribe.delete('context:changed')
    }
    const listeners = activeListeners.get(channel)
    if (listeners && listeners.size > 0) {
      // 实时事件抵达并直接投递前立即作废旧预缓冲快照，防止待执行微任务用旧状态逆序覆盖新状态
      bufferedBeforeSubscribe.delete(channel)
      for (const fn of Array.from(listeners)) {
        try {
          fn(payload)
        } catch {
          // 隔离单监听器异常，防止阻断同通道其余订阅者接收事件
        }
      }
      return
    }
    if (REPLAYABLE_STATE_CHANNELS.has(channel)) {
      bufferedBeforeSubscribe.set(channel, {
        payload,
        gen: nextBufferGen++,
        delivered: false,
        bufferedAt: Date.now(),
      })
    }
  })
}

const glossaeApi: GlossaeBridgeApi = {
  async invoke<C extends InvokeChannel>(
    channel: C,
    ...args: undefined extends IpcInvokeMap[C]['req']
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

    // 若主进程在组件挂载前已推送过状态事件，延后至微任务确认监听器仍存活后再投递，
    // 并在同批次全部订阅者消费完后的下一微任务按 gen 精确清理缓冲：
    // 1) 防止 React 18/19 StrictMode 双挂载首次 cleanup（未触发交付，delivered=false）提前丢弃预缓冲状态；
    // 2) 允许同一渲染 commit 内多个订阅者共享同一份初始状态；
    // 3) 即使订阅者在回调内同步退订（一次性监听），只要已发生至少一次真实交付（delivered=true），仍会清理缓冲；
    // 4) 按 gen 追踪清理微任务，杜绝跨代阻塞导致新快照滞留。
    const buffered = bufferedBeforeSubscribe.get(channel)
    if (buffered) {
      if (Date.now() - buffered.bufferedAt > PRELOAD_BUFFER_TTL_MS) {
        bufferedBeforeSubscribe.delete(channel)
      } else {
        const { payload: pending, gen } = buffered
        const scheduleCleanupForGen = () => {
          if (pendingReplayCleanupGen.get(channel) === gen) return
          pendingReplayCleanupGen.set(channel, gen)
          queueMicrotask(() => {
            queueMicrotask(() => {
              if (pendingReplayCleanupGen.get(channel) === gen) {
                pendingReplayCleanupGen.delete(channel)
              }
              const current = bufferedBeforeSubscribe.get(channel)
              if (current?.gen === gen && current.delivered) {
                bufferedBeforeSubscribe.delete(channel)
              }
            })
          })
        }
        queueMicrotask(() => {
          const current = bufferedBeforeSubscribe.get(channel)
          if (set?.has(typedListener) && current?.gen === gen) {
            current.delivered = true
            // 若同代先前的清理微任务已执行完毕（例如异步微任务延迟订阅），交付后立即补排清理，杜绝已消费快照滞留
            scheduleCleanupForGen()
            try {
              listener(pending as IpcSendMap[C])
            } catch {
              // 隔离单监听器重放异常
            }
          }
        })
        scheduleCleanupForGen()
      }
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
