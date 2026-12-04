import { resolveUiLanguage } from '@contracts/facade'
import type { ResolvedUiLanguage, UiLanguageSetting } from '@contracts/types'

/**
 * 渲染层双语（简体中文 / English）文案字典与解析辅助。
 * 语言跟随系统规则（AC-35）直接复用 @contracts/facade 的 resolveUiLanguage。
 */

export interface Messages {
  app: {
    name: string
    tagline: string
    loading: string
    save: string
    saved: string
    cancel: string
    delete: string
    add: string
    edit: string
    copy: string
    copied: string
    test: string
    close: string
  }
  nav: {
    general: string
    model: string
    context: string
    search: string
    knowledge: string
    conversations: string
    shortcuts: string
    about: string
  }
  onboarding: {
    title: string
    description: string
    privacyNote: string
    complete: string
    skip: string
    accessibility: string
    screenRecording: string
    requestPermission: string
  }
  general: {
    language: string
    languageSystem: string
    languageZh: string
    languageEn: string
    theme: string
    themeSystem: string
    themeLight: string
    themeDark: string
    translationTarget: string
    launchAtLogin: string
    silentLaunch: string
    singleInstance: string
    singleInstanceAlwaysOn: string
    excludedApps: string
    excludedAppsHint: string
  }
  model: {
    activeProfile: string
    noActiveProfile: string
    profilesTitle: string
    addProfile: string
    emptyProfiles: string
    name: string
    protocol: string
    baseUrl: string
    baseUrlHintOpenAI: string
    baseUrlHintAnthropic: string
    modelName: string
    apiKey: string
    apiKeyStored: string
    apiKeyNotSet: string
    apiKeyPlaceholder: string
    clearApiKey: string
    contextWindow: string
    maxOutputTokens: string
    temperature: string
    vision: string
    jsonMode: string
    testConnection: string
    saveFirstToTest: string
  }
  context: {
    budgetTokens: string
    enableWindowTitle: string
    enableSurrounding: string
    enableUrl: string
    enableDocument: string
    ocrLanguages: string
  }
  search: {
    enginesTitle: string
    defaultEngine: string
    unsetDefault: string
    customName: string
    customTemplate: string
    addEngine: string
    testTemplate: string
    clearData: string
    enabled: string
    setDefault: string
  }
  knowledge: {
    jsonlPath: string
    sqliteStatus: string
    obsidianEnabled: string
    obsidianVault: string
    pickVault: string
    obsidianFolder: string
    obsidianTemplate: string
    templatePreview: string
    copyTemplate: string
    draftRetentionDays: string
    rebuildIndex: string
    entriesCount: string
    draftsCount: string
  }
  shortcuts: {
    capture: string
    closePanel: string
  }
  about: {
    version: string
    license: string
    openUserData: string
    openLogs: string
    openRepository: string
  }
  skeleton: {
    milestoneBadge: string
    runtimeConfigTitle: string
    languageLabel: string
    themeLabel: string
    modelReady: string
    modelUnconfigured: string
    openSettings: string
  }
}

