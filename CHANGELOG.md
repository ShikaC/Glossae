# Changelog

本项目版本号遵循 [SemVer](https://semver.org/)。应用尚未发布，当前记录仓库文档基线。

## [Unreleased]

### Added

- **主窗口会话工作台与本地会话留档**：将主应用窗口重构为类 LLM 对话工作台（左侧提供“+ 新建会话”、知识库与待审核词条快捷入口、按今天/更早分组的历史会话留档列表与底部统一“设置”入口；右侧支持查看留档图文记录、在主窗口继续多轮对话与联网查证，或无缝切换至知识库与完整设置标签页）；新增 `ConversationArchiveService`（原子写入 `<userData>/conversations.json` 与独立 `<userData>/conversation-assets/` 截图资产，删除会话或清空历史同步清理本地图片，并在常规设置提供留档与图片存储开关）；悬浮结果面板新增“在主窗打开”快捷入口，点击“联网查证”改为追加新对话轮次以完整保留历史记录，并修复短追问气泡异常换行问题。
- **M3 语境采集（L2–L4）、网页抓取、长文分片与混合 AI 联网搜索**：实现纯核心长文标题/段落分片与强制二分算法（10% 重叠）、URL 链接识别、选区/OCR 关键词与裸域名提取及 L2 局部 OCR 上下文锚点定位；实现带 SSRF 内网/回环守卫、8 秒超时与 2MB 上限的安全网页正文抓取适配器（`SafePageFetchAdapter`）及跨模型混合联网搜索适配器（`HybridWebSearchAdapter`，支持 DuckDuckGo 免 Key、SearXNG 自建、Tavily/Brave BYOK 加密密钥，并在 OpenAI/Anthropic 原生联网遇 400/404/422 时按配置自动回退内置检索，且对 OCR/选区中出现的裸域名自动附抓官网简介）；升级主进程语境与请求管线支持 L2 1.5 秒超时自动降级 `contextTimeout`（AC-56）、链接总结（`origin: 'link'`）、搜索窗只读正文抓取（`search:extract`）与“解释当前页面”（`search:explainPage`，失败降级 `pageFetchFailed`）、长文 3 路并发 map-reduce 分段总结（推送 `progress` 进度与中断清理）及一键“联网查证”；全面升级工具栏（总结/总结全文/总结链接与完整 L0–L4 语境卡片）、搜索窗口（抓取预览与解释页面）、截图覆盖层（联网开关）、结果面板（分段进度条、准备态与降级标签、可点击参考来源卡片、追问联网开关与一键“联网查证”）及设置页（混合联网搜索配置与测试）；补齐 M3 单元、集成与 Playwright 真机 Electron 端到端验收测试。
- **M2 截图与本地 OCR**：实现多显示器物理像素截图几何与纯内存 PNG 拼接适配器（`ElectronCaptureAdapter`）、基于 `@gutenye/ocr-node`（PaddleOCR）的纯内存本地 OCR 适配器（`GutenOcrAdapter`）与主进程 `CaptureService`（支持 `imageRevision` / `ocrRevision` 并发版本控制、多覆盖层唯一 owner 校验与销毁清理）；扩展 `RequestPipelineService` 支持视觉/文字双通道（非视觉模型 OCR 可编辑确认后发送、视觉模型 400/415 自动降级至 OCR 文字通道并保留原图供切换模型重试、视觉无 OCR 时标记 `evidenceUnverified` 与 `low` 置信度、结果面板关闭即刻释放内存且零落盘）；新增多显示器截图覆盖层 UI、全局截图快捷键（`CommandOrControl+Shift+G`）与托盘“截图解释”入口，结果面板支持“解释图片”标签、降级/证据提示与可折叠“查看 OCR 文本”；补齐 M2 单元、集成与 Playwright 真机 Electron 端到端验收测试。
- **流式全字段增量渲染、工具栏样式统一与模型使用量统计**：升级结果面板流式解析器支持 `coreMeaning` → `keyPoints` → `evidenceSpan` 全字段逐字实时渲染（含纯文本安全回退），消除中途停顿感；统一悬浮工具栏所有动作按钮视觉样式；新增 `<userData>/model-usage.json` 本地聚合统计、OpenAI/Anthropic 双协议 `usage` 捕获（含 OpenAI `stream_options` 400 自动降级与本地估算兜底）及设置页“模型”分区的当前模型使用量统计卡片与一键清零功能；修复 macOS 上过早调用 `app.dock.hide()` 导致的程序坞图标持续跳动问题。
- **M1b 悬浮搜索窗口基础**：实现独立 `persist:search` 会话分区的 `WebContentsView` 搜索窗口控制器与主进程 `SearchService`（支持首次选引擎持久化、临时切换引擎、停用回退、全部停用跳转设置页、同窗口打开 `target=_blank`、关闭释放视图并恢复 `lastUrl`、加载失败/崩溃错误页重试、搜索页内划词唤醒工具栏、清除独立会话数据与置顶切换）；新增结果面板与搜索窗口非重叠协同定位纯规则；升级悬浮工具栏“搜索”拆分按钮与托盘“显示搜索窗口”入口，并补齐 M1b 单元、集成与 Playwright 真机端到端验收测试。
- **M1a 划词主链路**：接入 `selection-hook` 全局划词监听与 `active-win` 来源窗口/精确激活适配；实现 OpenAI 兼容与 Anthropic Messages 双协议 SSE 流式适配器（含半行缓冲、429 `Retry-After` 重试与 OpenAI `response_format` 400 自动降级）；实现主进程单一权威 `SelectionContextService` 与 `RequestPipelineService`（语境冻结、结果面板 2 秒握手超时、面板重载同步、`ai:cancel` `interrupted=true` 与 `result:retry`、最近 20 轮追问会话、本地 JSON 修复 + 证据校验 + 最多 1 次模型修复重试）；完成悬浮工具栏（含 L0/L1 可编辑语境卡片）与结果面板流式 UI，并补齐单元、契约、集成与 Playwright 真机 Electron E2E 测试。
- **M0 骨架**：建立模块化单体代码结构（`src/core`、`src/contracts`、`src/main`、`src/preload`、`src/renderer`），完成 77 个 IPC 通道 Zod 契约与 7 窗口发送方白名单、设置 schema 与迁移、`safeStorage` 密钥末四位视图与清除、`RuntimeConfigView` 非设置窗口隔离与广播（AC-34）、系统语言跟随与回退（AC-35）、设置窗口完整 UI 与其余 6 窗口骨架，以及单元/契约/集成测试。
- 项目说明书 1.4：统一主进程请求管线与语境就绪语义，新增对话会话与追问历史、独立审核窗口、L2 1.5 秒超时、结果面板握手超时释放、页面正文抓取时序、语境预算贪心分配与 70/30 截断、启用写入目标集合、截图 `imageRevision` / `ocrRevision` 并发控制、草稿修订查找、失败重试状态、错误码分层、IPC sender 白名单与窗口重载同步；拆分 `core` / `contracts` / `main` / `preload` / `renderer` 边界，补齐动作映射、验收项与阶段映射。第二轮收口补充审核字段规则与确认时去重复验、`drafts.jsonl` latest-wins 与 `draft:purge`、`sinkTargets` 与 `sink-retry.json` 损坏重建、结果视图准备态与 `AiDeltaPayload.progress`、结果面板重载握手、截图承载层 owner 规则、发送方矩阵修正与阶段映射更新。第三轮复核补齐 `app:getRuntimeConfig` / `app:runtimeConfigChanged`（`RuntimeConfigView`）、统一 `ai:cancel` 与重载中断的 `interrupted = true` 语义及重试/跳过自动草稿规则，并补充 `ResultContextView.preparationReason = 'contextL2'`。
- 架构决策记录 0001 与规格决策记录 0002：记录模块化单体、主进程单一权威、独立审核窗口、停用写入目标与截图 OCR 会话作用域。
- 项目说明书 1.3：统一 Obsidian frontmatter、截图 OCR 与失败语义、截图生命周期、长文预算、密钥末四位、多显示器截图、语境 L2 默认开启与设置开关、界面语言、当前模型档案、解释当前页面、重试与路由、引擎持久化、审核字段、写入顺序与崩溃恢复、隐私数据流、来源定位与里程碑拆分；补齐 IPC、响应类型、数据模型、错误码与验收项，并收口结果面板就绪/关闭/重试、截图完成时序与主进程合成、多覆盖层发送边界与截图失败分流、语境层更新、JSONL 真相源失败隔离与重放门禁、Obsidian 未托管文件保护、审核窗口加载与修订来源、`knowledge:approve` 状态校验、`knowledge:stopRetry`、草稿时间戳、搜索会话恢复、发送窗口边界与验收阶段映射。
- 项目说明书 1.2：补充 Windows CI artifact 真机验收流程、M1-W 基础验证节点、发布门禁与公开仓库历史策略。
- 开源仓库基础文档：README、贡献指南、安全策略、变更记录与 MIT 许可证。

### Changed

- Windows 真机验收改为固定目录与 Actions artifact 流程，降低重复拉取仓库带来的操作成本。
- 仓库从初始提交起按公开开源项目维护，所有提交遵循 Conventional Commits 与脱敏规范。
