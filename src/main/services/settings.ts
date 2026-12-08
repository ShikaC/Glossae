import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getErrorMessage, GlossaeError } from '@contracts/errors'
import {
  createDefaultPersistedSettings,
  persistedSettingsSchema,
  settingsPatchSchema,
} from '@contracts/settings'
import type {
  AppSettingsView,
  KnowledgeStatus,
  ModelProfile,
  ModelProfileInput,
  ModelProfileView,
  PersistedSettings,
  RuntimeConfigView,
  SecretRecord,
  SettingsPatch,
} from '@contracts/types'
import type { SecretPort } from '@core/ports/index'
import { buildOrderedModelFailoverChain, validateModelProfileInput } from '@core/routing/index'
import {
  CURRENT_CONFIG_VERSION,
  DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
  extractApiKeyLastFour,
  isValidObsidianFileNameTemplate,
  isValidObsidianRelativeFolder,
} from '@core/settings/index'
import type { StructuredLogger } from './logger'
import { assertSafeServiceBaseUrl } from '../platform/page-fetch'
import { atomicWriteFileSync, backupCorruptFileSync } from '../storage/jsonl-store'

/**
 * 设置服务（单一权威）：负责 {userData}/settings.json 的加载、迁移、校验、原子持久化、
 * 模型档案与安全密钥合并、AppSettingsView 与 RuntimeConfigView 派生及变更广播。
 * 严格遵循 PROJECT-SPEC.md 6.8、8.9、9.4 与 AC-34。
 */

export interface SettingsServiceOptions {
  userDataDir: string
  secretPort: SecretPort
  logger?: StructuredLogger
  knowledgeStatusProvider?: () => KnowledgeStatus
  onRuntimeConfigChanged?: (config: RuntimeConfigView) => void
  onLaunchAtLoginChanged?: (enabled: boolean, silentLaunch: boolean) => void
  onThemeChanged?: (theme: PersistedSettings['theme']) => void
  onShortcutsChanged?: (params: {
    selectionTriggerMode: PersistedSettings['selectionTriggerMode']
    shortcuts: PersistedSettings['shortcuts']
  }) => void
  onExcludedAppsChanged?: (excludedApps: readonly string[]) => void
}

export class SettingsService {
  private readonly userDataDir: string
  private readonly settingsPath: string
  private readonly secretPort: SecretPort
  private readonly logger?: StructuredLogger
  private readonly knowledgeStatusProvider: () => KnowledgeStatus
  private readonly onRuntimeConfigChanged?: (config: RuntimeConfigView) => void
  private readonly onLaunchAtLoginChanged?: (enabled: boolean, silentLaunch: boolean) => void
  private readonly onThemeChanged?: (theme: PersistedSettings['theme']) => void
  private readonly onShortcutsChanged?: (params: {
    selectionTriggerMode: PersistedSettings['selectionTriggerMode']
    shortcuts: PersistedSettings['shortcuts']
  }) => void
  private readonly onExcludedAppsChanged?: (excludedApps: readonly string[]) => void
  private futureVersionReadOnly = false
  private loadReadOnly = false
  private state: PersistedSettings

  constructor(options: SettingsServiceOptions) {
    this.userDataDir = options.userDataDir
    this.settingsPath = path.join(options.userDataDir, 'settings.json')
    this.secretPort = options.secretPort
    this.logger = options.logger
    this.onRuntimeConfigChanged = options.onRuntimeConfigChanged
    this.onLaunchAtLoginChanged = options.onLaunchAtLoginChanged
    this.onThemeChanged = options.onThemeChanged
    this.onShortcutsChanged = options.onShortcutsChanged
    this.onExcludedAppsChanged = options.onExcludedAppsChanged
    this.knowledgeStatusProvider =
      options.knowledgeStatusProvider ?? (() => this.createDefaultKnowledgeStatus())

    fs.mkdirSync(this.userDataDir, { recursive: true })
    this.state = this.loadOrInitialize()
  }

  getSettingsPath(): string {
    return this.settingsPath
  }

