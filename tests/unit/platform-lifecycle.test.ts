import { afterEach, describe, expect, it, vi } from 'vitest'

const { createdWindows, FakeClipboardItem, FakeBrowserWindow } = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  class SimpleEmitter {
    private readonly handlers = new Map<string, Set<Listener>>()
    on(event: string, fn: Listener) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set())
      this.handlers.get(event)!.add(fn)
      return this
    }
    once(event: string, fn: Listener) {
      const wrapped: Listener = (...args) => {
        this.handlers.get(event)?.delete(wrapped)
        fn(...args)
      }
      return this.on(event, wrapped)
    }
    emit(event: string, ...args: unknown[]) {
      for (const fn of Array.from(this.handlers.get(event) ?? [])) {
        fn(...args)
      }
      return true
    }
  }

  const windows: Array<{
    webContents: SimpleEmitter & { id: number; send: ReturnType<typeof vi.fn> }
    destroy: ReturnType<typeof vi.fn>
    isDestroyed: () => boolean
  }> = []

  class HoistedClipboardItem {
    readonly types: readonly string[]
    private readonly data: Record<string, Blob>
    readonly fromRead: boolean

    constructor(data: Record<string, Blob>, fromRead = false) {
      this.data = data
      this.types = Object.keys(data)
      this.fromRead = fromRead
    }

    async getType(type: string): Promise<Blob> {
      const blob = this.data[type]
      if (!blob) throw new Error(`Missing type ${type}`)
      return blob
    }
  }

  class HoistedWebContents extends SimpleEmitter {
    id: number
    constructor(id: number) {
      super()
      this.id = id
    }
    send = vi.fn()
    setWindowOpenHandler = vi.fn()
  }

  class HoistedBrowserWindow extends SimpleEmitter {
    private static nextId = 100
    webContents: HoistedWebContents
    destroyed = false
    visible = false
    minimized = false
    bounds = { x: 0, y: 0, width: 600, height: 740 }

    constructor() {
      super()
      this.webContents = new HoistedWebContents(HoistedBrowserWindow.nextId++)
      windows.push(this)
    }

    isDestroyed = () => this.destroyed
    isVisible = () => this.visible
    isMinimized = () => this.minimized
    isFocused = () => false
    restore = vi.fn(() => {
      this.minimized = false
    })
    show = vi.fn(() => {
      this.visible = true
    })
    showInactive = vi.fn(() => {
      this.visible = true
    })
    hide = vi.fn(() => {
      this.visible = false
    })
    focus = vi.fn()
    setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }) => {
      this.bounds = b
    })
    getBounds = vi.fn(() => this.bounds)
    getSize = vi.fn(() => [this.bounds.width, this.bounds.height])
    setSize = vi.fn((w: number, h: number) => {
      this.bounds = { ...this.bounds, width: w, height: h }
    })
    setAlwaysOnTop = vi.fn()
    setVisibleOnAllWorkspaces = vi.fn()
    setFullScreenable = vi.fn()
    setIgnoreMouseEvents = vi.fn()
    loadURL = vi.fn(async () => undefined)
    loadFile = vi.fn(async () => undefined)
    destroy = vi.fn(() => {
      if (this.destroyed) return
      this.destroyed = true
      this.visible = false
      this.emit('closed')
    })
  }

  return {
    createdWindows: windows,
    FakeClipboardItem: HoistedClipboardItem,
    FakeBrowserWindow: HoistedBrowserWindow,
  }
})

type FakeClipboardItem = InstanceType<typeof FakeClipboardItem>
type FakeBrowserWindow = InstanceType<typeof FakeBrowserWindow>

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    dock: { show: vi.fn(async () => undefined), hide: vi.fn(), isVisible: vi.fn(() => true) },
  },
  clipboard: {
    read: vi.fn(async () => []),
    readText: vi.fn(async () => ''),
    write: vi.fn(async () => undefined),
    writeText: vi.fn(async () => undefined),
  },
  ClipboardItem: FakeClipboardItem,
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() },
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
  shell: { openExternal: vi.fn(async () => undefined) },
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
    }),
    getAllDisplays: () => [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 0, width: 1440, height: 900 },
        scaleFactor: 1,
      },
    ],
    getCursorScreenPoint: () => ({ x: 200, y: 200 }),
    getDisplayNearestPoint: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
    }),
    getDisplayMatching: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
      scaleFactor: 1,
    }),
  },
  BrowserWindow: FakeBrowserWindow,
}))

import type { ClipboardItem as ElectronClipboardItem } from 'electron'
import {
  captureClipboardSnapshot,
  restoreClipboardSnapshot,
  type ClipboardPortLike,
} from '@main/platform/window'
import {
  getForegroundWindowMatchingNative,
  normalizeWin32Hwnd,
  parseWin32HwndString,
  parseNativeHwndBuffer,
} from '@main/platform/win32-native'
import { WindowManager } from '@main/windows/manager'

