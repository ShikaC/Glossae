import { desktopCapturer, shell, systemPreferences } from 'electron'
import type { PermissionPort } from '@core/ports/index'
import type { PermissionState, PermissionStatus } from '@contracts/types'

/**
 * 系统权限检测与授权引导适配器。
 * - macOS：检测辅助功能与屏幕录制权限，并引导至系统隐私设置面板。
 * - Windows：返回 notRequired（遵循 PROJECT-SPEC.md 8.7 与 9.4）。
 */
export class ElectronPermissionAdapter implements PermissionPort {
  getStatus(): PermissionStatus {
    if (process.platform === 'win32') {
      return {
        accessibility: 'notRequired',
        screen: 'notRequired',
      }
    }

    if (process.platform !== 'darwin') {
      return {
        accessibility: 'unknown',
        screen: 'unknown',
      }
    }

    const trusted = systemPreferences.isTrustedAccessibilityClient(false)
    const screenRaw = systemPreferences.getMediaAccessStatus('screen')

    return {
      accessibility: trusted ? 'granted' : 'denied',
      screen: mapMacScreenStatus(screenRaw),
    }
  }

  async request(kind: 'accessibility' | 'screen'): Promise<PermissionStatus> {
    if (process.platform === 'darwin') {
      if (kind === 'accessibility') {
        systemPreferences.isTrustedAccessibilityClient(true)
        await shell
          .openExternal(
            'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
          )
          .catch(() => undefined)
      } else {
        // 主动触发一次最小化屏幕源探测，促使 macOS 将当前进程注册至“录屏与系统录音”列表
        await desktopCapturer
          .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
          .catch(() => undefined)
        await shell
          .openExternal(
            'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
          )
          .catch(() => undefined)
      }
    }
    return this.getStatus()
  }
}

function mapMacScreenStatus(raw: string): PermissionState {
  if (raw === 'granted') return 'granted'
  if (raw === 'denied' || raw === 'restricted') return 'denied'
  return 'unknown'
}
