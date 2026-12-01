import { createAppError, type AppError } from '../errors'

/**
 * 搜索引擎模板校验、内置引擎列表与有效引擎选择纯逻辑。
 * 遵循 PROJECT-SPEC.md 6.2、6.6、9.5 与 9.6。
 */

export interface SearchEngine {
  id: string
  name: string
  template: string
  builtin: boolean
  enabled: boolean
  order: number
}

export interface SearchState {
  query: string
  engineId: string | null
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
  failed: boolean
  reason?: 'load' | 'crash'
  lastUrl: string | null
}

/**
 * 内置 5 个搜索引擎与默认排序，严格遵循 PROJECT-SPEC.md 9.5。
 */
export const BUILTIN_SEARCH_ENGINES: readonly SearchEngine[] = [
  {
    id: 'google',
    name: 'Google',
    template: 'https://www.google.com/search?q={query}',
    builtin: true,
    enabled: true,
    order: 10,
  },
  {
    id: 'bing',
    name: 'Bing',
    template: 'https://www.bing.com/search?q={query}',
    builtin: true,
    enabled: true,
    order: 20,
  },
  {
    id: 'duckduckgo',
    name: 'DuckDuckGo',
    template: 'https://duckduckgo.com/?q={query}',
    builtin: true,
    enabled: true,
    order: 30,
  },
  {
    id: 'baidu',
    name: '百度',
    template: 'https://www.baidu.com/s?wd={query}',
    builtin: true,
    enabled: true,
    order: 40,
  },
  {
    id: 'sogou',
    name: '搜狗',
    template: 'https://www.sogou.com/web?query={query}',
    builtin: true,
    enabled: true,
    order: 50,
  },
] as const

export function createDefaultSearchEngines(): SearchEngine[] {
  return BUILTIN_SEARCH_ENGINES.map((engine) => ({ ...engine }))
}

/**
 * 校验搜索模板：必须包含 {query} 占位符，且展开后为合法 http 或 https 地址。
 */
export function validateSearchTemplate(template: string):
  | {
      ok: true
      resolvedUrl: string
    }
  | {
      ok: false
      error: AppError
    } {
  const trimmed = template.trim()
  if (!trimmed.includes('{query}')) {
    return {
      ok: false,
      error: createAppError('E_SEARCH_TEMPLATE_INVALID', '搜索模板必须包含 {query} 占位符'),
    }
  }

  const resolvedUrl = trimmed.replaceAll('{query}', encodeURIComponent('glossae'))
  let parsed: URL
  try {
    parsed = new URL(resolvedUrl)
  } catch {
    return {
      ok: false,
      error: createAppError('E_SEARCH_TEMPLATE_INVALID', '搜索模板无法解析为合法 URL'),
    }
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: createAppError('E_SEARCH_TEMPLATE_INVALID', '搜索模板只支持 http 或 https 协议'),
    }
  }

  return { ok: true, resolvedUrl }
}

/**
 * 使用指定引擎模板编码查询词并生成目标 URL。
 */
export function resolveSearchUrl(template: string, query: string): string {
  return template.trim().replaceAll('{query}', encodeURIComponent(query))
}

/**
 * 按 PROJECT-SPEC.md 8.5 / 9.5 规则解析本次搜索应使用的引擎。
 */
export function pickEffectiveSearchEngine(params: {
  engines: readonly SearchEngine[]
  activeEngineId: string | null
  requestedEngineId?: string
}):
  | {
      ok: true
      engine: SearchEngine
      shouldPersistAsDefault: boolean
    }
  | {
      ok: false
      error: AppError
    } {
  const enabledEngines = [...params.engines]
    .filter((engine) => engine.enabled)
    .sort((a, b) => a.order - b.order)

  if (enabledEngines.length === 0) {
    return {
      ok: false,
      error: createAppError('E_SEARCH_ENGINE_NONE', '当前没有启用的搜索引擎'),
    }
  }

  if (params.requestedEngineId !== undefined) {
    const requested = enabledEngines.find((engine) => engine.id === params.requestedEngineId)
    if (!requested) {
      return {
        ok: false,
        error: createAppError('E_SEARCH_ENGINE_INVALID', '请求的搜索引擎已停用或不存在'),
      }
    }
    return {
      ok: true,
      engine: requested,
      shouldPersistAsDefault: params.activeEngineId === null,
    }
  }

  if (params.activeEngineId === null) {
    return {
      ok: false,
      error: createAppError('E_CONTRACT_INVALID', '尚未选择默认搜索引擎，请先指定 engineId'),
    }
  }

  const active = enabledEngines.find((engine) => engine.id === params.activeEngineId)
  if (active) {
    return {
      ok: true,
      engine: active,
      shouldPersistAsDefault: false,
    }
  }

  // activeEngineId 指向已停用或已删除引擎且请求省略 engineId 时，回退到排序最前的启用引擎并保留原默认值
  const fallback = enabledEngines[0]
  if (!fallback) {
    return {
      ok: false,
      error: createAppError('E_SEARCH_ENGINE_NONE', '当前没有启用的搜索引擎'),
    }
  }

  return {
    ok: true,
    engine: fallback,
    shouldPersistAsDefault: false,
  }
}