  /**
   * 仅供主进程内部知识库服务读取知识库配置，避免与 knowledgeStatusProvider 形成循环调用。
   */
  getKnowledgeSettings(): PersistedSettings['knowledge'] {
    return {
      draftRetentionDays: this.state.knowledge.draftRetentionDays,
      autoApproveHighConfidence: this.state.knowledge.autoApproveHighConfidence,
      obsidian: { ...this.state.knowledge.obsidian },
      sqlite: { ...this.state.knowledge.sqlite },
    }
  }

  /**
   * 仅供 settings 窗口调用：返回不含 secrets 与 apiKeyRef 的 AppSettingsView。
   */
  getSettingsView(): AppSettingsView {
    const profiles: ModelProfileView[] = this.state.profiles.map((profile) => {
      const secret = this.state.secrets[profile.apiKeyRef]
      const { apiKeyRef: _ref, ...rest } = profile
      void _ref
      return {
        ...rest,
        apiKeyLastFour: secret ? secret.lastFour : null,
      }
    })

    const {
      secrets: _secrets,
      profiles: _rawProfiles,
      search: rawSearch,
      ...appFields
    } = this.state
    void _secrets
    void _rawProfiles

    const webSearch = rawSearch.webSearch
    const webSearchSecret = webSearch.apiKeyRef ? this.state.secrets[webSearch.apiKeyRef] : null
    const { apiKeyRef: _wsRef, ...webSearchPublic } = webSearch
    void _wsRef

    return {
      ...appFields,
      profiles,
      search: {
        engines: rawSearch.engines.map((engine) => ({ ...engine })),
        activeEngineId: rawSearch.activeEngineId,
        webSearch: {
          ...webSearchPublic,
          apiKeyLastFour: webSearchSecret ? webSearchSecret.lastFour : null,
        },
      },
      knowledgeStatus: this.knowledgeStatusProvider(),
    }
  }

  /**
   * 供非设置窗口使用的只读最小运行时配置视图（不含任何密钥与末四位）。
   */
  getRuntimeConfigView(): RuntimeConfigView {
    const activeProfile = this.state.activeProfileId
      ? this.state.profiles.find((p) => p.id === this.state.activeProfileId)
      : undefined
    const webSearch = this.state.search.webSearch

    return {
      language: this.state.language,
      answerLanguage: this.state.answerLanguage,
      theme: this.state.theme,
      translationTargetLanguage: this.state.translationTargetLanguage,
      shortcuts: { ...this.state.shortcuts },
      model: {
        hasProfiles: this.state.profiles.length > 0,
        hasActiveProfile: Boolean(activeProfile),
        activeProfileVision: Boolean(activeProfile?.vision),
      },
      search: {
        activeEngineId: this.state.search.activeEngineId,
        engines: this.state.search.engines.map((engine) => ({ ...engine })),
        webSearch: {
          mode: webSearch.mode,
          trigger: webSearch.trigger,
          provider: webSearch.provider,
          enabled: webSearch.mode !== 'off',
        },
      },
      knowledge: {
        jsonlPath: path.join(this.userDataDir, 'glossary.jsonl'),
        obsidian: { ...this.state.knowledge.obsidian },
        sqlite: { ...this.state.knowledge.sqlite },
      },
    }
  }

  /**
   * 仅供主进程内部服务读取解密后的密钥明文，严禁透传至 IPC 或日志。
   * 当系统钥匙串或运行环境（如开发版与打包版切换）导致密文无法解密时，
   * 显式抛出 E_PROVIDER_AUTH 以便故障转移自动跳过当前模型或提示用户重新保存密钥。
   */
  getDecryptedApiKey(profileId: string): string | null {
    const profile = this.state.profiles.find((p) => p.id === profileId)
    if (!profile) return null
    const record = this.state.secrets[profile.apiKeyRef]
    if (!record) return null
    try {
      return this.secretPort.decrypt(record.ciphertext)
    } catch (err) {
      this.logger?.warn('settings', {
        code: 'E_PROVIDER_AUTH',
        message: `模型 ${profile.name} (${profile.id}) 密钥解密失败: ${getErrorMessage(err)}`,
      })
      throw new GlossaeError(
        'E_PROVIDER_AUTH',
        `模型「${profile.name}」的 API 密钥无法解密（可能因切换开发版/打包版或系统钥匙串变化），请在「设置 → 模型」中重新填写并保存该模型密钥`,
        {
          retryable: false,
          details: { profileId: profile.id, decryptFailed: true },
        },
      )
    }
  }

