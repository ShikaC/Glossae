import type { ComponentType } from 'react'
import { WINDOW_SURFACES, type WindowSurface } from '@contracts/channels'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { CaptureSurface } from '@renderer/surfaces/capture/CaptureSurface'
import { KnowledgeSurface } from '@renderer/surfaces/knowledge/KnowledgeSurface'
import { ResultSurface } from '@renderer/surfaces/result/ResultSurface'
import { ReviewSurface } from '@renderer/surfaces/review/ReviewSurface'
import { SearchSurface } from '@renderer/surfaces/search/SearchSurface'
import { ToolbarSurface } from '@renderer/surfaces/toolbar/ToolbarSurface'
import { WorkspaceSurface } from '@renderer/surfaces/workspace/WorkspaceSurface'

const SURFACE_COMPONENTS: Readonly<Record<WindowSurface, ComponentType>> = {
  settings: WorkspaceSurface,
  toolbar: ToolbarSurface,
  result: ResultSurface,
  search: SearchSurface,
  capture: CaptureSurface,
  knowledge: KnowledgeSurface,
  review: ReviewSurface,
}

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
  const SurfaceComponent = SURFACE_COMPONENTS[surface]
  return (
    <ErrorBoundary surfaceName={surface}>
      <SurfaceComponent />
    </ErrorBoundary>
  )
}
