import fs from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  nativeImage: {},
}))
import {
  buildFullscreenDisplayRect,
  buildSingleDisplayRectFromDip,
  computeCompositeCanvasLayout,
  splitSelectionAcrossDisplays,
  type DisplayGeometry,
} from '@core/capture/index'
import {
  resolveGutenOcrModelPaths,
  resolveGutenOcrModuleUrl,
  resolveUnpackedAsarPath,
} from '@main/platform/ocr'
import {
  buildWin32KeyboardInputsBuffer,
  hexToWin32ColorRef,
  parseNativeHwndBuffer,
  planWin32CtrlKeyEvents,
} from '@main/platform/win32-native'
import { isClipboardSentinelText, isInjectedKeyboardEvent } from '@main/platform/selection'

describe('M2 core/capture 多显示器物理坐标与画布拼接布局', () => {
  const displays: DisplayGeometry[] = [
    {
      displayId: 1,
      bounds: { x: 0, y: 0, width: 2880, height: 1800 },
      workArea: { x: 0, y: 50, width: 2880, height: 1750 },
      scaleFactor: 2,
      isPrimary: true,
    },
    {
      displayId: 2,
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
      isPrimary: false,
    },
  ]

  it('跨主副屏（含负坐标副屏）框选正确拆分为各显示器相对物理矩形', () => {
    const rects = splitSelectionAcrossDisplays(
      { x: -400, y: 200, width: 900, height: 400 },
      displays,
    )
    expect(rects).toHaveLength(2)

    const leftPart = rects.find((r) => r.displayId === 2)
    const rightPart = rects.find((r) => r.displayId === 1)
    expect(leftPart).toEqual({
      displayId: 2,
      scaleFactor: 1,
      rect: { x: 1520, y: 200, width: 400, height: 400 },
    })
    expect(rightPart).toEqual({
      displayId: 1,
      scaleFactor: 2,
      rect: { x: 0, y: 200, width: 500, height: 400 },
    })
  })

  it('buildFullscreenDisplayRect 输出整块显示器的物理像素裁剪矩形', () => {
    const full = buildFullscreenDisplayRect(displays[0]!)
    expect(full).toEqual({
      displayId: 1,
      scaleFactor: 2,
      rect: { x: 0, y: 0, width: 2880, height: 1800 },
    })
  })

  it('buildSingleDisplayRectFromDip 将 Retina DIP 选区精确换算并边界裁剪为物理像素', () => {
    const rect = buildSingleDisplayRectFromDip(
      { x: 100, y: 150, width: 320, height: 200 },
      displays[0]!,
    )
    expect(rect).toEqual({
      displayId: 1,
      scaleFactor: 2,
      rect: { x: 200, y: 300, width: 640, height: 400 },
    })

    // 超出显示器右/下边界时自动截断至物理边界内
    const clipped = buildSingleDisplayRectFromDip(
      { x: 1400, y: 850, width: 200, height: 200 },
      displays[0]!,
    )
    expect(clipped).toEqual({
      displayId: 1,
      scaleFactor: 2,
      rect: { x: 2800, y: 1700, width: 80, height: 100 },
    })

    expect(
      buildSingleDisplayRectFromDip({ x: 10, y: 10, width: 0, height: 20 }, displays[0]!),
    ).toBeNull()

    // 负左/上边界拖拽裁剪后宽高同步缩减，不向右/下多截
    const display1x: DisplayGeometry = {
      displayId: 3,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
      workArea: { x: 0, y: 0, width: 1000, height: 800 },
      dipBounds: { x: 0, y: 0, width: 1000, height: 800 },
      scaleFactor: 1,
      isPrimary: true,
    }
    expect(
      buildSingleDisplayRectFromDip({ x: -50, y: -30, width: 150, height: 130 }, display1x)?.rect,
    ).toEqual({ x: 0, y: 0, width: 100, height: 100 })

    // 重复 displayId 与超大 rect 去重并裁剪至显示器分辨率，避免 OOM 画布
    const clampedLayout = computeCompositeCanvasLayout(
      [
        { displayId: 3, scaleFactor: 1, rect: { x: 0, y: 0, width: 50000, height: 50000 } },
        { displayId: 3, scaleFactor: 1, rect: { x: 0, y: 0, width: 50000, height: 50000 } },
      ],
      [display1x],
    )
    expect(clampedLayout?.width).toBe(1000)
    expect(clampedLayout?.height).toBe(800)
    expect(clampedLayout?.placements).toHaveLength(1)
  })

  it('computeCompositeCanvasLayout 正确计算跨双屏（含负坐标）的拼接总画布与贴图偏移', () => {
    const rects = splitSelectionAcrossDisplays(
      { x: -400, y: 200, width: 900, height: 400 },
      displays,
    )
    const layout = computeCompositeCanvasLayout(rects, displays)
    expect(layout).not.toBeNull()
    expect(layout?.width).toBe(900)
    expect(layout?.height).toBe(400)
    expect(layout?.placements).toEqual(
      expect.arrayContaining([
        {
          displayId: 2,
          sourceRect: { x: 1520, y: 200, width: 400, height: 400 },
          destX: 0,
          destY: 0,
          width: 400,
          height: 400,
        },
        {
          displayId: 1,
          sourceRect: { x: 0, y: 200, width: 500, height: 400 },
          destX: 400,
          destY: 0,
          width: 500,
          height: 400,
        },
      ]),
    )
  })

  it('混合 DPI（1x 主屏 + 2x 副屏）带 dipBounds 时无缝拼接不产生黑带间隙', () => {
    const mixedDisplays: DisplayGeometry[] = [
      {
        displayId: 10,
        dipBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1,
        isPrimary: true,
      },
      {
        displayId: 20,
        dipBounds: { x: 1920, y: 0, width: 1440, height: 900 },
        bounds: { x: 3840, y: 0, width: 2880, height: 1800 },
        workArea: { x: 3840, y: 0, width: 2880, height: 1800 },
        scaleFactor: 2,
        isPrimary: false,
      },
    ]
    const layout = computeCompositeCanvasLayout(
      [
        { displayId: 10, scaleFactor: 1, rect: { x: 1720, y: 100, width: 200, height: 300 } },
        { displayId: 20, scaleFactor: 2, rect: { x: 0, y: 200, width: 400, height: 600 } },
      ],
      mixedDisplays,
    )
    expect(layout).toEqual({
      width: 800,
      height: 600,
      placements: [
        {
          displayId: 10,
          sourceRect: { x: 1720, y: 100, width: 200, height: 300 },
          destX: 0,
          destY: 0,
          width: 400,
          height: 600,
        },
        {
          displayId: 20,
          sourceRect: { x: 0, y: 200, width: 400, height: 600 },
          destX: 400,
          destY: 0,
          width: 400,
          height: 600,
        },
      ],
    })
  })

  it('resolveUnpackedAsarPath 正确映射 macOS 与 Windows 的 app.asar 路径至 app.asar.unpacked', () => {
    expect(
      resolveUnpackedAsarPath(
        '/Applications/Glossae.app/Contents/Resources/app.asar/node_modules/@gutenye/ocr-models/assets/ch_PP-OCRv4_det_infer.onnx',
      ),
    ).toBe(
      '/Applications/Glossae.app/Contents/Resources/app.asar.unpacked/node_modules/@gutenye/ocr-models/assets/ch_PP-OCRv4_det_infer.onnx',
    )
    expect(
      resolveUnpackedAsarPath(
        'C:\\Program Files\\Glossae\\resources\\app.asar\\node_modules\\@gutenye\\ocr-models\\assets\\ppocr_keys_v1.txt',
      ),
    ).toBe(
      'C:\\Program Files\\Glossae\\resources\\app.asar.unpacked\\node_modules\\@gutenye\\ocr-models\\assets\\ppocr_keys_v1.txt',
    )
  })

  it('resolveGutenOcrModelPaths 通过 @gutenye/ocr-models/node 解析真实存在的 ONNX 模型与字典文件', () => {
    const paths = resolveGutenOcrModelPaths()
    expect(paths).not.toBeNull()
    expect(fs.existsSync(paths!.detectionPath)).toBe(true)
    expect(fs.existsSync(paths!.recognitionPath)).toBe(true)
    expect(fs.existsSync(paths!.dictionaryPath)).toBe(true)
  })

  it('resolveGutenOcrModuleUrl 解析 @gutenye/ocr-node 为可被 ASAR 安全 import 的 file URL', () => {
    const url = resolveGutenOcrModuleUrl()
    expect(url).not.toBeNull()
    expect(url!.startsWith('file://')).toBe(true)
    expect(url!.endsWith('/build/index.js')).toBe(true)
  })

  it('win32-native 颜色转换与 HWND 缓冲解析正确', () => {
    expect(hexToWin32ColorRef('#11141a')).toBe(0x001a1411)
    expect(hexToWin32ColorRef('#f7f8fa')).toBe(0x00faf8f7)
    expect(hexToWin32ColorRef('invalid')).toBeNull()

    const buf8 = Buffer.alloc(8)
    buf8.writeBigUInt64LE(0x00000000000a1234n, 0)
    expect(parseNativeHwndBuffer(buf8)).toBe(0x00000000000a1234n)

    const buf4 = Buffer.alloc(4)
    buf4.writeUInt32LE(0x00054321, 0)
    expect(parseNativeHwndBuffer(buf4)).toBe(0x00054321)
  })

  it('win32-native SendInput 40B/28B 布局、物理修饰键释放规划与注入按键/哨兵过滤正确', () => {
    // 模拟默认热键 Ctrl+Shift+E 按下瞬间触发 Ctrl+C：必须先弹起 Shift，且保留用户已按住的 Ctrl
    const events = planWin32CtrlKeyEvents(0x43, {
      lShift: true,
      rShift: false,
      lAlt: false,
      rAlt: false,
      lWin: false,
      rWin: false,
      lCtrl: true,
      rCtrl: false,
    })
    expect(events.map((e) => [e.vk, Boolean(e.keyUp)])).toEqual([
      [0xa0, true], // VK_LSHIFT keyUp
      [0x43, false], // 'C' keyDown
      [0x43, true], // 'C' keyUp
    ])

    const { buffer: buf64, cbSize: cb64 } = buildWin32KeyboardInputsBuffer(events, 'x64')
    expect(cb64).toBe(40)
    expect(buf64.byteLength).toBe(events.length * 40)
    const dv64 = new DataView(buf64.buffer)
    expect(dv64.getUint32(0, true)).toBe(1) // INPUT_KEYBOARD
    expect(dv64.getUint16(8, true)).toBe(0xa0) // wVk at offset 8 on Win64
    expect(dv64.getUint32(12, true)).toBe(0x0002) // KEYEVENTF_KEYUP at offset 12

    const { buffer: buf32, cbSize: cb32 } = buildWin32KeyboardInputsBuffer(events, 'ia32')
    expect(cb32).toBe(28)
    expect(buf32.byteLength).toBe(events.length * 28)

    expect(isInjectedKeyboardEvent('win32', 0x10)).toBe(true)
    expect(isInjectedKeyboardEvent('win32', 0x00)).toBe(false)
    expect(isInjectedKeyboardEvent('darwin', 0x10)).toBe(false)
    expect(isClipboardSentinelText('__glossae_clip_sentinel_1234-abcd__')).toBe(true)
    expect(isClipboardSentinelText('normal selected text')).toBe(false)
  })
})