afterEach(() => {
  createdWindows.length = 0
  vi.clearAllMocks()
})

describe('平台剪贴板物化还原与窗口崩溃恢复闭环', () => {
  it('Electron 45 拒绝回传只读 ClipboardItem 时，物化快照并构造新实例无损还原图片与富文本，超预算安全回退纯文本', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
    const readOnlyItem = new FakeClipboardItem(
      {
        'image/png': new Blob([pngBytes], { type: 'image/png' }),
        'text/html': new Blob(['<b>Glossae</b>'], { type: 'text/html' }),
      },
      true,
    )

    let writtenItems: FakeClipboardItem[] = []
    let writtenText: string | null = null
    const mockClipboard: ClipboardPortLike = {
      read: async () => [readOnlyItem as unknown as ElectronClipboardItem],
      readText: async () => '',
      write: async (items) => {
        for (const item of items as unknown as FakeClipboardItem[]) {
          if (item.fromRead) {
            throw new Error(
              'clipboard.write cannot accept a ClipboardItem returned from clipboard.read()',
            )
          }
        }
        writtenItems = items as unknown as FakeClipboardItem[]
      },
      writeText: async (text) => {
        writtenText = text
      },
    }

    // 正常路径：物化原只读 item 的全部 MIME 载荷并以全新 ClipboardItem 实例写回
    const snapshot = await captureClipboardSnapshot(mockClipboard)
    const ok = await restoreClipboardSnapshot(snapshot, mockClipboard)
    expect(ok).toBe(true)
    expect(writtenItems).toHaveLength(1)
    expect(writtenItems[0]!.fromRead).toBe(false)
    expect(writtenItems[0]!.types).toEqual(['image/png', 'text/html'])
    const restoredPng = new Uint8Array(
      await (await writtenItems[0]!.getType('image/png')).arrayBuffer(),
    )
    expect(Array.from(restoredPng)).toEqual(Array.from(pngBytes))
    expect(writtenText).toBeNull()

    // 边界路径：载荷超过预算时放弃富格式物化，回退至纯文本恢复
    writtenItems = []
    const textClip: ClipboardPortLike = {
      ...mockClipboard,
      readText: async () => 'fallback plain text',
    }
    const overBudgetSnapshot = await captureClipboardSnapshot(textClip, 4)
    expect(overBudgetSnapshot.items).toHaveLength(0)
    expect(overBudgetSnapshot.preservable).toBe(false)
    expect(await restoreClipboardSnapshot(overBudgetSnapshot, textClip)).toBe(true)
    expect(writtenItems).toHaveLength(0)
    expect(writtenText).toBe('fallback plain text')

    // 文件剪贴板格式（如 Explorer CF_HDROP / text/uri-list）应标记 preservable=false，避免兜底覆盖销毁文件引用
    const fileClip: ClipboardPortLike = {
      ...mockClipboard,
      availableFormats: () => ['text/uri-list', 'FileNameW'],
      read: async () => [],
      readText: async () => '',
    }
    const fileSnap = await captureClipboardSnapshot(fileClip)
    expect(fileSnap.preservable).toBe(false)

    // 含自定义不可写 MIME 时，restoreClipboardSnapshot 应先剥离未知 MIME 保留标准 PNG/HTML 重试，而非直接退化丢图
    const mixedItem = new FakeClipboardItem(
      {
        'image/png': new Blob([pngBytes], { type: 'image/png' }),
        'application/x-custom-exotic': new Blob(['x'], { type: 'application/x-custom-exotic' }),
      },
      true,
    )
    let fallbackWritten: FakeClipboardItem[] = []
    const strictClip: ClipboardPortLike = {
      read: async () => [mixedItem as unknown as ElectronClipboardItem],
      readText: async () => '',
      write: async (items) => {
        const cast = items as unknown as FakeClipboardItem[]
        if (cast.some((it) => it.types.includes('application/x-custom-exotic'))) {
          throw new Error('unsupported custom mime')
        }
        fallbackWritten = cast
      },
      writeText: async () => undefined,
    }
    const mixedSnap = await captureClipboardSnapshot(strictClip)
    expect(mixedSnap.preservable).toBe(true)
    expect(await restoreClipboardSnapshot(mixedSnap, strictClip)).toBe(true)
    expect(fallbackWritten).toHaveLength(1)
    expect(fallbackWritten[0]!.types).toEqual(['image/png'])
  })

  it('WindowManager 在 render-process-gone 时立即销毁全屏截图覆盖层与僵尸单实例窗口并在下次打开重建', () => {
    const wm = new WindowManager({
      preloadPath: '/tmp/preload.js',
      rendererHtmlPath: '/tmp/index.html',
      isDev: false,
    })

    const destroyedCaptureSenders: number[] = []
    let resultClosedCount = 0
    wm.setReloadCallbacks({
      onCaptureOverlayDestroyed: (senderId) => destroyedCaptureSenders.push(senderId),
      onResultWindowClosedByUser: () => {
        resultClosedCount += 1
      },
    })

    // 1. 截图覆盖层崩溃：必须立即销毁覆盖层并触发 onCaptureOverlayDestroyed，杜绝全屏 screen-saver 窗口滞留
    const captureOwnerId = wm.openCaptureOverlays(
      {
        sessionId: 'cap-crash-1',
        mode: 'region',
        sourceApp: 'Safari',
        sourceAppId: null,
        sourceTitle: 'Docs',
        imageRevision: 0,
        ocrRevision: 0,
        createdAt: '2026-12-07T00:00:00.000Z',
        displays: [
          {
            displayId: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            workArea: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
            isPrimary: true,
          },
        ],
      },
      1,
    )
    expect(captureOwnerId).not.toBeNull()
    const overlayWin = createdWindows[createdWindows.length - 1]!
    overlayWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(overlayWin.destroy).toHaveBeenCalledTimes(1)
    expect(destroyedCaptureSenders).toEqual([captureOwnerId!])

    // 2. 单实例结果面板崩溃：释放会话、销毁僵尸窗口并从缓存摘除；再次打开重建全新窗口实例
    const sampleView = {
      mode: 'selection' as const,
      origin: 'selection' as const,
      selectionPreview: 'Term',
      hasDocumentText: false,
      hasImage: false,
      hasOcrText: false,
      preparation: 'ready' as const,
      layers: { l1: false, l2: false, l3: false, l4: false },
    }
    const firstResultWin = wm.openResultPanel({
      requestId: 'req-1',
      baseRequestId: 'req-1',
      requestKind: 'first',
      actionId: 'explain',
      selectionId: null,
      view: sampleView,
    }) as unknown as FakeBrowserWindow
    expect(wm.getWindow('result')).toBe(firstResultWin)

    firstResultWin.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 137 })
    expect(resultClosedCount).toBe(1)
    expect(firstResultWin.destroy).toHaveBeenCalledTimes(1)
    expect(wm.getWindow('result')).toBeNull()

    const rebuiltResultWin = wm.openResultPanel({
      requestId: 'req-2',
      baseRequestId: 'req-2',
      requestKind: 'first',
      actionId: 'explain',
      selectionId: null,
      view: sampleView,
    }) as unknown as FakeBrowserWindow
    expect(rebuiltResultWin).not.toBe(firstResultWin)
    expect(rebuiltResultWin.isDestroyed()).toBe(false)
  })

  it('Win32 窗口句柄以完整指针宽度传递，不再被 32 位 LONG 截断', () => {
    // active-win 的 (LONG)hwnd 会把高位句柄变成负数或错误值；原生路径必须返回完整十进制值
    expect(normalizeWin32Hwnd(0)).toBeNull()
    expect(normalizeWin32Hwnd(-1)).toBeNull()
    expect(normalizeWin32Hwnd(0x0000_0001_2345_6789n)).toBe('4886718345')
    expect(normalizeWin32Hwnd(0xffff_ffff_ffff_ffffn)).toBe('18446744073709551615')
    expect(normalizeWin32Hwnd(0x1_0000_0000_0000_0000n)).toBeNull()

    // 解析路径保持无损，覆盖超过 Number.MAX_SAFE_INTEGER 的指针
    expect(parseWin32HwndString('4886718345')).toBe(0x0000_0001_2345_6789n)
    expect(parseWin32HwndString('18446744073709551615')).toBe(0xffff_ffff_ffff_ffffn)
    expect(parseWin32HwndString('0')).toBeNull()
    expect(parseWin32HwndString('-1')).toBeNull()
    expect(parseWin32HwndString('0x1234')).toBeNull()
    expect(parseWin32HwndString('')).toBeNull()
    expect(parseWin32HwndString('18446744073709551616')).toBeNull()

    // Electron getNativeWindowHandle() 的 8 字节缓冲区同样保留完整句柄
    const buf = Buffer.alloc(8)
    buf.writeBigUInt64LE(0x0000_7fff_1234_5678n)
    expect(parseNativeHwndBuffer(buf)).toBe(0x0000_7fff_1234_5678n)

    // 非 Windows 环境没有原生绑定，校验函数必须安全返回 null 而非抛错
    if (process.platform !== 'win32') {
      expect(getForegroundWindowMatchingNative(0x12345678)).toBeNull()
    }
  })
})
