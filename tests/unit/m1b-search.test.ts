import { describe, expect, it } from 'vitest'
import { computeSearchAndResultPlacement } from '@core/context/placement'
import {
  BUILTIN_SEARCH_ENGINES,
  pickEffectiveSearchEngine,
  resolveSearchUrl,
  type SearchEngine,
} from '@core/search/index'

function cloneEngines(overrides?: Partial<Record<string, Partial<SearchEngine>>>): SearchEngine[] {
  return BUILTIN_SEARCH_ENGINES.map((engine) => ({
    ...engine,
    ...(overrides?.[engine.id] ?? {}),
  }))
}

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  )
}

describe('M1b 搜索引擎选择规则（AC-15 / AC-18 / AC-19 / AC-20 / AC-64）', () => {
  it('首次尚未配置默认引擎且用户显式选中引擎时，标记应持久化为默认引擎（AC-18）', () => {
    const engines = cloneEngines()
    const picked = pickEffectiveSearchEngine({
      engines,
      activeEngineId: null,
      requestedEngineId: 'bing',
    })

    expect(picked.ok).toBe(true)
    if (!picked.ok) return
    expect(picked.engine.id).toBe('bing')
    expect(picked.shouldPersistAsDefault).toBe(true)
  })

  it('已有默认引擎时临时指定其他已启用引擎，不覆写默认引擎（AC-19）', () => {
    const engines = cloneEngines()
    const picked = pickEffectiveSearchEngine({
      engines,
      activeEngineId: 'google',
      requestedEngineId: 'duckduckgo',
    })

    expect(picked.ok).toBe(true)
    if (!picked.ok) return
    expect(picked.engine.id).toBe('duckduckgo')
    expect(picked.shouldPersistAsDefault).toBe(false)
  })

  it('默认引擎被停用时按 order 自动回退至首个已启用引擎且不覆写 activeEngineId（AC-64）', () => {
    const engines = cloneEngines({
      google: { enabled: false },
      bing: { enabled: true, order: 2 },
      duckduckgo: { enabled: true, order: 1 },
    })
    const picked = pickEffectiveSearchEngine({
      engines,
      activeEngineId: 'google',
    })

    expect(picked.ok).toBe(true)
    if (!picked.ok) return
    expect(picked.engine.id).toBe('duckduckgo')
    expect(picked.shouldPersistAsDefault).toBe(false)
  })

  it('所有搜索引擎均被停用时返回 E_SEARCH_ENGINE_NONE（AC-20）', () => {
    const engines = BUILTIN_SEARCH_ENGINES.map((engine) => ({ ...engine, enabled: false }))
    const picked = pickEffectiveSearchEngine({
      engines,
      activeEngineId: 'google',
    })

    expect(picked.ok).toBe(false)
    if (picked.ok) return
    expect(picked.error.code).toBe('E_SEARCH_ENGINE_NONE')
  })

  it('显式指定已停用或不存在的引擎时返回 E_SEARCH_ENGINE_INVALID', () => {
    const engines = cloneEngines({ bing: { enabled: false } })
    const picked = pickEffectiveSearchEngine({
      engines,
      activeEngineId: 'google',
      requestedEngineId: 'bing',
    })

    expect(picked.ok).toBe(false)
    if (picked.ok) return
    expect(picked.error.code).toBe('E_SEARCH_ENGINE_INVALID')
  })

  it('resolveSearchUrl 正确编码中文与特殊字符关键词', () => {
    const url = resolveSearchUrl('https://www.google.com/search?q={query}', 'C++ 模板 & 语义')
    expect(url).toBe(
      'https://www.google.com/search?q=C%2B%2B%20%E6%A8%A1%E6%9D%BF%20%26%20%E8%AF%AD%E4%B9%89',
    )
  })
})

describe('M1b 搜索窗口与结果面板协同定位规则（AC-28）', () => {
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 }
  const searchSize = { width: 720, height: 560 }

  it('单独打开搜索窗口时位于工作区完整可见范围内', () => {
    const placement = computeSearchAndResultPlacement({
      anchorBounds: { x: 300, y: 200, width: 120, height: 22 },
      searchSize,
      workArea,
      resultRect: null,
    })

    expect(placement.resultPos).toBeUndefined()
    expect(placement.searchPos.x).toBeGreaterThanOrEqual(workArea.x)
    expect(placement.searchPos.y).toBeGreaterThanOrEqual(workArea.y)
    expect(placement.searchPos.x + searchSize.width).toBeLessThanOrEqual(workArea.width)
    expect(placement.searchPos.y + searchSize.height).toBeLessThanOrEqual(workArea.height)
  })

  it('结果面板与搜索窗口同显且右侧空间充足时，搜索窗口放在结果面板外侧且不重叠', () => {
    const resultRect = { x: 400, y: 180, width: 560, height: 440 }
    const placement = computeSearchAndResultPlacement({
      anchorBounds: { x: 240, y: 180, width: 100, height: 22 },
      searchSize,
      workArea,
      resultRect,
    })

    expect(placement.resultPos).toEqual({ x: 400, y: 180 })
    const finalSearchRect = { ...placement.searchPos, ...searchSize }
    const finalResultRect = {
      ...placement.resultPos!,
      width: resultRect.width,
      height: resultRect.height,
    }
    expect(rectsOverlap(finalSearchRect, finalResultRect)).toBe(false)
    expect(finalSearchRect.x).toBeGreaterThan(finalResultRect.x + finalResultRect.width)
    expect(finalSearchRect.x + finalSearchRect.width).toBeLessThanOrEqual(workArea.width)
  })

  it('结果面板外侧空间不足时先翻转结果面板再放搜索窗口，仍保持零重叠且完整可见', () => {
    const resultRect = { x: 1320, y: 180, width: 560, height: 440 }
    const placement = computeSearchAndResultPlacement({
      anchorBounds: { x: 1360, y: 180, width: 100, height: 22 },
      searchSize,
      workArea,
      resultRect,
    })

    const finalSearchRect = { ...placement.searchPos, ...searchSize }
    const finalResultRect = {
      ...(placement.resultPos ?? { x: resultRect.x, y: resultRect.y }),
      width: resultRect.width,
      height: resultRect.height,
    }
    expect(rectsOverlap(finalSearchRect, finalResultRect)).toBe(false)
    expect(finalSearchRect.x).toBeGreaterThanOrEqual(workArea.x)
    expect(finalSearchRect.x + finalSearchRect.width).toBeLessThanOrEqual(workArea.width)
  })

  it('窄屏极端场景下优先保证搜索窗口完整可见', () => {
    const narrowWorkArea = { x: 0, y: 0, width: 1024, height: 768 }
    const resultRect = { x: 400, y: 100, width: 560, height: 440 }
    const placement = computeSearchAndResultPlacement({
      anchorBounds: { x: 320, y: 100, width: 80, height: 20 },
      searchSize,
      workArea: narrowWorkArea,
      resultRect,
    })

    expect(placement.searchPos.x).toBeGreaterThanOrEqual(narrowWorkArea.x)
    expect(placement.searchPos.x + searchSize.width).toBeLessThanOrEqual(narrowWorkArea.width)
    expect(placement.searchPos.y).toBeGreaterThanOrEqual(narrowWorkArea.y)
    expect(placement.searchPos.y + searchSize.height).toBeLessThanOrEqual(narrowWorkArea.height)
  })
})
