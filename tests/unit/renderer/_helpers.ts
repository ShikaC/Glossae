import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { vi } from 'vitest'
import type { AppSettingsView, DraftEntryView, RuntimeConfigView } from '@contracts/types'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export interface RendererTestHarness {
  container: HTMLDivElement
  root: Root
  cleanup: () => Promise<void>
}

export function setupRendererDom(): RendererTestHarness {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  Element.prototype.scrollIntoView = vi.fn()
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      media: '',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })

  return {
    container,
    root,
    async cleanup() {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      vi.restoreAllMocks()
    },
  }
}

export function createMockGlossaeBridge(
  invoke: (channel: string, payload?: unknown) => Promise<unknown>,
) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const bridge = {
    invoke: vi.fn(invoke),
    on: (channel: string, fn: (p: unknown) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set())
      listeners.get(channel)!.add(fn)
      return () => listeners.get(channel)?.delete(fn)
    },
    getMeta: () => ({ platform: 'darwin', appVersion: '0.1.0' }),
  }
  ;(window as unknown as { glossae: unknown }).glossae = bridge
  return {
    bridge,
    emit(channel: string, payload: unknown) {
      listeners.get(channel)?.forEach((fn) => fn(payload))
    },
  }
}

export function makeSettingsView(overrides?: Partial<AppSettingsView>): AppSettingsView {
  return {
    configVersion: 1,
    selectionTriggerMode: 'both',
    language: 'zh-CN',
    answerLanguage: 'auto',
    theme: 'light',
    onboardingCompleted: true,
    launchAtLogin: false,
    silentLaunch: false,
    streamOutput: true,
    deepThinking: false,
    translationTargetLanguage: '简体中文',
    excludedApps: [],
    shortcuts: {
      triggerToolbar: 'CommandOrControl+Shift+E',
      capture: 'CommandOrControl+Shift+S',
      closePanel: 'Esc',
    },
    context: {
      budgetTokens: 1200,
      enableWindowTitle: true,
      enableSurrounding: true,
      enableUrl: true,
      enableDocument: true,
      ocrLanguages: ['zh', 'en'],
    },
    profiles: [],
    activeProfileId: null,
    search: {
      engines: [
        {
          id: 'bing',
          name: 'Bing',
          template: 'https://www.bing.com/search?q={query}',
          builtin: true,
          enabled: true,
          order: 10,
        },
      ],
      activeEngineId: 'bing',
      webSearch: {
        mode: 'off',
        trigger: 'manual',
        provider: 'duckduckgo',
        maxResults: 5,
        searxngBaseUrl: 'http://127.0.0.1:8080',
        fallbackToBuiltin: true,
        apiKeyLastFour: null,
      },
    },
    knowledge: {
      draftRetentionDays: 30,
      autoApproveHighConfidence: false,
      sqlite: { enabled: true },
      obsidian: {
        enabled: false,
        vaultPath: null,
        folder: 'Glossae',
        fileNameTemplate: '{{term}}.md',
      },
    },
    archive: { enabled: true, saveCaptureImages: false },
    knowledgeStatus: {
      jsonlPath: '/tmp/glossary.jsonl',
      jsonlOk: true,
      draftStoreOk: true,
      sinkRetryOk: true,
      sqliteEnabled: true,
      sqlitePath: '/tmp/glossary.db',
      indexVersion: 1,
      entryCount: 0,
      draftCount: 0,
      incompleteSinkCount: 0,
      lastRebuiltAt: null,
    },
    ...overrides,
  }
}

export function makeRuntimeConfig(): RuntimeConfigView {
  return {
    language: 'zh-CN',
    answerLanguage: 'auto',
    theme: 'light',
    translationTargetLanguage: '简体中文',
    shortcuts: {
      triggerToolbar: 'CommandOrControl+Shift+E',
      capture: 'CommandOrControl+Shift+S',
      closePanel: 'Esc',
    },
    model: {
      hasProfiles: true,
      hasActiveProfile: true,
      activeProfileVision: false,
    },
    search: {
      engines: [
        {
          id: 'bing',
          name: 'Bing',
          template: 'https://www.bing.com/search?q={query}',
          builtin: true,
          enabled: true,
          order: 10,
        },
      ],
      activeEngineId: 'bing',
      webSearch: { mode: 'off', trigger: 'manual', provider: 'duckduckgo', enabled: false },
    },
    knowledge: {
      jsonlPath: '/tmp/glossary.jsonl',
      obsidian: {
        enabled: false,
        vaultPath: null,
        folder: 'Glossae',
        fileNameTemplate: '{{term}}.md',
      },
      sqlite: { enabled: true },
    },
  }
}

export function makeDraftView(
  id: string,
  term: string,
  sourceRequestId = `req-${id}`,
): DraftEntryView {
  return {
    id,
    draftKind: 'auto',
    editingEntryId: null,
    model: 'gpt-4o-mini',
    status: 'draft',
    action: 'explain',
    baseRequestId: 'req-1',
    sourceRequestId,
    sourceApp: 'Browser',
    sourceTitle: 'Docs',
    sourceUrl: 'https://example.com',
    capturedAt: '2026-12-06T00:00:00.000Z',
    answer: {
      title: term,
      kind: 'term',
      coreMeaning: `${term} 核心释义`,
      keyPoints: ['要点一'],
      evidenceSpan: term,
      confidence: 'high',
      alternatives: [],
      domain: 'AI',
    },
    review: {
      term,
      domain: 'AI',
      site: null,
      coreMeaning: `${term} 核心释义`,
      keyPoints: ['要点一'],
      evidenceQuote: term,
    },
    duplicateOf: null,
    mergeMode: 'create',
    sinkTargets: ['jsonl'],
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    reviewedAt: null,
  }
}
