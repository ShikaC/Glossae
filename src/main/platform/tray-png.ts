import { deflateSync } from 'node:zlib'

/**
 * 纯 Node 标准 RGBA PNG 托盘图标生成器（零 Electron 依赖，便于纯单元测试）。
 * 生成 32x32 @2x 透明底「跨行双划」单色模板图标（4x4 超采样抗锯齿）：
 * 18° 斜切双段高亮条，左侧沿同一条 18° 斜线笔直贯通对齐、上长下短，在 16px 状态栏下锐利清晰。
 */

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i] ?? 0
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcInput = Buffer.concat([typeBuf, data])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rowStride = width * 4
  const raw = Buffer.alloc((rowStride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowStride + 1)
    raw[rowStart] = 0 // filter type None
    raw.set(rgba.subarray(y * rowStride, (y + 1) * rowStride), rowStart + 1)
  }

  const compressed = deflateSync(raw, { level: 9 })
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ])
}

function isInsideSlantedBar(
  nx: number,
  ny: number,
  topLeftX: number,
  topRightX: number,
  topY: number,
  bottomY: number,
  slant: number,
): boolean {
  if (ny < topY || ny > bottomY) return false
  const progress = (ny - topY) / (bottomY - topY)
  const shift = slant * progress
  return nx >= topLeftX - shift && nx <= topRightX - shift
}

export function buildTrayIconPngBuffer(
  size = 32,
  color: readonly [number, number, number] = [0, 0, 0],
): Buffer {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError(`tray icon size must be a positive integer, received ${size}`)
  }

  const rgba = new Uint8Array(size * size * 4)
  const scale = 32 / size

  // 归一化到 32x32 参考画布（18° 斜切且左侧共斜边一线贯通，包围盒 x ∈ [2.62, 29.38], y ∈ [5.6, 26.4]，几何中心精确位于 (16, 16)）
  const isInsideGlyph = (x: number, y: number): boolean => {
    const nx = x * scale
    const ny = y * scale
    // 上段（较长）：顶边 [9.38, 29.38]，底边 [6.52, 26.52]
    if (isInsideSlantedBar(nx, ny, 9.38, 29.38, 5.6, 14.4, 2.86)) {
      return true
    }
    // 下段（较短，左侧沿同一条 18° 斜线贯通）：顶边 [5.48, 20.08]，底边 [2.62, 17.22]
    if (isInsideSlantedBar(nx, ny, 5.48, 20.08, 17.6, 26.4, 2.86)) {
      return true
    }
    return false
  }

  const samples = 4
  const step = 1 / samples
  const offset = step / 2

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let hits = 0
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          if (isInsideGlyph(px + sx * step + offset, py + sy * step + offset)) {
            hits += 1
          }
        }
      }
      if (hits > 0) {
        const idx = (py * size + px) * 4
        rgba[idx] = color[0]
        rgba[idx + 1] = color[1]
        rgba[idx + 2] = color[2]
        rgba[idx + 3] = Math.round((hits / (samples * samples)) * 255)
      }
    }
  }

  return encodeRgbaPng(size, size, rgba)
}
