import { WINDOW_SURFACES, type WindowSurface } from '@contracts/channels'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { CaptureSurface } from '@renderer/surfaces/capture/CaptureSurface'
import { KnowledgeSurface } from '@renderer/surfaces/knowledge/KnowledgeSurface'
import { ResultSurface } from '@renderer/surfaces/result/ResultSurface'
import { ReviewSurface } from '@renderer/surfaces/review/ReviewSurface'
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
  const content =
    surface === 'settings' ? (
      <WorkspaceSurface />
    ) : surface === 'toolbar' ? (
      <ToolbarSurface />
    ) : surface === 'result' ? (
      <ResultSurface />
    ) : surface === 'search' ? (
      <SearchSurface />
    ) : surface === 'capture' ? (
      <CaptureSurface />
    ) : surface === 'knowledge' ? (
      <KnowledgeSurface />
    ) : surface === 'review' ? (
      <ReviewSurface />
    ) : (
      <RuntimeSkeletonSurface surface={surface} />
    )

  return <ErrorBoundary surfaceName={surface}>{content}</ErrorBoundary>
}