  /**
   * 仅供主进程联网搜索适配器读取解密后的商业搜索 API Key（Tavily / Brave），严禁进入 IPC 或日志。
   * 密文失效时降级返回 null 并记录告警，避免阻塞主 AI 问答流程。
   */
  getDecryptedWebSearchApiKey(): string | null {
    const ref = this.state.search.webSearch.apiKeyRef
    if (!ref) return null
    const record = this.state.secrets[ref]
    if (!record) return null
    try {
      return this.secretPort.decrypt(record.ciphertext)
    } catch (err) {
      this.logger?.warn('settings', {
        code: 'E_PROVIDER_AUTH',
        message: `联网搜索 API 密钥解密失败，已降级为空密钥: ${getErrorMessage(err)}`,
      })
      return null
    }
  }

  /**
   * 仅供主进程内部读取完整档案（含 apiKeyRef）。
   */
  getActiveProfile(): ModelProfile | null {
    if (!this.state.activeProfileId) return null
    return this.state.profiles.find((p) => p.id === this.state.activeProfileId) ?? null
  }

  /**
   * 返回按优先级排序的候选模型列表：首选 activeProfileId 排第 1，其余已配置模型按列表顺序依次作为故障转移备选。
   */
  getFailoverProfiles(): ModelProfile[] {
    const activeId = this.state.activeProfileId
    if (!activeId || !this.state.profiles.some((p) => p.id === activeId)) return []
    return buildOrderedModelFailoverChain(this.state.profiles, activeId)
  }

  getProfileById(profileId: string): ModelProfile | null {
    return this.state.profiles.find((p) => p.id === profileId) ?? null
  }

  /**
   * 仅由搜索首次选择引擎时写入默认引擎，并广播 RuntimeConfigView。
   */
  setActiveSearchEngineIfUnset(engineId: string): boolean {
    if (this.state.search.activeEngineId !== null) return false
    const exists = this.state.search.engines.some((e) => e.id === engineId && e.enabled)
    if (!exists) return false

    const nextState: PersistedSettings = {
      ...this.state,
      search: {
        ...this.state.search,
        activeEngineId: engineId,
      },
    }
    if (!this.futureVersionReadOnly && !this.loadReadOnly) {
      this.persistAtomic(nextState)
    }
    this.state = nextState
    this.onRuntimeConfigChanged?.(this.getRuntimeConfigView())
    return true
  }

