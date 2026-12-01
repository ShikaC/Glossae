import { describe, expect, it } from 'vitest'
import { buildTrayIconPngBuffer } from '@main/platform/tray-png'

describe('托盘图标原生 PNG 生成器', () => {
  it('生成带有效 PNG 签名与 32x32 IHDR 头的非空位图', () => {
    const png = buildTrayIconPngBuffer(32)
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(32)
    expect(png.readUInt32BE(20)).toBe(32)
    expect(png.length).toBeGreaterThan(100)
  })
})
