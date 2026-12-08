import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'

/**
 * electron-builder afterSign 钩子（macOS ad-hoc 兜底签名）：
 * - 当本机或 CI 已配置 Apple Developer ID 证书时，electron-builder 已完成正式签名，本钩子自动跳过；
 * - 当缺少正式证书导致 electron-builder 跳过签名时，原始 Electron 二进制会残留 Identifier=Electron 与
 *   Info.plist=not bound，导致 macOS TCC 无法为应用正常授予辅助功能权限；
 * - 本钩子在生成 .dmg / .zip 前补齐 ad-hoc 签名，绑定 com.glossae.app、Info.plist 与 entitlements。
 */
export default async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') {
    return
  }

  const appName = context.packager.appInfo.productFilename
  const appPath = path.join(context.appOutDir, `${appName}.app`)
  const entitlementsPath = path.join(context.packager.projectDir, 'build', 'entitlements.mac.plist')

  const inspect = spawnSync('codesign', ['-dvvv', appPath], { encoding: 'utf8' })
  const inspectText = `${inspect.stdout ?? ''}\n${inspect.stderr ?? ''}`
  const alreadyBound =
    inspect.status === 0 &&
    inspectText.includes('Identifier=com.glossae.app') &&
    !inspectText.includes('Info.plist=not bound')

  if (alreadyBound) {
    console.log(`[after-sign] ${appPath} 已具备有效 Bundle 签名，跳过 ad-hoc 兜底`)
    return
  }

  console.log(`[after-sign] 未检测到正式开发者证书签名，正在执行 macOS ad-hoc 签名: ${appPath}`)
  execFileSync(
    'codesign',
    ['--force', '--deep', '--sign', '-', '--entitlements', entitlementsPath, appPath],
    { stdio: 'inherit' },
  )
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' })
  console.log(`[after-sign] ad-hoc 签名完成并通过严格校验: ${appPath}`)
}
