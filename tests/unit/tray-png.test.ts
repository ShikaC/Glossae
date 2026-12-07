import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { buildTrayIconPngBuffer } from '../../src/main/platform/tray-png'

/**
 * 解析由 buildTrayIconPngBuffer 生成的标准无过滤 RGBA PNG 像素矩阵，
 * 用于精确断言 18° 左侧共斜边双划轮廓与透明度分布。
 */
function decodeRgbaPng(png: Buffer): { width: number; height: number; rgba: Uint8Array } {
  const signature = png.subarray(0, 8)
  expect(Array.from(signature)).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

  let offset = 8
  let width = 0
  let height = 0
  const idatChunks: Buffer[] = []

  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString('ascii')
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    }
    offset += 12 + length
  }

  const raw = inflateSync(Buffer.concat(idatChunks))
  const rowStride = width * 4
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const srcStart = y * (rowStride + 1) + 1
    rgba.set(raw.subarray(srcStart, srcStart + rowStride), y * rowStride)
  }

  return { width, height, rgba }
}

function getPixel(
  decoded: { width: number; rgba: Uint8Array },
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * decoded.width + x) * 4
  return [
    decoded.rgba[idx] ?? 0,
    decoded.rgba[idx + 1] ?? 0,
    decoded.rgba[idx + 2] ?? 0,
    decoded.rgba[idx + 3] ?? 0,
  ]
}

describe('buildTrayIconPngBuffer', () => {
  it('renders the 32x32 18-degree left-aligned dual-stroke glyph with transparent gap and margin', () => {
    const png = buildTrayIconPngBuffer(32, [0, 0, 0])
    const decoded = decodeRgbaPng(png)

    expect(decoded.width).toBe(32)
    expect(decoded.height).toBe(32)

    // 上段（较长）核心像素应完全实心不透明，左侧外围应透明
    expect(getPixel(decoded, 18, 10)).toEqual([0, 0, 0, 255])
    expect(getPixel(decoded, 25, 10)).toEqual([0, 0, 0, 255])
    expect(getPixel(decoded, 4, 10)[3]).toBe(0)

    // 下段（较短、左侧沿同一条 18° 斜线贯通）核心像素应实心不透明，右侧缩短区应透明
    expect(getPixel(decoded, 10, 22)).toEqual([0, 0, 0, 255])
    expect(getPixel(decoded, 25, 22)[3]).toBe(0)

    // 上下两段之间的水平分隔缝（y=15,16）与画布四角应完全透明
    expect(getPixel(decoded, 16, 15)[3]).toBe(0)
    expect(getPixel(decoded, 16, 16)[3]).toBe(0)
    expect(getPixel(decoded, 0, 0)[3]).toBe(0)
    expect(getPixel(decoded, 31, 31)[3]).toBe(0)
  })

  it('respects custom RGB colors and scales proportionally to alternate sizes', () => {
    const png = buildTrayIconPngBuffer(64, [242, 245, 250])
    const decoded = decodeRgbaPng(png)

    expect(decoded.width).toBe(64)
    expect(decoded.height).toBe(64)
    expect(getPixel(decoded, 36, 20)).toEqual([242, 245, 250, 255])
    expect(getPixel(decoded, 20, 44)).toEqual([242, 245, 250, 255])
    expect(getPixel(decoded, 32, 32)[3]).toBe(0)
  })

  it('rejects non-positive or non-integer icon sizes', () => {
    expect(() => buildTrayIconPngBuffer(0)).toThrow(RangeError)
    expect(() => buildTrayIconPngBuffer(-16)).toThrow(RangeError)
    expect(() => buildTrayIconPngBuffer(16.5)).toThrow(RangeError)
  })
})
