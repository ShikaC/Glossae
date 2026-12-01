import { nativeImage, type NativeImage } from 'electron'
import { buildTrayIconPngBuffer } from './tray-png'

/**
 * 将纯 PNG 缓冲封装为 Electron NativeImage；在 macOS 上标记为 Template Image，
 * 以便系统随浅色/深色菜单栏自动反转着色。
 */
export function createTrayNativeImage(): NativeImage {
  const png2x = buildTrayIconPngBuffer(32)
  const image = nativeImage.createFromBuffer(png2x, {
    width: 32,
    height: 32,
    scaleFactor: 2,
  })
  if (process.platform === 'darwin') {
    image.setTemplateImage(true)
  }
  return image
}