  /**
   * 按顶层分组替换规则更新设置，并按 9.4 规则合并 profiles 与 apiKeyWrites。
   */
  updateSettings(rawPatch: SettingsPatch): AppSettingsView {
    const parsed = settingsPatchSchema.safeParse(rawPatch)
    if (!parsed.success) {
      // 区分模型档案参数错误与其他契约错误
      const isModelProfileIssue = parsed.error.issues.some((issue) => issue.path[0] === 'profiles')
      throw new GlossaeError(
        isModelProfileIssue ? 'E_MODEL_PROFILE_INVALID' : 'E_CONTRACT_INVALID',
        parsed.error.issues[0]?.message ?? '设置更新载荷校验失败',
      )
    }

    const patch = parsed.data
    const nextSecrets: Record<string, SecretRecord> = { ...this.state.secrets }
    let nextProfiles: ModelProfile[] = this.state.profiles.map((p) => ({ ...p }))
    let nextActiveProfileId: string | null =
      patch.activeProfileId !== undefined ? patch.activeProfileId : this.state.activeProfileId

    // 1. 合并 profiles（按 id 复用 apiKeyRef，新增生成 apiKeyRef，删除时清理 SecretRecord）
    if (patch.profiles !== undefined) {
      nextProfiles = this.mergeProfiles(patch.profiles, this.state.profiles, nextSecrets)

      // 若原 activeProfileId 被删除，清空 activeProfileId
      if (
        nextActiveProfileId !== null &&
        !nextProfiles.some((profile) => profile.id === nextActiveProfileId)
      ) {
        if (patch.activeProfileId !== undefined) {
          throw new GlossaeError('E_MODEL_PROFILE_INVALID', '指定的当前模型档案不存在')
        }
        nextActiveProfileId = null
      }
    } else if (
      patch.activeProfileId !== undefined &&
      patch.activeProfileId !== null &&
      !nextProfiles.some((profile) => profile.id === patch.activeProfileId)
    ) {
      throw new GlossaeError('E_MODEL_PROFILE_INVALID', '指定的当前模型档案不存在')
    }

    // 2. 在 profiles 合并之后处理 apiKeyWrites
    if (patch.apiKeyWrites !== undefined) {
      for (const write of patch.apiKeyWrites) {
        const target = nextProfiles.find((profile) => profile.id === write.profileId)
        if (!target) {
          throw new GlossaeError(
            'E_CONTRACT_INVALID',
            `apiKeyWrites 引用了不存在的模型档案: ${write.profileId}`,
          )
        }
        const trimmedKey = write.apiKey.trim()
        if (!trimmedKey) {
          delete nextSecrets[target.apiKeyRef]
        } else {
          nextSecrets[target.apiKeyRef] = {
            ciphertext: this.secretPort.encrypt(trimmedKey),
            lastFour: extractApiKeyLastFour(trimmedKey)!,
          }
        }
      }
    }

    // 2.5 合并 search.webSearch 与 webSearchApiKeyWrite（切换供应商未提供新密钥时自动解绑旧密文，防跨商泄露）
    const existingWebSearch = this.state.search.webSearch
    const nextWebSearch = {
      ...existingWebSearch,
      ...(patch.search?.webSearch ?? {}),
      apiKeyRef: existingWebSearch.apiKeyRef,
    }
    if (nextWebSearch.searxngBaseUrl.trim()) {
      assertSafeServiceBaseUrl(nextWebSearch.searxngBaseUrl, 'E_CONTRACT_INVALID')
    }
    if (
      patch.search?.webSearch?.provider &&
      patch.search.webSearch.provider !== existingWebSearch.provider &&
      patch.webSearchApiKeyWrite === undefined &&
      nextWebSearch.apiKeyRef
    ) {
      delete nextSecrets[nextWebSearch.apiKeyRef]
      nextWebSearch.apiKeyRef = null
    }
    if (patch.webSearchApiKeyWrite !== undefined) {
      const trimmedKey = patch.webSearchApiKeyWrite.apiKey.trim()
      if (!trimmedKey) {
        if (nextWebSearch.apiKeyRef) {
          delete nextSecrets[nextWebSearch.apiKeyRef]
          nextWebSearch.apiKeyRef = null
        }
      } else {
        const ref = nextWebSearch.apiKeyRef ?? `websearch_${randomUUID()}`
        nextWebSearch.apiKeyRef = ref
        nextSecrets[ref] = {
          ciphertext: this.secretPort.encrypt(trimmedKey),
          lastFour: extractApiKeyLastFour(trimmedKey)!,
        }
      }
    }

    // AC-64：仅清理已被删除的悬空 activeEngineId；若默认引擎仅被暂时停用则保留原值供 SearchService 回退
    const nextSearch = patch.search
      ? {
          engines: patch.search.engines,
          activeEngineId:
            patch.search.activeEngineId !== null &&
            patch.search.engines.some((engine) => engine.id === patch.search!.activeEngineId)
              ? patch.search.activeEngineId
              : null,
          webSearch: nextWebSearch,
        }
      : {
          ...this.state.search,
          webSearch: nextWebSearch,
        }

    // 3. 校验知识库 Obsidian 路径安全边界（防路径穿越），缺省字段保留现值
    const nextKnowledge = patch.knowledge
      ? {
          ...patch.knowledge,
          autoApproveHighConfidence:
            patch.knowledge.autoApproveHighConfidence ??
            this.state.knowledge.autoApproveHighConfidence,
        }
      : this.state.knowledge
    if (!isValidObsidianRelativeFolder(nextKnowledge.obsidian.folder)) {
      throw new GlossaeError('E_CONTRACT_INVALID', 'Obsidian 子目录必须为 Vault 内的合法相对路径')
    }
    if (!isValidObsidianFileNameTemplate(nextKnowledge.obsidian.fileNameTemplate)) {
      throw new GlossaeError(
        'E_CONTRACT_INVALID',
        'Obsidian 文件名模板必须包含 {{term}} 且扩展名为 .md',
      )
    }
    if (nextKnowledge.obsidian.vaultPath !== null) {
      const vaultRoot = path.resolve(nextKnowledge.obsidian.vaultPath)
      const resolvedFolder = path.resolve(
        vaultRoot,
        nextKnowledge.obsidian.folder.replaceAll('{{domain}}', 'general'),
      )
      const relative = path.relative(vaultRoot, resolvedFolder)
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new GlossaeError('E_CONTRACT_INVALID', 'Obsidian 子目录解析后超出了 Vault 根目录')
      }
    }

