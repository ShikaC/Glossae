/**
 * 全部 77 个 IPC 通道常量（56 个 invoke + 21 个 send）与 7 个窗口表面的收发白名单矩阵。
 * 本文件严禁引入 zod 或第三方包，确保 sandbox: true 的 preload 脚本可安全内联引用。
 * 严格对应 PROJECT-SPEC.md 8.5。
 */

export const WINDOW_SURFACES = [
  'toolbar',
  'result',
  'search',
  'settings',
  'knowledge',
  'review',
  'capture',
] as const

export type WindowSurface = (typeof WINDOW_SURFACES)[number]

/**
 * renderer -> main 全部 56 个 invoke 通道。
 */
export const INVOKE_CHANNELS = [
  'context:update',
  'toolbar:run',
  'toolbar:dismiss',
  'capture:complete',
  'capture:cancel',
  'capture:ocr',
  'capture:explain',
  'capture:copyImage',
  'capture:copyText',
  'search:open',
  'search:show',
  'search:update',
  'search:navigate',
  'search:openExternal',
  'search:extract',
  'search:explainPage',
  'search:close',
  'search:setPinned',
  'search:test',
  'search:testWebSearch',
  'search:clearData',
  'clipboard:writeText',
  'ai:cancel',
  'result:ready',
  'result:close',
  'result:retry',
  'result:followUp',
  'result:copy',
  'result:copyImage',
  'result:saveImage',
  'result:revealSource',
  'result:setPinned',
  'settings:open',
  'settings:get',
  'settings:update',
  'model:test',
  'model:list',
  'model:getUsage',
  'model:resetUsage',
  'draft:list',
  'draft:get',
  'draft:update',
  'draft:reject',
  'draft:createFromEntry',
  'draft:createRevision',
  'draft:purge',
  'draft:open',
  'knowledge:approve',
  'knowledge:open',
  'knowledge:search',
  'knowledge:list',
  'knowledge:getEntry',
  'knowledge:reject',
  'knowledge:retrySink',
  'knowledge:stopRetry',
  'knowledge:getSinkStatus',
  'knowledge:rebuild',
  'permission:status',
  'permission:request',
  'dialog:pickDirectory',
  'system:openPath',
  'shell:openExternal',
  'app:getRuntimeConfig',
  'conversations:list',
  'conversations:get',
  'conversations:create',
  'conversations:delete',
  'conversations:clear',
  'conversations:sendMessage',
  'conversations:cancelMessage',
  'workspace:open',
] as const

export type InvokeChannel = (typeof INVOKE_CHANNELS)[number]

/**
 * main -> renderer 全部 21 个 send 通道。
 */
export const SEND_CHANNELS = [
  'selection:changed',
  'context:changed',
  'toolbar:hide',
  'capture:start',
  'capture:activate',
  'capture:completed',
  'capture:ocrResult',
  'search:state',
  'search:extracted',
  'ai:started',
  'ai:delta',
  'ai:done',
  'ai:error',
  'result:open',
  'settings:navigate',
  'draft:create',
  'draft:init',
  'knowledge:init',
  'knowledge:sinkStatus',
  'knowledge:indexStatus',
  'app:runtimeConfigChanged',
  'conversations:changed',
  'workspace:navigate',
  'workspace:aiStarted',
  'workspace:aiDelta',
  'workspace:aiDone',
  'workspace:aiError',
] as const

export type SendChannel = (typeof SEND_CHANNELS)[number]

/**
 * 多显示器截图时，仅承载工具栏（或抓取 owner）覆盖层允许发送的截图命令。
 */
export const CAPTURE_TOOLBAR_ONLY_INVOKES: readonly InvokeChannel[] = [
  'capture:complete',
  'capture:ocr',
  'capture:explain',
  'capture:copyImage',
  'capture:copyText',
] as const

/**
 * 窗口发送方（invoke）白名单，严格对应 PROJECT-SPEC.md 8.5 矩阵。
 */
