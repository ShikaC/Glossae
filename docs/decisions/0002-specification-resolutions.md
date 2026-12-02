# ADR 0002：项目说明书 1.4 冲突收口

- 状态：已采纳
- 日期：2026-11-30
- 关联：`PROJECT-SPEC.md` 6.1、6.3、6.5、6.7、7.1、7.2、8.2、8.5、8.13、9.1、9.2、13.3

## 背景

项目说明书 1.3 已覆盖主要产品行为，但实现前审计发现若干会改变运行时状态的冲突：语境构建与结果面板时序、截图 OCR 的会话作用域、草稿修订查找、失败重试状态、停用写入目标、`core/capture` 的纯度、审核界面载体与语境预算分配。

## 决策

1. 结果面板在动作点击后立即出现。主进程并行完成语境构建；L2 最多等待 1.5 秒。L2 在期限内完成则并入最终快照；超时按 L2 失败处理，禁用 L2 继续请求，并在回答中记录 `degradedReasons = ['contextTimeout']`。`toolbar:run` 后语境进入请求态，`context:update` 返回 `E_CONTEXT_FROZEN`；最终快照在模型请求启动前冻结，迟到的 L2 结果不改变该请求。
2. 所有模型请求由主进程启动。`toolbar:run`、`capture:explain`、`search:explainPage` 与 `result:followUp` 只向主进程发送意图；主进程创建 `requestId`、打开或绑定结果面板，并在 `result:ready` 后推送 `ai:started`、`ai:delta`、`ai:done` 或 `ai:error`。
3. 审核界面使用独立审核窗口。窗口默认 720×720，最小 560×520，单实例，一次绑定一个草稿；主进程在窗口加载后通过 `draft:init` 通知当前草稿标识。审核窗口可以发送 `app:getRuntimeConfig`、`draft:get`、`draft:update`、`draft:reject`、`knowledge:getEntry`、`knowledge:approve`、`knowledge:reject`、`knowledge:retrySink`、`knowledge:stopRetry`、`knowledge:getSinkStatus` 与 `settings:open`。
4. 语境预算按 L0 → L1 窗口标题 → L3 链接 → L2 前后文 → L4 正文摘录的顺序贪心分配。L0 不截断；每层在剩余预算内完整保留，超出时按 70% 头段与 30% 尾段截断，后续层不再分配。预算分配使用 `estimateTokens` 估算。
5. 截图 OCR 确认后的文本覆盖当前 `CaptureSession` 的内存副本，供本次请求及同一会话的后续重试使用；副本随 `CaptureSession` 释放，不写入草稿、术语库或磁盘。该语义等价于只作用于当前截图会话。
6. `draft:createRevision` 首次查找只接受 `sourceRequestId = requestId` 且状态为 `draft` 的草稿；`approved`、`partial`、`failed`、`written` 与 `rejected` 不参与复用。
7. 草稿重试按实际目标结果迁移：全部启用目标成功为 `written`；JSONL 成功且部分可选目标失败为 `partial`；JSONL 失败为 `failed`。
8. `sink-retry.json` 与 `SinkReport` 只包含确认写入时已启用的目标。JSONL 始终在目标集合中；Obsidian 与 SQLite 停用时不产生 `disabled` 状态，也不计入报告分母。
9. `core/capture` 只保留截图会话、显示器几何、矩形计算、整屏模式与校验等纯逻辑。`desktopCapturer`、裁剪、跨屏图像合成与覆盖层生命周期由 `main/platform/capture` 实现。
10. “解释图片”和“解释当前页面”复用 `explain` 动作；入口差异由 `ContextSnapshot.origin` 与界面标题表达，不新增 `ModelActionId`。
11. `result:ready` 超时、`result:close` 与新的首轮 `result:open` 释放整个对话的语境、截图快照与关联 `CaptureSession`；追问只替换当前展示请求，保留首轮快照、历史回答与截图会话。
12. “解释当前页面”的正文抓取与结果面板打开并行进行，不等待 `result:ready`；`result:ready` 只控制 `ai:*` 事件，模型请求在握手完成且快照冻结后启动。
13. 审核字段使用单一校验表：术语 1–80 字符、核心含义 1–4,000 字符、要点最多 12 条且合计不超过 4,000 字符、证据片段最多 2,000 字符；`merge` 必须有命中条目，`create` 与既有条目同键时必须提供不同领域。确认时按最终去重键再次查重。
14. `drafts.jsonl` 按 `id` latest-wins，容量按唯一 id 计数；保留期清理与 `draft:purge` 使用原子重写；`draft:purge` 只删除 `written` 与 `rejected`。`DraftEntry.sinkTargets` 冻结目标集合，`sink-retry.json` 损坏时按草稿与 JSONL 最新快照重建意图。
15. `ResultContextView` 增加 `preparation`、`preparationReason`、`estimatedInputTokens`、`segmentCount` 与 `ocrText`；`AiStartedPayload` 携带最终估算与降级原因，`AiDeltaPayload` 增加 `progress` 类型。结果面板重载后先重新握手，再重发 `ai:done` 或 `ai:error`；主进程不调用 `result:retry`。
16. 多显示器截图以 `capture:complete` 的发送窗口作为本次抓取 owner；拖拽、确认与合成期间不切换承载层，抓取结果只发回 owner，owner 销毁时取消抓取并释放会话。
17. 非设置窗口（`toolbar`、`result`、`search`、`knowledge`、`review`、`capture`）通过 `app:getRuntimeConfig` 获取只读 `RuntimeConfigView`，并监听 `app:runtimeConfigChanged` 同步语言、主题、快捷键、模型就绪状态、搜索引擎列表与知识库模板预览配置；`settings:get` 仍限定给 `settings` 窗口，`secrets`、`apiKeyRef` 与 `apiKeyLastFour` 保持与非设置窗口隔离。
18. `ai:cancel` 与结果面板重载中断统一设置 `AnswerPayload.interrupted = true` 并通过 `ai:done` 下发，跳过自动草稿创建（`draft:create`），且允许通过 `result:retry` 重新发起请求并清除 `interrupted`；`ResultContextView.preparationReason` 增加 `'contextL2'` 表示 L2 采集等待状态。
19. 实现前第四轮审计收口：`settings` 发送方白名单补齐 `clipboard:writeText` 以支持设置页“复制模板”；`ContextBuilding` 或 `Requesting` 阶段尚无文本时取消所下发的 `interrupted = true` 占位 `AnswerPayload` 使用选区/页面标题、动作默认 `kind`、空 `coreMeaning` 与 `confidence = 'low'`，且 `coreMeaning` 为空时禁用“更新术语”；链接抓取文档模式（`origin = 'link'`）跳过 L2 条带采集以保持准备态唯一；仓库从首个提交起按公开开源项目维护。
20. 悬浮工具栏触发增强：`AppSettings` 新增 `selectionTriggerMode`（`'both' | 'hotkey' | 'auto'`，默认 `'both'`）与 `shortcuts.triggerToolbar`（默认 `'CommandOrControl+Shift+E'`），支持自动划词与快捷键主动呼出并存；快捷键呼出优先读取当前选区，读取为空时尝试模拟复制并恢复原剪贴板，既有设置文件通过幂等迁移无损补齐默认值。
21. 结果面板交互与流式配置收口（M1a 实机验收）：结果面板默认使用普通窗口层级（切至其他应用时自然退至后台保留会话），标题栏提供一键置顶切换（`result:setPinned`）；去掉“追问”折叠按钮，直接在底部常驻聊天输入框（首次出现仍以 `showInactive()` 保持原应用焦点，点击输入框后再聚焦）；新增 `AppSettings.streamOutput`（默认 `true`），允许用户在设置页切换流式输出或整段完成后展示，并将 JSON 契约中的 `coreMeaning` 置为首个字段加速首字上屏；结果面板操作精简为保留“定位原文”（支持 `result:revealSource { mode: 'activate', locateInPage: true }`，切回来源窗口并触发 `Cmd/Ctrl+F` 粘贴证据跳转）及流式中的“取消”/可重试时的“重试”，界面移除冗余的“复制”与“回到原文”按钮；macOS 入口提前隐藏 Dock 并配置 `LSUIElement: true` 实现纯状态栏静默驻留；所有透明浮层移除外投影以消除多余视觉干扰。
22. 知识库设置界面去代码化与 Obsidian 导出定位：设置页“知识库”默认面向普通阅读用户展示已收录词条、待审核词条与待审核保留时长，将存储路径、子目录与 Markdown 格式示例折叠至“高级导出与存储选项”；M4 知识库阶段默认在应用内查看、审核与检索词条，并在知识库页面提供按需“导出到 Obsidian”及可选的“收录时自动同步到 Obsidian”。
23. 流式全字段增量解析、工具栏按钮视觉统一与模型使用量统计：结果面板流式解析从单一 `coreMeaning` 升级为 `coreMeaning` → `keyPoints` → `evidenceSpan` 全字段逐字增量渲染（并支持纯文本安全回退），消除中途停顿感；悬浮工具栏移除单一蓝底主按钮，全部动作按钮保持统一视觉风格；新增 `<userData>/model-usage.json` 聚合统计存储、`ModelProfile.pricing` 可选每百万 Token 单价、`model:getUsage` / `model:resetUsage` 通道，以及 OpenAI（含 `stream_options.include_usage` 400 自动降级）与 Anthropic 双协议真实 usage 捕获（无 usage 上报时回退本地字符估算），在设置页“模型”分区展示当前模型请求次数、输入/输出/总 Token、累计费用与最近使用时间。

## 结果

- 首次请求、追问、截图解释与页面解释共享同一主进程请求管线，renderer 不持有完整语境快照。
- 结果面板可以立即出现，L2 超时不会无限阻塞模型请求。
- 停用写入目标不会制造未定义状态；重试与报告的分母明确。
- `core` 保持可测试的纯逻辑，平台截图与合成留在可替换的适配器中。
- 非设置窗口拥有最小只读配置通道且不暴露凭据与密钥末四位；取消与重载中断拥有统一的恢复与草稿边界。

## 验证

- 单元测试覆盖语境预算分配、OCR 版本与覆盖规则、草稿状态迁移与停用目标。
- 契约测试覆盖 `app:getRuntimeConfig`、`app:runtimeConfigChanged`、`result:followUp`、`draft:init`、`result:ready`、`draft:purge`、`search:show`、`knowledge:rebuild`、`capture:ocrResult`、`AiDeltaPayload.progress` 与 sender 白名单。
- 集成测试覆盖首次请求、追问、L2 超时与权限缺失、结果面板重载、取消与中断重试、自动草稿跳过、运行时配置广播、关闭、审核窗口生命周期、审核字段校验、草稿 latest-wins 与 purge、截图承载层切换与 sink 重放。
