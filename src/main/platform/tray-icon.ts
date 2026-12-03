import { nativeImage, nativeTheme, type NativeImage } from 'electron'
import { buildTrayIconPngBuffer } from './tray-png'

/**
 * 将纯 PNG 缓冲封装为 Electron NativeImage：
 * - macOS 使用纯黑 Template Image 随浅/深色菜单栏自动反转
 * - Windows / Linux 依据系统任务栏深浅色切换浅灰白 / 深墨色高对比图标
 */
export function createTrayNativeImage(): NativeImage {
  const color: readonly [number, number, number] =
    process.platform === 'darwin'
      ? [0, 0, 0]
      : nativeTheme.shouldUseDarkColors
        ? [242, 245, 250]
        : [24, 30, 42]
  const png2x = buildTrayIconPngBuffer(32, color)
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