    const nextState: PersistedSettings = {
      configVersion: CURRENT_CONFIG_VERSION,
      language: patch.language ?? this.state.language,
      answerLanguage: patch.answerLanguage ?? this.state.answerLanguage,
      translationTargetLanguage:
        patch.translationTargetLanguage ?? this.state.translationTargetLanguage,
      theme: patch.theme ?? this.state.theme,
      launchAtLogin: patch.launchAtLogin ?? this.state.launchAtLogin,
      silentLaunch: patch.silentLaunch ?? this.state.silentLaunch,
      onboardingCompleted: patch.onboardingCompleted ?? this.state.onboardingCompleted,
      selectionTriggerMode: patch.selectionTriggerMode ?? this.state.selectionTriggerMode,
      streamOutput: patch.streamOutput ?? this.state.streamOutput,
      deepThinking: patch.deepThinking ?? this.state.deepThinking,
      profiles: nextProfiles,
      activeProfileId: nextActiveProfileId,
      context: patch.context ?? this.state.context,
      knowledge: nextKnowledge,
      archive: patch.archive
        ? {
            ...this.state.archive,
            ...patch.archive,
          }
        : this.state.archive,
      shortcuts: patch.shortcuts ?? this.state.shortcuts,
      search: nextSearch,
      excludedApps: patch.excludedApps ?? this.state.excludedApps,
      secrets: nextSecrets,
    }

    const validated = persistedSettingsSchema.safeParse(nextState)
    if (!validated.success) {
      throw new GlossaeError(
        'E_CONTRACT_INVALID',
        validated.error.issues[0]?.message ?? '合并后的设置未通过 schema 校验',
      )
    }

    const launchAtLoginChanged =
      this.state.launchAtLogin !== validated.data.launchAtLogin ||
      (validated.data.launchAtLogin && this.state.silentLaunch !== validated.data.silentLaunch)
    const themeChanged = this.state.theme !== validated.data.theme
    const shortcutsChanged =
      this.state.selectionTriggerMode !== validated.data.selectionTriggerMode ||
      JSON.stringify(this.state.shortcuts) !== JSON.stringify(validated.data.shortcuts)
    const excludedAppsChanged =
      JSON.stringify(this.state.excludedApps) !== JSON.stringify(validated.data.excludedApps)
    // 先原子落盘，确认写盘成功后再提交内存状态，防止磁盘失败导致内存与磁盘状态分叉
    this.persistAtomic(validated.data)
    this.state = validated.data

    if (launchAtLoginChanged) {
      this.onLaunchAtLoginChanged?.(this.state.launchAtLogin, this.state.silentLaunch)
    }

    if (themeChanged) {
      this.onThemeChanged?.(this.state.theme)
    }

    if (shortcutsChanged) {
      this.onShortcutsChanged?.({
        selectionTriggerMode: this.state.selectionTriggerMode,
        shortcuts: { ...this.state.shortcuts },
      })
    }

    if (excludedAppsChanged) {
      this.onExcludedAppsChanged?.([...this.state.excludedApps])
    }