export const SURFACE_ALLOWED_INVOKES: Readonly<Record<WindowSurface, readonly InvokeChannel[]>> = {
  toolbar: [
    'app:getRuntimeConfig',
    'context:update',
    'toolbar:run',
    'toolbar:dismiss',
    'search:open',
    'search:show',
    'settings:open',
    'clipboard:writeText',
  ],
  result: [
    'app:getRuntimeConfig',
    'result:ready',
    'result:close',
    'result:retry',
    'result:followUp',
    'result:copy',
    'result:copyImage',
    'result:saveImage',
    'result:revealSource',
    'result:setPinned',
    'draft:createRevision',
    'draft:open',
    'knowledge:open',
    'knowledge:retrySink',
    'knowledge:stopRetry',
    'knowledge:getSinkStatus',
    'ai:cancel',
    'settings:open',
    'workspace:open',
    'shell:openExternal',
    'clipboard:writeText',
  ],
  search: [
    'app:getRuntimeConfig',
    'search:open',
    'search:update',
    'search:navigate',
    'search:openExternal',
    'search:extract',
    'search:explainPage',
    'search:close',
    'search:setPinned',
    'knowledge:open',
    'settings:open',
    'workspace:open',
    'clipboard:writeText',
  ],
  settings: [
    'settings:get',
    'settings:update',
    'model:test',
    'model:list',
    'model:getUsage',
    'model:resetUsage',
    'permission:status',
    'permission:request',
    'dialog:pickDirectory',
    'search:test',
    'search:testWebSearch',
    'search:clearData',
    'knowledge:rebuild',
    'system:openPath',
    'shell:openExternal',
    'clipboard:writeText',
    'conversations:list',
    'conversations:get',
    'conversations:create',
    'conversations:delete',
    'conversations:clear',
    'conversations:sendMessage',
    'conversations:cancelMessage',
    'workspace:open',
  ],
  knowledge: [
    'app:getRuntimeConfig',
    'knowledge:search',
    'knowledge:list',
    'knowledge:getEntry',
    'knowledge:approve',
    'knowledge:reject',
    'knowledge:retrySink',
    'knowledge:stopRetry',
    'knowledge:getSinkStatus',
    'knowledge:rebuild',
    'draft:list',
    'draft:get',
    'draft:createFromEntry',
    'draft:purge',
    'draft:open',
    'settings:open',
  ],
  review: [
    'app:getRuntimeConfig',
    'draft:get',
    'draft:update',
    'draft:reject',
    'knowledge:getEntry',
    'knowledge:approve',
    'knowledge:reject',
    'knowledge:retrySink',
    'knowledge:stopRetry',
    'knowledge:getSinkStatus',
    'settings:open',
  ],
  capture: [
    'app:getRuntimeConfig',
    'capture:cancel',
    'capture:complete',
    'capture:ocr',
    'capture:explain',
    'capture:copyImage',
    'capture:copyText',
  ],
}

/**
 * 窗口接收方（send）白名单，严格对应 PROJECT-SPEC.md 8.5 矩阵。
 */
export const SURFACE_ALLOWED_SENDS: Readonly<Record<WindowSurface, readonly SendChannel[]>> = {
  toolbar: ['app:runtimeConfigChanged', 'selection:changed', 'context:changed', 'toolbar:hide'],
  result: [
    'app:runtimeConfigChanged',
    'result:open',
    'ai:started',
    'ai:delta',
    'ai:done',
    'ai:error',
    'draft:create',
    'knowledge:sinkStatus',
  ],
  search: ['app:runtimeConfigChanged', 'search:state', 'search:extracted'],
  settings: [
    'settings:navigate',
    'conversations:changed',
    'workspace:navigate',
    'workspace:aiStarted',
    'workspace:aiDelta',
    'workspace:aiDone',
    'workspace:aiError',
  ],
  knowledge: [
    'app:runtimeConfigChanged',
    'knowledge:init',
    'knowledge:sinkStatus',
    'knowledge:indexStatus',
  ],
  review: ['app:runtimeConfigChanged', 'draft:init', 'knowledge:sinkStatus'],
  capture: [
    'app:runtimeConfigChanged',
    'capture:start',
    'capture:activate',
    'capture:completed',
    'capture:ocrResult',
  ],
}

export function isInvokeAllowedForSurface(surface: WindowSurface, channel: InvokeChannel): boolean {
  return SURFACE_ALLOWED_INVOKES[surface].includes(channel)
}

export function isSendAllowedForSurface(surface: WindowSurface, channel: SendChannel): boolean {
  return SURFACE_ALLOWED_SENDS[surface].includes(channel)
}