const ZH_CN: Messages = {
  app: {
    name: 'Glossae',
    tagline: '桌面阅读助手',
    loading: '正在加载配置…',
    save: '保存更改',
    saved: '已保存',
    cancel: '取消',
    delete: '删除',
    add: '添加',
    edit: '编辑',
    copy: '复制',
    copied: '已复制',
    test: '测试',
    close: '关闭',
  },
  nav: {
    general: '通用',
    model: '模型',
    context: '语境',
    search: '搜索',
    knowledge: '知识库',
    conversations: '会话管理',
    shortcuts: '快捷键',
    about: '关于',
  },
  onboarding: {
    title: '欢迎使用 Glossae',
    description: '首次使用建议检查系统权限并配置模型。你可以先跳过，后续随时在设置页完成。',
    privacyNote:
      '隐私边界：密钥加密保存在本机，截图默认仅驻留内存，L2 选区前后文可在此处或设置页随时关闭。',
    complete: '完成引导',
    skip: '暂时跳过',
    accessibility: '辅助功能权限',
    screenRecording: '屏幕录制权限',
    requestPermission: '前往授权',
  },
  general: {
    language: '界面语言',
    languageSystem: '跟随系统',
    languageZh: '简体中文',
    languageEn: 'English',
    theme: '主题外观',
    themeSystem: '跟随系统',
    themeLight: '浅色',
    themeDark: '深色',
    translationTarget: '翻译目标语言',
    launchAtLogin: '开机自启',
    silentLaunch: '静默启动',
    singleInstance: '单实例保护',
    singleInstanceAlwaysOn: '始终开启（只读）',
    excludedApps: '排除应用列表',
    excludedAppsHint: '选中这些应用中的文字时，悬浮工具栏保持隐藏。',
  },
  model: {
    activeProfile: '当前使用模型',
    noActiveProfile: '未选择模型',
    profilesTitle: '模型列表',
    addProfile: '新增模型',
    emptyProfiles: '尚未配置模型。点击“新增模型”添加 OpenAI 兼容或 Anthropic 模型服务。',
    name: '模型名称',
    protocol: '协议类型',
    baseUrl: '服务地址',
    baseUrlHintOpenAI: '填写 API 根地址，可包含 /v1',
    baseUrlHintAnthropic: '填写服务根地址，请勿包含 /v1',
    modelName: '模型 ID',
    apiKey: 'API 密钥',
    apiKeyStored: '已保存（末四位：••••',
    apiKeyNotSet: '未配置密钥',
    apiKeyPlaceholder: '输入新密钥（仅加密保存在本机）',
    clearApiKey: '清除密钥',
    contextWindow: '上下文窗口',
    maxOutputTokens: '最大输出',
    temperature: '采样温度',
    vision: '支持视觉识图能力',
    jsonMode: '启用 OpenAI JSON 模式',
    testConnection: '测试连接',
    saveFirstToTest: '保存后即可直接测试连接',
  },
  context: {
    budgetTokens: '默认语境预算 (tokens)',
    enableWindowTitle: 'L1：收集来源应用与窗口标题',
    enableSurrounding: 'L2：收集选区前后文（需屏幕录制权限）',
    enableUrl: 'L3：收集页面链接',
    enableDocument: 'L4：收集正文内容',
    ocrLanguages: 'OCR 识别语言（逗号分隔）',
  },
  search: {
    enginesTitle: '搜索引擎列表',
    defaultEngine: '默认搜索引擎',
    unsetDefault: '未选择（首次搜索时询问）',
    customName: '自定义引擎名称',
    customTemplate: '搜索模板（须包含 {query}）',
    addEngine: '添加自定义引擎',
    testTemplate: '校验模板',
    clearData: '清除搜索会话数据',
    enabled: '启用',
    setDefault: '设为默认',
  },
  knowledge: {
    jsonlPath: 'JSONL 真相源路径',
    sqliteStatus: 'SQLite FTS5 索引',
    obsidianEnabled: '启用 Obsidian 笔记视图写入',
    obsidianVault: 'Obsidian Vault 路径',
    pickVault: '选择目录',
    obsidianFolder: 'Vault 内子目录（支持 {{domain}}）',
    obsidianTemplate: '文件名模板（须含 {{term}} 且为 .md）',
    templatePreview: 'Markdown 模板预览（只读）',
    copyTemplate: '复制模板',
    draftRetentionDays: '草稿保留天数',
    rebuildIndex: '重建 SQLite 索引',
    entriesCount: '已收录条目',
    draftsCount: '待审核草稿',
  },
  shortcuts: {
    capture: '全局截图',
    closePanel: '关闭面板',
  },
  about: {
    version: '当前版本',
    license: '开源许可证',
    openUserData: '打开数据目录',
    openLogs: '打开日志目录',
    openRepository: '访问开源仓库',
  },
  skeleton: {
    milestoneBadge: 'M0 窗口骨架',
    runtimeConfigTitle: '只读运行时配置（不含密钥）',
    languageLabel: '界面语言',
    themeLabel: '当前主题',
    modelReady: '已配置可用模型',
    modelUnconfigured: '尚未配置可用模型',
    openSettings: '打开设置',
  },
}

