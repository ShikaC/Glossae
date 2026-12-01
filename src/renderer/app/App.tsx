import { WINDOW_SURFACES, type WindowSurface } from '@contracts/channels'
import { SettingsSurface } from '@renderer/surfaces/settings/SettingsSurface'
import { RuntimeSkeletonSurface } from '@renderer/surfaces/skeleton/RuntimeSkeletonSurface'

function resolveSurfaceFromQuery(): WindowSurface {
  const params = new URLSearchParams(window.location.search)
  const raw = params.get('surface')
  if (raw && (WINDOW_SURFACES as readonly string[]).includes(raw)) {
    return raw as WindowSurface
  }
  return 'settings'
}

export function App() {
  const surface = resolveSurfaceFromQuery()
  if (surface === 'settings') {
    return <SettingsSurface />
  }
  return <RuntimeSkeletonSurface surface={surface} />
}
