import { WINDOW_SURFACES, type WindowSurface } from '@contracts/channels'
import { CaptureSurface } from '@renderer/surfaces/capture/CaptureSurface'
import { ResultSurface } from '@renderer/surfaces/result/ResultSurface'
import { SearchSurface } from '@renderer/surfaces/search/SearchSurface'
import { RuntimeSkeletonSurface } from '@renderer/surfaces/skeleton/RuntimeSkeletonSurface'
import { ToolbarSurface } from '@renderer/surfaces/toolbar/ToolbarSurface'
import { WorkspaceSurface } from '@renderer/surfaces/workspace/WorkspaceSurface'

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
    return <WorkspaceSurface />
  }
  if (surface === 'toolbar') {
    return <ToolbarSurface />
  }
  if (surface === 'result') {
    return <ResultSurface />
  }
  if (surface === 'search') {
    return <SearchSurface />
  }
  if (surface === 'capture') {
    return <CaptureSurface />
  }
  return <RuntimeSkeletonSurface surface={surface} />
}