    this.onRuntimeConfigChanged?.(this.getRuntimeConfigView())
    return this.getSettingsView()
  }

  private mergeProfiles(
    incoming: ModelProfileInput[],
    existing: ModelProfile[],
    secrets: Record<string, SecretRecord>,
  ): ModelProfile[] {
    const seenIds = new Set<string>()
    const existingById = new Map(existing.map((profile) => [profile.id, profile]))
    const merged: ModelProfile[] = []

    for (const input of incoming) {
      if (seenIds.has(input.id)) {
        throw new GlossaeError('E_MODEL_PROFILE_INVALID', `模型档案标识重复: ${input.id}`)
      }
      seenIds.add(input.id)

      const profileErr = validateModelProfileInput(input)
      if (profileErr) {
        throw new GlossaeError(profileErr.code, profileErr.message)
      }
      assertSafeServiceBaseUrl(input.baseUrl, 'E_MODEL_PROFILE_INVALID')

      const prev = existingById.get(input.id)
      let apiKeyRef = prev ? prev.apiKeyRef : `secret_${randomUUID()}`
      if (prev) {
        const prevOrigin = safeOrigin(prev.baseUrl)
        const nextOrigin = safeOrigin(input.baseUrl)
        // 修改既有档案的 baseUrl origin 或协议时强制解绑并清除旧密钥引用，防止旧密钥被转发至新地址
        if (prevOrigin !== nextOrigin || prev.protocol !== input.protocol) {
          delete secrets[prev.apiKeyRef]
          apiKeyRef = `secret_${randomUUID()}`
        }
      }
      merged.push({
        ...input,
        apiKeyRef,
      })
    }

    // 清理被删除档案的密钥密文记录
    for (const prev of existing) {
      if (!seenIds.has(prev.id)) {
        delete secrets[prev.apiKeyRef]
      }
    }

    return merged
  }

  private loadOrInitialize(): PersistedSettings {
    if (!fs.existsSync(this.settingsPath)) {
      const defaults = createDefaultPersistedSettings()
      this.persistAtomic(defaults)
      return defaults
    }

    let rawText: string
    try {
      rawText = fs.readFileSync(this.settingsPath, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // 瞬时文件锁、权限受限或句柄耗尽属于读取 I/O 异常，启用只读保护锁严禁以空白默认值覆写原文件与密钥
      this.loadReadOnly = true
      this.logger?.warn('settings', {
        code: 'E_STORE_CORRUPT',
        message: `读取 settings.json 遭遇文件系统异常（${code ?? 'IO_ERROR'}），已启用只读保护并在内存回退默认配置`,
      })
      return createDefaultPersistedSettings()
    }

    try {
      const rawJson: unknown = JSON.parse(rawText)
      const rawVersion =
        typeof rawJson === 'object' &&
        rawJson !== null &&
        typeof (rawJson as Record<string, unknown>).configVersion === 'number'
          ? ((rawJson as Record<string, unknown>).configVersion as number)
          : null
      if (rawVersion !== null && rawVersion > CURRENT_CONFIG_VERSION) {
        // 遇到更高版本配置文件时先留存只读备份，标记运行期只读锁并在内存回退默认值，严禁覆写磁盘高版本配置
        this.futureVersionReadOnly = true
        let backedUp = false
        try {
          const ts = new Date().toISOString().replace(/[:.]/g, '-')
          const backupPath = path.join(
            this.userDataDir,
            `settings.future-v${rawVersion}-${ts}.json`,
          )
          fs.copyFileSync(this.settingsPath, backupPath)
          try {
            fs.chmodSync(backupPath, 0o600)
          } catch {
            // ignore chmod error on Windows
          }
          backedUp = true
        } catch {
          backedUp = false
        }
        this.logger?.warn('settings', {
          code: 'E_STORE_CORRUPT',
          message: backedUp
            ? `检测到更高版本的 settings.json (v${rawVersion} > v${CURRENT_CONFIG_VERSION})，已备份原文件并仅在内存回退默认配置（保留磁盘原文件）`
            : `检测到更高版本的 settings.json (v${rawVersion} > v${CURRENT_CONFIG_VERSION}) 且备份失败，已保持原文件不动并仅在内存加载默认配置`,
        })
        return createDefaultPersistedSettings()
      }
      const migrated = migrateSettingsObject(rawJson)
      const parsed = persistedSettingsSchema.safeParse(migrated)
      if (parsed.success) {
        // 兜底清理悬空 activeProfileId，防止启动后所有模型调用与故障转移失效
        const cleanData: PersistedSettings =
          parsed.data.activeProfileId &&
          !parsed.data.profiles.some((p) => p.id === parsed.data.activeProfileId)
            ? { ...parsed.data, activeProfileId: parsed.data.profiles[0]?.id ?? null }
            : parsed.data
        // 如果发生了版本迁移，独立捕获回写异常，避免瞬时文件锁或磁盘满导致合法配置与加密密钥被重置
        if (
          typeof rawJson === 'object' &&
          rawJson !== null &&
          (rawJson as Record<string, unknown>).configVersion !== cleanData.configVersion
        ) {
          try {
            this.persistAtomic(cleanData)
          } catch (writeErr) {
            this.logger?.warn('settings', {
              code: 'E_STORE_CORRUPT',
              message: `迁移后的 settings.json 写回磁盘失败，已保留内存中已迁移配置与密钥：${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
            })
          }
        }
        return cleanData
      }
      // 单字段不合规时尽量逐顶层字段挽救合法配置与加密密钥，避免因局部字段异常清空全部 secrets
      const salvaged = salvagePartialSettings(migrated)
      if (salvaged) {
        const backedUp = this.backupCorruptSettings()
        if (backedUp) {
          try {
            this.persistAtomic(salvaged)
          } catch {
            // 目录只读等写入受阻时保留内存中挽救出的有效配置与密钥
          }
        } else {
          // 损坏原文件备份受阻时启用只读保护，防止运行期首次写入无备份覆写原配置与加密密钥
          this.loadReadOnly = true
        }
        return salvaged
      }
    } catch {
      // 解析失败时备份损坏文件并加载默认设置
    }

    const backedUp = this.backupCorruptSettings()
    const defaults = createDefaultPersistedSettings()
    if (backedUp) {
      try {
        this.persistAtomic(defaults)
      } catch (writeErr) {
        this.logger?.warn('settings', {
          code: 'E_STORE_CORRUPT',
          message: `写入默认 settings.json 失败，已在内存回退默认配置：${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
        })
      }
    } else {
      // 损坏原文件备份受阻时启用只读保护，确保后续 settings:update / setActiveSearchEngineIfUnset 遵守保留原文件承诺
      this.loadReadOnly = true
    }
    return defaults
  }

  private backupCorruptSettings(): boolean {
    const backedUp = backupCorruptFileSync(this.settingsPath, 'settings')
    this.logger?.warn('settings', {
      code: 'E_STORE_CORRUPT',
      message: backedUp
        ? 'settings.json 校验失败，已备份并重置为默认值'
        : 'settings.json 校验失败且备份受阻，已保留原文件仅在内存回退默认配置',
    })
    return backedUp
  }

  private persistAtomic(settings: PersistedSettings): void {
    if (this.futureVersionReadOnly) {
      throw new GlossaeError(
        'E_STORE_CORRUPT',
        '检测到更高版本的 settings.json，为防止降级覆盖已拒绝写入，请升级 Glossae 后再修改设置',
      )
    }
    if (this.loadReadOnly) {
      throw new GlossaeError(
        'E_STORE_CORRUPT',
        '启动读取 settings.json 时发生文件系统异常，为防止覆写原配置与密钥已暂停写入，请检查文件权限后重启',
      )
    }
    const content = `${JSON.stringify(settings, null, 2)}\n`
    atomicWriteFileSync(this.settingsPath, content)
  }

  private createDefaultKnowledgeStatus(): KnowledgeStatus {
    return {
      jsonlPath: path.join(this.userDataDir, 'glossary.jsonl'),
      jsonlOk: true,
      draftStoreOk: true,
      sinkRetryOk: true,
      sqliteEnabled: this.state.knowledge.sqlite.enabled,
      sqlitePath: path.join(this.userDataDir, 'glossary.db'),
      indexVersion: 0,
      entryCount: 0,
      draftCount: 0,
      incompleteSinkCount: 0,
      lastRebuiltAt: null,
    }
  }
}

/**
 * 设置版本号幂等迁移入口：按版本号顺序升级旧配置。
 * 当前版本为 v1，预留清晰迁移管线以便后续版本无损演进。
 */
export function migrateSettingsObject(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return raw
  }

  const defaults = createDefaultPersistedSettings()
  const obj = { ...(raw as Record<string, unknown>) }
  const version = typeof obj.configVersion === 'number' ? obj.configVersion : 0

  // 兼容已有 v1 配置文件，无损补齐新增的 selectionTriggerMode 与 shortcuts.triggerToolbar
  const rawShortcuts =
    typeof obj.shortcuts === 'object' && obj.shortcuts !== null && !Array.isArray(obj.shortcuts)
      ? (obj.shortcuts as Record<string, unknown>)
      : {}

  const normalizedShortcuts = {
    ...defaults.shortcuts,
    ...rawShortcuts,
    triggerToolbar:
      typeof rawShortcuts.triggerToolbar === 'string' && rawShortcuts.triggerToolbar.trim()
        ? rawShortcuts.triggerToolbar
        : DEFAULT_TRIGGER_TOOLBAR_SHORTCUT,
  }

  const normalizedSelectionTriggerMode =
    obj.selectionTriggerMode === 'both' ||
    obj.selectionTriggerMode === 'hotkey' ||
    obj.selectionTriggerMode === 'auto'
      ? obj.selectionTriggerMode
      : defaults.selectionTriggerMode

  const normalizedStreamOutput =
    typeof obj.streamOutput === 'boolean' ? obj.streamOutput : defaults.streamOutput

  const normalizedSilentLaunch =
    typeof obj.silentLaunch === 'boolean' ? obj.silentLaunch : defaults.silentLaunch

  const normalizedDeepThinking =
    typeof obj.deepThinking === 'boolean' ? obj.deepThinking : defaults.deepThinking

  const normalizedAnswerLanguage =
    typeof obj.answerLanguage === 'string' && obj.answerLanguage.trim()
      ? obj.answerLanguage.trim()
      : defaults.answerLanguage

  const rawKnowledge =
    typeof obj.knowledge === 'object' && obj.knowledge !== null && !Array.isArray(obj.knowledge)
      ? (obj.knowledge as Record<string, unknown>)
      : {}
  const normalizedKnowledge = {
    ...defaults.knowledge,
    ...rawKnowledge,
    autoApproveHighConfidence:
      typeof rawKnowledge.autoApproveHighConfidence === 'boolean'
        ? rawKnowledge.autoApproveHighConfidence
        : defaults.knowledge.autoApproveHighConfidence,
  }

  if (version < 1) {
    return {
      ...defaults,
      ...obj,
      answerLanguage: normalizedAnswerLanguage,
      silentLaunch: normalizedSilentLaunch,
      selectionTriggerMode: normalizedSelectionTriggerMode,
      streamOutput: normalizedStreamOutput,
      deepThinking: normalizedDeepThinking,
      knowledge: normalizedKnowledge,
      shortcuts: normalizedShortcuts,
      configVersion: CURRENT_CONFIG_VERSION,
    }
  }

  return {
    ...obj,
    answerLanguage: normalizedAnswerLanguage,
    silentLaunch: normalizedSilentLaunch,
    selectionTriggerMode: normalizedSelectionTriggerMode,
    streamOutput: normalizedStreamOutput,
    deepThinking: normalizedDeepThinking,
    knowledge: normalizedKnowledge,
    shortcuts: normalizedShortcuts,
  }
}

function safeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase()
  } catch {
    return rawUrl.trim().toLowerCase()
  }
}

/**
 * 当 settings.json 可解析为对象但个别字段校验失败时，逐顶层字段尝试保留通过校验的合法字段
 * （特别是 profiles 与 secrets 加密密钥），仅对损坏字段回退默认值。
 */
function salvagePartialSettings(raw: unknown): PersistedSettings | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null
  }
  const source = raw as Record<string, unknown>
  const defaults = createDefaultPersistedSettings()
  const candidate: Record<string, unknown> = { ...defaults }
  let salvagedAny = false

  const keys = Object.keys(defaults) as Array<keyof PersistedSettings>
  for (const key of keys) {
    if (key === 'configVersion' || !(key in source)) continue
    const probe = { ...defaults, [key]: source[key] }
    const checked = persistedSettingsSchema.safeParse(probe)
    if (checked.success) {
      candidate[key] = checked.data[key]
      salvagedAny = true
    }
  }

  if (!salvagedAny) return null
  const finalCheck = persistedSettingsSchema.safeParse(candidate)
  if (!finalCheck.success) return null
  const data = finalCheck.data
  if (data.activeProfileId && !data.profiles.some((p) => p.id === data.activeProfileId)) {
    return { ...data, activeProfileId: data.profiles[0]?.id ?? null }
  }
  return data
}