const EN_US: Messages = {
  app: {
    name: 'Glossae',
    tagline: 'Desktop Reading Assistant',
    loading: 'Loading configuration…',
    save: 'Save Changes',
    saved: 'Saved',
    cancel: 'Cancel',
    delete: 'Delete',
    add: 'Add',
    edit: 'Edit',
    copy: 'Copy',
    copied: 'Copied',
    test: 'Test',
    close: 'Close',
  },
  nav: {
    general: 'General',
    model: 'Models',
    context: 'Context',
    search: 'Search',
    knowledge: 'Knowledge',
    conversations: 'Conversations',
    shortcuts: 'Shortcuts',
    about: 'About',
  },
  onboarding: {
    title: 'Welcome to Glossae',
    description:
      'Review system permissions and add a model to get started. You can skip now and configure later.',
    privacyNote:
      'Privacy: API keys are encrypted locally, screenshots remain in memory by default, and L2 surrounding context can be toggled anytime.',
    complete: 'Finish Setup',
    skip: 'Skip for Now',
    accessibility: 'Accessibility',
    screenRecording: 'Screen Recording',
    requestPermission: 'Grant Access',
  },
  general: {
    language: 'Interface Language',
    languageSystem: 'Follow System',
    languageZh: '简体中文',
    languageEn: 'English',
    theme: 'Theme',
    themeSystem: 'Follow System',
    themeLight: 'Light',
    themeDark: 'Dark',
    translationTarget: 'Translation Target Language',
    launchAtLogin: 'Launch at Login',
    silentLaunch: 'Silent Launch',
    singleInstance: 'Single Instance',
    singleInstanceAlwaysOn: 'Always Enabled (Read-only)',
    excludedApps: 'Excluded Applications',
    excludedAppsHint: 'Toolbar stays hidden when selecting text inside these apps.',
  },
  model: {
    activeProfile: 'Active Model',
    noActiveProfile: 'No active model',
    profilesTitle: 'Models',
    addProfile: 'Add Model',
    emptyProfiles:
      'No models yet. Click "Add Model" to configure an OpenAI-compatible or Anthropic endpoint.',
    name: 'Model Name',
    protocol: 'Protocol',
    baseUrl: 'Base URL',
    baseUrlHintOpenAI: 'API root URL (may include /v1)',
    baseUrlHintAnthropic: 'Service root URL (omit /v1)',
    modelName: 'Model ID',
    apiKey: 'API Key',
    apiKeyStored: 'Saved (last 4: ••••',
    apiKeyNotSet: 'No API key set',
    apiKeyPlaceholder: 'Enter new API key (encrypted locally)',
    clearApiKey: 'Clear Key',
    contextWindow: 'Context Window',
    maxOutputTokens: 'Max Output',
    temperature: 'Temperature',
    vision: 'Supports Vision Input',
    jsonMode: 'Enable OpenAI JSON Mode',
    testConnection: 'Test Connection',
    saveFirstToTest: 'Save to test connection',
  },
  context: {
    budgetTokens: 'Default Context Budget (tokens)',
    enableWindowTitle: 'L1: Collect source app & window title',
    enableSurrounding: 'L2: Collect surrounding text (requires Screen Recording)',
    enableUrl: 'L3: Collect page URL',
    enableDocument: 'L4: Collect full document text',
    ocrLanguages: 'OCR Languages (comma separated)',
  },
  search: {
    enginesTitle: 'Search Engines',
    defaultEngine: 'Default Search Engine',
    unsetDefault: 'Unset (ask on first search)',
    customName: 'Custom Engine Name',
    customTemplate: 'URL Template (must include {query})',
    addEngine: 'Add Custom Engine',
    testTemplate: 'Validate Template',
    clearData: 'Clear Search Session Data',
    enabled: 'Enabled',
    setDefault: 'Set Default',
  },
  knowledge: {
    jsonlPath: 'JSONL Source Path',
    sqliteStatus: 'SQLite FTS5 Index',
    obsidianEnabled: 'Enable Obsidian Markdown View',
    obsidianVault: 'Obsidian Vault Path',
    pickVault: 'Choose Folder',
    obsidianFolder: 'Relative Subfolder (supports {{domain}})',
    obsidianTemplate: 'Filename Template (requires {{term}} and .md)',
    templatePreview: 'Markdown Template Preview (Read-only)',
    copyTemplate: 'Copy Template',
    draftRetentionDays: 'Draft Retention (days)',
    rebuildIndex: 'Rebuild SQLite Index',
    entriesCount: 'Entries',
    draftsCount: 'Pending Drafts',
  },
  shortcuts: {
    capture: 'Global Capture',
    closePanel: 'Close Panel',
  },
  about: {
    version: 'Version',
    license: 'License',
    openUserData: 'Open Data Folder',
    openLogs: 'Open Logs Folder',
    openRepository: 'Open Source Repository',
  },
  skeleton: {
    milestoneBadge: 'M0 Window Skeleton',
    runtimeConfigTitle: 'Read-only Runtime Config (No Secrets)',
    languageLabel: 'Language',
    themeLabel: 'Theme',
    modelReady: 'Active model profile configured',
    modelUnconfigured: 'Model profile not configured',
    openSettings: 'Open Settings',
  },
}

export function getMessages(
  setting: UiLanguageSetting,
  systemLocale?: string | null,
): { locale: ResolvedUiLanguage; t: Messages } {
  const locale = resolveUiLanguage(setting, systemLocale ?? getBrowserLocale())
  return {
    locale,
    t: locale === 'en-US' ? EN_US : ZH_CN,
  }
}

export function getBrowserLocale(): string {
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language
  }
  return 'zh-CN'
}
