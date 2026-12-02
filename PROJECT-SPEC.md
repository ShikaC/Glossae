# Glossae 项目说明书

| 项 | 内容 |
|---|---|
| 文档版本 | 1.5 |
| 日期 | 2026-12-02 |
| 状态 | 实现基线（冲突已裁决） |
| 许可证 | MIT |
| 适用范围 | 本期交付 |

本文描述 Glossae 本期交付的产品行为、交互规格、技术架构与验收标准，作为实现与评审的共同依据。

**修订记录**

| 版本 | 日期 | 说明 |
|---|---|---|
| 1.0 | 2026-11-29 | 初版实现基线 |
| 1.1 | 2026-11-30 | 裁决窗口停靠、语境预览、长文触发、搜索页选区、引擎全停用、JSONL 合并、流式 JSON、SQLite 策略与双端验证边界；补齐相关 schema 与验收说明 |
| 1.2 | 2026-11-30 | 补充 Windows CI artifact 真机验收流程、M1-W 基础验证节点、发布门禁与公开仓库历史策略 |
| 1.3 | 2026-11-30 | 统一 Obsidian frontmatter、截图 OCR、长文预算、密钥末四位、多显示器截图、界面语言、解释当前页面、重试与路由、引擎持久化、审核字段、崩溃恢复、来源定位与里程碑拆分；补齐 IPC、数据模型、错误码与验收项 |
| 1.4 | 2026-12-01 | 收口实现基线冲突：统一主进程请求管线与语境就绪语义、追问会话与快照所有权、独立审核窗口、语境预算分配、启用写入目标状态、截图 OCR 会话作用域与并发版本、草稿修订查找、失败重试状态、`core/capture` 纯度、动作映射与 IPC 表述；补齐窗口生命周期、sender 白名单、错误分层、验收映射、结果面板握手超时释放与页面正文抓取时序。第二轮复核补齐审核字段规则与确认时去重复验、草稿 latest-wins 与终态清理、`sinkTargets` 与写入意图重建、结果视图准备态与分段进度、结果面板重载、截图承载层 owner、发送方矩阵与错误码收敛。第三轮复核补齐非设置窗口的只读运行时配置接口 `app:getRuntimeConfig` / `app:runtimeConfigChanged`（`RuntimeConfigView`）、统一 `ai:cancel` 与重载中断的 `interrupted = true` 语义及重试/自动草稿规则，并补充 `ResultContextView.preparationReason = 'contextL2'`。第四轮实现前审计收口：`settings` 发送方白名单补齐 `clipboard:writeText` 以支持设置页“复制模板”；明确空输出取消时的 `interrupted` 占位 `AnswerPayload` 与按钮规则、明确 `origin = 'link'` 跳过 L2、修复 9.4 代码块排版，并将 12.3 仓库历史策略统一为从首个提交起即按公开开源项目维护 |
| 1.5 | 2026-12-02 | M1a 实机验收与设置页交互收口：补充悬浮工具栏触发模式（`selectionTriggerMode`）与全局快捷键呼出（`shortcuts.triggerToolbar`）、居中贴近定位（`belowCenter`）、点击外部/按键/切应用自动收起与 macOS 纯菜单栏静默模式（`LSUIElement: true` + `app.dock.hide()`）；结果面板升级为多轮聊天会话样式、默认普通层级 + 标题栏一键置顶（`result:setPinned`）、底部常驻聊天输入框、支持流式输出开关（`streamOutput`）与 `coreMeaning` 优先输出、精简结果操作仅保留“定位原文”（支持 `locateInPage: true` 页内查找）并移除透明浮窗外投影；设置窗口全面低手打化改造（移除“档案”字眼、模型紧凑列表 + 独立弹窗编辑、知识库去代码化并在 M4 明确应用内查看为主 + 按需/自动导出 Obsidian、快捷键按键录制与下拉箭头样式修正） |

**文档约定**

- “必须”表示验收时逐条检查的硬性要求。
- “应当”表示默认做法，出现偏离时需要在实现说明中记录理由。
- “可以”表示实现时可选的增强项。
- 代码标识、字段名、通道名使用英文；界面文案使用中文，并提供英文版本。

---

## 1. 项目概述

### 1.1 背景

阅读论坛、技术文档、论文或 PDF 时，读者会遇到陌生术语、圈层黑话和缩写。把问题复制到另一个聊天窗口，会丢失原文语境，也会打断阅读位置；把整段内容粘贴过去，操作成本偏高。通用模型在缺少语境时容易给出另一个领域的解释。

### 1.2 产品定义

Glossae 是一款面向 macOS 与 Windows 的桌面阅读助手。用户在任意应用中选中文字，点击悬浮工具栏里的动作，就能在当前阅读位置旁边得到一条结合语境的回答。用户也可以框选屏幕区域解释图片或提取文字，或者把整篇文章交给 Glossae 做结构化总结。每条回答都可以经用户审核后写入本地术语库，下一次遇到同一个词时作为先验使用。

### 1.3 核心能力

| 能力 | 说明 |
|---|---|
| 划词即答 | 任意应用中选中文字，悬浮工具栏出现，点击动作即可获得回答 |
| 语境绑定 | 自动收集窗口标题、前后文与链接，减少跨领域误判 |
| 截图识图 | 框选区域后交给视觉模型解释，或提取其中的文字 |
| 长文总结 | 通过链接抓取或剪贴板全文，生成大纲与分节摘要 |
| 术语沉淀 | 回答经用户审核后写入本地术语库，再次解释时复用已有含义 |
| 多模型 | 用户自行填写兼容协议的服务地址、模型与密钥 |
| 内嵌搜索 | 在悬浮窗口内展示搜索结果，当前阅读页面保持原状 |

### 1.4 名称

Glossae 取自拉丁语 glossa 的复数，意为“一组注释或释义”。它对应产品的两条主线：在阅读现场给出释义，并把释义积累成可复用的术语表。

---

## 2. 目标用户与场景

### 2.1 目标用户

- 经常阅读技术社区、论坛与长贴的开发者。
- 需要跨领域阅读的从业者与学习者。
- 阅读论文、报告、PDF 的研究人员与学生。
- 希望统一团队术语口径、沉淀内部词汇的团队。

### 2.2 典型场景

| 场景 | 用户动作 | 期望结果 |
|---|---|---|
| 论坛黑话 | 选中“muse”，点击“解释” | 给出当前版块语境下的含义，并附原文依据 |
| 外文段落 | 选中段落，点击“翻译” | 得到译文，保留原文语气 |
| 长文速读 | 全选文章，点击“总结全文” | 先给整体结论，再给分节要点 |
| 截图提问 | 热键框选报错截图，点击“解释图片” | 结合窗口标题解释图中内容 |
| 图片取字 | 框选图片中的文字，点击“提取文字” | 得到可编辑文本，可继续解释或复制 |
| 术语复习 | 再次解释同一个词 | 优先采用本地术语表中的既有含义 |
| 术语审核 | 结果面板点击“保存” | 打开审核窗口，确认后写入术语库 |

---

## 3. 产品原则

1. **一次点击**：首轮操作由选区或截图触发，用户在工具栏中点击动作即可，无需输入问题。语境卡片在动作点击前可展开检查、逐层开关或编辑，但不增加强制确认步骤；截图 OCR 需要确认的情况除外。
2. **语境先行**：每次请求都由主进程持有可解释的语境快照；文字证据必须能在已启用的语境中找到，图片视觉证据按 `evidenceUnverified` 状态明确标记。
3. **证据可查**：结果面板展示证据片段、置信度与来源，用户能判断答案的可信程度；截图视觉通道没有 OCR 文本时标记“图像证据未校验”并降低置信度。
4. **本地优先**：模型密钥、术语库与日志保存在本机；截图默认只在内存中停留。
5. **单一骨架**：一个 Electron 应用、一套 TypeScript 代码、一套 IPC 契约、一套配置模型。
6. **写入可审**：模型结果先进入待审核状态，用户确认后才写入术语库与外部笔记。
7. **单一权威**：每个业务动作只有一条执行路径；请求、截图、草稿与设置状态由主进程或领域层单一所有者维护，窗口只发送意图并展示结果。
8. **可维护**：纯规则、契约、平台适配与窗口表面分层；新增能力必须同时补齐契约、状态、失败语义与验证，避免在窗口或工具函数中复制业务逻辑。

---

## 4. 范围与平台

### 4.1 本期交付

| 模块 | 交付内容 |
|---|---|
| 应用外壳 | 托盘、单实例、设置窗口、结果面板、搜索窗口、术语库窗口（含待审核与检索）、独立审核窗口、截图覆盖层 |
| 取词 | 任意应用划词监听、来源应用与窗口标题、剪贴板兜底 |
| 工具栏 | 跟随选区出现、动作按钮、应用过滤、全选识别 |
| 文字动作 | 解释、翻译、总结、润色、搜索、复制 |
| 搜索 | 多引擎选择、自定义模板、临时切换、默认引擎、悬浮搜索窗口 |
| 截图 | 区域框选、解释图片、提取文字、复制图片 |
| 长文 | 链接抓取、剪贴板全文、分段总结、进度与取消 |
| 语境 | L0–L4 语境阶梯、预算裁剪、发送前预览 |
| 结果面板 | 多轮聊天会话、结构化回答、证据、置信度、一键置顶、定位原文、保存（M4） |
| 模型 | OpenAI 兼容协议、Anthropic Messages 协议、流式输出、能力档案 |
| 知识库 | 待审核队列、审核后写入、JSONL 源、Obsidian 视图、SQLite 索引、去重合并、术语回灌 |
| 平台 | macOS 14+（Apple Silicon）、Windows 10 22H2+ / Windows 11（x64） |

### 4.2 平台基线

| 平台 | 最低版本 | 架构 | 安装形态 |
|---|---|---|---|
| macOS | 14 Sonoma | arm64 | `.dmg`、`.zip` |
| Windows | 10 22H2（build 19045） | x64 | NSIS 安装包、便携版 |

Windows 真机验收环境在 M1b 完成后提供即可。M1-W 使用 CI 产出的安装包与便携版完成基础冒烟；M2–M4 开发可以并行推进。M5 发布前完成完整冒烟并签字。环境未到位时，相关项目标记为“待验证”。

### 4.3 运行环境

- 应用自带 Electron 运行时，用户无需安装 Node.js。
- 首次启动引导用户完成系统权限授权与模型配置。
- 模型服务由用户提供，Glossae 不内置任何厂商账号体系。

---

## 5. 术语

| 术语 | 含义 |
|---|---|
| 选区 | 用户在一个应用里选中的一段文字 |
| 语境快照 | 一次请求携带的选区、来源应用、窗口标题、前后文、链接与正文 |
| 动作 | 工具栏中的一个可执行项，例如解释、翻译、总结 |
| 核心含义 | 解释动作的主结论；翻译、总结、润色动作在界面上使用各自的标签 |
| 证据片段 | 回答所依据的原文子串，必须能在语境快照中找到 |
| 术语条目 | 写入知识库的一条记录，包含词、领域、核心含义、证据与来源 |
| 写入目标 | 知识库的一个输出端，例如 JSONL、Obsidian、SQLite |
| 模型档案 | 一组服务地址、协议、模型、上下文窗口与能力声明 |

---

## 6. 功能需求

### 6.1 入口

#### 6.1.1 文字划词

**触发**

- 支持三种触发模式（`selectionTriggerMode`）：`both`（默认，自动划词与快捷键同时可用）、`hotkey`（仅快捷键呼出）、`auto`（仅自动划词弹出）。
- 自动划词启用时，`selection-hook` 在任意应用中监听文本选区；快捷键启用时，用户按下全局快捷键（默认 `CommandOrControl+Shift+E`，可在设置中修改）读取当前选区（读取为空时尝试剪贴板兜底并恢复原剪贴板），在当前选区或光标位置旁唤起工具栏。
- 监听到选区后，主进程生成 `SelectionSnapshot`，向工具栏窗口发送 `selection:changed`。
- 工具栏在选区附近出现，默认水平居中贴近选区正下方（`belowCenter`）；靠近屏幕边缘时向内夹紧或翻转至上方；透明无边框且关闭外投影。
- 工具栏以 `showInactive()` 显示（macOS 上采用非激活 `panel` 浮层，出现与点击时保持当前应用焦点，且呼出浮层前静默隐藏未聚焦的后台设置窗口；程序坞图标按内容窗口动态显隐，后台闲置与仅划词工具栏可见时隐藏程序坞图标并保持顶部状态栏常驻）。

**工具栏**

- 默认动作：解释、翻译、总结、润色、搜索、复制；所有动作按钮采用统一视觉风格（默认透明底，悬停时统一高亮，不单独突出某个按钮）。
- 选区达到 2,000 字符（按 Unicode 码点计）时，“总结”按钮切换为“总结全文”；点击后进入文档模式。
- 选区确定后，工具栏同时显示可展开的“语境”卡片摘要。卡片按 L0–L4 展示将要发送的语境层；L0 始终启用且可编辑，加载期间显示只读状态，加载完成后可编辑文本，不可关闭；L1–L4 可以在点击动作前逐层关闭或编辑，文档模式下 L4 固定启用；点击动作时直接使用卡片当前状态发送，不另设强制确认页。
- 搜索按钮右侧带下拉箭头，展开已启用的引擎列表；点击引擎名称后直接执行本次搜索。
- 搜索窗口关闭后，可从搜索按钮下拉的“显示搜索窗口”调用 `search:show` 恢复上次页面；托盘菜单直接调用主进程的显示搜索窗口处理函数。该入口不发起新搜索，也不改变默认引擎。
- 工具栏宽度自适应，超出屏幕时换行或收进“更多”菜单。
- 工具栏先显示基础动作，语境卡片异步填充；L0 可用后动作入口才可点击。
- 点击动作时，主进程立即创建请求记录并打开结果面板；普通文字选区入口的 L2 仍在采集时，主进程最多等待 1.5 秒。L2 在期限内完成则并入最终快照；超时按 L2 失败处理，关闭 L2 后继续请求，并在回答中记录 `degradedReasons = ['contextTimeout']`。最终快照在模型请求启动前写入请求状态并冻结，迟到的 L2 结果只更新会话缓存，不改变该请求。截图入口、链接抓取文档模式（`origin = 'link'`）与“解释当前页面”跳过 L2。L2 因屏幕录制权限缺失而跳过时，不进入 `ContextTimeout`，语境卡片显示授权提示，回答不记录 `contextTimeout`。
- 点击工具栏外部、按 `Esc`、在原应用开始输入、滚动页面、切换前台应用或选区消失时隐藏工具栏；主进程检测到上述外部交互时向工具栏发送 `toolbar:hide { selectionId }`。
- 工具栏自身检测到点击外部或 `Esc` 时发送 `toolbar:dismiss { selectionId }`；主进程校验并隐藏窗口，释放该选区的临时展示状态。页面滚动与选区消失仍以主进程 `toolbar:hide` 为准。
- 选区为空、选区属于 Glossae 外壳窗口（工具栏、结果面板、设置页、术语库窗口等）或来源应用在排除列表中时，工具栏保持隐藏。两个例外：搜索窗口内的网页视图按 6.6 处理；剪贴板兜底成功且剪贴板文本达到文档阈值时，保留“总结全文”入口。
- 工具栏从收到选区到可见的时间上限为 150ms。

**全选识别**

- 用户点击“总结全文”后进入文档模式，结果面板立即打开，并在面板内展示 token 预估与处理方式；正文准备完成后启动请求，不增加额外确认步骤。

**剪贴板兜底**

- `selection-hook` 读取失败且系统授权与目标应用允许模拟输入时，主进程模拟复制快捷键，读取剪贴板，再恢复原剪贴板内容；macOS 安全输入框或 Windows 高完整性窗口阻止模拟输入时跳过兜底，并提示使用截图通道。
- 剪贴板兜底期间在工具栏显示“正在读取选区”状态。
- 剪贴板兜底成功且文本达到 2,000 字符时，工具栏保留“总结全文”入口；这是空选区仍显示工具栏的唯一例外。
- 恢复失败时保留新内容，并在日志中记录 `E_CLIPBOARD_RESTORE`，不写入选中的原文。

#### 6.1.2 截图

**触发**

- 全局快捷键默认 `CommandOrControl+Shift+G`，用户可以在设置中修改。
- 按下快捷键后，主进程先冻结来源窗口标题与来源窗口标识，再创建一次 `CaptureSession`；会话包含 `sessionId`、全部显示器的 `displayId`、工作区、缩放比例和截图模式。
- 每个显示器分别打开一个截图覆盖层：所有显示器分别压暗，鼠标变为十字光标，允许跨屏框选。
- 多显示器时只有鼠标所在显示器的覆盖层承载截图工具栏，并作为唯一的截图命令发送方（`capture:complete`、`capture:ocr`、`capture:explain`、`capture:copyImage`、`capture:copyText`）；其他覆盖层保持只读并只显示压暗层，除 `capture:cancel` 外不发送截图 IPC。主进程轮询光标所在显示器；变化时向全部覆盖层发送 `capture:activate { sessionId, displayId }`，原承载层卸载工具栏，新承载层启用工具栏。承载层从拖拽开始到退出截图编辑阶段保持不变；只有回到重新框选状态且没有在途抓取时，主进程才按光标所在显示器切换承载层。跨屏选区由承载工具栏的覆盖层按 `CaptureSession.displays` 中各显示器的物理坐标与 `scaleFactor` 计算每屏矩形，并通过一次 `capture:complete` 提交 `{ sessionId, mode, displayRects }`。主进程收到后临时隐藏全部覆盖层，按 `displayRects` 抓取各显示器并合成 `pngDataUrl`，保存在主进程内，再通过 `capture:completed` 把 `CaptureCompletion`（最终 `CaptureSelection` 与版本号）发回该次 `capture:complete` 的发送窗口。主进程把该发送窗口记录为本次抓取的 owner；`capture:completed`、`capture:ocrResult` 与后续截图结果发回 owner，即使光标已经移动到其他显示器。owner 在抓取或合成期间销毁时，主进程取消本次抓取并释放会话。主进程向全部覆盖层广播 `capture:start`，只向当前承载工具栏的覆盖层发送 `capture:activate`；没有在途抓取时，owner 与当前承载层一致。
- 覆盖层提供“选区”与“整屏”两种模式，默认“选区”；“整屏”以鼠标所在显示器为范围，用户也可以在多显示器之间切换目标显示器。

**交互**

- 拖拽框选区域，松开鼠标完成选择；跨屏框选由承载工具栏的覆盖层按各显示器物理坐标与 `scaleFactor` 计算每屏矩形，主进程按这些矩形裁剪并合并。
- `Esc` 取消，`Enter` 确认当前选区。
- `capture:complete` 在鼠标松开、`Enter` 确认，以及切换选区/整屏或目标显示器后重新发送；每次提交同一 `sessionId` 的最新 `mode` 与 `displayRects`。主进程为每次提交分配递增的 `imageRevision`；同一会话同一时刻只接受一个抓取任务，后续提交替换待处理任务，旧任务完成后丢弃。只有最新 `imageRevision` 可以写入该会话的图片、`mode` 与 `displayRects`；写入图片时清除旧 OCR 副本并递增 `ocrRevision`。截图工具栏只在最新 `capture:completed` 成功后出现。抓取或合成失败时恢复全部覆盖层并返回 `E_CAPTURE_FAILED`，会话保留供重新框选。
- 框选完成后显示截图工具栏（视觉规范与划词悬浮工具栏完全一致，自动适配浅/深色主题）：解释图片、提问（基于图片提问）、提取文字、复制图片、重选、取消；用户可以在发送前切换“整屏”。点击“提问”时，视觉模型直接在工具栏下方展开内联提问输入框并随图发送 `capture:explain { sessionId, instruction }`；非视觉模型先展示明确的非视觉警告提示并通过本地 OCR 提取文本，由用户编辑确认文本并输入问题后通过 `capture:explain { sessionId, ocrText, instruction }` 以纯文本方式发送。
- 截图与 OCR 文本只在内存中保存；主进程按 `sessionId` 持有裁剪图与 OCR 结果，结果面板关闭、截图覆盖层关闭且未进入结果面板、用户明确丢弃、取消截图或应用退出时释放；请求结束不释放，以支持查看 OCR 与切换模型重试。`ContextSnapshot` 只记录 `captureSessionId`，图片与 OCR 副本由主进程按会话取用，`capture:explain` 不重复携带图片数据。`capture:ocr` 与 `capture:explain` 的文字通道共用同一会话 OCR 副本，已有副本时直接复用。主进程为每个 `CaptureSession` 维护一份未冻结的 capture 语境草稿；`capture:ocr` 开始时记录 `imageRevision` 与 `ocrRevision`，结果返回时仅在两个版本仍为最新时写入 OCR 副本与该草稿的 `ContextSnapshot.selection`，迟到结果不写入、不推送。`capture:explain` 在模型请求启动前把该草稿冻结为请求快照，冻结前按最终 `selection` 重新计算预算。
- `capture:explain` 成功创建模型请求后关闭全部截图覆盖层，`CaptureSession` 保留到结果面板关闭或用户明确丢弃；文字通道等待 OCR 确认期间保持覆盖层打开。截图覆盖层只有在即将进入结果面板时才关闭，因此“覆盖层关闭且未进入结果面板”等同于取消并释放会话。
- 截图会话或裁剪失败进入 `CaptureFailed` 时保留会话、可用原图与覆盖层，用户可重新框选或取消；OCR 失败进入 `CaptureFailed` 时保留最新 `CaptureComplete` 与图片，用户可重试或返回截图工具栏。取消、关闭覆盖层或明确丢弃时才释放。

**结果**

- 解释图片：视觉模型可用时发送裁剪图、窗口标题与可选 OCR 文本；辅助 OCR 失败或为空时继续图片请求，`ContextSnapshot.selection` 取空字符串，结果标记 `evidenceUnverified = true`。视觉可用时 OCR 只作为证据源与可选文本，不触发确认；结果面板保留“查看 OCR 文本”入口。
- 视觉能力缺失时先通过 `capture:ocr` 获取 OCR，再把用户确认后的文本作为 L0 主文本走文字通道；OCR 失败或为空时返回 `E_OCR_FAILED`，保留原图供重试。首次发送前在截图覆盖层展示可编辑 OCR 文本供用户确认；确认后的文本通过 `capture:explain { ocrText }` 提交，并覆盖主进程当前 `CaptureSession` 的 OCR 副本。该副本供本次请求及同一 `CaptureSession` 的后续重试使用，随 `CaptureSession` 释放，不写入草稿、术语库或磁盘。
- 提取文字：通过 `capture:ocr` 执行 OCR；OCR 失败或为空时返回 `E_OCR_FAILED`。结果进入可编辑文本框，用户确认后可以复制或继续解释；继续解释时以编辑后的文本作为 `capture:explain { ocrText }` 的 L0。
- 复制图片：写入系统剪贴板。
- 视觉请求返回 400 或 415 时，自动降级一次：改用 OCR 文本重试，设置 `degradedReasons = ['visionFallback']` 并在结果中标记“已降级”。OCR 按请求中的 `ocrText`、当前会话 OCR 副本、主进程即时 OCR 的顺序取用；三者都不可用时返回 `E_PROVIDER_BAD_REQUEST`，保留原图供用户切换视觉模型后重试。该自动降级是 OCR 确认的例外；结果面板同时保留“查看 OCR 文本”入口。

#### 6.1.3 长文

**来源**

- 链接：选区内容可以被解析为 `http` 或 `https` 链接时，工具栏的“总结”进入链接抓取流程。结果面板立即打开并显示正文准备状态，抓取成功后 L0 使用页面标题，`documentText` 使用正文；标题为空时使用链接本身。
- 长选区：选区文本达到 2,000 字符（按 Unicode 码点计）时，点击“总结全文”进入文档模式。完整选区写入 `ContextSnapshot.documentText`，L0 保留正文前 300 字符作为锚点摘录；正文预算与分段规则按 6.3 和 6.4.3 处理。
- 剪贴板兜底：仅当没有可用选区、且剪贴板兜底文本达到 2,000 字符时，才保留“总结全文”入口并使用剪贴板全文进入文档模式。已有可用选区时优先使用选区，短选区不会自动替换成剪贴板长文。

**行为**

- 链接抓取使用正文提取算法，得到标题、正文与段落结构。
- 抓取失败时提示用户使用 `CommandOrControl+A` 与 `CommandOrControl+C` 复制全文，再重新触发“总结全文”。
- 文档模式在结果面板内展示 token 预估、分段数量与预计耗时；`T` 按 `documentText` 全长估算，默认 1,200 token 预算只约束 L0–L3 与提示词中的正文摘录。
- 文档模式下，长选区与剪贴板全文的 L0 取正文前 300 字符作为锚点摘录，链接抓取与解释当前页面使用页面标题；完整正文始终从 L4 的 `documentText` 读取，证据校验可以在 `documentText` 中匹配。
- 总结过程中显示进度“已完成 5/12 节”，支持取消。
- 结果面板先呈现整体结论，再呈现分节要点。

#### 6.1.4 追问

- 结果面板首次打开时不显示输入框。
- 点击“追问”后显示输入框并获取焦点。
- 追问复用首次请求的语境快照，不重新截屏或重新读取选区。
- 追问默认携带“核心含义 + 证据片段 + 对话历史”，原文全文通过开关手动附加。
- 追问通过 `result:followUp { baseRequestId, instruction?, includeDocumentText?, includeImage? }` 发送给主进程；主进程按 `baseRequestId` 引用首次请求的语境快照，并从请求注册表重建对话历史。结果面板不提供也不覆盖历史，避免窗口状态成为第二份真相。主进程保留最近 20 轮对话，较早轮次只在预算允许时作为摘要附加；`includeDocumentText` 控制全文附加，默认值为 `false`。追问不重新截屏或重新读取选区。
- 截图结果追问默认复用首次截图图片与 OCR 文本；`includeImage` 控制图片附加，截图入口默认 `true`，普通选区入口默认 `false`。
- 首轮模型动作完成后生成一个 `draftKind = 'auto'` 草稿；追问不自动生成草稿。M4 启用前不生成草稿，也不显示“更新术语”“审核并保存”。用户点击“更新术语”时，通过 `draft:createRevision { requestId }` 用该请求的结果生成修订草稿；`requestId` 为追问时按 `baseRequestId` 关联首轮草稿。先查找 `sourceRequestId = requestId` 且状态为 `draft` 的草稿，再查找同一 `baseRequestId` 的 `draft` 草稿；复用草稿时保留 `id` 与 `createdAt`，用当前请求的 `answer` 重建 `review`，重新计算 `duplicateOf` 与默认 `mergeMode`，设置 `draftKind = 'revision'`、`sourceRequestId = requestId` 并刷新 `updatedAt`；没有可复用草稿时新建修订草稿。若审核窗口正绑定该草稿，主进程在更新后重新下发 `draft:init` 并重置未提交输入。审核窗口确认后写入；当前请求命中已有条目时默认合并，用户改写核心含义或要点时生成修订记录，未命中时按新建条目处理，不产生修订记录。

### 6.2 动作

| id | 界面标签 | 输入 | 模型调用 | 主结果 |
|---|---|---|---|---|
| `explain` | 解释 | 选区 + 语境 | 是 | 当前语境下的核心含义 |
| `translate` | 翻译 | 选区 + 目标语言 | 是 | 译文 |
| `summarize` | 总结 / 总结全文 | 选区或文档 | 是 | 摘要与要点 |
| `polish` | 润色 | 选区 | 是 | 改写后的文本 |
| `search` | 搜索 | 选区 | 否 | 在悬浮窗口内展示当前搜索引擎的结果页 |
| `copy` | 复制 | 选区 | 否 | 写入系统剪贴板 |

**动作规则**

- 动作由用户点击决定。文字长短影响分段策略，不改变动作语义。
- 每个动作在动作注册表中只有一份定义：id、标签、图标、提示词模板、`promptVersion`、输出字段、是否需要模型。
- 动作的界面标签与结果字段标签分开维护；解释动作展示“核心含义”，翻译展示“译文”，总结展示“摘要”，润色展示“改写结果”。
- “解释图片”和“解释当前页面”复用 `explain` 动作；入口差异由 `ContextSnapshot.origin` 与结果面板标题表达，不新增 `ModelActionId`。主进程构造的内部请求统一使用 `actionId = 'explain'`。
- 工具栏“搜索”在独立的悬浮窗口内打开当前搜索引擎的结果页；查询范围是互联网。
- 搜索窗口以 `showInactive()` 出现，不改变当前阅读应用的焦点，也不改动浏览器标签页。
- 翻译动作使用设置中的 `translationTargetLanguage`；`ActionRequest.instruction` 可以覆盖本次目标语言，不写回设置。
- 搜索窗口与结果面板各自独立显示。只有搜索动作时，搜索窗口贴近当前选区或鼠标所在显示器；结果面板已打开时，结果面板贴近选区，搜索窗口放在结果面板外侧（远离选区）。
- 两者同时打开时，结果面板位于选区与搜索窗口之间；空间不足时先翻转结果面板，仍不足再翻转搜索窗口，优先保证搜索窗口完整可见。用户拖动或调整后的位置按显示器记忆。
- 两者默认采用普通窗口层级并各自提供置顶切换，同时置顶可见时结果面板置于搜索窗口之上。
- 搜索窗口顶部提供引擎切换、关键词编辑、后退、前进、刷新、停止、抓取正文、解释当前页面、查术语库、在浏览器中打开与关闭。
- 搜索窗口内的页面跳转保留在窗口内；用户点击“在浏览器中打开”时，才交给系统默认浏览器。
- 搜索窗口使用独立会话分区，不共享用户浏览器的 Cookie、登录态与扩展。
- 搜索引擎在设置中维护，内置 Google、Bing、DuckDuckGo、百度、搜狗，并支持添加自定义模板。
- 搜索模板必须包含 `{query}` 占位符，只接受 `http` 与 `https` 地址；发起搜索前用 `encodeURIComponent` 编码查询词。
- 首次使用搜索动作、尚未选择引擎且至少有一个启用引擎时，先打开引擎选择面板；无论用户从选择面板还是搜索按钮下拉完成首次选择，结果都写入 `search.activeEngineId`。
- 搜索按钮右侧提供下拉箭头，列出已启用的引擎，供本次临时切换；首次选择之后的临时切换只作用于当前搜索窗口会话，不改变默认引擎。
- 引擎列表支持启用、停用、排序与设为默认；内置引擎可以停用，自定义引擎可以删除。
- 设置允许用户把全部引擎临时停用并持久化；但不允许在该状态下执行搜索。全部停用时，搜索动作通过 `settings:open { section: 'search' }` 打开设置页并提示启用引擎。
- 全部停用时，搜索按钮的引擎下拉显示“启用引擎后可用”，点击后通过 `settings:open { section: 'search' }` 打开设置页。
- 默认引擎被停用但仍有其他启用引擎时，本次搜索临时使用排序最前的启用引擎，不改变默认引擎值。
- 本地术语库检索位于术语库窗口，入口为托盘菜单、结果面板与搜索窗口顶部栏的“查术语库”，查询词默认取当前选区或当前搜索关键词。
- 复制动作显示轻提示，不打开结果面板。

### 6.3 语境阶梯

语境按层收集，每层独立可用。某一层失败时跳过该层，请求继续。

| 层 | 数据 | 来源 | 失败处理 |
|---|---|---|---|
| L0 | 主文本：选区文字、剪贴板兜底文本、截图 OCR、链接页面标题或页面标题 | `selection-hook`；失败时走剪贴板兜底；截图入口使用 OCR；链接抓取与解释当前页面使用页面标题 | 主文本为空且本轮入口为普通选区时结束本次触发 |
| L1 | 来源应用 + 窗口标题 | `active-win` 读取前台窗口；回退到 `selection-hook` 的 `programName` | 只保留应用名 |
| L2 | 选区前后文 | 仅文字选区入口：截取选区所在窗口的条带区域，OCR 后按选区定位，取前后各 300 字符 | 跳过前后文；截图入口与“解释当前页面”不采集 L2 |
| L3 | 页面链接 | 选区本身是 URL；本轮主文本来自剪贴板兜底时使用剪贴板 URL；解释当前页面使用页面 URL | 留空 |
| L4 | 正文 | 链接抓取结果；长选区或剪贴板全文；解释当前页面抓取结果 | 文档模式下固定启用；长文正文不可用时回到选区模式；解释当前页面抓取失败时保留文档模式并按 6.6 降级 |

截图入口的文字通道 OCR 失败或结果为空时返回 `E_OCR_FAILED`，保留原图供重试；视觉通道的辅助 OCR 失败不阻塞图片请求，按 6.4.2 标记 `evidenceUnverified`。视觉请求返回 400/415 且 OCR 不可用时返回 `E_PROVIDER_BAD_REQUEST`，保留原图供用户切换视觉模型后重试。解释当前页面使用标题作为 L0，正文抓取失败时保留标题与 URL 并标记 `degradedReasons = ['pageFetchFailed']`。

**预算与裁剪**

- 语境快照的默认预算为 1,200 token。
- 裁剪优先级：L0 主文本 > L1 窗口标题 > L3 链接 > L2 前后文 > L4 正文摘录。L0 始终保留，预算不足时先裁剪 L1–L4。
- 预算分配按优先级贪心执行：L0 使用实际 token 数且不截断；剩余预算依次分配给 L1 窗口标题、L3 链接、L2 前后文与 L4 正文摘录。每层在剩余预算内完整保留；超出剩余预算时按 70% 头段与 30% 尾段截断，后续层不再分配；剩余预算为零或负数时跳过该层及后续层。预算计算使用 6.3 的 `estimateTokens`。
- L1 启用时同时保留 `sourceApp` 与 `windowTitle`；`sourceApp` 作为短元数据计入 L1 预算。L3 只保留 URL；L2 只保留可定位的前后文；L4 只保留提示词使用的正文摘录。禁用的层不参与分配，数据保留在快照中供重新启用。
- 普通选区模式下，L0 本身超出预算时保留 L0 并按动作要求进入分段或截断提示；不因裁剪移除用户选中的文字。
- 文档模式下，完整正文写入 `ContextSnapshot.documentText`；长选区与剪贴板全文的 L0 保留正文前 300 字符作为锚点摘录，链接抓取与解释当前页面使用页面标题；1,200 token 预算约束 L0–L3 与提示词中的正文摘录，完整正文按 6.4.3 的路由规则处理。
- L1–L4 单层超预算时按上述 70% 头段与 30% 尾段规则截断；L0 不截断。所有层的预算分配在同一个快照版本内完成，后续 `context:update` 重新计算。
- 语境快照在动作点击前以工具栏折叠卡片展示；L0 始终启用且可编辑，不可关闭；L1–L4 可以逐层关闭或编辑，点击动作后按卡片当前状态发送。L0 编辑通过 `context:update { layer: 'l0', text }` 更新 `ContextSnapshot.selection`；文档模式下只改锚点摘录，不改变 `documentText`。
- 文档模式下 L4 固定启用并在卡片显示为锁定；关闭 L4 的更新请求返回 `E_CONTEXT_LAYER_LOCKED`。其他模式下 L4 可以关闭。
- 提示词与证据校验只使用已启用的 L1–L4；禁用层的数据保留在快照中供重新开启，不发送、不参与证据匹配。L0 始终参与。
- 语境卡片的初始 L1–L4 开关来自设置；本次修改只作用于当前对话的语境快照，不自动写回设置。截图入口、链接抓取文档模式（`origin = 'link'`）与“解释当前页面”跳过 L2；这三条路径的语境就绪等待不包含 L2，也不产生 `contextTimeout`。
- 截图产生的 OCR 文本作为 L0 主文本；视觉模型不可用或用户选择“提取文字”时，首次发送前展示可编辑 OCR 文本给用户确认。确认后的文本同时写入当前 `CaptureSession` OCR 副本与当前 capture 语境草稿的 `ContextSnapshot.selection`，后续证据校验使用确认值。视觉请求返回 400/415 的自动降级按 6.4.2 作为确认例外，结果面板保留“查看 OCR 文本”入口。
- L3 只使用与当前入口对应的 URL：普通选区使用选区 URL；剪贴板兜底使用本轮剪贴板的 URL；解释当前页面使用页面 URL。普通选区不会读取无关剪贴板 URL。

**token 估算**

```ts
function estimateTokens(text: string): number {
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const latin = text.replace(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
  const words = latin.split(/\s+/).filter(Boolean).length
  return Math.ceil(cjk * 0.9 + words * 1.3)
}
```

估算值用于预算裁剪与界面提示，精度误差在 ±20% 以内即可。

### 6.4 请求分流

#### 6.4.1 无模型动作

- 搜索、复制在本地执行，不请求模型。
- 搜索只做 URL 编码与搜索窗口唤起；复制只写系统剪贴板。
- 未配置模型档案或未选择当前档案时，工具栏保留这两个动作，其余动作显示“配置模型后可用”。

#### 6.4.2 图片通道

- 模型档案声明 `vision: true` 时，发送裁剪图、窗口标题与可选 OCR 文本；发往模型前在内存中对超大图按最长边（1600px）等比缩放与 JPEG 编码压缩以降低上传超时风险，剪贴板复制与本地 OCR 保持无损原图。
- 视觉通道也在本地执行 OCR 作为证据源；OCR 失败或结果为空时不阻塞图片请求，`ContextSnapshot.selection` 取空字符串，结果标记 `evidenceUnverified = true`，置信度降为 `low`。视觉通道的 `capture:explain.ocrText` 只表示覆盖层已有的可选 OCR 结果，不触发确认；文字通道的 `ocrText` 必须来自用户确认。
- 模型档案声明 `vision: false` 时，点击“解释图片”须立即向用户展示明确警告提示（说明当前为非视觉模型，接下来将通过本地 OCR 提取截图中的文字并由用户确认后以纯文本方式发送解释），随后通过 `capture:ocr` 获取 OCR，再把用户确认后的文本作为 L0 主文本走文字通道；OCR 失败或结果为空时返回 `E_OCR_FAILED`，保留原图供重试。首次发送前展示可编辑 OCR 文本给用户确认。`capture:explain` 未携带 `ocrText` 时，主进程执行一次 OCR 并通过 `capture:ocrResult` 返回，等待确认，不启动模型请求。
- 服务端返回 400 或 415 且请求包含图片时，自动降级一次：改用 OCR 文本重试，设置 `degradedReasons = ['visionFallback']`，并在结果中标记“已降级”。OCR 按请求中的 `ocrText`、当前会话 OCR 副本、主进程即时 OCR 的顺序取用；三者都不可用时返回 `E_PROVIDER_BAD_REQUEST`，保留原图供用户切换视觉模型后重试。该重试是 OCR 确认的例外，结果面板保留“查看 OCR 文本”入口。
- 图片以 data URL 形式随请求发送，不写入磁盘；主进程按 `captureSessionId` 持有原图与 OCR 副本，直到结果面板关闭、截图覆盖层关闭且未进入结果面板、用户明确丢弃、取消截图或应用退出。
- 默认只发送框选区域；整屏截图需要用户在覆盖层中主动选择“整屏”。跨屏框选按 `CaptureResult.displayRects` 中每个显示器的 `displayId`、`rect` 与 `scaleFactor` 由主进程裁剪并合并为一张图。

#### 6.4.3 文字通道

设 `T` 为输入 token 估算值，`W` 为模型档案的上下文窗口，`O` 为最大输出 token。

令 `D = floor(min(8,000, 0.4 × W, W - O))`。

文档模式下 `T` 按 `ContextSnapshot.documentText` 全长估算；普通选区按下发提示词中的文本估算。

| 条件 | 策略 |
|---|---|
| `T < D` | 单次直读 |
| `D ≤ T < W - O` | 分段总结：按段落切块，map 后 reduce；开始前显示耗时与分段数提示 |
| `T ≥ W - O` | 强制分段；单块仍超出时继续二分 |

**分段规则**

- 优先按标题切块；没有标题时按段落切块。
- 每块目标 `target = min(5,000, max(1,024, W - O - 512), D)` token，块间保留 10% 重叠；默认档案下 `target` 被 `D` 限制，分段后单块不超过分档阈值。
- map 阶段并发出 3 路，按模型速率自动降低并发。
- reduce 阶段先输出整体结论，再输出分节要点。
- 每一步都保留可取消能力；单块二分到不超过 `W - O`；provider 仍返回上下文超限时映射为 `E_CONTEXT_TOO_LARGE`。
- 单次 provider 请求总超时 60s，首 token 超时 15s；超时返回 `E_PROVIDER_TIMEOUT`。

**模型档案字段**

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 档案唯一标识 |
| `name` | string | 用户可见名称 |
| `protocol` | `openai` \| `anthropic` | 协议类型 |
| `baseUrl` | string | 服务地址 |
| `model` | string | 模型名 |
| `apiKeyRef` | string | 密钥在安全存储中的引用 |
| `contextWindow` | number | 上下文窗口 token 数 |
| `maxOutputTokens` | number | 最大输出 token 数 |
| `vision` | boolean | 是否声明视觉能力 |
| `temperature` | number | 采样温度，范围 0–2；缺失时使用 0.7 |
| `jsonMode` | boolean | 是否请求 OpenAI 兼容的 `response_format: { type: "json_object" }`；Anthropic 忽略该字段 |

档案字段缺失时使用默认值：`contextWindow = 8192`、`maxOutputTokens = 2048`、`temperature = 0.7`、`vision = false`、`jsonMode = false`，并在设置页提示用户补全。

`contextWindow` 必须大于 `maxOutputTokens`，且 `contextWindow - maxOutputTokens ≥ 1,536`，否则设置页拒绝保存并返回 `E_MODEL_PROFILE_INVALID`。

#### 6.4.4 混合联网搜索增强（AI Web Search）

为解决陌生网站、新开源项目、近期发布内容与报错排查超出模型训练知识的问题，Glossae 提供统一、可选的混合联网搜索增强机制：

- **联网方式（`search.webSearch.mode`）**：
  - `off`（默认）：纯本地语境，响应最快，不发起联网检索。
  - `builtin`（内置搜索服务，全模型通用）：主进程通过统一 `WebSearchPort` 检索前 3–5 条网页标题、URL 与摘要片段并注入提示词，支持 4 种搜索源：
    - `duckduckgo`：免 API Key，开箱即用；
    - `searxng`：填写自建 SearXNG 实例地址（仅接受 `http`/`https`）；
    - `tavily` / `brave`：自带 API Key（BYOK），密钥经 `safeStorage` 加密存储，界面仅回显末四位。
  - `native`（模型原生联网透传）：向支持原生联网搜索的模型接口透传厂商原生搜索工具参数；支持配置 `fallbackToBuiltin`（默认 `true`），上游以 400/404/422 拒绝原生参数时自动回退至内置搜索服务。
- **触发策略（`search.webSearch.trigger`）**：
  - `manual`（默认）：在截图“提问”卡片、结果面板追问输入框旁提供轻量的 **“联网”** 开关按需开启；并在结果面板提供一键 **“联网查证”** 快捷按钮（尤其适用于低置信度或不确定的回答），点击后立即基于同一语境快照附加联网检索重新回答。
  - `auto`：每次解释、提问与追问自动附加联网检索。
- **检索线索与网页正文联动**：
  - 联网检索自动从当前选区、截图 OCR 文本或用户提问提取精炼查询词；若输入包含明确域名或网址（或检索命中官网首页），可复用 M3 的安全网页抓取（仅允许公开 `http`/`https`、屏蔽内网/环回地址、单次超时上限 6s）补充目标页核心简介。
- **降级与来源可查证**：
  - 联网搜索单次超时 8 秒；搜索失败或返回空结果时不阻断主请求，标记 `degradedReasons = ['webSearchFailed']` 并降级为纯本地语境回答。
  - 联网命中的网页来源随 `AnswerPayload.webSources` 下发，结果面板以可点击的 **“参考来源”** 列表展示，点击经由系统默认浏览器安全打开。

### 6.5 结果面板

**窗口**

- 默认 560 × 420，最小 420 × 320，可调整大小。
- 无边框、透明背景、无外投影；默认使用普通窗口层级（切到其他应用时自然退至后台保留会话），标题栏提供“置顶 / 取消置顶”切换（`result:setPinned`）。
- 使用 `showInactive()` 打开，首次出现时不抢焦点；底部直接常驻聊天输入框，用户点击面板或输入框后才获取键盘焦点。
- 结果面板就绪后发送 `result:ready`；主进程在收到就绪信号后发送 `ai:started` 与增量。所有模型请求由主进程启动，结果面板不持有完整 `ContextSnapshot`。`result:ready` 等待上限为 2 秒；超时后主进程中止当前对话及在途语境抓取，释放该对话的语境快照、截图快照与关联的 `CaptureSession`（如有），并关闭结果面板，日志记录 `E_RENDERER_TIMEOUT`，用户可重新触发动作。
- 结果面板采用**多轮聊天会话样式**：首轮右侧用户气泡展示“动作：选区文本”（如 `解释：voxi`），左侧助手气泡流式展示结构化回答；后续追问在同一会话线程内继续追加用户与助手气泡并保留历史轮次。`result:open { requestKind: 'first' }` 开启新会话替换旧对话；`result:open { requestKind: 'followUp' }` 在当前会话内追加追问轮次，保留首轮快照与历史回答。关闭按钮或 `Esc` 发送 `result:close`，主进程中止整个对话及在途语境抓取，释放图片、OCR、语境快照与关联的 `CaptureSession`。

**结构**

| 区域 | 内容 |
|---|---|
| 标题栏 | 动作标签、术语或文档标题、来源应用徽章、置顶/取消置顶按钮（`result:setPinned`）、关闭按钮 |
| 会话区 | 多轮聊天气泡：右侧用户消息（首轮为“动作：文本”，后续为追问内容），左侧助手卡片包含主结果（解释显示“核心含义”）、要点、证据片段（带“定位原文”按钮）与元信息（置信度、备选含义、领域、是否降级、证据校验状态） |
| 底部区域 | 常驻聊天输入框与发送按钮（支持 `Enter` / `⌘/Ctrl+Enter` 发送多轮追问）；流式/可重试时显示取消或重试；M4 接入更新术语、审核并保存、查术语库（界面精简移除冗余的“复制”与“回到原文”按钮） |

**流式输出**

- 设置项 `streamOutput`（默认 `true`，可在设置页“模型”分区切换）控制回答呈现方式：开启时通过 SSE 流式逐字增量解析 `coreMeaning`、`keyPoints`（逐条实时上屏）与 `evidenceSpan` 字段并随生成进度移动流式光标，避免 `coreMeaning` 完成后在补充要点生成阶段出现界面停顿；关闭时等待整段回答完成后一次展示。
- JSON 结构尚未解析出 `coreMeaning` 时显示“生成中”，原始 JSON 语法保留在内部；若模型未按 JSON 开头直接返回纯文本，则自动回退为纯文本流式展示。
- 完整 JSON 与证据校验完成后，补齐置信度、领域、备选含义与“定位原文”交互入口。
- 思考型模型的推理片段折叠展示，正文区只显示最终答案。
- 用户可以在生成过程中取消；取消后保留已生成部分，设置 `interrupted = true` 并标记“已中断”；被中断的首轮回答不自动生成草稿。
- 若最终无法解析 JSON，按 9.2 的降级规则展示原始文本，并标记“结构解析失败”。
- 请求失败或处于 `interrupted = true` 时结果面板提供“重试”；重试对 `retryable = true` 的错误及被中断的请求开放，通过 `result:retry` 复用主进程保存的语境快照与截图原图，沿用同一 `requestId`，先清空上一次的增量内容与 `interrupted` 标记。重试使用当前 `activeProfileId` 的模型参数重新计算分段与窗口约束；没有可用档案时返回 `E_MODEL_PROFILE_INVALID`。当前请求仍在流式、已经关闭、已正常完成（非 `interrupted`）或错误不可重试时返回 `E_REQUEST_STATE`。追问请求的重试只重试当前追问，不重建首轮会话。
- 回答包含 `degradedReasons` 时，元信息显示对应降级原因；`contextTimeout` 显示“语境未就绪”，`visionFallback` 显示“已降级”，`pageFetchFailed` 显示“正文抓取失败”。多个原因同时存在时按 `degradedReasons` 顺序显示。

**证据校验**

- 回答返回后，用空白归一化后的字符串做子串匹配。
- 匹配失败时先做一次标点与空白归一化的本地重匹配；仍未匹配时，发起一次模型重试，要求从语境中逐字复制证据。
- 模型重试后仍未匹配时把置信度降为 `low`，并在面板显示“证据未匹配”。
- 同一请求的 schema 修复重试与证据修复重试合计最多一次；日志记录 `retryKind` 为 `local` 或 `model`。
- 截图视觉通道没有 OCR 文本（OCR 失败或结果为空）时跳过文本匹配，标记 `evidenceUnverified = true`，置信度降为 `low`，面板显示“图像证据未校验”。
- 证据片段为空时跳过文本匹配，标记 `evidenceUnverified = true`，不触发证据模型重试。
- 证据校验在 `core` 层完成，结果不依赖模型自述。
- “定位原文”先通过 `result:revealSource { mode: 'copyEvidence' }` 把证据片段写入系统剪贴板，再通过 `{ mode: 'activate', locateInPage: true }` 激活精确来源窗口并在目标应用中触发页内查找（`Cmd/Ctrl+F`）粘贴证据片段跳转，界面提示“证据已复制”；来源窗口标识缺失或激活失败时返回 `E_SOURCE_WINDOW_UNAVAILABLE`，界面提示来源窗口已关闭。
- “回到原文”通过 `result:revealSource { mode: 'openOriginal' }` 优先激活精确来源窗口；窗口不可用、`ContextSnapshot.layers.l3 = true` 且 `ContextSnapshot.pageUrl` 是 `http` / `https` 地址时，由主进程在默认浏览器打开该链接；两种方式都不可用时返回 `E_SOURCE_WINDOW_UNAVAILABLE`。

**结果操作**

| 操作 | 行为 |
|---|---|
| 底部聊天输入框 | 常驻底部直接发送多轮对话，通过 `result:followUp` 复用语境快照并由主进程追加新轮次；追问后“审核并保存”保持禁用，当前结论通过“更新术语”生成修订草稿 |
| 置顶切换 | 标题栏点击“置顶 / 已置顶”，通过 `result:setPinned` 在普通窗口层级与置顶层级之间切换 |
| 定位原文 | 保留在证据卡片内；先通过 `result:revealSource { mode: 'copyEvidence' }` 复制证据片段，再通过 `{ mode: 'activate', locateInPage: true }` 激活来源窗口并触发 `Cmd/Ctrl+F` 粘贴证据跳转 |
| 更新术语 | 通过 `draft:createRevision` 用当前结果或追问结论生成修订草稿，审核窗口确认后写入；命中已有条目时默认合并，用户改写核心含义或要点时生成修订记录（M4） |
| 审核并保存 | 通过 `draft:open { draftId }` 打开独立审核窗口，确认后写入知识库（M4） |
| 查术语库 | 打开知识库页面/窗口，以当前术语预填查询（M4） |

- 结果面板在截图解释/提问场景下，在首轮消息中直接展示内存中的截图原图预览（支持点击放大/收起），并提供 **“复制图片”**（`result:copyImage`，复制高清无损原图到剪贴板）与 **“保存图片”**（`result:saveImage`，弹出系统保存框由用户显式保存为本地 PNG）；默认仍保持零自动落盘，结果面板关闭即释放内存图像副本。
- 底层 IPC 保留 `result:copy` 与 `result:revealSource { mode: 'openOriginal' }` 注册以兼容历史契约及后续 M3 浏览器链接兜底，结果面板界面保持精简不展示冗余按钮。

### 6.6 搜索窗口

**窗口**

- 默认 720 × 560，最小 480 × 360，可调整大小。
- 无边框、圆角、无外投影；默认使用普通窗口层级（切到其他应用时自然退至后台保留页面），标题栏提供置顶切换；打开时跟随当前阅读应用所在显示器。
- 首次出现使用 `showInactive()`，不抢焦点；用户点击窗口内的关键词输入框或页面后才获取键盘焦点。
- 窗口位置与尺寸按显示器记忆；同一显示器沿用最近一次位置，切换到其他显示器时按新显示器工作区重新定位，优先贴近选区或鼠标，超出工作区时回到屏幕居中。
- 窗口位置、尺寸与 `lastUrl` 只在当前应用会话内记忆；应用重启后使用默认位置与空白起始页。
- 搜索窗口与结果面板各用一个窗口实例；首次创建后常驻，关闭时隐藏并释放页面视图。

**结构**

| 区域 | 内容 |
|---|---|
| 顶部栏 | 引擎下拉、关键词输入、后退、前进、刷新、停止、抓取正文、解释当前页面、查术语库、在浏览器中打开、关闭 |
| 页面区 | `WebContentsView` 承载搜索引擎结果页 |
| 状态条 | 加载进度、加载失败原因、重试按钮 |

**页面行为**

- 搜索页在独立 `session.fromPartition('persist:search')` 中加载，与用户浏览器隔离。
- 页面内的链接默认在窗口内打开；`target=_blank` 与 `window.open` 由外壳接收目标地址，并在同一页面视图内加载。
- 下载请求交给系统浏览器处理，窗口内不启动下载。
- 页面加载失败时显示错误页，提供“重试”与“在浏览器中打开”。
- 页面导航接受 `http` 与 `https`；页面内资源按站点自身策略与证书校验规则处理。
- 搜索窗口在用户主动触发动作前保持页面内容本地；用户触发动作后，才发送所需的标题、URL 或正文摘录。
- “抓取正文”由主进程在当前搜索视图内执行只读 DOM 提取，把 HTML 交给正文提取算法；成功后搜索窗口显示只读预览与复制入口，复制通过 `clipboard:writeText` 完成，提取结果只在内存中使用，不写回页面。提取失败返回 `E_SEARCH_EXTRACT_FAILED`。
- “解释当前页面”点击后立即打开结果面板；主进程并行执行一次正文抓取，把正文作为 L4，抓取完成或失败后冻结快照并启动请求。请求使用 `ContextSnapshot.mode = 'document'`、`origin = 'page'`，`selection` 为页面标题，标题为空时使用 URL，`documentText` 为抓取正文。抓取失败时使用页面标题与 URL，设置 `degradedReasons = ['pageFetchFailed']`、`evidenceUnverified = true`、置信度 `low`，结果面板提示“正文抓取失败”；该路径跳过证据模型重试。
- “查术语库”打开术语库窗口，查询词默认取当前搜索关键词或页面选区。
- M1b 阶段顶部栏只显示已经实现的入口；“抓取正文”“解释当前页面”“查术语库”在对应里程碑可用前显示为未启用。

**与结果面板衔接**

- 搜索窗口顶部提供“解释当前页面”，点击后立即打开结果面板并抓取正文，再把页面标题、URL 与正文交给文字通道。
- 页面内选中文字后，划词工具栏照常出现；该例外仅适用于搜索页 `WebContentsView`，不适用于 Glossae 外壳窗口。动作使用页面选区、搜索窗口标题与当前 URL 作为语境。
- 从搜索页选区发起解释时，语境阶梯的 L1 使用搜索窗口标题，L3 使用当前页面 URL；用户点击“抓取正文”后，才把提取结果作为 L4。
- “解释当前页面”不要求真实文字选区；主进程创建临时选区，文本为页面标题，链接为当前 URL，并把抓取正文写入 `documentText`，不写入剪贴板。
- “解释当前页面”的 `T` 按 `documentText` 全长估算，与文档模式使用同一套分段规则。
- 解释结果进入草稿流程，与普通划词结果一致。

**生命周期**

- 关闭搜索窗口时保留会话分区中的 Cookie，便于搜索引擎记住偏好。
- 关闭时记录 `lastUrl` 并释放页面视图；`search:show` 再次打开时重新创建视图并加载 `lastUrl`，没有历史时显示空白起始页；`search:open` 始终按请求执行搜索并加载本次搜索 URL。
- 退出应用时清理临时缓存，保留 Cookie 与站点设置。
- 搜索窗口的页面崩溃时显示“页面已停止响应”，提供重新加载；崩溃原因通过 `search:state` 的 `reason: 'crash'` 推送。

### 6.7 知识库

#### 6.7.1 审核与写入

**状态**

| 状态 | 含义 | 存放位置 |
|---|---|---|
| `draft` | 模型结果已生成，等待用户打开审核窗口 | 本地草稿队列 |
| `approved` | 用户已确认，草稿与冻结的目标集合已持久化；尚未完成写入或尚未迁移到终态 | `drafts.jsonl`；开始写入后同时有 `sink-retry.json` |
| `written` | 所有启用的目标写入成功 | JSONL、Obsidian、SQLite；草稿可从队列清理 |
| `partial` | JSONL 已成功，至少一个可选目标未完成（`pending`、`failed` 或 `blocked`） | JSONL、Obsidian、SQLite、`sink-retry.json` |
| `failed` | JSONL 写入失败 | `drafts.jsonl`、`sink-retry.json` |
| `rejected` | 用户放弃本次审核或后续写入；已经成功的 JSONL 等目标保留，不回滚 | 草稿队列，按保留天数暂存 |

状态迁移：`draft → approved → written | partial | failed`，`draft | approved | failed → rejected`（用户放弃）；`partial` 在停止重试且目标集合内全部目标为 `ok` 或 `blocked` 时可通过 `draft:reject` 或 `knowledge:reject` 转为 `rejected`。`approved` 只有在没有任何目标状态为 `ok` 且写入流程未持锁时才允许转为 `rejected`；已有 `ok` 目标时拒绝转为 `rejected`，按当前结果迁移为 `partial` 或 `written`。`approved` 记录在崩溃后若已出现 `ok` 目标，启动时先按 `sink-retry` 结果迁移为 `partial` 或 `written`，再接受用户操作。`partial` 与 `failed` 在重试后按目标结果迁移：目标集合内全部目标成功为 `written`，JSONL 成功且部分可选目标失败为 `partial`，JSONL 失败为 `failed`；`partial` 的“停止重试”通过 `knowledge:stopRetry { entryId }` 把 `pending` 与 `failed` 目标标记为 `blocked`，草稿保持 `partial`。停止重试后，用户可以通过 `draft:reject` 或 `knowledge:reject` 放弃后续处理并迁移为 `rejected`，已经成功的 JSONL 条目保留。`approved` 草稿在返回审核窗口结果前写入草稿队列；`sink-retry.json` 意图在首个目标写入前生成。应用崩溃后按这两份持久化记录恢复。

写入流程在 JSONL 之前中止时，草稿保持 `approved`，启动后按无 `sink-retry` 记录的规则重建意图；只有 JSONL 目标失败才迁移为 `failed`。

**规则**

- 每个首轮模型动作完成后只生成 `draft`，知识库目标保持原状；追问不自动生成草稿。
- 用户在结果面板点击“审核并保存”后通过 `draft:open { draftId }` 打开独立审核窗口；审核窗口通过 `draft:get { draftId }` 读取草稿。审核窗口的单条确认与术语库窗口的批量确认是写入术语库的两个入口，二者使用同一套校验与写入流程；`knowledge:approve` 只处理 `draft`，其他状态按跳过处理并返回数量。
- 审核窗口中的术语、领域、核心含义、要点与证据均可编辑；字段提交（失焦或点击保存）通过 `draft:update` 写入主进程草稿，编辑后的值作为写入值。关闭窗口保留已保存修改；窗口内尚未提交的文本由窗口在关闭或切换草稿前提示，不进入主进程。
- 用户点击“确认写入”后，主进程先校验 `review`；校验失败时不进入 `approved`，草稿保持 `draft`，并在 `knowledge:approve` 的 `invalid` 中返回 `ReviewFieldError`，通过 `field` 指出字段、`code = 'E_REVIEW_INVALID'`。单条确认与批量确认使用同一返回结构；校验通过后把当时启用的目标冻结为 `sinkTargets`（JSONL 始终在集合内），条目状态进入 `approved`，按 6.7.4 的流程写入目标。

| 字段 | 规则 | 失败提示 |
|---|---|---|
| `term` | 去除首尾空白后 1–80 个字符 | 术语不能为空，且不超过 80 个字符 |
| `domain` | `null` 或去除首尾空白后 1–80 个字符；空字符串按 `null` 处理 | 领域不能超过 80 个字符 |
| `coreMeaning` | 去除首尾空白后 1–4,000 个字符 | 核心含义不能为空，且不超过 4,000 个字符 |
| `keyPoints` | 0–12 条，每条 1–500 个字符，合计不超过 4,000 个字符 | 要点最多 12 条，每条 1–500 个字符，合计不超过 4,000 个字符 |
| `evidenceQuote` | 去除首尾空白后 0–2,000 个字符 | 证据片段不能超过 2,000 个字符 |
| `mergeMode` | `merge` 要求 `duplicateOf` 非空；`create` 且 `duplicateOf` 非空时，`domain` 必须非空且归一化后与 `duplicateOf` 的领域不同 | 合并模式需要命中同词同域条目；新建独立条目需要填写不同的领域 |

校验通过后，主进程按最终 `term` 与 `domain` 重新归一化并查重：`mergeMode = 'merge'` 时 `duplicateOf` 必须仍指向同一去重键的活跃条目；`mergeMode = 'create'` 时最终去重键不得与任何活跃条目相同。并发写入导致键冲突时，该草稿进入 `invalid`，`field` 取 `'mergeMode'` 或 `'domain'`。`draft:update` 修改 `term` 或 `domain` 后按最终值重新计算 `duplicateOf`；命中时保留 renderer 选择的 `mergeMode`，未命中时清空 `duplicateOf` 并把 `mergeMode` 置为 `create`。
- 用户点击“暂不保存”时保留草稿；`draft` 与 `failed` 状态点击“丢弃”时进入 `rejected` 并清理对应 `sink-retry` 记录；`approved` 只有在没有任何目标状态为 `ok` 且写入流程未持锁时进入 `rejected`。`partial` 状态不提供“丢弃”，界面提供“停止重试”：通过 `knowledge:stopRetry { entryId }` 把未完成目标标记为 `blocked`，已写入 JSONL 的条目保留，草稿保持 `partial`。
- `partial` 停止重试后，若目标集合内全部目标均为 `ok` 或 `blocked`，界面提供“结束处理”；通过 `draft:reject` 或 `knowledge:reject` 迁移为 `rejected`，清理 `sink-retry` 记录，保留已成功的 JSONL 条目与草稿历史。
- 草稿队列保存在 `{userData}/drafts.jsonl`，容量上限 500 个唯一 `id`；容量达到上限时先执行保留期清理，再提示用户处理最早的 `draft`、`written` 或 `rejected`，未完成的 `approved`、`partial`、`failed` 不因容量或保留天数被自动删除。
- 文档模式的草稿保存标题、摘要、要点与证据，不保存全文。
- 草稿持久化时剔除 `answer.ocrText`；截图 OCR 全文只在当前结果面板内存中保留，术语条目只保存审核后的字段。
- 审核窗口中的术语、领域、核心含义、要点与证据写入统一的 `DraftEntry.review` 字段；确认写入时按 `review` 生成 `GlossaryEntry`。
- `draft`、`written` 与 `rejected` 按 `updatedAt` 计算保留天数并清理；`approved`、`partial`、`failed` 保留到写入完成或用户明确放弃。`approved` 只在没有任何目标状态为 `ok` 且写入流程未持锁时放弃，`failed` 可直接放弃；放弃时迁移为 `rejected` 并清理对应 `sink-retry` 记录；`partial` 通过“停止重试”保留已写入条目。

**草稿存储与清理**

- `drafts.jsonl` 每行是一条完整 `DraftEntry` 快照；同一 `id` 后写覆盖先写，读取时取每个 `id` 的最后一条完整行。容量按唯一 `id` 计数，不按行数计数。
- 启动时忽略尾部不完整半行；中间行无法解析时跳过该行，记录 `E_STORE_CORRUPT`，把 `KnowledgeStatus.draftStoreOk` 置为 `false`，其余有效行继续加载。
- 保留期清理与 `draft:purge` 使用临时文件、`fsync` 与原子 rename 重写 `drafts.jsonl`，保留所有未完成状态与最新快照。
- `draft:purge { draftIds }` 删除 `written` 与 `rejected` 草稿，返回 `{ purged, skipped, skips }`；`skips` 使用 `notPurgeable` 与 `notFound`。`draft` 需先拒绝或确认，`approved`、`partial`、`failed` 不可 purge；`draftIds` 按输入顺序去重，最多 500 条。purge 不修改 `glossary.jsonl`、Obsidian 或 SQLite。

**审核窗口**

审核窗口使用独立 BrowserWindow，默认 720 × 720，最小 560 × 520，单实例；`draft:open` 显示并聚焦窗口，一次只绑定一个草稿。窗口加载完成后由主进程通过 `draft:init { draftId }` 通知当前草稿标识；窗口通过 `draft:get` 读取完整草稿，并通过 `knowledge:getSinkStatus` 获取当前 sink 状态。再次 `draft:open` 时替换当前绑定并重新推送 `draft:init`，窗口重置未提交输入。窗口关闭时保留草稿与已保存修改，不触发写入。

`draft:open` 接受所有已存在的草稿状态。`draft` 可编辑并可确认；`approved`、`partial`、`failed` 显示写入状态、重试或停止重试入口；`written` 与 `rejected` 只读展示。`draft:init` 在窗口已加载时立即推送，窗口仍在加载时排队到本次 `did-finish-load` 后；若接收窗口未在 2 秒内调用 `draft:get`，主进程关闭审核窗口并保留草稿。

| 区域 | 内容 |
|---|---|
| 基本信息 | 术语、领域、文本类型（只读，取自 `answer.kind`） |
| 内容 | 核心含义、要点、证据片段，均可编辑 |
| 来源 | 来源应用、窗口标题、链接、捕获时间 |
| 去重提示 | 命中同词同域条目时展示已有核心含义与出现次数 |
| 目标 | 草稿阶段显示 JSONL、Obsidian、SQLite 的启用状态与写入路径；确认后显示冻结的 `sinkTargets` |
| 模板 | 文件名预览与 Markdown 预览，可展开查看完整内容 |
| 操作 | 确认写入、暂不保存、丢弃 |

**重复条目处理**

- 审核窗口检测到同词同域条目时，默认选择“合并证据”，并展示合并后的预览；主进程在草稿中写入 `duplicateOf`，审核窗口通过 `knowledge:getEntry` 读取该条目的核心含义与出现次数。
- 用户可以改为“新建独立条目”，此时领域字段必须填写，新领域的去重键与已有条目保持不同；否则保存被拒绝，直到用户修改领域。
- 合并时保留已有核心含义，用户可以在审核窗口中改写。

**批量审核**

- 术语库窗口提供“待审核”视图，支持多选。
- 批量操作只提供“确认写入”与“丢弃”，批量确认前展示逐条摘要；`knowledge:approve` 只处理 `draft`，`partial`、`written`、`approved`、`failed` 与 `rejected` 返回跳过数量，数据保持不变。字段校验失败的条目进入 `invalid` 列表，不阻断其他条目。
- 批量丢弃通过 `knowledge:reject { draftIds }` 执行，只处理可放弃的 `draft`、`approved`、`failed` 与停止重试后的 `partial`，并同步清理对应 `sink-retry` 记录；`approved` 在没有 `ok` 目标且写入流程未持锁时才可放弃，`partial` 仅在不存在 `pending` 或 `failed` 目标时可放弃，`written` 保持原状态。受保护的条目计入 `skipped`，并通过 `skips` 返回原因；写入中的 `approved` 仍按当前写入结果迁移。
- 批量确认按条目顺序写入，单条失败不影响其他条目。

**术语库检索**

- 术语库窗口包含“已收录”与“待审核”两个视图。
- 检索框按术语、核心含义与领域匹配，默认使用 SQLite FTS5；索引不可用时回退到 JSONL 线性扫描。
- 结果列表展示术语、领域、核心含义摘要、`updatedAt` 与来源。
- 点击结果打开详情，可查看证据、出现记录与修订历史；“编辑后重新审核”调用 `draft:createFromEntry { entryId }`，按条目快照初始化 `review`、展示用 `answer`、来源字段与 `model`，创建 `draftKind = 'revision'`、`sourceRequestId = null`、`duplicateOf` 指向原条目、`mergeMode = 'merge'` 的草稿，并通过 `draft:open` 打开审核窗口。
- 检索只读本地数据，不触发模型请求。

#### 6.7.2 条目模型

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | UUID |
| `term` | string | 术语或标题 |
| `normalizedTerm` | string | 归一化后的匹配键 |
| `domain` | string \| null | 领域或站点 |
| `action` | ModelActionId | 产生该条目的模型动作；搜索与复制不生成条目 |
| `kind` | `term` \| `phrase` \| `sentence` \| `passage` \| `document` | 模型标注的文本类型 |
| `coreMeaning` | string | 主结果 |
| `keyPoints` | string[] | 要点 |
| `evidenceQuote` | string | 证据片段 |
| `sourceUrl` | string \| null | 来源链接 |
| `sourceApp` | string \| null | 来源应用 |
| `sourceTitle` | string \| null | 窗口标题 |
| `capturedAt` | string | 最近一次证据的捕获时间，ISO 时间 |
| `reviewedAt` | string | 最近一次审核确认时间，ISO 时间 |
| `draftId` | string | 最近一次来源草稿标识 |
| `model` | string | 最近一次模型名 |
| `confidence` | `high` \| `medium` \| `low` | 当前置信度 |
| `alternatives` | string[] | 备选含义 |
| `createdAt` | string | 条目首次写入时间，ISO 时间 |
| `updatedAt` | string | 条目最近更新时间，ISO 时间 |
| `occurrences` | Occurrence[] | 全部证据与来源快照，按确认顺序追加 |
| `revisions` | Revision[] | 历史修订，按修订顺序追加 |

`evidenceQuote`、`sourceUrl`、`sourceApp`、`sourceTitle`、`capturedAt`、`reviewedAt`、`draftId`、`model` 和 `confidence` 是最近一次 `occurrence` 的便捷字段；完整历史以 `occurrences` 为准。

`AnswerPayload.evidenceSpan` 在审核窗口中初始化 `DraftEntry.review.evidenceQuote`；`AnswerPayload.title` 只作结果面板与审核窗口的展示标题，条目术语以 `review.term` 为准。

**嵌套类型**

```ts
export interface Occurrence {
  id: string
  evidenceQuote: string
  sourceUrl: string | null
  sourceApp: string | null
  sourceTitle: string | null
  capturedAt: string
  reviewedAt: string
  draftId: string
  model: string
  confidence: 'high' | 'medium' | 'low'
}

export interface Revision {
  id: string
  revisedAt: string
  previousCoreMeaning: string
  previousKeyPoints: string[]
  newCoreMeaning: string
  newKeyPoints: string[]
  sourceDraftId: string | null
}
```

#### 6.7.3 写入目标

| 目标 | 角色 | 位置 |
|---|---|---|
| JSONL | 真相源，追加完整快照 | 应用数据目录 `glossary.jsonl` |
| Obsidian | 人类可读视图 | 用户选择的 vault 与子目录 |
| SQLite | 检索索引，支持 FTS5 | 应用数据目录 `glossary.db` |

三个目标可以同时启用；JSONL 始终启用。目标集合内的目标只接收已确认的条目。确认写入时，主进程把当时启用的目标冻结为本条目的目标集合，JSONL 始终在集合内；`sink-retry.json`、`SinkReport` 与“已写入 n/m”只使用该集合，停用的目标不产生状态，也不计入分母。

JSONL 每行是一条完整的 `GlossaryEntry` 快照。同一 `id` 后写覆盖先写；合并时追加新快照，不修改旧行。读取时按文件行序取每个 `id` 的最后一版，SQLite 与 Obsidian 物化该最新版。

#### 6.7.4 写入流程

```
审核窗口确认
  → 校验 review 并归一化 term 与 domain
  → 查找同词同域条目
  → 按用户选择合并或新建
  → 生成合并后的完整 GlossaryEntry 快照
  → 持久化 approved 草稿
  → 写入 sink-retry 意图（完整快照与每目标 pending 状态）
  → 追加 JSONL 快照
  → 更新 sink-retry 中 JSONL 状态
  → 渲染 Obsidian 托管块
  → 更新 sink-retry 中 Obsidian 状态
  → 更新 SQLite 索引
  → 更新 sink-retry 与草稿状态
  → 推送每个目标的状态（knowledge:sinkStatus）
```

**归一化规则**

- 去除首尾空白，合并连续空白。
- 拉丁字母转小写；中文保持原样。
- 去除首尾标点；全角标点转半角。
- `domain` 去除首尾空白并把空字符串按 `null` 处理；`general` 保留给空领域，用户输入按 `null` 处理。
- 归一化后的 `term` 为空时拒绝写入，返回审核窗口字段错误。
- `normalizedTerm + "::" + (domain ?? "general")` 作为去重键。

**合并规则**

- 同词同域再次出现时，向 `occurrences` 追加当前证据；`coreMeaning` 与 `keyPoints` 以已有条目值作为审核初值，顶层来源字段更新为最新一次 occurrence，`updatedAt` 更新。
- 合并时 `alternatives` 取最新一次回答，`confidence` 取最新一次 occurrence；用户未改写时写入值等于已有值。
- 最终 `coreMeaning` 或 `keyPoints` 与已有条目不同时新增 `revision`，旧值保留在 `previousCoreMeaning` 与 `previousKeyPoints`；值相同时不新增修订记录。
- 词相同、领域不同时创建独立条目。
- 新建独立条目必须产生新的去重键；同词同域下不允许存在两个活跃条目。
- 既有条目重新审核时，术语与领域均保持原值按合并处理；术语或领域任一变化时按“新建独立条目”处理，原条目保持不变，审核窗口在确认前显示“将新建条目”。

**重试**

- JSONL 写入失败时停止后续目标，草稿迁移为 `failed`，不更新 Obsidian 与 SQLite 的最终状态；JSONL 写入成功后，单个可选目标失败时其他目标继续。
- JSONL 目标状态是派生目标的重放门禁：只有 JSONL 为 `ok` 时才处理 Obsidian 与 SQLite；JSONL 为 `pending` 或 `failed` 时，启动重放只重试 JSONL，不写入派生目标。
- 暂时失败的操作写入 `sink-retry.json`，下次启动时重试；目标状态允许 `pending`、`ok`、`failed` 与 `blocked`，`blocked` 不自动重试，等待用户修复文件后通过 `knowledge:retrySink { entryId }` 手动重试。
- 结果面板显示“已写入 n/m，Obsidian 待重试”，其中 `m` 是确认时启用的目标数量。
- 结果面板与审核窗口在存在 `failed` 或 `blocked` 目标时提供“重试写入”按钮，调用 `knowledge:retrySink { entryId }`；没有可重试目标时返回 `E_SINK_STATE`。
- `partial` 草稿在结果面板与审核窗口提供“停止重试”按钮，调用 `knowledge:stopRetry { entryId }`；主进程把 `pending` 与 `failed` 目标迁移为 `blocked`，保留 `ok` 目标与 JSONL 条目，草稿保持 `partial`，返回最新 `SinkReport`。没有未完成目标或草稿不是 `partial` 时返回 `E_SINK_STATE`。
- 重试只处理已确认的条目；草稿内容在重试前后保持不变，状态按写入结果迁移。
- 写入中断时，JSONL 作为首个写入目标保留已确认内容；启动后按 `sink-retry.json` 补齐其余目标。
- 用户确认后、向首个目标写入前，主进程先把冻结的目标集合写入 `approved` 草稿的 `sinkTargets`，再写 `sink-retry.json` 意图记录，包含完整 `GlossaryEntry` 快照、`draftId`、冻结的目标集合、每目标 `pending` 状态、尝试次数与创建时间；每完成一个目标更新对应状态。应用崩溃后按 JSONL → Obsidian → SQLite 的顺序重放 `pending` 目标；处理每个派生目标前先确认 JSONL 目标为 `ok`，JSONL 为 `pending` 或 `failed` 时只重试 JSONL，不写入派生目标。重放完成后把草稿迁移到 `written`、`partial` 或 `failed`。
- `approved`、`partial` 或 `failed` 草稿没有对应 `sink-retry` 记录时，说明写入意图尚未生成或已丢失；启动后按草稿的 `sinkTargets`、当前 `review`、同词同域状态与 JSONL 最新快照重新生成意图，再执行写入。JSONL 已有同一 `draftId` 的条目时按该快照恢复，不重复追加。
- 重放按 `entryId` 与 `updatedAt` 幂等：JSONL 已存在同一快照时跳过追加；Obsidian 与 SQLite 按 `glossae_id` / `id` 覆盖同一版，不新增重复条目。
- 同一 `entryId` 只保留最新 `updatedAt` 的重试记录；新快照确认时替换旧的 pending 记录。重放前若 JSONL 已有更新的快照，丢弃旧记录，不覆盖新版本。
- 目标集合内全部目标成功后，先把草稿迁移到 `written`，再删除对应的 `sink-retry` 记录；启动时若记录全部为 `ok`，按 `written` 迁移并清理记录。
- `glossary.jsonl` 与 `drafts.jsonl` 按完整行追加，读取时忽略尾部不完整的半行；中间行无法解析时跳过该行并记录 `E_STORE_CORRUPT`，`glossary.jsonl` 把 `KnowledgeStatus.jsonlOk` 置为 `false`，`drafts.jsonl` 把 `draftStoreOk` 置为 `false`，其余有效行继续加载。
- `sink-retry.json` 使用临时文件、原子 rename 与 `fsync` 写入，并保留上一版。解析失败时备份为 `sink-retry.corrupt-<timestamp>.json`，记录 `E_SINK_STORE_CORRUPT`，`sinkRetryOk = false`；主进程按 `approved`、`partial` 与 `failed` 草稿的 `sinkTargets` 和 JSONL 最新快照重建意图，成功重建后继续重放并恢复 `sinkRetryOk = true`。无法重建的条目保持原草稿状态并在审核窗口提示，等待用户处理。

#### 6.7.5 术语回灌

- 解释动作开始前，先按 `normalizedTerm` 查询本地索引。
- SQLite 索引不可用时，按 JSONL 最新快照线性扫描。
- 命中时取最近 3 条高、中置信度条目，作为 `[用户术语表]` 注入提示词。
- 回灌内容包含词、领域、核心含义与证据，不含来源应用的完整窗口标题。
- 同词在不同领域的条目分别注入，由模型结合当前语境选择。

#### 6.7.6 Obsidian 写入

**目录设置**

| 设置项 | 说明 | 默认值 |
|---|---|---|
| Vault 路径 | 用户选择的 Obsidian 仓库根目录 | 空，首次启用时选择 |
| 子目录 | Vault 内的相对目录，支持多级路径 | `Glossae` |
| 文件名模板 | 每条术语的文件名，变量为 `{{term}}` 与 `{{domain}}` | `{{term}}.md` |
| 子目录变量 | 子目录支持 `{{domain}}`，空值使用 `general` | 无 |
| 模板预览 | 展示写入后的完整 Markdown | 只读 |

- 子目录在首次写入时自动创建。
- 子目录使用相对路径；包含 `..`、使用绝对路径或解析后落在 Vault 之外时，设置页拒绝保存。
- 子目录支持 `{{domain}}` 变量；变量为空时使用 `general`。
- 文件名模板必须包含 `{{term}}`，扩展名固定为 `.md`。
- 设置页提供“复制模板”按钮，用户可以把格式粘贴到自己的笔记规范中。

**文件格式**

默认模板如下。用户可以在设置中预览与复制，托管块之外的正文由用户自行维护。

```md
---
glossae_id: 0f0c2f7a-...
term: muse
domain: linux.do
kind: term
confidence: high
source_url: https://example.com/t/123
created: 2026-11-29T10:00:00Z
updated: 2026-11-30T09:30:00Z
---

# muse

<!-- glossae:begin -->

## 核心含义

当前语境下指某个模型或工具代号。

## 要点

- 常见于模型与工具讨论
- 具体含义随版块与上下文变化

## 出现记录

- 2026-11-29 · linux.do · 「最近在用 muse 写代码……」
- 2026-11-30 · linux.do · 「muse 的上下文窗口够用」

<!-- glossae:end -->
```

- Frontmatter 的固定键由应用维护：`glossae_id`、`term`、`domain`、`kind`、`confidence`、`source_url`、`created`、`updated`。写入时只更新这些固定键，保留用户新增的 frontmatter 键。
- `created` 取条目的 `createdAt`，`updated` 取条目的 `updatedAt`；合并时 `created` 保持不变，`updated`、`confidence` 与 `source_url` 更新为最新快照。
- 包含 `glossae_id` 的现有文件纳入托管；缺少其他固定键时补齐。YAML 无法解析时停止写入并在审核窗口中提示。
- “要点”按条目的 `keyPoints` 生成；列表为空时省略该节。
- “出现记录”按 `occurrences` 的顺序生成；合并时追加新记录并重写托管块。
- 文件名使用归一化术语，过滤 `/ \ : * ? " < > |` 等字符；`{{domain}}` 为空时使用 `general`，领域后缀同样过滤非法字符。
- 应用重写 frontmatter 固定键与 `glossae:begin` / `glossae:end` 之间的托管块；托管块之外的正文与用户新增的 frontmatter 键保持不变。
- 应用按 frontmatter 的 `glossae_id` 建立并维护 `glossae_id → 文件路径` 索引；启动与写入前扫描托管目录，文件重命名后按 `glossae_id` 重新定位。同一 `glossae_id` 命中多个文件时停止写入并在审核窗口中提示用户处理。
- 现有文件没有 `glossae_id` 时不接管；按当前模板新建文件并提示已保留原文件。目标路径已存在且未托管时，先追加 ` (领域)`，仍冲突时追加 `-2`、`-3` 等序号；所有候选路径都被占用时停止写入并保留草稿，绝不覆盖未托管文件。同词不同域发生文件名冲突时使用同一规则。
- 写入采用临时文件加原子替换，写入前保留一份 `.bak`。
- 写入前检查文件是否仍包含托管块标记；标记缺失、YAML 无法解析或同一 `glossae_id` 命中多个文件时停止写入，目标标记为 `blocked` 并返回不可自动重试的 `E_SINK_BLOCKED`，在审核窗口中提供修复提示与“重试写入”入口。

#### 6.7.7 SQLite 结构

```sql
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  term TEXT NOT NULL,
  normalized_term TEXT NOT NULL,
  domain TEXT,
  action TEXT NOT NULL,
  kind TEXT NOT NULL,
  core_meaning TEXT NOT NULL,
  evidence_quote TEXT NOT NULL,
  source_url TEXT,
  captured_at TEXT NOT NULL,
  confidence TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_term
  ON entries (normalized_term, domain);

CREATE INDEX IF NOT EXISTS idx_entries_updated
  ON entries (updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts
  USING fts5(term, core_meaning, domain, content='entries', content_rowid='rowid');

CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, term, core_meaning, domain)
  VALUES (new.rowid, new.term, new.core_meaning, new.domain);
END;

CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, term, core_meaning, domain)
  VALUES ('delete', old.rowid, old.term, old.core_meaning, old.domain);
END;

CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, term, core_meaning, domain)
  VALUES ('delete', old.rowid, old.term, old.core_meaning, old.domain);
  INSERT INTO entries_fts(rowid, term, core_meaning, domain)
  VALUES (new.rowid, new.term, new.core_meaning, new.domain);
END;
```

- 索引可以从 JSONL 全量重建。
- 全量重建时先清空 `entries`，再按最新 JSONL 快照写入，最后执行 `INSERT INTO entries_fts(entries_fts) VALUES('rebuild');`。
- 索引版本升级且 FTS schema 变化时，先删除并重建 `entries_fts` 及触发器；`entries` 和 JSONL 不删除。
- 索引版本使用 `PRAGMA user_version`；应用启动时检查版本，版本落后时后台重建。

#### 6.7.8 知识库页面与术语库窗口

- 默认 960 × 640，最小 720 × 480，单实例；`knowledge:open` 显示并聚焦窗口，`knowledge:init { query?, domain?, view? }` 在窗口加载完成后推送。
- **日常使用以应用内查看为主**：每次解释/翻译/润色完成后自动生成待审核词条；用户在应用内“知识库”页面的“待审核”视图检查并确认收录，收录后直接在“已收录”视图浏览与检索；同时在知识库页面提供按需**“导出到 Obsidian”**按钮，并支持在设置中按需开启“确认收录时自动同步到 Obsidian”。
- “已收录”视图通过 `knowledge:search` 或 `knowledge:list` 读取条目；“待审核”视图通过 `draft:list` 按 `draft`、`approved`、`partial` 与 `failed` 状态分别读取草稿，再按需调用 `draft:get`。`written` 与 `rejected` 只在已收录详情或历史中只读展示；历史视图提供“清理”入口，通过 `draft:purge { draftIds }` 删除终态草稿。
- 关闭窗口隐藏并保留当前查询、领域与视图，下次 `knowledge:open` 以新的初始化参数覆盖；应用重启后回到“已收录”与空查询。
- 窗口可以发送 `app:getRuntimeConfig`、`knowledge:search`、`knowledge:list`、`knowledge:getEntry`、`knowledge:approve`、`knowledge:reject`、`knowledge:retrySink`、`knowledge:stopRetry`、`knowledge:getSinkStatus`、`knowledge:rebuild`、`draft:list`、`draft:get`、`draft:createFromEntry`、`draft:purge`、`draft:open` 与 `settings:open`。

### 6.8 设置

**窗口与交互原则**

- 默认 880 × 640，最小 720 × 480，单实例；`settings:open` 显示并聚焦窗口，已有窗口通过 `settings:navigate { section }` 切换分组。
- **减少手打输入原则**：除 API 密钥、自定义服务地址、自定义搜索引擎模板等必要项外，可枚举或可录制的配置项统一采用下拉选择、多选标签、滑块或按键录制框；所有下拉框使用自定义箭头样式与充足右侧留白，避免箭头与边框重叠；下拉与开关类选项变更即时自动保存，模型新增与修改通过独立弹窗统一校验提交。
- **文案与呈现原则**：界面全面移除“档案”字眼，直接称作**模型**；设置页“知识库”面向普通用户去代码化展示，将存储路径、子目录与 Markdown 导出格式示例折叠至“高级导出与存储选项”。
- 关闭窗口隐藏并保留当前分组；首次启动且 `onboardingCompleted = false` 时显示引导面板，用户完成或跳过后写入 `onboardingCompleted = true`，通用页常驻系统权限状态卡片供随时授权与刷新。
- 托盘、工具栏、结果面板、搜索窗口与知识库窗口通过 `settings:open { section }` 请求设置分组；托盘调用主进程内部方法，不经过 renderer IPC。

| 分组 | 设置项 |
|---|---|
| 通用 | 系统权限卡片（中文化状态徽章与一键授权/刷新）、界面语言（跟随系统、中文、English）、主题、翻译目标语言（常见语言下拉 + 自定义）、开机自启、单实例状态（只读）、排除应用（标签列表 + 常见应用快捷添加 + 手动补充） |
| 模型 | 当前使用模型选择、流式输出开关（`streamOutput`）、**当前模型使用量统计卡片**（累计请求次数与成功/失败分布、输入/输出/总 Token、最近使用时间、刷新与一键清零）、紧凑模型摘要列表（附已用请求数与 Token 概览，支持设为当前 / 测试连接 / 修改 / 删除）与独立“新增/修改模型”弹窗（服务商预设、协议、地址、模型 ID + 测试拉取下拉、API 密钥、上下文与输出档位下拉、温度滑块、视觉能力、JSON 模式） |
| 语境 | 默认语境预算档位下拉、L1/L2/L3/L4 开关（标注阶段状态）、OCR 语言多选标签 |
| 搜索 | 默认搜索引擎、引擎列表与启用状态、右上角可折叠“新增自定义引擎”表单（含模板校验）、清除搜索会话数据 |
| 知识库 | 已收录/待审核词条概览、待审核保留时长下拉、导出到 Obsidian（自动同步开关、仓库目录选择、人话命名方式下拉、M4 按需导出入口）及折叠的“高级导出与存储选项”（子目录、格式示例复制、打开数据目录） |
| 快捷键 | 工具栏触发方式（自动+快捷键 / 仅快捷键 / 仅自动）、按键录制框（呼出工具栏 / 全局截图 / 面板关闭键）与一键恢复默认 |
| 关于 | 版本、许可证、打开数据目录、打开日志目录、开源仓库链接 |

首次启动时 `onboardingCompleted = false`，显示权限授权与模型配置引导；用户可以跳过，跳过后仍可在设置页继续配置。

- 语境 L2 默认开启；设置页的 L2 开关控制后续请求的默认值，语境卡片中的关闭只作用于当前对话的语境快照。
- `language` 支持 `system`、`zh-CN`、`en-US`；默认 `system`，渲染层启动时解析系统语言并按 `zh-CN` 回退，设置页保留“跟随系统”选项。
- 设置页提供“当前模型档案”选择器，请求固定使用 `activeProfileId`。该值为空且存在档案时，工具栏动作提示先选择档案；删除当前档案时清空该字段。
- “测试连接”只针对已保存的模型档案；新增档案或修改密钥后先保存，再调用 `model:test { profileId }`。
- 知识库路径、索引版本、条目数量、草稿数量、未完成写入数、存储校验状态与最近重建时间通过 `AppSettingsView.knowledgeStatus` 只读展示，由主进程派生，不写入设置文件。
- Obsidian Vault 路径通过 `dialog:pickDirectory { purpose: 'obsidianVault' }` 选择；取消时保持原值。
- 搜索模板“测试打开”通过 `search:test { template }` 校验并返回展开后的 URL，不写入 `activeEngineId`，也不打开搜索窗口。
- `search:clearData` 清空 `persist:search` 的 Cookie、缓存与站点设置，并重置当前搜索会话的 `query`、`engineId`、`lastUrl` 与导航历史；引擎列表与 `activeEngineId` 保留。
- `settings:update` 按顶层分组替换：`context`、`knowledge`、`search`、`shortcuts` 等分组需要提交完整分组对象；`profiles` 与 `apiKeyWrites` 按 9.4 的专用规则处理。

**密钥存储**

- 使用 Electron `safeStorage` 加密后写入设置文件。
- 设置文件保存 `apiKeyRef` 与按引用索引的密文映射；不保存明文密钥。
- 设置页回显密钥时只显示末四位。
- `settings:get` 返回的档案 DTO 包含 `apiKeyLastFour`，由主进程从 `SecretRecord.lastFour` 派生；`apiKeyRef`、密文与 `secrets` 继续留在主进程。
- `apiKeyWrites` 按 `profileId` 定位档案；主进程复用或生成该档案的 `apiKeyRef`，再以 `apiKeyRef` 为键加密写入 `secrets`。
- `apiKeyWrites.apiKey` 为空字符串时清除该档案密钥，`apiKeyLastFour` 变为 `null`。
- 后续提供设置导出时，默认剔除密钥密文与 `apiKeyLastFour`。

**草稿**

- 每个首轮模型动作完成后生成草稿，不写入术语库；追问不自动生成草稿。
- 草稿保留天数默认 7 天，按 `updatedAt` 计算；到期清理只作用于 `draft`、`written` 与 `rejected`，`approved`、`partial`、`failed` 保留到写入完成或用户明确放弃；`approved` 的放弃仍需满足无 `ok` 目标且写入流程未持锁。
- 草稿生成始终开启；设置只控制保留天数。
- 搜索与复制不生成草稿。

---

## 7. 交互规格

### 7.1 状态机

```
Idle
  → SelectionDetected
  → ToolbarVisible
  → ContextPreview
  → ActionChosen
  → ContextBuilding
  → Requesting
  → Streaming
  → ResultReady
  → Saved / Closed
  → Idle

ResultReady
  → FollowUp
  → ResultBinding（新追问 requestId，等待 result:ready）
  → Requesting
  → Streaming
  → ResultReady

Idle
  → CaptureOverlay
  → CaptureRegion
  → CaptureComplete
  → CaptureAction
  → OcrConfirm / Requesting（按 6.1.2 分支）
  → Streaming
  → ResultReady
  → Closed / Saved
  → Idle

CaptureAction
  → Requesting（vision:true）
  → OcrConfirm（文字通道 OCR 成功待确认）
  → ExtractTextEditing（capture:ocr 成功）
  → CaptureFailed（OCR 失败，保留最新 CaptureComplete）
  → CaptureCancelled
  → CaptureComplete（切换整屏/目标显示器后重新确认）
CaptureComplete → CaptureAction（capture:completed 成功）

OcrConfirm
  → Requesting（用户确认）
  → CaptureAction（取消确认）

CaptureAction | OcrConfirm → Requesting 时关闭截图覆盖层，保留 CaptureSession 直到结果面板关闭或用户丢弃
```

失败分支：

```
ContextBuilding → ContextDegraded（跳过失败层，继续）
ContextBuilding → ContextTimeout（文字选区入口的 L2 1.5s 未完成，关闭 L2，记录 contextTimeout）
ContextBuilding → FetchFailed（链接正文不可用；提示全选复制后重新触发）
ContextDegraded → Requesting
ContextTimeout → Requesting
FetchFailed → Idle（result:close）
ContextBuilding → Cancelled（ai:cancel，设置 interrupted = true，发送 ai:done）
Requesting → ProviderError（显示错误与重试）
Requesting → Cancelled（ai:cancel，保留已生成内容，设置 interrupted = true，发送 ai:done）
Streaming → Cancelled（保留已生成内容，设置 interrupted = true，发送 ai:done，随后进入 ResultReady）
Cancelled → ResultReady（可点击 result:retry 重新请求）
ResultReady → SchemaInvalid（本地修复一次，模型重试一次，仍失败则展示原始文本）
SchemaInvalid → Requesting（模型修复重试一次）
SchemaInvalid → ResultReady（仍失败，展示原始文本）
ResultReady → EvidenceRetry（本地重匹配，模型重试一次，仍失败则降为低置信度）
EvidenceRetry → Requesting（证据模型重试一次）
EvidenceRetry → ResultReady（仍失败，降为低置信度）
ResultBinding → Closed（result:ready 超时，记录 E_RENDERER_TIMEOUT，释放对话与 CaptureSession 并关闭结果面板）
ContextBuilding | Requesting | Streaming | ResultReady | ProviderError | Retrying → Closed（result:close，释放请求快照并中止在途抓取）
ProviderError | Cancelled → Retrying（result:retry，复用语境与原图，清除 interrupted）
ResultReady（interrupted = true）→ Retrying（result:retry，复用语境与原图，清除 interrupted）
Retrying → Requesting
Retrying → Cancelled（ai:cancel）
ResultReady → Saved → Idle
ToolbarVisible → SearchWindow（点击搜索，跳过模型请求）
SearchWindow → SearchLoading → SearchReady / SearchFailed
SearchLoading → SearchReady（用户点击停止，保留已加载内容）
SearchWindow → ResultPanel（点击解释当前页面，立即打开结果面板）
ResultPanel → ContextBuilding（抓取正文；抓取失败时使用标题、URL 与 pageFetchFailed 降级标记）
SearchWindow → ResultPanel（页面选区，使用当前标题、URL 与关键词）
CaptureOverlay → CaptureCancelled（按 Esc 或关闭覆盖层）
CaptureOverlay → CaptureFailed（截图会话或裁剪失败；此时没有最新 CaptureComplete）
CaptureComplete → CaptureFailed（OCR 失败；保留最新 CaptureComplete 与图片）
CaptureFailed → CaptureAction（仅 OCR 失败时；重试或返回工具栏，保留会话与图片）
CaptureFailed → CaptureOverlay（仅截图或裁剪失败时；重新框选）
CaptureFailed → CaptureCancelled（关闭或丢弃）
CaptureCancelled → Idle
ExtractTextEditing → Idle（复制或关闭；继续解释时回到 CaptureAction）
CaptureOverlay | CaptureComplete | CaptureAction | OcrConfirm → CaptureCancelled（owner 销毁或覆盖层重载，释放会话）
```

所有动作在 `ActionChosen` 后先进入结果面板打开状态；L2 采集、链接抓取与页面正文抓取在面板已显示后进行，完成后进入 `Requesting`，失败时按 6.3、6.6 的降级规则继续或终止本次请求。

### 7.2 时间目标

| 事件 | 目标 |
|---|---|
| 冷启动到托盘可用 | ≤ 3s |
| 选区事件到工具栏可见 | ≤ 150ms |
| 点击动作到结果面板出现 | ≤ 300ms |
| 动作点击后 L2 等待上限 | ≤ 1.5s |
| 点击搜索到搜索窗口出现 | ≤ 300ms |
| 搜索窗口首次渲染搜索结果 | ≤ 2.5s，受网络状况影响 |
| 典型请求首 token | ≤ 3s |
| 空闲内存占用 | ≤ 250MB |

结果面板在动作点击后立即出现并显示生成中状态。主进程并行完成语境；普通文字选区入口的 L2 最多等待 1.5 秒，期限内完成则并入最终快照，超时按 L2 失败处理并继续请求。链接正文抓取与“解释当前页面”的正文抓取同样在结果面板已显示后进行，期间显示“语境准备中”；抓取完成或降级后启动模型。截图入口、链接抓取文档模式（`origin = 'link'`）与“解释当前页面”跳过 L2，不进入 `ContextTimeout`。L2 尚未完成时，结果面板出现时间不受 OCR 影响，并在元信息中显示“语境准备中”；L2 超时降级后显示“语境未就绪”。

### 7.3 键盘

| 按键 | 行为 |
|---|---|
| `Esc` | 关闭工具栏、截图覆盖层、结果面板、审核窗口或搜索窗口；这是 `shortcuts.closePanel` 的默认值，可在设置中修改 |
| `Enter` | 确认截图选区 |
| `CommandOrControl+Enter` | 发送追问 |
| `Tab` | 在工具栏与面板控件之间移动焦点 |
| `CommandOrControl+L` | 搜索窗口聚焦时聚焦关键词输入框 |
| `CommandOrControl+R` | 搜索窗口聚焦时刷新当前页面 |
| `CommandOrControl+Shift+O` | 搜索窗口聚焦时在系统浏览器打开当前页面 |

### 7.4 多显示器与缩放

- 工具栏与结果面板按选区或鼠标所在显示器的工作区定位，结果面板贴近选区。搜索窗口在结果面板已打开时放在其外侧；只有搜索动作时，搜索窗口贴近选区或鼠标。
- 两者同时显示时，先保证搜索窗口完整可见，再把结果面板放在选区与搜索窗口之间；空间不足时先翻转结果面板，仍不足再翻转搜索窗口。
- 使用显示器缩放比例换算截图坐标。
- 截图覆盖层覆盖所有显示器；跨屏框选按 `CaptureResult.displayRects` 中每个显示器的物理坐标与 `scaleFactor` 由主进程裁剪并合并为一张图。

坐标单位：`SelectionSnapshot.bounds` 与窗口定位使用 DIP；`DisplayGeometry.bounds`、`DisplayGeometry.workArea`、`CaptureDisplayRect.rect` 与截图裁剪使用物理像素。跨屏合成与窗口定位按 `scaleFactor` 在两类坐标之间换算。

**窗口层级**

| 层级 | 窗口 |
|---|---|
| 最高 | 截图覆盖层（所有显示器，压暗层满载） |
| 高 | 审核窗口（聚焦时置于结果面板之上） |
| 中高 | 结果面板（默认普通窗口层级，切至其他应用时自然退至后台保留会话；点击标题栏置顶后提升至 `floating`） |
| 中 | 搜索窗口（默认普通窗口层级，点击置顶后提升至 `floating`，与已置顶的结果面板同显时低于结果面板） |
| 低 | 工具栏（macOS 非激活 `panel` 浮层，切应用/点击外部自动隐藏）、设置窗口与知识库窗口 |

截图覆盖层打开时提升到所有普通窗口之上，并在 macOS 全屏 Space 中保持可见；macOS 程序坞图标采用按内容窗口动态显隐策略：后台闲置及关闭所有内容窗口（设置/结果/搜索/知识库/审核）后自动隐藏程序坞图标，仅保留顶部菜单栏常驻；打开任一内容窗口期间平稳显示程序坞图标，避免反复跳动。

### 7.5 无障碍

- 工具栏与结果面板的按钮提供可见标签与 `aria-label`。
- 焦点顺序与视觉顺序一致。
- 流式输出使用 `aria-live="polite"`。
- 高对比度主题下保持文字与背景的对比度。

---

## 8. 技术架构

### 8.1 技术栈

| 层 | 选型 |
|---|---|
| 运行时 | Electron 45.5.0，锁定主版本并按安全更新升级 |
| 语言 | TypeScript 5.9.3，`strict: true` |
| 包管理 | pnpm 12.23.0 |
| 构建 | electron-vite 6.0.0 |
| 界面 | React 19.3.1、Radix Primitives、CSS Modules、设计 token |
| 状态 | Zustand |
| 校验 | Zod |
| Markdown | react-markdown、remark-gfm |
| 测试 | Vitest 5.1.2、Playwright 1.65.1（Electron） |
| 打包 | electron-builder 26.18.0 |
| 取词 | selection-hook 2.1.2 |
| 窗口信息 | active-win 9.0.0 |
| OCR | Guten OCR 1.4.9（PaddleOCR + ONNX Runtime） |
| 正文提取 | linkedom + @mozilla/readability |
| SQLite | better-sqlite3 13.2.0 |

**原生模块基线**

- `selection-hook` 基于 Node-API（`node-addon-api`），按 Node-API 版本兼容，无需针对 Electron 的 V8 ABI 重新编译。
- `better-sqlite3` 与 `onnxruntime-node` 按 Electron 主版本准备预编译产物；缺失时在安装阶段编译。
- `@gutenye/ocr-node` 附带 PaddleOCR 模型资产，模型来自 PaddleOCR，按 Apache-2.0 分发；打包时放入 `asarUnpack`。
- `electron-builder` 的 `npmRebuild` 按需开启，原生模块统一放入 `asarUnpack`。

### 8.2 目录结构

```
glossae/
├── package.json
├── electron.vite.config.ts
├── tsconfig.json
├── src/
│   ├── core/
│   │   ├── context/          # 语境裁剪与 token 估算
│   │   ├── capture/          # 截图会话、显示器坐标、矩形计算与校验（纯逻辑）
│   │   ├── actions/          # 动作注册表
│   │   ├── routing/          # 文本与图片分流
│   │   ├── answer/           # 输出规则、增量 JSON 字段解析、证据校验（纯逻辑）
│   │   ├── glossary/         # 归一化、去重、合并
│   │   ├── review/           # 草稿状态、审核字段、批量确认
│   │   ├── search/           # 引擎模板校验与搜索 URL 生成
│   │   └── ports/            # 端口接口：Selection、Window、Capture、Clipboard、Ocr、Provider、Sink、Hotkey、Panel、Search、Secret、Permission
│   ├── contracts/
│   │   ├── ipc.ts            # 通道名与 Zod schema
│   │   ├── facade.ts         # renderer 可用的动作视图与纯解析函数，从 core 重导出
│   │   ├── settings.ts       # 设置 schema
│   │   ├── errors.ts         # 错误码
│   │   └── types.ts          # IPC/DTO 类型与 Zod 推导类型
│   ├── main/
│   │   ├── index.ts          # 生命周期、单实例、托盘
│   │   ├── windows/          # 工具栏、结果面板、搜索窗口、设置、术语库、审核窗口、截图覆盖层
│   │   ├── ipc/              # 通道处理器
│   │   ├── services/         # 请求注册表与管线、语境、搜索、审核、知识库、设置
│   │   ├── platform/         # selection-hook、active-win、截图抓取与合成、OCR、剪贴板、快捷键、密钥、权限、窗口
│   │   ├── providers/        # openai-compatible、anthropic
│   │   └── sinks/            # jsonl、obsidian、sqlite
│   ├── preload/
│   │   └── index.ts          # 暴露 window.glossae
│   └── renderer/
│       ├── app/
│       ├── surfaces/         # toolbar、result、search、settings、knowledge、review、capture
│       ├── components/
│       ├── stores/
│       ├── i18n/
│       └── styles/
├── tests/
│   ├── unit/
│   ├── contract/
│   ├── integration/
│   ├── e2e/
│   └── fixtures/
├── scripts/
└── docs/
    ├── decisions/
    └── verification/
        └── windows/
```

### 8.3 依赖方向

```
renderer → contracts
preload  → contracts
main     → core, contracts, Electron, Node
contracts → core, Zod
core     → 无 Electron、无 Node 内置模块、无网络、无第三方运行时
```

- `core` 只包含纯函数、领域类型与端口接口，测试时不启动 Electron。
- `contracts` 依赖 `core` 的领域类型，提供 Zod schema、IPC/DTO 与 renderer 可用的纯 facade；renderer 与 preload 不直接导入 `src/core`。
- `main` 通过 `core/ports` 注入平台实现。
- `renderer` 通过 `window.glossae` 调用主进程，不直接访问 Node。
- `core/review` 提供草稿状态迁移与字段校验的纯规则；`main/services/review` 负责锁、持久化、队列与副作用编排，写入目标只接收 `approved` 条目。
- ESLint 使用 `no-restricted-imports` 阻止 `core` 引入 Electron、Node 内置模块与第三方包；阻止 `renderer`、`preload` 直接导入 `src/core`。

**可维护性约束**

- `main/services/requests` 是请求生命周期的唯一所有者：创建 `requestId`、维护 `baseRequestId` 对话、最终确定语境、调用 provider、推送增量、取消、重试与释放。窗口只保存当前 `requestId` 与展示状态。
- 每个模型动作只有一条主进程执行路径；首次请求、追问、截图解释与页面解释共享同一请求注册表、同一取消/重试逻辑与同一事件路由。
- 窗口表面只负责输入、展示与用户意图，不拼装模型请求、不计算去重、不直接读写 SQLite 或文件。
- `core` 模块之间通过公开类型与纯函数组合；跨模块副作用通过 `core/ports` 注入，禁止读取其他模块的内部状态。
- `contracts/facade.ts` 只重导出 `core` 的纯动作元数据、增量解析与证据规则，不复制实现；renderer 通过该 facade 复用唯一规则。
- 每个 IPC 通道只有一份 Zod schema、一个主进程处理器与一个 sender 白名单；新增窗口必须同步更新目录、进程职责、IPC 表与测试。
- 状态变更集中在 `core` 纯规则或 `main/services`；renderer store 只保存视图状态与当前请求标识。
- `main/services/requests` 为每个对话维护首轮快照、当前请求与历史回答；`result:open { requestKind: 'followUp' }` 只替换当前展示请求，不释放首轮快照。

### 8.4 进程模型

| 进程 | 职责 |
|---|---|
| main | 取词、窗口、搜索页容器、截图、OCR、模型请求、知识库写入、设置 |
| preload | 暴露窄接口，转发调用；参数校验由主进程统一完成 |
| renderer | 工具栏、结果面板、搜索窗口外壳、设置页、术语库窗口、审核窗口、截图覆盖层的界面 |

渲染进程启用 `contextIsolation`、关闭 `nodeIntegration`、启用 `sandbox`。

**窗口重载同步**

| 窗口 | `did-finish-load` 后主进程动作 |
|---|---|
| 工具栏 | 有当前选区时重发 `selection:changed`；有快照时重发 `context:changed` |
| 结果面板 | 重发当前 `result:open`（含最新准备状态）并等待 `result:ready`；握手完成后重发状态：已完成回答重发 `ai:done`，正在流式时中止 provider 流并保留快照与已生成文本、重发带 `interrupted = true` 的 `ai:done`，处于 `ProviderError` 时重发 `ai:error`，已有草稿时重发 `draft:create`。主进程不通过 `result:retry` 恢复窗口；用户点击“重试”后仍由 renderer 发送 `result:retry` |
| 搜索窗口 | 重发 `search:state`，并重新创建页面视图 |
| 设置窗口 | 重发 `settings:navigate { section }`，页面自行调用 `settings:get` |
| 术语库窗口 | 重发 `knowledge:init`，页面自行调用 `knowledge:list` 或 `draft:list` |
| 审核窗口 | 重发 `draft:init { draftId }`，页面自行调用 `draft:get` 与 `knowledge:getSinkStatus` |
| 截图覆盖层 | 重载视为取消当前 `CaptureSession`，释放图片与 OCR 副本 |

握手超时：`result:ready` 与审核窗口的 `draft:get` 各等待 2 秒。`result:ready` 超时后中止当前对话及在途语境抓取，释放该对话的语境、截图快照与关联的 `CaptureSession`（如有），并关闭结果面板；审核窗口 `draft:get` 超时后关闭审核窗口并保留草稿，用户可重新 `draft:open`。截图抓取与合成总时限 10 秒；超时按 `E_CAPTURE_FAILED` 处理并恢复覆盖层。

### 8.5 IPC 契约

| 通道 | 方向 | 载荷 |
|---|---|---|
| `selection:changed` | main → toolbar | `SelectionSnapshot` |
| `context:update` | toolbar → main | `ContextUpdatePayload` |
| `context:changed` | main → toolbar | `ContextSnapshot` |
| `toolbar:run` | toolbar → main | `{ actionId: ModelActionId, selectionId, enableWebSearch? }` |
| `toolbar:dismiss` | toolbar → main | `{ selectionId }` |
| `toolbar:hide` | main → toolbar | `{ selectionId }` |
| `capture:start` | main → capture | `{ session: CaptureSession }` |
| `capture:activate` | main → capture | `{ sessionId, displayId }` |
| `capture:complete` | capture → main | `CaptureSelection`；响应 `null`，完成事件通过 `capture:completed` 推送 |
| `capture:completed` | main → capture | `CaptureCompletion` |
| `capture:cancel` | capture → main | `{ sessionId }` |
| `capture:ocr` | capture → main | `{ sessionId }` |
| `capture:ocrResult` | main → capture | `{ sessionId, imageRevision, ocrRevision, text?, error?: AppError }` |
| `capture:explain` | capture → main | `{ sessionId, ocrText?, instruction?, enableWebSearch? }` |
| `capture:copyImage` | capture → main | `{ sessionId }` |
| `capture:copyText` | capture → main | `{ sessionId, text }` |
| `search:open` | renderer → main | `{ query, engineId?, selectionId? }` |
| `search:show` | renderer → main | 无 |
| `search:update` | renderer → main | `{ query?, engineId? }` |
| `search:navigate` | renderer → main | `{ action: 'back' \| 'forward' \| 'reload' \| 'stop' }` |
| `search:openExternal` | renderer → main | 无 |
| `search:state` | main → renderer | `SearchState` |
| `search:extract` | renderer → main | 无 |
| `search:extracted` | main → renderer | `{ title, url, text?, error?: AppError }` |
| `search:explainPage` | renderer → main | 无 |
| `search:close` | renderer → main | 无 |
| `search:setPinned` | search → main | `{ pinned: boolean }`；响应 `{ pinned: boolean }` |
| `search:test` | renderer → main | `{ template }`；响应 `{ ok, resolvedUrl?, error?: AppError }` |
| `search:testWebSearch` | settings → main | `{ query? }`；响应 `{ ok, latencyMs, resultCount, error?: AppError }` |
| `clipboard:writeText` | renderer → main | `{ text }` |
| `ai:started` | main → renderer | `AiStartedPayload` |
| `ai:delta` | main → renderer | `AiDeltaPayload` |
| `ai:cancel` | renderer → main | `{ requestId }` |
| `ai:done` | main → renderer | `AiDonePayload` |
| `ai:error` | main → renderer | `AiErrorPayload` |
| `result:open` | main → result | `ResultOpenPayload` |
| `result:ready` | result → main | `{ requestId }` |
| `result:close` | result → main | `{ requestId }` |
| `result:retry` | result → main | `{ requestId, enableWebSearch? }` |
| `result:followUp` | result → main | `{ baseRequestId, instruction?, includeDocumentText?, includeImage?, enableWebSearch? }` |
| `result:copy` | renderer → main | `{ requestId }` |
| `result:copyImage` | result → main | `{ requestId }`；响应 `null` |
| `result:saveImage` | result → main | `{ requestId }`；响应 `{ saved: boolean; filePath?: string }` |
| `result:revealSource` | renderer → main | `{ requestId, mode: 'activate' \| 'copyEvidence' \| 'openOriginal', locateInPage?: boolean }`；响应 `{ target: 'window' \| 'clipboard' \| 'browser' }` |
| `result:setPinned` | result → main | `{ pinned: boolean }`；响应 `{ pinned: boolean }` |
| `settings:open` | renderer → main | `{ section?: 'general' \| 'model' \| 'context' \| 'search' \| 'knowledge' \| 'shortcuts' \| 'about' }` |
| `settings:navigate` | main → settings | `{ section }` |
| `settings:get` | renderer → main | 无；响应 `AppSettingsView` |
| `settings:update` | renderer → main | `SettingsPatch` |
| `model:test` | renderer → main | `{ profileId }` |
| `model:list` | renderer → main | `{ profileId }` |
| `model:getUsage` | settings → main | 无；响应 `{ byProfile: Record<string, ModelUsageStats> }` |
| `model:resetUsage` | settings → main | `{ profileId }`；响应 `{ stats: ModelUsageStats }` |
| `draft:create` | main → result | `{ requestId, draft: DraftEntryView } \| { requestId, error: AppError }` |
| `draft:init` | main → review | `{ draftId }` |
| `draft:list` | renderer → main | `{ status?: DraftStatus }` |
| `draft:get` | renderer → main | `{ draftId }` |
| `draft:update` | renderer → main | `{ draftId, patch: DraftPatch }` |
| `draft:reject` | renderer → main | `{ draftId }` |
| `draft:createFromEntry` | renderer → main | `{ entryId }` |
| `draft:createRevision` | renderer → main | `{ requestId }` |
| `draft:purge` | renderer → main | `{ draftIds }`；响应 `{ purged, skipped, skips }` |
| `draft:open` | renderer → main | `{ draftId }` |
| `knowledge:approve` | renderer → main | `{ draftIds }` |
| `knowledge:open` | renderer → main | `{ query?, domain?, view?: 'entries' \| 'drafts' }` |
| `knowledge:search` | renderer → main | `{ query, domain? }` |
| `knowledge:list` | renderer → main | `{ query?, domain?, limit, offset }` |
| `knowledge:getEntry` | renderer → main | `{ entryId }` |
| `knowledge:reject` | renderer → main | `{ draftIds }` |
| `knowledge:retrySink` | renderer → main | `{ entryId }` |
| `knowledge:stopRetry` | renderer → main | `{ entryId }` |
| `knowledge:getSinkStatus` | renderer → main | `{ draftId }`；响应 `SinkReport \| null` |
| `knowledge:rebuild` | renderer → main | 无 |
| `knowledge:init` | main → knowledge | `KnowledgeOpenState` |
| `knowledge:sinkStatus` | main → renderer | `SinkReport` |
| `knowledge:indexStatus` | main → renderer | `KnowledgeStatus` |
| `search:clearData` | renderer → main | 无 |
| `permission:status` | renderer → main | 无 |
| `permission:request` | renderer → main | `{ kind: 'accessibility' \| 'screen' }` |
| `dialog:pickDirectory` | renderer → main | `{ purpose: 'obsidianVault' }`；响应 `{ path: string \| null }` |
| `system:openPath` | renderer → main | `{ kind: 'userData' \| 'logs' \| 'glossary' }` |
| `shell:openExternal` | renderer → main | `{ url }` |
| `app:getRuntimeConfig` | renderer → main | 无；响应 `RuntimeConfigView` |
| `app:runtimeConfigChanged` | main → renderer | `RuntimeConfigView` |

**响应**

- 表中未标明响应的 renderer → main 通道成功时返回 `null`。
- `search:open` 返回本次有效引擎 `{ engineId }`；`settings:update` 返回更新后的 `AppSettingsView`。
- `model:test` 返回 `ProviderTestResult`；`model:list` 返回 `string[]`。
- `permission:status` 与 `permission:request` 返回 `PermissionStatus`。
- `draft:list` 返回 `DraftEntryView[]`；`draft:get`、`draft:update` 与 `draft:reject` 返回 `DraftEntryView`；`draft:createFromEntry` 与 `draft:createRevision` 返回 `{ draftId }`；`draft:purge` 返回 `{ purged, skipped, skips }`；`draft:open` 返回 `null`。未知草稿返回 `E_DRAFT_NOT_FOUND`，状态不允许返回 `E_DRAFT_STATE`；`draft:createFromEntry` 的未知条目返回 `E_ENTRY_NOT_FOUND`。
- `knowledge:open` 返回 `null`，初始查询通过 `knowledge:init` 推送给术语库窗口；`knowledge:search` 与 `knowledge:list` 返回 `GlossaryEntry[]`；`knowledge:getEntry` 返回 `GlossaryEntry`，未知条目返回 `E_ENTRY_NOT_FOUND`；`knowledge:approve` 返回 `{ reports: SinkReport[]; skipped: number; invalid: ReviewFieldError[] }`；`knowledge:reject` 返回 `{ rejected: number; skipped: number; skips: DraftSkipReason[] }`；`knowledge:retrySink`、`knowledge:stopRetry` 与 `knowledge:getSinkStatus` 返回 `SinkReport` 或 `SinkReport \| null`；`knowledge:rebuild` 返回 `KnowledgeStatus`。
- `search:extract` 返回 `null`，提取结果通过 `search:extracted` 推送；`result:retry`、`result:close`、`result:followUp`、`result:copy` 与 `ai:cancel` 返回 `null`；`result:close` 与 `ai:cancel` 对已释放的请求幂等返回 `null`。`result:copy` 与 `result:revealSource` 对未知或已释放的 `requestId` 返回 `E_REQUEST_NOT_FOUND`，当前回答尚未完成时返回 `E_REQUEST_STATE`。
- `system:openPath` 与 `shell:openExternal` 返回 `null`；`shell:openExternal` 只接受 `http` 与 `https`，其他协议返回 `E_CONTRACT_INVALID`。搜索窗口的当前页统一使用 `search:openExternal`；`shell:openExternal` 用于设置页“关于”等普通外部链接。
- `search:test` 与 `model:test` 的模板、连接或鉴权结果通过声明的 `ok: false` 与 `error` 返回；载荷校验、未知窗口或内部失败仍以 `AppError` 拒绝。`permission:status` 与 `permission:request` 的未授权状态属于正常返回值，系统拒绝不会自动转成 invoke 异常。

**规则**

- 每个通道在 `contracts/ipc.ts` 中有一份 Zod schema。
- 主进程在处理器入口校验载荷；schema 或组合校验失败返回 `E_CONTRACT_INVALID`，请求合法但状态不允许时返回对应的状态错误码。
- 处理器按 `event.sender.id` 校验调用方窗口。
- preload 只暴露方法，不暴露 `ipcRenderer`。
- 所有 renderer → main 通道使用 `invoke`；成功时返回声明的结果，失败时以 `AppError` 拒绝。main → renderer 通道使用 `send`。模型流在 `ai:error` 中返回请求级错误；IPC 载荷校验失败在 invoke 的拒绝中返回 `E_CONTRACT_INVALID`。
- `search:open` 由发起搜索的窗口在用户明确选择引擎后调用；`selectionId` 用于定位搜索窗口。`search.activeEngineId` 为空时必须携带启用的 `engineId`，主进程使用并写入默认引擎，并广播 `app:runtimeConfigChanged`；该值非空时优先使用请求中的启用 `engineId`，省略 `engineId` 时使用默认引擎，均不修改默认值。`activeEngineId` 指向已删除或已停用引擎且请求省略 `engineId` 时，使用 `order` 最小的启用引擎，并保留原 `activeEngineId`。`activeEngineId` 为空且未携带 `engineId` 时返回 `E_CONTRACT_INVALID`，由 renderer 打开引擎选择面板。请求中的 `engineId` 与 `search:update` 的 `engineId` 必须是启用引擎，停用或已删除的引擎一律返回 `E_SEARCH_ENGINE_INVALID`；回退只发生在请求省略 `engineId` 时。`search:show` 与 `search:test` 不写默认值；默认引擎的后续修改通过 `settings:update` 的完整 `search` 分组完成。主进程检测到没有启用引擎时返回 `E_SEARCH_ENGINE_NONE`，由 renderer 调用 `settings:open { section: 'search' }`。
- `search:open` 始终执行请求中的搜索；`search:show` 只重新打开窗口并加载会话内 `lastUrl`，没有历史时显示空白起始页，不执行新搜索。`search:open`、`search:show`、`search:update`、页面导航与加载状态变化时，主进程向搜索窗口推送 `search:state`；`SearchState.query` 与 `engineId` 表示当前搜索会话值，空白页取 `query = ''`、`engineId = null`。`search:update` 更新关键词或引擎后，按当前引擎生成 URL 并在搜索窗口加载；没有当前会话 `engineId` 时必须携带启用引擎，否则返回 `E_CONTRACT_INVALID`，由搜索窗口打开引擎选择。引擎切换只作用于当前会话，不修改 `activeEngineId`。
- `search:clearData` 清空 `persist:search` 的 Cookie、缓存与站点设置，并重置当前搜索会话的 `query`、`engineId`、`lastUrl` 与导航历史；引擎列表与 `activeEngineId` 保留。
- `search:explainPage` 由主进程生成 `requestId`，立即通过 `result:open { requestKind: 'first', ... }` 打开结果面板并开始正文抓取；抓取不等待 `result:ready`，`result:ready` 只控制 `ai:*` 事件。正文抓取完成或失败降级后冻结快照；主进程在收到 `result:ready` 且快照已冻结后启动模型请求，通过 `ai:*` 事件把增量与结果路由到结果面板。抓取期间结果面板显示正文准备状态；抓取失败时设置 `degradedReasons = ['pageFetchFailed']`，仍启动请求。`result:ready` 超时或 `result:close` 中止在途抓取。
- 模型动作的 `toolbar:run` 只接受 `explain`、`translate`、`summarize` 与 `polish`；复制由工具栏调用 `clipboard:writeText`，搜索由工具栏调用 `search:open`，二者不进入 `toolbar:run`。主进程为 `toolbar:run` 生成 `requestId` 并创建请求状态；结果面板立即通过 `result:open { requestKind: 'first', ... }` 打开，只接收 `ResultContextView`，不接收完整 `ContextSnapshot`。
- `toolbar:run` 时主进程以当前 `selectionId` 快照创建请求；文字选区入口的 L2 仍在采集时最多等待 1.5 秒，期限届满按 L2 失败处理并关闭 L2，回答记录 `degradedReasons = ['contextTimeout']`。截图入口与“解释当前页面”跳过 L2。最终快照在启动模型流前写入请求状态并冻结，后续 `context:update` 返回 `E_CONTEXT_FROZEN`。
- 主进程在 `result:ready` 后启动模型流，并在首个 delta 前发送 `ai:started`；结果面板只关联 `ai:*` 事件并启用取消。`result:ready` 在每次 `result:open` 后重新握手。
- `result:followUp { baseRequestId, ... }` 由主进程校验首轮快照，创建新的 `requestId`，复用首轮语境、截图原图与 OCR，并从请求注册表重建最近 20 轮对话历史；主进程通过新的 `result:open { requestKind: 'followUp', ... }` 绑定结果面板，收到 `result:ready` 后启动追加请求。追问沿用首轮 `actionId`。`baseRequestId` 找不到快照时返回 `E_REQUEST_NOT_FOUND`；首轮快照存在但尚无完成回答时返回 `E_REQUEST_STATE`。
- 工具栏在选区消失或页面滚动时由主进程发送 `toolbar:hide { selectionId }`；工具栏隐藏后清除该 `selectionId` 的临时展示状态，并丢弃迟到的 `context:changed`，直到收到新的 `selection:changed`。主进程继续按快照生命周期管理语境。
- 截图入口与解释当前页面同样由主进程创建请求，通过 `result:open` 打开结果面板，只下发 `ResultContextView`；收到 `result:ready` 后在首个 delta 前发送 `ai:started`。所有请求路径共用同一请求注册表、取消与重试逻辑。
- 结果面板同一时刻只绑定一个 `requestId`，但一次对话可以拥有首轮与多个追问请求。`result:open { requestKind: 'first' }` 在发送前中止并释放当前对话的旧请求、图片、语境快照、在途语境抓取与关联的 `CaptureSession`；`result:open { requestKind: 'followUp' }` 只中止当前展示请求，保留首轮快照、历史回答与截图会话。结果面板收到新的 `result:open` 时清空旧内容并重新握手。
- `result:ready` 是结果面板完成事件订阅的握手；主进程在收到该消息前不发送 `ai:started`、`ai:delta`、`ai:done` 或 `ai:error`。每次 `result:open` 后重新等待 `result:ready`；未知或已释放的 `requestId` 返回 `E_REQUEST_STATE`。`result:close` 中止整个对话及在途语境抓取、释放图片、OCR、语境快照与关联的 `CaptureSession`，并停止向该对话的所有 `requestId` 发送后续 `ai:*` 事件；`ai:cancel` 在 `ContextBuilding`、`Requesting` 或 `Streaming` 阶段中止当前请求，保留已生成内容、设置 `interrupted = true` 并推送 `ai:done`（对已释放或已完成请求幂等返回 `null`）；`result:retry` 对 `ProviderError`（`retryable = true`）与 `interrupted = true` 请求开放，沿用同一 `requestId`，使用当前 `activeProfileId` 重新计算分段，复用已保存的语境与截图原图，清除 `interrupted` 标记并清空已有增量后重新发送 `ai:started`，没有可用档案时返回 `E_MODEL_PROFILE_INVALID`，找不到快照时返回 `E_REQUEST_NOT_FOUND`，当前请求仍在流式、已正常完成（非 `interrupted`）或错误不可重试时返回 `E_REQUEST_STATE`。
- `capture:complete` 在鼠标松开、`Enter` 确认或切换选区/整屏/目标显示器后由承载工具栏的覆盖层发送 `CaptureSelection { sessionId, mode, displayRects }`；主进程校验后临时隐藏全部覆盖层，按 `displayRects` 抓取并合成图片，在 invoke 返回 `null` 后向该发送窗口推送 `capture:completed`。发送窗口同时成为本次抓取的 owner；从 `CaptureComplete` 到结果面板启动或取消期间，光标移动不改变 owner，`capture:completed` 与 `capture:ocrResult` 只发回 owner。owner 在抓取或合成期间销毁时，主进程取消本次抓取、恢复覆盖层并释放会话。主进程按递增 `imageRevision` 只接受最新结果，保存图片、最终截图模式与 `displayRects`，清除旧 OCR 副本并递增 `ocrRevision`；图片只保存在主进程，`CaptureSelection` 不含图片数据。`capture:complete` 的载荷错误返回 `E_CONTRACT_INVALID`，抓取或合成失败返回 `E_CAPTURE_FAILED`、恢复全部覆盖层且不推送 `capture:completed`。`capture:ocr` 只读取该会话图片并返回 `capture:ocrResult`；`capture:explain` 接受 `sessionId` 与可选 `ocrText` 并从会话取图，文字通道要求 `ocrText` 来自用户确认，视觉通道可携带覆盖层已有的 OCR 结果作为可选证据。文字通道缺少 `ocrText` 时，主进程执行 OCR 并返回 `capture:ocrResult`，等待确认，不启动模型请求；视觉通道继续图片请求，OCR 失败时按 6.4.2 标记 `evidenceUnverified`。没有最新 `capture:completed` 的 `capture:ocr`、`capture:explain` 或 `capture:copyImage` 返回 `E_CAPTURE_NOT_READY`；`CaptureAction` 只在存在最新 `capture:completed` 时可达，截图或裁剪失败的 `CaptureFailed` 只能回到 `CaptureOverlay`。非承载层发送除 `capture:cancel` 之外的截图命令时返回 `E_CONTRACT_INVALID`；抓取 owner 与当前承载层不同时，只有 owner 的命令有效。
- `capture:ocr` 优先返回会话 OCR 副本；没有副本时执行一次 OCR 并保存。`capture:ocrResult` 始终以正常返回值携带 `imageRevision`、`ocrRevision` 与可选 `error`；只有载荷、会话或窗口权限错误才以 `AppError` 拒绝，OCR 失败放在 `error` 中。`capture:explain` 携带的 `ocrText` 覆盖当前 `imageRevision` 的会话副本与当前 capture 语境草稿的 `ContextSnapshot.selection`，并递增 `ocrRevision`；冻结请求快照前按最终 `selection` 重新计算预算。OCR 结果返回时若 `imageRevision` 或 `ocrRevision` 已变化则丢弃。400/415 降级按请求 `ocrText`、会话副本、即时 OCR 的顺序取用。
- `capture:ocr` 的结果同时作为“提取文字”的编辑源；`capture:copyText` 复制编辑后的文本，`capture:copyImage` 从会话取图并写入系统剪贴板。会话在结果面板关闭、截图覆盖层关闭且未进入结果面板、用户丢弃、取消截图或应用退出时释放。
- `settings:open` 显示并聚焦设置窗口，已有窗口时通过 `settings:navigate { section }` 切换到指定分组；省略 `section` 时打开“通用”分组。设置窗口加载中排队到 `did-finish-load` 后发送。
- `context:update` 只更新主进程按 `selectionId` 持有的当前快照；L0 只接受 `{ layer: 'l0', text }`，L0 携带 `enabled` 时返回 `E_CONTRACT_INVALID`。L1 更新 `sourceApp` 与 `windowTitle`，L2 更新 `surrounding`，L3 更新 `pageUrl`，L4 更新 `documentText`；文档模式下关闭 L4 返回 `E_CONTEXT_LAYER_LOCKED`。更新后重新计算预算并向工具栏推送 `context:changed`；`toolbar:run` 后该快照进入请求态，`context:update` 返回 `E_CONTEXT_FROZEN`，主进程可将期限内完成的 L2 并入最终快照，并在模型请求启动前冻结。
- `draft:create` 只把首轮模型动作正常完成（非 `interrupted = true`）生成的 `DraftEntryView` 连同 `requestId` 推送到结果面板；新建前先执行保留期清理，草稿写入失败或容量仍已满时改发 `{ requestId, error }`，错误码分别为 `E_DRAFT_STORE_FAILED` 与 `E_DRAFT_LIMIT`。该事件不自动打开审核窗口，追问不推送草稿；结果面板收到与当前绑定 `requestId` 不一致的事件时丢弃。结果面板收到成功事件后才启用“审核并保存”。被中断的首轮回答若需保存，可通过重试完成后自动入队或手动点击“更新术语”创建草稿。
- `draft:open { draftId }` 显示并聚焦独立审核窗口，绑定 `draftId`，在窗口加载完成后通过 `draft:init { draftId }` 通知当前草稿标识；审核窗口通过 `draft:get { draftId }` 读取完整草稿。再次 `draft:open` 时替换绑定并重新推送 `draft:init`。未知草稿返回 `E_DRAFT_NOT_FOUND`。`draft:createFromEntry` 创建条目修订草稿后返回 `{ draftId }` 并打开审核窗口；新建草稿时队列写入失败返回 `E_DRAFT_STORE_FAILED`，容量达到上限返回 `E_DRAFT_LIMIT`。
- `draft:createRevision { requestId }` 使用该请求的 `answer` 生成或复用修订草稿：先查找 `sourceRequestId = requestId` 且状态为 `draft` 的草稿，再按 `baseRequestId` 查找同一会话的 `draft` 草稿；复用草稿时保留 `id` 与 `createdAt`，更新 `answer`、重建 `review`、按当前 term/domain 重新计算 `duplicateOf` 与默认 `mergeMode`、设置 `draftKind = 'revision'`、`sourceRequestId = requestId` 并刷新 `updatedAt`。没有可复用草稿时新建修订草稿，固定 `draftKind = 'revision'`、`baseRequestId` 为首轮请求、`sourceRequestId = requestId`；命中已有条目时设置 `duplicateOf` 与 `mergeMode = 'merge'`，未命中时按新建处理，最后返回 `{ draftId }` 并打开审核窗口。新建草稿时队列写入失败返回 `E_DRAFT_STORE_FAILED`，容量达到上限返回 `E_DRAFT_LIMIT`；复用已有草稿不新增队列条目。结果面板已关闭或请求快照已释放时返回 `E_REQUEST_NOT_FOUND`；请求尚未生成回答时返回 `E_REQUEST_STATE`。
- `draft:update` 只接受 `draft` 状态；其他状态返回 `E_DRAFT_STATE`。`draft:update` 更新 `review` 与 `mergeMode` 后刷新 `updatedAt`；`term` 或 `domain` 改变时重新计算 `duplicateOf`，未命中同词同域条目时清空该字段并把 `mergeMode` 置为 `create`。
- `draft:reject` 接受 `draft`、`approved`、`failed`，以及不存在 `pending` 或 `failed` 目标的 `partial`；`written` 返回 `E_DRAFT_STATE`。`approved` 在写入流程持锁或已存在 `ok` 目标时返回 `E_DRAFT_STATE`。单条拒绝失败直接返回错误，批量拒绝按 `knowledge:reject` 的跳过规则处理。
- `draft:purge` 只删除 `written` 与 `rejected` 草稿；其他状态计入 `skipped`，`skips` 记录 `notPurgeable` 或 `notFound`。`draftIds` 按输入顺序去重，最多 500 条；空数组返回空结果。purge 使用原子重写，不修改知识库条目；审核窗口正绑定被 purge 的草稿时，主进程关闭审核窗口。
- `knowledge:approve` 只处理 `draft`，其他状态跳过并计入 `skipped`；字段校验失败的草稿进入 `invalid` 列表并保持 `draft`，不阻断其他条目。校验通过后把当前启用目标冻结到 `sinkTargets`，写入 `approved` 草稿快照后再进入写入管线。批量写入按请求顺序逐条执行，某一草稿的 JSONL 目标失败时停止该草稿的其余目标，可选目标失败时按 6.7.4 继续其他目标，随后处理下一条草稿。
- `knowledge:reject` 与 `draft:reject` 使用同一状态规则批量处理；`partial` 仅在目标集合内全部目标为 `ok` 或 `blocked` 时可放弃，成功条目保留 JSONL。`knowledge:reject` 返回 `{ rejected, skipped, skips }`，`skips` 记录 `partialProtected`、`approvedProtected`、`notRejectable` 与 `notFound`。
- `knowledge:approve` 与 `knowledge:reject` 的 `draftIds` 按输入顺序去重后处理，最多 500 条；空数组返回空结果与 `skipped = 0`，超过上限返回 `E_CONTRACT_INVALID`。
- `result:revealSource` 的 `copyEvidence` 只写剪贴板并返回 `{ target: 'clipboard' }`；`activate` 只激活精确来源窗口，失败返回 `E_SOURCE_WINDOW_UNAVAILABLE`；`openOriginal` 先尝试精确来源窗口，再在 `ContextSnapshot.layers.l3 = true` 且 `ContextSnapshot.pageUrl` 为 `http` / `https` 时打开默认浏览器，两者都不可用时返回 `E_SOURCE_WINDOW_UNAVAILABLE`。
- `knowledge:open` 只负责显示并聚焦术语库窗口，返回 `null`；主进程在窗口 `did-finish-load` 后通过 `knowledge:init` 推送初始 `{ query?, domain?, view? }`。已有窗口仍在加载时，将最新初始查询排队到该窗口当前 `did-finish-load` 后发送；已加载完成时直接推送新的初始查询。`knowledge:list` 与 `knowledge:search` 返回 `GlossaryEntry[]`，`knowledge:getEntry` 返回单条完整条目；`knowledge:approve` 返回 `{ reports: SinkReport[]; skipped: number; invalid: ReviewFieldError[] }`；`knowledge:reject` 按 `draft:reject` 的规则批量处理，返回 `{ rejected, skipped, skips }` 并同步清理可丢弃草稿的 `sink-retry` 记录。
- `knowledge:retrySink { entryId }` 重入该条目的完整写入管线：JSONL 未成功时先重试 JSONL；JSONL 为 `ok` 后继续处理剩余的 `pending`、`failed` 与 `blocked` 目标。JSONL 已成功的部分不重复追加，完成后更新草稿状态并返回 `SinkReport`。该通道用于用户在修复 Obsidian 文件或权限后手动重试；找不到记录时返回 `E_SINK_STATE`。
- `knowledge:stopRetry { entryId }` 只接受草稿状态为 `partial` 且存在未完成目标的条目；把 `pending` 与 `failed` 目标迁移为 `blocked`，保留 `ok` 目标与 JSONL 数据，刷新 `SinkRetryRecord.updatedAt`，草稿保持 `partial`，返回 `SinkReport`。没有未完成目标或草稿不是 `partial` 时返回 `E_SINK_STATE`。
- `knowledge:getSinkStatus { draftId }` 读取该草稿对应的 `SinkRetryRecord` 并派生 `SinkReport`；没有记录时返回 `null`。审核窗口在 `draft:init` 后调用该通道，术语库窗口在打开“待审核”或“已收录”条目时按需调用。
- `knowledge:sinkStatus` 在单次写入、重试或 `knowledge:stopRetry` 改变目标状态时推送；`knowledge:indexStatus` 在索引重建完成或条目数量变化时推送。
- `app:getRuntimeConfig` 向非设置窗口提供只读 `RuntimeConfigView`（包含 `language`、`theme`、`translationTargetLanguage`、`shortcuts`、模型档案就绪状态、搜索引擎列表与 `activeEngineId`、知识库启用状态与模板预览配置），不含 `secrets`、`apiKeyRef`、`apiKeyLastFour` 与具体档案凭据。`settings:update` 成功或 `search:open` 首次写入 `activeEngineId` 后，主进程向对应非设置窗口推送 `app:runtimeConfigChanged`。
- 窗口收发边界按 surface 固定，详见下表；处理器拒绝表外窗口发送对应 invoke。托盘菜单调用 `main/services` 内部方法，不经过 renderer IPC，也不参与 sender 白名单。

| surface | 允许发送的 invoke | 允许接收的 send |
|---|---|---|
| toolbar | `app:getRuntimeConfig`、`context:update`、`toolbar:run`、`toolbar:dismiss`、`search:open`、`search:show`、`settings:open`、`clipboard:writeText` | `app:runtimeConfigChanged`、`selection:changed`、`context:changed`、`toolbar:hide` |
| result | `app:getRuntimeConfig`、`result:ready`、`result:close`、`result:retry`、`result:followUp`、`result:copy`、`result:copyImage`、`result:saveImage`、`result:revealSource`、`result:setPinned`、`draft:createRevision`、`draft:open`、`knowledge:open`、`knowledge:retrySink`、`knowledge:stopRetry`、`knowledge:getSinkStatus`、`ai:cancel`、`settings:open`、`clipboard:writeText` | `app:runtimeConfigChanged`、`result:open`、`ai:started`、`ai:delta`、`ai:done`、`ai:error`、`draft:create`、`knowledge:sinkStatus` |
| search | `app:getRuntimeConfig`、`search:open`、`search:update`、`search:navigate`、`search:openExternal`、`search:extract`、`search:explainPage`、`search:close`、`search:setPinned`、`knowledge:open`、`settings:open`、`clipboard:writeText` | `app:runtimeConfigChanged`、`search:state`、`search:extracted` |
| settings | `settings:get`、`settings:update`、`model:test`、`model:list`、`model:getUsage`、`model:resetUsage`、`permission:status`、`permission:request`、`dialog:pickDirectory`、`search:test`、`search:testWebSearch`、`search:clearData`、`knowledge:rebuild`、`system:openPath`、`shell:openExternal`、`clipboard:writeText` | `settings:navigate` |
| knowledge | `app:getRuntimeConfig`、`knowledge:search`、`knowledge:list`、`knowledge:getEntry`、`knowledge:approve`、`knowledge:reject`、`knowledge:retrySink`、`knowledge:stopRetry`、`knowledge:getSinkStatus`、`knowledge:rebuild`、`draft:list`、`draft:get`、`draft:createFromEntry`、`draft:purge`、`draft:open`、`settings:open` | `app:runtimeConfigChanged`、`knowledge:init`、`knowledge:sinkStatus`、`knowledge:indexStatus` |
| review | `app:getRuntimeConfig`、`draft:get`、`draft:update`、`draft:reject`、`knowledge:getEntry`、`knowledge:approve`、`knowledge:reject`、`knowledge:retrySink`、`knowledge:stopRetry`、`knowledge:getSinkStatus`、`settings:open` | `app:runtimeConfigChanged`、`draft:init`、`knowledge:sinkStatus` |
| capture | 所有覆盖层：`app:getRuntimeConfig`、`capture:cancel`；仅承载工具栏的覆盖层：`capture:complete`、`capture:ocr`、`capture:explain`、`capture:copyImage`、`capture:copyText` | 所有覆盖层：`app:runtimeConfigChanged`、`capture:start`、`capture:activate`；仅抓取 owner 覆盖层：`capture:completed`、`capture:ocrResult` |

`selection:changed`、`context:changed` 与 `toolbar:hide` 只发 toolbar；`capture:*` 只发截图覆盖层；`search:state` 与 `search:extracted` 只发 search；`result:open`、`ai:*` 与 `draft:create` 只发 result；`draft:init` 只发 review；`knowledge:init`、`knowledge:indexStatus` 只发 knowledge；`knowledge:sinkStatus` 发 result、review 与 knowledge；`app:runtimeConfigChanged` 发给除 `settings` 外的各已打开窗口。

### 8.6 核心模块

| 模块 | 职责 |
|---|---|
| `core/context` | 语境分层、预算裁剪、token 估算 |
| `core/capture` | 截图会话、显示器几何、矩形计算与校验、整屏模式的纯逻辑 |
| `core/actions` | 动作注册表、标签、提示词模板 |
| `core/search` | 引擎校验、模板展开、URL 编码、引擎选择规则 |
| `core/routing` | 文本体积分档、图片能力分流 |
| `core/answer` | 输出规则、增量 JSON 字段解析、证据校验 |
| `core/glossary` | 归一化、去重键、合并策略 |
| `core/review` | 草稿状态迁移、审核字段校验、批量确认规则 |
| `core/ports` | 取词、窗口、截图、剪贴板、OCR、模型、写入、快捷键、面板、搜索、密钥与权限的接口 |

`main/services/requests` 负责请求注册表、对话与生命周期；`main/services/review` 负责草稿锁、持久化与队列编排；`main/platform/capture` 负责 `desktopCapturer`、裁剪、跨屏合成、光标显示器轮询与覆盖层生命周期；`main/platform/ocr` 与 `main/platform/secret` 分别实现 OCR 与密钥端口。`core/capture` 不访问 Electron、Node 内置模块或屏幕设备。

### 8.7 平台适配

| 端口 | macOS 实现 | Windows 实现 |
|---|---|---|
| `SelectionPort` | selection-hook + Accessibility 窗口标识 | selection-hook + UI Automation 窗口标识 |
| `WindowPort` | active-win；窗口句柄来自 Accessibility | active-win；窗口句柄来自 Win32 |
| `CapturePort` | desktopCapturer + 单一 `CaptureSession` + 每显示器覆盖层 | desktopCapturer + 单一 `CaptureSession` + 每显示器覆盖层 |
| `OcrPort` | Guten OCR | Guten OCR |
| `HotkeyPort` | globalShortcut | globalShortcut |
| `ClipboardPort` | Electron clipboard + 模拟复制 | Electron clipboard + 模拟复制 |
| `PanelPort` | BrowserWindow（panel 类型） | BrowserWindow（无激活样式） |
| `SearchPort` | BrowserWindow + WebContentsView | BrowserWindow + WebContentsView |
| `SecretPort` | safeStorage（Keychain） | safeStorage（DPAPI） |
| `PermissionPort` | Accessibility / Screen Recording 检测与引导 | 无额外授权 |

**截图与窗口平台细节**

- macOS 截图覆盖层使用 `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`、`setAlwaysOnTop(true, 'screen-saver')` 与 `fullscreenable: false`，覆盖全屏 Space；完成后恢复普通窗口层级。
- Windows 截图覆盖层使用 topmost 覆盖层并覆盖任务栏区域；任务栏隐藏状态在会话结束后恢复。
- 结果面板使用 floating 层级；审核窗口聚焦时提升到结果面板之上；搜索窗口保持独立 floating 但低于结果面板；截图覆盖层高于全部普通窗口。
- 设置、术语库与审核窗口创建时均为单实例；关闭隐藏，重新打开恢复当前会话状态。

### 8.8 模型适配

```ts
export interface ProviderPort {
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderDelta>
  listModels(profile: ModelProfile): Promise<string[]>
  test(profile: ModelProfile): Promise<ProviderTestResult>
}
```

```ts
export interface ProviderMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface ProviderRequest {
  profile: ModelProfile
  system: string
  messages: ProviderMessage[]
  imageDataUrl?: string
  maxOutputTokens: number
  temperature: number
  jsonMode: boolean
}

export interface ProviderTestResult {
  ok: boolean
  latencyMs: number
  models?: string[]
  error?: AppError
}
```

```ts
export type ProviderDelta =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'done' }
```

**OpenAI 兼容实现**

- `POST {baseUrl}/chat/completions`
- `stream: true`
- 文本消息使用 `content`；图片使用 `image_url` 与 data URL。
- `baseUrl` 去掉末尾 `/`；设置页提示用户填写到 API 根，可包含 `/v1`。
- 可选 `response_format: { type: "json_object" }`，由档案的 `jsonMode` 控制。
- 服务端以 400 拒绝 `response_format` 时，关闭 `jsonMode` 重试一次；该重试不计入网络重试。

**Anthropic 实现**

- `POST {baseUrl}/v1/messages`
- `stream: true`
- `baseUrl` 去掉末尾 `/`；设置页提示用户填写服务根地址，不要包含 `/v1`。
- `system` 单独传递；`max_tokens` 必填。
- 图片使用 `image` 内容块与 base64。

**重试**

- 网络错误与 429 重试，最多 2 次，指数退避。
- 429 优先读取 `Retry-After`。
- 其他 4xx 直接返回错误，由界面提示。图片请求的 400/415 先按 6.4.2 尝试 OCR 降级。
- 关闭图片后仍因 `response_format` 返回 400 时，再关闭 `jsonMode` 重试一次；该重试不计入网络重试。
- 单次 provider 请求总超时 60s，首 token 超时 15s；超时映射为 `E_PROVIDER_TIMEOUT`。
- JSON 解析先做一次本地修复；仍失败时发起一次模型修复重试，要求只返回符合 `AnswerPayload` 的 JSON。证据不匹配也可以在本地重匹配失败后发起一次模型修复重试。
- schema 修复与证据修复的模型重试合计最多一次；日志记录 `retryKind` 与重试次数。

**流式解析**

- 按 SSE 行解析，忽略注释行。
- 维护半行缓冲，避免跨 chunk 截断。
- 统一输出 `{ type: "text" | "reasoning" | "done" }`。

### 8.9 配置

- 设置文件：`{userData}/settings.json`。
- 版本字段：`configVersion`。
- 启动时用 Zod 校验；失败时备份原文件并加载默认值。
- 迁移函数按版本号顺序执行，每一步幂等。
- 设置更新通过 `settings:update` 按顶层分组合并，不整文件覆盖；普通分组需要提交完整对象。
- `settings.json` 中的 `secrets` 以 `apiKeyRef` 为键保存加密后的密文和末四位；密钥明文只在主进程内存中短暂存在，不进入 renderer 状态。
- `settings:get` 返回 `AppSettingsView`：在 `AppSettings` 基础上把 `profiles` 替换为带 `apiKeyLastFour` 的视图对象，并附带只读 `knowledgeStatus`。视图对象不含 `apiKeyRef`；`secrets`、`apiKeyRef` 与密文不进入返回值和 renderer 状态。
- `settings:update` 的 `profiles` 按 `id` 合并：已有 id 复用 `apiKeyRef`，新增 id 生成 `apiKeyRef`，未出现的 id 视为删除并清理对应 `SecretRecord`。
- `language` 支持 `system`、`zh-CN`、`en-US`；主进程保存原值，渲染层解析具体语言。
- 请求固定使用 `activeProfileId`；该值为空且存在档案时，工具栏提示用户先选择档案。

### 8.10 错误模型

```ts
export interface AppError {
  code: ErrorCode
  message: string
  retryable: boolean
  details?: Record<string, unknown>
}
```

- 主进程返回稳定错误码；界面按错误码映射文案。
- 日志记录错误码、请求 id、动作、耗时与重试次数。
- 日志正文区不记录选区原文、模型输出与窗口标题。
- `ErrorCode` 使用 15.1 错误码表生成的联合类型；新增错误码时同步更新该表。

### 8.11 日志

- 使用结构化 JSON 行日志，写入 `{userData}/logs/`。
- 单文件上限 5MB，保留 5 个文件。
- 字段：`ts`、`level`、`requestId`、`baseRequestId`、`scope`、`code`、`durationMs`、`appVersion`；模型请求额外记录 `provider`、`model`、`promptVersion` 与 `usage`（输入/输出 token），模型重试额外记录 `retryKind`，截图与文档请求额外记录 `mode`。
- `usage` 只记录 token 数量与耗时，不记录提示词、选区原文或模型输出正文。
- 用户可以在设置页打开日志目录。

### 8.12 打包

- `electron-builder` 输出 macOS `dmg` + `zip`（arm64），Windows `nsis` + `portable`（x64）。
- `asarUnpack` 包含 `selection-hook`、`onnxruntime-node`、`better-sqlite3` 的原生产物与 `@gutenye/ocr-node` 的 PaddleOCR 模型资产。
- 打包后在目标平台执行冒烟测试：启动、取词、截图、OCR、SQLite 读写。
- 生产构建关闭 DevTools 与源映射。

### 8.13 安全

- 应用外壳的渲染进程使用本地 HTML，工具栏、结果面板、设置页与搜索窗口外壳都从本地资源加载。
- 搜索窗口的网页区域使用独立 `WebContentsView` 与 `persist:search` 会话分区；该视图关闭 `nodeIntegration`、关闭 `webviewTag`、不注入 preload。
- 搜索视图只接受 `http` 与 `https`；`will-navigate` 限制在搜索视图内，`setWindowOpenHandler` 在搜索视图内返回 `deny`，由外壳把目标 URL 载入同一视图。
- 应用外壳的 `will-navigate` 阻止导航；外壳的 `setWindowOpenHandler` 仅允许 `http` / `https` 交由系统浏览器打开。
- 外壳 CSP：`default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'`。
- 搜索视图不设置自定义 CSP，按站点自身策略与证书校验加载；证书错误时终止加载并显示错误页。
- URL 抓取仅接受 `http` / `https`；拒绝私有地址、回环地址与 `file:`。
- URL 抓取对初始地址和每一次重定向都重新解析并校验目标地址；解析到私有地址或回环地址时终止请求。
- URL 抓取上限 5MB、超时 15s、最多 3 次重定向。
- URL 抓取不携带 Cookie、Authorization 或浏览器会话。
- 搜索视图与模型请求、术语库、剪贴板之间没有直接通道；页面脚本无法调用 `window.glossae`。
- “抓取正文”由主进程向搜索视图注入只读 DOM 提取函数，返回 HTML 后在主进程运行正文提取；该函数不暴露 Node、preload 或 `window.glossae`。
- 原始 `sourceWindowHandle` 只在主进程内存中使用；截图图片与 L2 条带只在主进程内存中短暂存在，不写入设置、日志或术语 JSONL。主进程按 `captureSessionId` 持有截图与 OCR 副本，结果面板持有当前对话的 OCR 展示副本；所有结果面板请求只接收 `ResultContextView`，不接收 `ContextSnapshot`。草稿持久化时剔除 `answer.ocrText`；术语条目只保存审核后的字段。`CaptureSession` 的显示器几何、来源标题、`CaptureSelection`、`imageRevision` 与 `ocrRevision` 元数据可以进入截图渲染层，原始窗口句柄与截图图片不进入 IPC 载荷。
- 所有模型请求由主进程构造并启动；`ContextSnapshot`、截图原图、原始窗口句柄与完整正文保留在主进程内存，结果面板只接收视图、增量与回答。请求状态不写入磁盘。
- `apiKeyLastFour` 只包含末四位，允许进入 renderer；`apiKeyRef`、密文与明文密钥留在主进程。

### 8.14 测试

| 层 | 范围 |
|---|---|
| 单元 | 语境裁剪与 70/30 截断、token 估算、分档与 `target ≤ D`、证据校验、归一化、去重、文件名过滤、搜索模板校验、模型档案校验、截图几何、草稿补丁与状态迁移、草稿 latest-wins 与容量计数、审核字段规则、语言解析、语境层更新、启用写入目标、L2 超时状态迁移 |
| 契约 | OpenAI 与 Anthropic 的 SSE 固定样本；全部 IPC 通道的 Zod schema 与 sender 白名单，重点覆盖 `app:getRuntimeConfig` / `app:runtimeConfigChanged` / `result:open` / `result:ready` / `result:close` / `result:retry` / `result:followUp` / `draft:init` / `draft:open` / `draft:purge` / `search:show` / `knowledge:approve` / `knowledge:reject` / `knowledge:rebuild` / `knowledge:retrySink` / `knowledge:stopRetry` / `knowledge:getSinkStatus` / `settings:navigate` / `capture:*`；`AiDeltaPayload.type = 'progress'`；Obsidian frontmatter 与金样本；写入目标的金样本 |
| 集成 | 单一请求注册表 + 假模型 + 临时目录；首次请求、追问、L2 超时与迟到结果、L2 权限缺失、取消与重载中断（`interrupted = true` 重试及跳过自动草稿）、`result:ready` 前不发送 `ai:*`；结果面板重载后按握手重发状态；新首轮替换对话、追问保留首轮快照；非设置窗口运行时配置读取与变更广播；JSONL → SQLite → Obsidian 往返；多显示器截图会话、承载层切换与旧图片结果丢弃；截图 OCR 确认、版本化复用与释放；崩溃恢复与 sink 重放；`sink-retry.json` 损坏后的意图重建；草稿 latest-wins、损坏行跳过与 `draft:purge`；blocked 目标手动重试；停用写入目标的分母；JSONL 失败隔离；未托管 Obsidian 文件冲突；密钥末四位视图；审核窗口生命周期与重新打开后的 sink 状态 |
| 端到端 | 启动、设置、模拟选区事件、结果面板生命周期与重载、追问、审核窗口重复打开、搜索窗口、截图 OCR 确认、搜索正文抓取、停用写入目标、保存流程 |
| 平台冒烟 | macOS 与 Windows 真机清单：取词、截图、OCR、搜索窗口、托盘、快捷键 |

**约束**

- CI 不调用真实模型接口。
- 模型测试使用本地 HTTP 固定响应。
- 搜索窗口测试使用本地静态服务器，不访问真实搜索引擎。
- 平台冒烟记录操作系统版本、应用版本、测试应用清单与结果。

### 8.15 持续集成

| 任务 | 平台 | 内容 |
|---|---|---|
| lint | Ubuntu | ESLint、Prettier 检查 |
| typecheck | Ubuntu | `tsc --noEmit` |
| test | Ubuntu | Vitest 单元、契约与集成测试；使用假模型、临时目录与本地静态服务器 |
| build-mac | macOS | electron-vite 构建 + 打包冒烟 |
| build-win | Windows | electron-vite 构建、NSIS/便携版打包、上传验收 artifact |
| e2e | macOS | Playwright 驱动 Electron |

**触发与 Windows 产物**

- `pull_request`、`main` 推送和 `workflow_dispatch` 触发 CI；`v*` 标签额外生成发布候选。
- `build-win` 使用 `windows-latest`、Node 24 与 pnpm 12.23.0，执行 `pnpm install --frozen-lockfile`、`pnpm build`、`electron-builder --win nsis portable --x64`。
- artifact 命名 `glossae-win-x64-<version>-<sha7>`，保留 30 天。
- artifact 包含 NSIS 安装包、便携版、`SHA256SUMS.txt`、`build-metadata.json`、`windows-smoke.md`。
- `build-metadata.json` 记录 `appVersion`、`gitSha`、`builtAt`、`workflowRunId`、`workflowUrl`、Node、pnpm 与 Electron 版本。
- `windows-smoke.md` 记录测试目录、安装步骤、逐项预期结果、日志位置与结果回填格式。

**Windows 真机验收**

- 固定测试目录：`%USERPROFILE%\Glossae-Test\<version>-<sha7>\`，下设 `downloads`、`install`、`logs`、`smoke`。
- 日常验收从 Actions artifact 下载并解压；源码调试检出同一 Git SHA 到 `%USERPROFILE%\src\Glossae`。
- M1-W 基础冒烟：安装包与便携版启动、单实例、托盘、Notepad/Edge/VS Code 划词、工具栏、结果面板、搜索窗口、设置持久化。
- M5 完整冒烟：M1-W 全部项目，加截图、OCR、模型流式输出、知识库写入与回灌、重启恢复、卸载残留与便携版运行。
- 结果写入 `docs/verification/windows/<version>-<sha7>.md`，记录系统版本、应用版本、Git SHA、测试应用版本、逐项结果、日志路径与截图链接。
- 截图、完整日志与模型配置脱敏信息存放到私有 issue 附件；仓库内只保留结论与可复现摘要。
- M1-W 在 M1b 后启动，与 M2–M4 并行；M5 发布前完成。GitHub-hosted runner 作为基线，self-hosted Windows runner 作为可选加速。

---

## 9. 数据模型

### 9.1 选区与语境

```ts
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface SelectionSnapshot {
  id: string
  text: string
  sourceApp: string
  sourceAppId?: string
  windowTitle?: string
  surface: 'external' | 'search'
  bounds?: Rect
  capturedAt: string
}

export interface DisplayGeometry {
  displayId: number
  bounds: Rect
  workArea: Rect
  scaleFactor: number
  isPrimary: boolean
}

export interface CaptureSession {
  sessionId: string
  displays: DisplayGeometry[]
  mode: 'region' | 'fullscreen'
  sourceApp: string | null
  sourceAppId: string | null
  sourceTitle: string | null
  imageRevision: number
  ocrRevision: number
  createdAt: string
}

export interface CaptureDisplayRect {
  displayId: number
  rect: Rect
  scaleFactor: number
}

export interface CaptureSelection {
  sessionId: string
  displayRects: CaptureDisplayRect[]
  mode: 'region' | 'fullscreen'
}

export interface CaptureResult {
  sessionId: string
  pngDataUrl: string
  displayRects: CaptureDisplayRect[]
  mode: 'region' | 'fullscreen'
  imageRevision: number
  ocrRevision: number
}

export interface CaptureCompletion {
  selection: CaptureSelection
  imageRevision: number
  ocrRevision: number
}
```

`CaptureSession.mode` 是打开覆盖层时的初始模式；用户切换后，`CaptureSelection.mode` 是提交时的最终模式。`CaptureSelection` 用于 `capture:complete` 提交，`CaptureCompletion` 用于 `capture:completed` 完成事件；`CaptureResult` 由主进程抓取与合并后保存在主进程，`pngDataUrl` 是主进程合成的图片，`capture:completed` 不携带图片数据。主进程按最新 `CaptureResult.mode` 保存会话，后续 OCR、解释与复制使用该最终模式。`imageRevision` 与 `ocrRevision` 初始为 0；`imageRevision` 每次有效 `capture:completed` 递增，`ocrRevision` 在图片变化、OCR 写入或 OCR 覆盖时递增。`capture:ocr` 结果只有在两个版本仍为最新时生效，用于丢弃迟到结果。

```ts
export type ContextMode = 'selection' | 'document' | 'capture'
export type ContextOrigin = 'selection' | 'clipboard' | 'link' | 'capture' | 'page'

export interface ContextSnapshot {
  // 语境快照版本标识；按 selectionId 维护当前版本，按 requestId 冻结。
  id: string
  selection: string
  mode: ContextMode
  origin: ContextOrigin
  sourceApp?: string
  sourceAppId?: string
  windowTitle?: string
  surrounding?: string
  pageUrl?: string
  documentText?: string
  captureSessionId?: string
  budgetTokens: number
  layers: {
    l1: boolean
    l2: boolean
    l3: boolean
    l4: boolean
  }
  capturedAt: string
}

export interface ResultContextView {
  mode: ContextMode
  origin: ContextOrigin
  sourceApp?: string
  windowTitle?: string
  pageUrl?: string
  captureSessionId?: string
  hasDocumentText: boolean
  hasOcrText: boolean
  selectionPreview: string
  preparation: 'ready' | 'fetching' | 'degraded'
  preparationReason?: 'pageFetch' | 'linkFetch' | 'contextL2'
  estimatedInputTokens?: number
  segmentCount?: number
  ocrText?: string
}

export type RequestKind = 'first' | 'followUp'

export interface ResultOpenPayload {
  requestId: string
  requestKind: RequestKind
  actionId: ModelActionId
  selectionId: string | null
  view: ResultContextView
}
```

`ResultOpenPayload` 只携带展示视图，主进程独立持有完整 `ContextSnapshot`、截图原图与原始窗口句柄。`requestKind` 区分首轮与追问；`selectionPreview` 截断至最多 200 个字符。`hasDocumentText` 表示本次请求目标包含正文，正文本身不通过 IPC 下发；页面正文抓取与链接抓取尚未完成时该值仍为 `true`，是否就绪由 `preparation` 表达。`preparation = 'fetching'` 时结果面板显示准备状态；`preparationReason` 区分页面抓取（`pageFetch`）、链接抓取（`linkFetch`）与 L2 语境采集（`contextL2`）；`estimatedInputTokens`（按文本估算，不含图片 token）与 `segmentCount` 在估算可用时携带；`ocrText` 是供结果面板“查看 OCR 文本”使用的展示副本，主进程仍持有唯一会话副本。`ContextSnapshot.id` 是语境版本标识；同一 `selectionId` 可以产生多个版本，`requestId` 在模型请求启动前冻结其中一个版本。

```ts
export type ContextLayerPatch =
  | { layer: 'l0'; text: string }
  | { layer: 'l1'; enabled?: boolean; sourceApp?: string; windowTitle?: string }
  | { layer: 'l2'; enabled?: boolean; surrounding?: string }
  | { layer: 'l3'; enabled?: boolean; pageUrl?: string }
  | { layer: 'l4'; enabled?: boolean; documentText?: string }

export type ContextUpdatePayload = {
  selectionId: string
} & ContextLayerPatch
```

`ContextSnapshot.selection` 保存本轮主文本：普通选区为完整选区，截图为 OCR 文本（OCR 失败或为空时为空字符串），链接抓取与解释当前页面为页面标题，长选区与剪贴板全文为正文前 300 字符锚点。`documentText` 保存长文、链接抓取或解释当前页面的完整正文。`layers` 只描述 L1–L4；L0 始终启用。提示词与证据校验只使用已启用层的数据；证据匹配范围为 `selection`、`surrounding`、`documentText` 与窗口标题中实际启用的部分。

解释当前页面固定使用 `mode = 'document'`、`origin = 'page'`，L0 为页面标题，`documentText` 为抓取正文；文档模式下 L4 固定启用。

组合校验：`mode = 'capture'` 当且仅当 `origin = 'capture'`，必须有 `captureSessionId`，对应请求的 `selectionId` 为 `null`；`captureSessionId` 只允许出现在 capture 模式。`origin = 'link'` 或 `origin = 'page'` 时 `mode = 'document'`；`mode = 'document'` 时 `layers.l4 = true`，`documentText` 可以为空，仅用于 `origin = 'page'` 的正文抓取失败降级。`mode = 'selection'` 时不携带 `documentText`。`origin = 'clipboard'` 在短文本时使用 `mode = 'selection'`，达到 2,000 字符时使用 `mode = 'document'` 并把完整剪贴板文本写入 `documentText`。`selectionId = null` 只允许用于截图入口（`origin = 'capture'`）和解释当前页面（`origin = 'page'`）；工具栏划词与搜索页选区请求的 `selectionId` 非空。结果面板只使用 `selectionId` 关联展示与定位，不据此读取快照。

`origin = 'link'` 只用于链接抓取的文档模式；选区本身是 URL 时，普通解释、翻译与润色使用 `origin = 'selection'` 并填写 `pageUrl`，点击“总结”才切换到 `origin = 'link'` 与文档模式。

`sourceWindowHandle` 与原始窗口句柄由主进程按 `selectionId` / `sessionId` / `requestId` 保存在内存中，不进入 `SelectionSnapshot`、`ContextSnapshot` 或 `CaptureSession` 的 IPC 载荷。每个 `CaptureSession` 同时维护一份未冻结的 capture 语境草稿；OCR 确认与 `capture:ocr` 结果写入该草稿，`capture:explain` 在模型请求启动前冻结为请求快照，冻结前按最终 `selection` 重新计算预算。

`ActionRequest` 由主进程构造，不经过 renderer → main 的 IPC。工具栏与搜索页选区请求的 `selectionId` 非空；截图入口与解释当前页面由主进程构造内部请求，`selectionId = null` 可以出现在内部请求与 `ResultOpenPayload` 中。载荷不满足 9.1 的组合规则时返回 `E_CONTRACT_INVALID`。

### 9.2 请求与回答

```ts
export type ActionId =
  | 'explain'
  | 'translate'
  | 'summarize'
  | 'polish'
  | 'search'
  | 'copy'

export type ModelActionId = Exclude<ActionId, 'search' | 'copy'>
export type AnswerKind = 'term' | 'phrase' | 'sentence' | 'passage' | 'document'
export type Confidence = 'high' | 'medium' | 'low'

export interface ConversationTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface ActionRequest {
  type: 'action'
  requestId: string
  actionId: ModelActionId
  selectionId: string | null
  context: ContextSnapshot
  instruction?: string
  history?: ConversationTurn[]
}

export interface FollowUpRequest {
  type: 'followUp'
  requestId: string
  actionId: ModelActionId
  baseRequestId: string
  instruction?: string
  history?: ConversationTurn[]
  includeDocumentText?: boolean
  includeImage?: boolean
}

export interface FollowUpInput {
  baseRequestId: string
  instruction?: string
  includeDocumentText?: boolean
  includeImage?: boolean
}

export interface ConversationSession {
  baseRequestId: string
  requestIds: string[]
  contextSnapshot: ContextSnapshot
  answers: Record<string, AnswerPayload>
  captureSessionId: string | null
  createdAt: string
  updatedAt: string
}

export type DegradationReason =
  | 'visionFallback'
  | 'contextTimeout'
  | 'pageFetchFailed'
  | 'webSearchFailed'

export interface WebSourceRef {
  title: string
  url: string
  snippet: string
  siteName?: string
}

export interface AnswerPayload {
  title: string
  kind: AnswerKind
  coreMeaning: string
  keyPoints: string[]
  evidenceSpan: string
  confidence: Confidence
  alternatives: string[]
  domain: string | null
  degraded?: boolean
  degradedReasons?: DegradationReason[]
  evidenceUnverified?: boolean
  interrupted?: boolean
  ocrText?: string
  webSources?: WebSourceRef[]
}

export interface AiStartedPayload {
  requestId: string
  actionId: ModelActionId
  estimatedInputTokens: number
  segmentCount?: number
  degradedReasons: DegradationReason[]
}

export type AiDeltaPayload =
  | {
      requestId: string
      type: 'text' | 'reasoning'
      text: string
    }
  | {
      requestId: string
      type: 'progress'
      completed: number
      total: number
    }

export interface AiDonePayload {
  requestId: string
  answer: AnswerPayload
}

export interface AiErrorPayload {
  requestId: string
  error: AppError
}
```

`AiDeltaPayload.type = 'text'` 携带模型原始输出片段，由结果面板在本地解析并增量提取 `coreMeaning`；`type = 'reasoning'` 携带推理片段，不参与结果解析；`type = 'progress'` 只用于分段总结进度，结果面板据此显示“已完成 n/m 节”。`AiStartedPayload` 携带最终文本估算与降级原因，供结果面板在模型开始前更新准备状态；`estimatedInputTokens` 按文本估算，不包含图片 token；没有降级原因时为空数组。`AnswerPayload.interrupted = true` 在用户调用 `ai:cancel` 取消生成或结果面板重载中断流式回答时设置，主进程通过 `ai:done` 下发，结果面板保留已生成内容并显示“已中断”；当取消发生在尚无模型输出的 `ContextBuilding` 或 `Requesting` 阶段时，主进程下发占位回答：`title` 取当前选区或页面标题、`kind` 取动作默认值、`coreMeaning = ''`、`confidence = 'low'`、`keyPoints = []`、`alternatives = []`、`evidenceSpan = ''`、`domain = null`。被中断的首轮请求不自动创建草稿；`coreMeaning` 为空时结果面板禁用“更新术语”，保留“重试”入口；用户点击 `result:retry` 重试后清除 `interrupted` 标记。

`FollowUpInput` 是 `result:followUp` 的唯一载荷，不包含 `history`。主进程按 `baseRequestId` 从请求注册表重建 `FollowUpRequest.history`，最多 20 轮；每轮内容在总语境预算内裁剪，角色固定为 `user` 与 `assistant` 交替，不满足时由主进程规范化。`ConversationSession` 只在主进程内存在：`baseRequestId` 为首轮请求，`requestIds` 包含首轮与全部追问，`contextSnapshot` 与截图会话保留到 `result:close` 或新的首轮请求替换当前对话。

**JSON 输出契约**

模型必须返回单个 JSON 对象，字段与 `AnswerPayload` 一致；`degraded`、`degradedReasons`、`evidenceUnverified` 与 `ocrText` 由应用写入，不属于模型输出字段。`degraded` 为 `true` 当且仅当 `degradedReasons` 非空。解析失败时先执行一次本地修复：去掉 Markdown 围栏与首尾说明，再解析；仍失败时发起一次模型修复重试。模型修复后仍失败时把原始文本放入 `coreMeaning`，置信度设为 `low`，`kind` 使用动作默认值，`keyPoints`、`alternatives` 与 `evidenceSpan` 为空，`domain` 为 `null`。

流式阶段允许只解析出部分 `coreMeaning` 并增量渲染；完整 JSON 到达后再校验全部字段。`selectionId` 在“解释当前页面”和截图入口允许为 `null`；解释当前页面使用 `mode = 'document'`、`origin = 'page'`，提供页面标题、URL 与 `documentText`；截图入口必须提供 `ContextSnapshot.mode = 'capture'` 与 `captureSessionId`。OCR 文本可用时写入 `ContextSnapshot.selection`，OCR 失败或为空时取空字符串；图片由主进程按 `captureSessionId` 取用，`capture:explain` 不重复携带图片数据。

主进程按 `requestId` 保存首次请求的语境快照与回答，以及追问请求的回答，至少保留到整个对话关闭；`draft:createRevision` 使用该回答生成草稿。`result:followUp` 的 `baseRequestId` 找不到对应快照时返回 `E_REQUEST_NOT_FOUND`，界面提示重新发起解释；结果面板关闭后 `draft:createRevision` 返回 `E_REQUEST_NOT_FOUND`。

### 9.3 草稿与审核

```ts
export type DraftStatus =
  | 'draft'
  | 'approved'
  | 'written'
  | 'partial'
  | 'failed'
  | 'rejected'

export interface DraftReview {
  term: string
  domain: string | null
  coreMeaning: string
  keyPoints: string[]
  evidenceQuote: string
}

export type DraftPatch = Partial<DraftReview> & {
  mergeMode?: 'merge' | 'create'
}

export type DraftSkipReason = {
  draftId: string
  reason:
    | 'partialProtected'
    | 'approvedProtected'
    | 'notRejectable'
    | 'notPurgeable'
    | 'notFound'
}

export interface ReviewFieldError {
  draftId: string
  code: 'E_REVIEW_INVALID'
  field?: 'term' | 'domain' | 'coreMeaning' | 'keyPoints' | 'evidenceQuote' | 'mergeMode'
  message: string
}

export interface DraftEntry {
  id: string
  status: DraftStatus
  draftKind: 'auto' | 'revision'
  baseRequestId: string | null
  sourceRequestId: string | null
  action: ModelActionId
  answer: AnswerPayload
  review: DraftReview
  sinkTargets: Array<'jsonl' | 'obsidian' | 'sqlite'>
  sourceApp: string | null
  sourceTitle: string | null
  sourceUrl: string | null
  capturedAt: string
  createdAt: string
  updatedAt: string
  model: string
  duplicateOf: string | null
  mergeMode: 'merge' | 'create'
  reviewedAt: string | null
}

export type DraftEntryView = Omit<DraftEntry, 'answer'> & {
  answer: Omit<AnswerPayload, 'ocrText'>
}

export interface GlossaryEntry {
  id: string
  term: string
  normalizedTerm: string
  domain: string | null
  action: ModelActionId
  kind: AnswerKind
  coreMeaning: string
  keyPoints: string[]
  evidenceQuote: string
  sourceUrl: string | null
  sourceApp: string | null
  sourceTitle: string | null
  capturedAt: string
  reviewedAt: string
  draftId: string
  model: string
  confidence: Confidence
  alternatives: string[]
  createdAt: string
  updatedAt: string
  occurrences: Occurrence[]
  revisions: Revision[]
}

export type SinkTargetStatus = 'pending' | 'ok' | 'failed' | 'blocked'
export type SinkTargetErrorCode = 'E_SINK_WRITE_FAILED' | 'E_SINK_BLOCKED'
export type SinkErrorCode = SinkTargetErrorCode | 'E_SINK_STORE_CORRUPT'

export interface SinkRetryRecord {
  entryId: string
  draftId: string
  snapshot: GlossaryEntry
  targets: Array<{
    sink: 'jsonl' | 'obsidian' | 'sqlite'
    status: SinkTargetStatus
    code?: SinkTargetErrorCode
    attempts: number
  }>
  createdAt: string
  updatedAt: string
}
```

`drafts.jsonl` 与 `glossary.jsonl` 每行一个对象；`sink-retry.json` 保存 `SinkRetryRecord[]`，同一 `entryId` 最多一条。`SinkRetryRecord.targets` 只包含确认写入时启用的目标，JSONL 始终在集合中。`DraftEntry.sinkTargets` 在确认写入时冻结，拒绝写入或草稿阶段为空数组；`sink-retry.json` 丢失时按该字段重建目标集合。

`DraftReview` 是审核窗口与写入流程的唯一可编辑字段来源。首轮自动草稿创建时，`term` 取 `answer.title`，`domain` 取 `answer.domain`，`coreMeaning` 取 `answer.coreMeaning`，`keyPoints` 取 `answer.keyPoints`，`evidenceQuote` 取 `answer.evidenceSpan`；`sourceApp` 取 `context.sourceApp`，`sourceTitle` 取 `context.windowTitle`，`sourceUrl` 取 `context.pageUrl`，`capturedAt` 取 `context.capturedAt`，`model` 取当前档案的 `model`；`draftKind = 'auto'`、`baseRequestId = requestId`、`sourceRequestId = requestId`、`sinkTargets = []`。创建时按 `review.term` 与 `review.domain` 查找同词同域条目，命中时 `duplicateOf` 指向该条目且 `mergeMode = 'merge'`，未命中时 `duplicateOf = null` 且 `mergeMode = 'create'`。审核窗口通过 `knowledge:getEntry` 展示 `duplicateOf` 对应条目的核心含义与出现次数；renderer 可以切换 `mergeMode`，但不能修改 `duplicateOf`。`draft:createRevision` 新建草稿从该请求的 `answer` 与其 `baseRequestId` 对应的首轮快照初始化，`draftKind = 'revision'`、`baseRequestId` 取首轮请求、`sourceRequestId = requestId`、`sinkTargets = []`；命中已有条目时 `duplicateOf` 指向原条目且 `mergeMode = 'merge'`，未命中时 `duplicateOf = null` 且 `mergeMode = 'create'`。`draft:createFromEntry` 从原条目快照初始化 `review`、展示用 `answer`、来源字段与 `model`，`draftKind = 'revision'`、`baseRequestId = null`、`sourceRequestId = null`、`duplicateOf` 指向原条目且 `mergeMode = 'merge'`、`sinkTargets = []`。`answer` 只用于结果面板展示。`DraftPatch` 允许修改 `review` 字段与 `mergeMode`；`duplicateOf` 由主进程维护，不接受 renderer 修改。`DraftEntry` 写入 `drafts.jsonl` 时剔除 `answer.ocrText`；该字段只在当前结果面板内存中可用。

`DraftEntryView` 从 `DraftEntry` 派生并固定剔除 `answer.ocrText`，用于 `draft:create`、`draft:list`、`draft:get`、`draft:update` 与 `draft:reject` 的 IPC 输出；主进程内部与 `drafts.jsonl` 仍使用 `DraftEntry`。

`draft:createFromEntry` 的展示用 `answer` 按 `GlossaryEntry` 到 `AnswerPayload` 的固定映射生成：`title = term`、`kind = kind`、`coreMeaning = coreMeaning`、`keyPoints = keyPoints`、`evidenceSpan = evidenceQuote`、`confidence = confidence`、`alternatives = alternatives`、`domain = domain`；来源字段与 `model` 直接取自条目。

`createdAt` 为草稿入队时间，`updatedAt` 在草稿字段修改与状态迁移时更新，`reviewedAt` 在确认写入时设置；保留天数按 `updatedAt` 计算，`createFromEntry` 产生的草稿使用当前时间作为 `createdAt`。

### 9.4 设置

```ts
export interface ModelUsageStats {
  profileId: string
  totalRequests: number
  successRequests: number
  failedRequests: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  hasEstimatedTokens: boolean
  lastUsedAt: string | null
}

export interface ModelProfileInput {
  id: string
  name: string
  protocol: 'openai' | 'anthropic'
  baseUrl: string
  model: string
  contextWindow: number
  maxOutputTokens: number
  vision: boolean
  temperature: number
  jsonMode: boolean
}

export interface ModelProfile extends ModelProfileInput {
  apiKeyRef: string
}

export interface ModelProfileView extends ModelProfileInput {
  apiKeyLastFour: string | null
}

export interface SecretRecord {
  ciphertext: string
  lastFour: string
}

export interface KnowledgeStatus {
  jsonlPath: string
  jsonlOk: boolean
  draftStoreOk: boolean
  sinkRetryOk: boolean
  sqliteEnabled: boolean
  sqlitePath: string
  indexVersion: number
  entryCount: number
  draftCount: number
  incompleteSinkCount: number
  lastRebuiltAt: string | null
}

export type PermissionState = 'granted' | 'denied' | 'unknown' | 'notRequired'

export interface PermissionStatus {
  accessibility: PermissionState
  screen: PermissionState
}
```

`PermissionState` 的 `notRequired` 只用于 Windows；`unknown` 表示尚未检查或需要重启应用后生效。

```ts
export interface AppSettings {
  configVersion: number
  language: 'system' | 'zh-CN' | 'en-US'
  translationTargetLanguage: string
  theme: 'light' | 'dark' | 'system'
  launchAtLogin: boolean
  onboardingCompleted: boolean
  selectionTriggerMode: 'both' | 'hotkey' | 'auto'
  streamOutput: boolean
  profiles: ModelProfile[]
  activeProfileId: string | null
  context: {
    budgetTokens: number
    enableWindowTitle: boolean
    enableSurrounding: boolean
    enableUrl: boolean
    enableDocument: boolean
    ocrLanguages: string[]
  }
  knowledge: {
    draftRetentionDays: number
    obsidian: {
      enabled: boolean
      vaultPath: string | null
      folder: string
      fileNameTemplate: string
    }
    sqlite: { enabled: boolean }
  }
  shortcuts: {
    triggerToolbar: string
    capture: string
    closePanel: string
  }
  search: {
    engines: SearchEngine[]
    activeEngineId: string | null
    webSearch: {
      mode: 'off' | 'builtin' | 'native'
      trigger: 'manual' | 'auto'
      provider: 'duckduckgo' | 'searxng' | 'tavily' | 'brave'
      searxngBaseUrl: string
      apiKeyRef: string | null
      fallbackToBuiltin: boolean
      maxResults: number
    }
  }
  excludedApps: string[]
}

export interface PersistedSettings extends AppSettings {
  secrets: Record<string, SecretRecord>
}

export interface AppSettingsView extends Omit<AppSettings, 'profiles'> {
  profiles: ModelProfileView[]
  knowledgeStatus: KnowledgeStatus
}

export interface RuntimeConfigView {
  language: AppSettings['language']
  theme: AppSettings['theme']
  translationTargetLanguage: string
  shortcuts: AppSettings['shortcuts']
  model: {
    hasProfiles: boolean
    hasActiveProfile: boolean
    activeProfileVision: boolean
  }
  search: AppSettings['search']
  knowledge: {
    jsonlPath: string
    obsidian: AppSettings['knowledge']['obsidian']
    sqlite: AppSettings['knowledge']['sqlite']
  }
}

export type SettingsPatch = Omit<Partial<AppSettings>, 'profiles' | 'configVersion'> & {
  profiles?: ModelProfileInput[]
  apiKeyWrites?: Array<{ profileId: string; apiKey: string }>
}
```

`draftCount` 为当前 `draft` 状态草稿数量；`incompleteSinkCount` 为存在 `pending`、`failed` 或 `blocked` 目标的草稿数量。`entryCount` 为 JSONL 最新快照的条目数量。`jsonlOk`、`draftStoreOk` 与 `sinkRetryOk` 分别表示 `glossary.jsonl`、`drafts.jsonl` 与 `sink-retry.json` 是否通过最近一次加载校验；损坏文件备份并继续加载有效行时对应值为 `false`。

`PersistedSettings` 只存在于主进程；`settings:get` 返回 `AppSettingsView`，不返回 `secrets`。`app:getRuntimeConfig` 与 `app:runtimeConfigChanged` 向非设置窗口提供 `RuntimeConfigView`，仅包含界面语言、主题、翻译目标语言、快捷键、模型就绪状态、搜索引擎配置与知识库模板预览所需字段，不包含 `secrets`、`apiKeyRef`、`apiKeyLastFour` 与具体模型档案凭据。
`settings:update` 收到 `apiKeyWrites` 后在主进程内加密写入 `secrets`，随后丢弃明文，不在返回值或日志中回显。
`configVersion` 由主进程维护，`SettingsPatch` 不接受该字段。
`SettingsPatch` 的普通设置项按顶层分组整体替换；修改 `context.budgetTokens` 时提交完整的 `context` 分组。`profiles` 与 `apiKeyWrites` 使用专用合并规则。

- `context.enableSurrounding` 默认 `true`；设置页关闭后，新请求不再采集 L2。
- `ModelProfileView` 由 `ModelProfileInput` 加 `apiKeyLastFour` 组成；`apiKeyLastFour` 从对应 `SecretRecord.lastFour` 派生，没有密钥时为 `null`。
- `settings:update` 的 `profiles` 使用 `ModelProfileInput[]`；主进程按 `id` 复用已有档案的 `apiKeyRef`，新档案由主进程生成 `apiKeyRef`。`apiKeyRef` 与密文留在主进程，renderer 只接收 `apiKeyLastFour`。
- `profiles` 按 `id` 合并：已有 id 更新字段并复用 `apiKeyRef`；新增 id 生成 `apiKeyRef`；未出现的 id 视为删除并清理对应 `SecretRecord`。
- `apiKeyWrites` 在 `profiles` 合并后处理；引用不存在的 `profileId` 时返回 `E_CONTRACT_INVALID`。
- `ModelProfileInput.id` 由 renderer 生成 UUID；主进程校验唯一性，重复时返回 `E_MODEL_PROFILE_INVALID`。
- `language = 'system'` 时由渲染层解析系统语言，解析结果只用于界面，不回写设置。
- 请求使用 `activeProfileId`；删除当前档案时清空该字段，档案列表为空时动作入口提示配置模型。
- 删除模型档案时，主进程同时删除对应 `apiKeyRef` 的 `SecretRecord`。

### 9.5 搜索引擎

```ts
export interface SearchEngine {
  id: string
  name: string
  template: string
  builtin: boolean
  enabled: boolean
  order: number
}
```

| 字段 | 约束 |
|---|---|
| `id` | 内置引擎使用固定标识；自定义引擎使用 UUID |
| `name` | 1–24 个字符，去除首尾空白 |
| `template` | 必须包含 `{query}`，协议为 `http` 或 `https` |
| `builtin` | 内置引擎为 `true`，可以停用，可以重置模板 |
| `enabled` | 配置允许全部为 `false`；执行搜索时要求至少一个启用 |
| `order` | 决定下拉列表与设置页的排序 |

`search.activeEngineId` 为空时，首次搜索先让用户选择引擎。`activeEngineId` 指向已停用引擎且仍有其他启用引擎时，本次搜索使用排序最前的启用引擎，不修改默认值。

- 首次成功选择引擎时写入 `activeEngineId`，选择入口包含选择面板与搜索按钮下拉。
- 首次选择之后，搜索按钮下拉与搜索窗口内的切换只作用于当前会话，不修改 `activeEngineId`。
- `activeEngineId` 指向已删除引擎时，按 `order` 最小的启用引擎执行本次搜索，并保留原值供设置页修正。
- 内置引擎默认 `order`：Google 10、Bing 20、DuckDuckGo 30、百度 40、搜狗 50。

**内置模板**

| 引擎 | 模板 |
|---|---|
| Google | `https://www.google.com/search?q={query}` |
| Bing | `https://www.bing.com/search?q={query}` |
| DuckDuckGo | `https://duckduckgo.com/?q={query}` |
| 百度 | `https://www.baidu.com/s?wd={query}` |
| 搜狗 | `https://www.sogou.com/web?query={query}` |

### 9.6 写入状态

```ts
export interface SinkReport {
  entryId: string
  draftId: string
  results: Array<{
    sink: 'jsonl' | 'obsidian' | 'sqlite'
    status: SinkTargetStatus
    code?: SinkTargetErrorCode
    attempts: number
    updatedAt: string
    retryQueued: boolean
  }>
  updatedAt: string
}

export interface KnowledgeOpenState {
  query?: string
  domain?: string
  view?: 'entries' | 'drafts'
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
```

`SearchState.lastUrl` 与窗口位置、尺寸只保留在当前应用会话，不写入 `AppSettings`。`query` 与 `engineId` 表示当前搜索会话值，由主进程在打开搜索窗口、切换引擎、编辑关键词与导航时推送；空白起始页取 `query = ''`、`engineId = null`、`lastUrl = null`。`SinkReport.results` 只包含确认写入时启用的目标，按 JSONL、Obsidian、SQLite 顺序排列；停用目标不产生条目，也不计入分母。`status` 表达每个目标最终或进行中状态，`attempts` 与 `updatedAt` 从 `SinkRetryRecord` 派生。`retryQueued` 只在该目标状态为 `failed`、已持久化重试记录且未处于写入锁内时为 `true`；`pending`、`blocked` 与 `ok` 恒为 `false`。

---

## 10. 平台能力矩阵

| 能力 | macOS 14+ arm64 | Windows 10 22H2+ / 11 x64 |
|---|---|---|
| 取词 | Accessibility API（selection-hook）+ 来源窗口标识 | UI Automation（selection-hook）+ 来源窗口标识 |
| 窗口标题 | active-win + Accessibility 窗口句柄 | active-win + Win32 窗口句柄 |
| 区域截图 | desktopCapturer + 主进程裁剪合成 + 单一 `CaptureSession` + 每显示器覆盖层 | desktopCapturer + 主进程裁剪合成 + 单一 `CaptureSession` + 每显示器覆盖层 |
| OCR | Guten OCR | Guten OCR |
| 全局快捷键 | globalShortcut | globalShortcut |
| 非激活面板 | BrowserWindow `type: panel` + showInactive | BrowserWindow + showInactive |
| 内嵌网页 | WebContentsView + persist:search | WebContentsView + persist:search |
| 密钥加密 | safeStorage（Keychain） | safeStorage（DPAPI） |
| 剪贴板读写 | Electron clipboard | Electron clipboard |
| 系统权限 | 辅助功能、屏幕录制 | 无额外授权 |

**已知约束**

- macOS 的辅助功能与屏幕录制授权需要用户在系统设置中手动开启；应用提供引导按钮与状态检测。
- macOS 的安全输入框会阻断取词；此时工具栏不出现，应用跳过模拟复制，并提示使用截图通道。
- Windows 上，权限更高的窗口可能阻断 UI Automation；目标窗口允许模拟输入时使用剪贴板兜底，否则提示使用截图通道。
- Windows 的缩放比例与多显示器坐标需要单独换算，截图坐标以物理像素为准。
- 部分应用自绘文本区域（游戏、Canvas 阅读器）无法取词，用户可以使用截图通道。
- 搜索引擎可能根据区域、登录态或验证码返回不同页面；搜索窗口显示站点返回的真实页面，并提供“在浏览器中打开”。

---

## 11. 隐私与安全

### 11.1 数据流

| 数据 | 去向 | 说明 |
|---|---|---|
| 选区文字 | 用户配置的模型服务 | 仅在用户点击动作后发送 |
| 启用的语境层（L0 与已启用的 L1–L4） | 用户配置的模型服务 | 点击动作前在工具栏卡片中展示，可逐层关闭或编辑；点击动作时发送启用层，禁用层保留在本地快照中 |
| 截图图片 | 用户配置的模型服务 | 仅在 `vision: true` 的图片请求时发送框选区域（可跨屏合并）与窗口标题，默认不落盘；400/415 降级后改用 OCR 文本重试，不再发送图片 |
| 截图 OCR 文本 | 主进程内存；结果面板展示副本；用户配置的模型服务（文字通道或降级重试） | 视觉可用时作为证据源，并可作为可选文本随图片请求发送，不单独要求确认；视觉不可用、用户选择“提取文字”或 400/415 降级时作为 L0 发送，首次发送前展示可编辑确认（自动降级例外）；术语条目只保存审核后的核心含义、要点与证据，不保存 OCR 全文；草稿持久化时剔除 `answer.ocrText` |
| L2 条带截图 | 本地 OCR；仅前后各 300 字进入语境 | 需要屏幕录制授权，原始条带只在内存中处理，不写入应用数据目录；用户可以在语境卡片关闭 L2 |
| 搜索关键词与结果页 | 用户选择的搜索引擎 | 在独立会话分区内加载；默认不发送给模型，用户点击“解释当前页面”时按下一行发送当前页摘录 |
| 搜索页标题、URL 与正文 | 本地内存；用户配置的模型服务（仅“解释当前页面”） | 用户点击“抓取正文”或“解释当前页面”后提取；解释当前页面的正文预览只存在于主进程与搜索窗口，结果面板只接收 `ResultContextView` 与回答；“解释当前页面”按分段策略发送标题、URL 与正文 |
| 术语条目 | 本地 JSONL、Obsidian、SQLite | JSONL 与 SQLite 固定位于应用数据目录；Obsidian 路径由用户选择 |
| 草稿 | 本地草稿队列 | 按 6.8 的保留策略清理，不进入导出文件 |
| 写入意图 | `{userData}/sink-retry.json` | 保存待写入条目的完整快照、冻结目标集合与每目标状态；用于崩溃恢复，随写入完成或放弃清理 |
| 日志 | 本地 | 不含选区原文、模型输出与窗口标题 |
| 来源窗口标识与来源标题 | 主进程内存；标题随已确认条目写入本地术语库 | 原始窗口句柄只用于激活来源窗口，不写入日志、设置或 JSONL；`sourceTitle` 仅在用户确认写入后进入术语条目 |

### 11.2 密钥

- 密钥使用 `safeStorage` 加密后保存在设置文件。
- 设置文件只保存 `apiKeyRef`、密文和末四位；明文密钥不写入磁盘。renderer 只接收 `apiKeyLastFour`，`apiKeyRef` 与密文留在主进程。
- 密钥不进入日志、导出文件、崩溃报告与仓库。
- 设置页只显示末四位。

### 11.3 截图

- 本节的截图指用户主动框选的截图通道，默认只截取用户框选区域；语境 L2 的条带采集见 11.1，原始条带不进入截图缓存。
- 语境 L2 默认开启，设置页可关闭；语境卡片中的关闭只作用于当前对话的语境快照。首次启动引导说明屏幕录制授权的用途与采集范围。关闭 L2 后，划词路径不再进行条带采集与 OCR；主动截图仍按截图流程请求屏幕录制授权。
- 跨屏框选由主进程按 `CaptureResult.displayRects` 中每个显示器的物理坐标与 `scaleFactor` 裁剪并合并，坐标以物理像素换算；抓取前临时隐藏全部截图覆盖层。
- 截图在内存中保存；主进程按 `captureSessionId` 持有原图与 OCR 副本，结果面板关闭、截图覆盖层关闭且未进入结果面板、用户丢弃、取消截图或应用退出时释放；请求结束不释放，以支持查看 OCR 与切换模型重试。
- 应用数据目录不保留截图缓存。

### 11.4 剪贴板

- 剪贴板兜底只在系统授权与目标应用允许模拟输入时执行；读取后立即恢复原内容。
- 恢复失败时在日志记录 `E_CLIPBOARD_RESTORE`，不记录内容。

### 11.5 网络

- 应用访问用户配置的模型服务、用户主动提交的链接、当前搜索引擎与搜索结果页中的站点。
- 不内置遥测、崩溃上报与使用统计。
- 链接抓取使用独立请求，不携带浏览器 Cookie 或登录态；搜索页“解释当前页面”读取当前搜索视图的 DOM，可能包含该会话的登录内容，只在用户点击后发送。
- 搜索视图使用 `persist:search` 会话分区，Cookie 与站点设置仅保存在该分区内。
- 搜索窗口关闭后，会话分区保留 Cookie；用户可以在设置页清除搜索数据。
- 搜索页正文提取在主进程完成；解释当前页面的正文预览只存在于主进程与搜索窗口内存，不写入磁盘；结果面板只接收 `ResultContextView` 与回答。用户点击“解释当前页面”后才把标题、URL 与正文按分段策略发送给模型。

### 11.6 仓库

- 仓库不包含真实用户数据、真实会话内容、密钥与本地路径。
- 测试夹具使用合成文本。
- 示例配置使用占位符。

---

## 12. 开源治理

### 12.1 许可证

- 项目使用 MIT 许可证。
- 贡献者提交的代码按同一许可证授权。

### 12.2 仓库文件

| 文件 | 内容 |
|---|---|
| `README.md` | 中文说明、截图、安装、快速开始（M0 完成后补齐） |
| `README.en.md` | 英文说明 |
| `CONTRIBUTING.md` | 开发环境、命令、提交规范、评审要求 |
| `SECURITY.md` | 漏洞报告渠道与处理流程 |
| `CHANGELOG.md` | 版本变更 |
| `LICENSE` | MIT 全文 |
| `.github/ISSUE_TEMPLATE/` | Bug 与功能请求模板 |
| `docs/decisions/` | 架构决策记录与规格冲突裁决 |
| `docs/verification/windows/` | Windows 真机验收记录与模板 |

### 12.3 提交与版本

- 提交信息使用 Conventional Commits。
- 版本号遵循 SemVer。
- 分支采用主干开发，功能分支短周期合并。
- 每个 PR 附带变更说明、测试命令与结果。
- 仓库从初始提交起即按公开开源项目维护，保持完整、清晰且可追溯的公开提交历史；所有提交、文档、测试夹具与日志样本均需脱敏，不包含真实用户数据、密钥与本地路径。
- 发生安全事件需要重写公开历史时，记录原因、影响范围、替换 SHA 与通知方式。
- 每个公开版本打 SemVer 标签，标签指向公开仓库中的发布提交。

### 12.4 依赖策略

- 依赖许可证白名单：MIT、Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC。
- 引入原生依赖时记录平台产物、ABI 兼容方式与打包验证结果。
- 依赖升级单独提交，附冒烟测试结果。

### 12.5 发布

- 发布产物：macOS `.dmg` / `.zip`，Windows 安装包 / 便携版。
- 发布页列出校验和、系统要求与已知约束。
- Windows 发布候选从通过 CI 的 `v*` 标签 artifact 取用，安装包、便携版与校验和对应同一 Git SHA。
- Windows 真机签字记录包含 artifact 名称、Git SHA、系统版本与完整冒烟结果。
- Windows 基础冒烟在 M1-W 完成，完整冒烟在 M5 发布前完成。
- macOS 与 Windows 各完成一次冒烟清单；CI 结果作为补充证据，真机签字作为最终验收。Windows 环境未提供时，M5 保持“待验证”。

---

## 13. 里程碑与验收

### 13.1 里程碑

| 阶段 | 交付 | 退出条件 |
|---|---|---|
| M0 骨架 | 工程结构、IPC 契约、设置 schema、模型档案与密钥末四位视图、窗口骨架 | 应用可启动，设置 schema、模型档案与密钥末四位视图可读写，类型检查与单元测试通过；模型请求在 M1a 接入 |
| M1 划词主链路 | M1a：selection-hook、工具栏、结果面板、解释、翻译与润色动作、OpenAI 兼容协议与 Anthropic Messages 协议、L0/L1；M1b：搜索窗口基础（引擎、URL、前进、后退、刷新、停止）、Windows 基础 artifact | M1a：macOS 任意应用中划词可得到回答，解释、翻译与润色完成契约测试，证据校验生效，请求注册表、结果面板握手与语境冻结通过；M1b：搜索窗口不打断阅读，引擎、URL、前进、后退、刷新与停止可用；`build-win` 生成可下载 artifact |
| M1-W Windows 基础验证 | 下载 `build-win` artifact，在 Windows 真机按 `windows-smoke.md` 执行基础冒烟 | 安装包与便携版启动、单实例、托盘、Notepad/Edge/VS Code 划词、工具栏、结果面板、搜索窗口、设置持久化通过，并记录版本与 Git SHA |
| M2 截图与 OCR | 截图覆盖层、Guten OCR、图片通道、视觉降级 | 截图可解释与提取文字，非视觉模型可降级 |
| M3 语境、长文与联网搜索 | L0–L4 完整语境采集与 1.5s L2 超时、安全网页/链接正文抓取与搜索页“抓取正文/解释当前页面”、长文分片 map-reduce 总结与取消、混合联网搜索（内置 DuckDuckGo/SearXNG/Tavily/Brave + 原生联网透传 + 结果页“联网”开关与“联网查证”来源展示） | 长文可分段总结且进度与取消可用；L2/L3/L4 语境卡片与预算裁剪生效；搜索页可抓取正文并解释当前页面；混合联网搜索在单次请求、截图提问与“联网查证”中生效并展示可点击来源 |
| M4 知识库 | 草稿队列、审核窗口、批量确认、JSONL、Obsidian、SQLite、去重、回灌 | 未经确认不落库，同词合并，回灌生效，写入失败可重试 |
| M5 双端与发布 | Windows 适配、打包、完整冒烟、文档 | macOS 冒烟通过；Windows M1-W 与完整冒烟逐项签字。未通过前 M5 保持“待验证”，双端完成状态保持未决 |

- M1a 先验收划词主链路，M1b 在 M1a 通过后实现；M1-W 在 M1b 完成后启动。
- M1a 工具栏搜索按钮显示为未启用，M1b 完成后启用。
- M1a 工具栏“总结/总结全文”显示为未启用，M3 完成后启用；解释、翻译、润色与复制可用。
- M1a 阶段语境卡片只启用 L0/L1；L2–L4 显示为 M3 可用。
- M1b 阶段搜索窗口只启用引擎、URL、前进、后退、刷新与停止；“抓取正文”“解释当前页面”“查术语库”在 M3/M4 对应能力完成后启用。
- M1a 结果面板提供底部常驻聊天输入框、一键置顶与定位原文（底层保留 `result:copy` 与 `openOriginal` 通道，链接回退随 L3 在 M3 启用）；“更新术语”“审核并保存”与“查术语库”在 M4 完成后启用。
- M2 与 M3 可以并行开发；M3 的 L2 通过 `CapturePort` / `OcrPort` 接口接入，L2 验收在 M2 完成后执行。
- AC-62 与 AC-67 在 M2 验证截图会话与 IPC 边界；AC-72 在 M4 复验草稿、知识库与磁盘不含 OCR 全文。
- AC-70 的草稿重发分支在 M4 复验；M1a 验证请求与回答的重载握手。
- M5 的“Windows 适配”指签名、发布打包、完整冒烟与安装/卸载验证；基础功能在 M1-W 已覆盖。

### 13.2 质量门禁

- `pnpm lint` 通过。
- `pnpm typecheck` 通过。
- `pnpm test` 通过。
- `pnpm build` 通过。
- 原生模块在打包产物中可加载。
- macOS 平台冒烟清单逐项签字。
- `build-win` artifact 的 `gitSha` 与发布候选提交一致，SHA256 校验通过。
- Windows M1-W 基础冒烟与 M5 完整冒烟逐项签字；CI 提供补充证据，真机签字作为最终验收。

### 13.3 功能验收

| 编号 | 场景 | 通过条件 |
|---|---|---|
| AC-01 | 论坛中选中“muse”并点击解释 | 面板显示核心含义、证据片段、置信度；语境包含窗口标题 |
| AC-02 | 同一词出现在不同领域 | 生成独立条目，回灌时按领域选择 |
| AC-03 | 未配置模型 | 复制可用；解释、翻译、总结与润色显示配置引导；搜索入口在 M1b 前显示为未启用 |
| AC-04 | 模型未声明视觉 | 截图先 OCR；首次发送前展示可编辑文字，用户确认后以编辑值进入解释 |
| AC-05 | 视觉请求返回 415 | 自动降级为 OCR 文本重试，结果标记“已降级”，并保留“查看 OCR 文本”入口；OCR 不可用时提示 `E_PROVIDER_BAD_REQUEST` |
| AC-06 | 3 万字文章通过链接总结 | 显示预估，使用分段，先出整体结论，再出分节 |
| AC-07 | 链接抓取遇到登录页 | 提示改用全选复制；全选后由长选区路径进入文档模式 |
| AC-08 | 审核后保存到 Obsidian | 确认前不生成 Obsidian 文件；确认后按模板生成笔记，重复保存只追加证据；同名未托管文件保留并使用后缀 |
| AC-09 | 用户修订术语 | 审核窗口中修改核心含义后写入，旧值进入修订历史 |
| AC-10 | 取词权限未授予 | 显示授权引导；授权后且目标应用允许模拟输入时剪贴板兜底可用；安全输入或高完整性窗口提示截图通道 |
| AC-11 | 结果面板打开 | 首次出现不抢焦点，底部常驻聊天输入框，点击输入框后获取焦点并可发送多轮追问；默认不常驻置顶，标题栏支持一键置顶切换 |
| AC-12 | 生成过程中取消 | 保留已生成内容，设置 `interrupted = true` 并标记“已中断”，不自动生成草稿；支持点击 `result:retry` 重试 |
| AC-13 | 结果生成后未审核 | JSONL、Obsidian、SQLite 均无新增记录，草稿队列可见 |
| AC-14 | 审核窗口命中同词同域条目 | 默认合并证据；改为新建时要求填写不同领域并产生新去重键 |
| AC-15 | 工具栏点击搜索 | 悬浮窗口打开当前引擎结果页，当前应用焦点与浏览器标签保持不变 |
| AC-16 | 术语库窗口检索 | 返回本地条目，按术语、核心含义与领域过滤 |
| AC-17 | 批量审核 10 条 | 逐条写入并显示成功与失败数量 |
| AC-18 | 首次点击搜索 | 打开引擎选择面板，选择后写入 `activeEngineId`，并在悬浮窗口打开该引擎结果页 |
| AC-19 | 搜索按钮临时切换引擎 | 本次使用所选引擎，默认引擎保持不变 |
| AC-20 | 全部引擎停用 | 搜索动作打开设置页的搜索分组并提示启用引擎 |
| AC-21 | 搜索窗口内点击结果链接 | 页面在窗口内跳转，浏览器标签不变 |
| AC-22 | 搜索窗口点击“在浏览器中打开” | 系统默认浏览器打开当前 URL，搜索窗口保留 |
| AC-23 | 搜索窗口加载失败 | 显示错误页，提供重试与在浏览器中打开 |
| AC-24 | 动作点击前的语境卡片（L2–L4） | 在 L2–L4 可用后，卡片展示 L0–L4 摘要；L0 始终启用且可编辑，关闭 L0 被拒绝；L1–L4 可逐层关闭或编辑；文档模式 L4 显示锁定；点击动作直接按当前状态发送，不出现额外确认页 |
| AC-25 | 2,000 字符长选区与短选区 | 长选区显示“总结全文”并进入文档模式；短选区总结不会自动替换成剪贴板长文 |
| AC-26 | 搜索页内选中文字 | 搜索页 `WebContentsView` 出现工具栏；工具栏、结果面板、设置页等外壳窗口不触发工具栏 |
| AC-27 | 同词同域重复保存 | JSONL 追加新快照；`occurrences` 增加一条，主结果不变，`updatedAt` 更新；SQLite 与 Obsidian 物化最新版 |
| AC-28 | 搜索窗口与结果面板同时打开 | 工作区足够时结果面板贴近选区、搜索窗口位于面板外侧且二者不重叠；空间不足时先翻转结果面板，仍不足再翻转搜索窗口，优先保证搜索窗口完整可见 |
| AC-29 | 流式 JSON 回答 | 生成中只展示增量 `coreMeaning`；完整 JSON 到达后补齐要点、证据与置信度 |
| AC-30 | Windows 构建产物 | Actions artifact 包含安装包、便携版、`SHA256SUMS.txt`、`build-metadata.json`、`windows-smoke.md`；`gitSha` 与构建提交一致，校验和通过 |
| AC-31 | 多显示器跨屏截图 | 每个显示器出现覆盖层；承载工具栏的覆盖层提交 `displayRects`，主进程抓取并合并为一张图并通过 `capture:completed` 返回最新的 `imageRevision` 与 `ocrRevision`；整屏模式只截目标显示器 |
| AC-32 | 截图 OCR 确认 | 视觉不可用或“提取文字”时先展示可编辑 OCR 文本；确认前不发送模型请求；确认后发送编辑值；400/415 自动降级作为例外 |
| AC-33 | 3 万字文档预算 | `T` 按 `documentText` 全长估算；1,200 token 预算约束 L0–L3；文档模式 L4 固定启用并进入分段，保留锚点摘录 |
| AC-34 | 设置页密钥末四位与非设置窗口配置隔离 | `settings:get` 返回 `apiKeyLastFour`；设置页只显示末四位，密文、明文与 `apiKeyRef` 留在主进程；`apiKeyWrites.apiKey = ''` 清除密钥后末四位变为 `null`；非设置窗口通过 `app:getRuntimeConfig` / `app:runtimeConfigChanged` 获取 `RuntimeConfigView` 并同步更新，载荷不含密钥信息 |
| AC-35 | 界面语言跟随系统 | `language = system` 时按系统语言显示；系统语言不受支持时回退 `zh-CN`，设置值保持 `system` |
| AC-36 | 解释当前页面 | 点击后结果面板先出现，`ResultContextView.preparation = 'fetching'`；主进程抓取正文作为 L4；`ai:started` 携带最终 token 估算、分段数与降级原因；长页面按 `documentText` 全长进入分段；抓取失败时使用标题与 URL，标记降级、证据未校验与低置信度，跳过证据模型重试，结果面板提示正文抓取失败；内部动作固定为 `explain` |
| AC-37 | 写入中断恢复 | 确认写入后崩溃，重启按 `sink-retry.json` 重放 pending 目标；处理派生目标前要求 JSONL 为 `ok`，JSONL 失败时只重试 JSONL 并停止后续目标；JSONL 不重复追加；JSONL 成功后才允许 `partial`；`knowledge:retrySink` 在 JSONL 重试成功后继续处理 pending/failed/blocked 目标；`blocked` 修复后手动重试成功 |
| AC-38 | Obsidian frontmatter | 合并时更新 `updated`、`confidence`、`source_url`；用户新增的 frontmatter 键与托管块外正文保持不变 |
| AC-39 | 定位原文 | 先复制证据片段再激活精确来源窗口；窗口已关闭时提示 `E_SOURCE_WINDOW_UNAVAILABLE`，不回退到浏览器 |
| AC-40 | 当前模型档案 | 设置页可选择当前档案；请求使用 `activeProfileId`；删除当前档案后清空该值、清理对应 `SecretRecord` 并提示重新选择 |
| AC-41 | 视觉截图无 OCR | 图片请求继续完成；结果标记 `evidenceUnverified`，置信度降为 `low`，面板提示“图像证据未校验” |
| AC-42 | 术语详情编辑后重新审核 | 点击“编辑后重新审核”创建草稿，`review` 从条目初始化，`duplicateOf` 指向原条目；确认前原条目不变，确认后按合并规则写入，核心含义或要点有修改时生成修订记录 |
| AC-43 | 搜索窗口抓取正文 | 点击“抓取正文”在主进程提取当前页正文，搜索窗口显示只读预览与复制入口；提取失败提示 `E_SEARCH_EXTRACT_FAILED`，正文不写入磁盘 |
| AC-44 | 搜索窗口停止加载 | 加载中点击“停止”，加载停止并保留已加载内容；页面可继续刷新或重试 |
| AC-45 | Windows 基础冒烟 | 按 `windows-smoke.md` 完成安装包与便携版启动、单实例、托盘、Notepad/Edge/VS Code 划词、工具栏、结果面板、搜索窗口与设置持久化，并记录版本与 Git SHA |
| AC-46 | 发布验收 | macOS 冒烟、macOS 打包、Windows 安装/卸载、便携版运行与两份真机签字记录完成；未完成时 M5 保持“待验证” |
| AC-47 | M1a 文字动作 | 解释、翻译、润色均可得到结构化结果；复制写剪贴板；追问复用首次语境并保留历史 |
| AC-48 | M1b 搜索导航 | 关键词编辑、后退、前进、刷新与停止可用；空白起始页为 `query = ''`、`engineId = null`；首次搜索写入默认引擎；关闭后通过 `search:show` 重开加载会话内 `lastUrl`，通过 `search:open` 执行新搜索 |
| AC-49 | M2 提取文字 | `capture:ocr` 返回文本后可编辑、复制或继续解释；OCR 失败显示 `E_OCR_FAILED`，原图保留供重试 |
| AC-50 | M3 长文进度 | 分段总结通过 `AiDeltaPayload.type = 'progress'` 显示“已完成 n/m 节”，取消后保留已生成内容并标记“已中断” |
| AC-51 | M4 索引回退 | FTS 不可用时检索回退到 JSONL；`knowledge:rebuild` 从 JSONL 重建索引并推送 `knowledge:indexStatus` |
| AC-52 | 回到原文链接回退 | 来源窗口不可用、L3 已启用且 `pageUrl` 可用时在默认浏览器打开并保留搜索窗口与结果面板；L3 未启用或无可用链接时提示 `E_SOURCE_WINDOW_UNAVAILABLE` |
| AC-53 | 解释当前页面数据边界 | 主进程启动的“解释当前页面”请求只向结果面板发送 `ResultContextView` 与回答，不发送完整 `ContextSnapshot`、`documentText`、截图原图或原始窗口句柄；正文准备状态通过视图与 `ai:*` 事件表达 |
| AC-54 | 草稿生命周期 | 首轮自动草稿为 `draftKind = 'auto'`，追问不自动生成草稿；`draft:createRevision` 先查找 `sourceRequestId = requestId` 且状态为 `draft` 的草稿，再查找同一 `baseRequestId` 的 `draft` 草稿；复用保留 `id` 与 `createdAt`，更新 `answer`、重建 `review`、重新计算 `duplicateOf` 与默认 `mergeMode`，设置 `draftKind = 'revision'` 与当前 `sourceRequestId`；`approved`、`partial`、`failed`、`written` 与 `rejected` 不参与复用；无草稿复用时新建修订草稿；`draft:update` 只接受 `draft`；`knowledge:approve` 只处理 `draft` 并返回跳过与 `invalid`；`approved` 仅在无 `ok` 目标且写入流程未持锁时可放弃，`failed` 可直接放弃，`partial` 停止重试且全部目标为 `ok`/`blocked` 后可结束处理；`written` 不可放弃；`draft`、`written` 与 `rejected` 按 `updatedAt` 清理，容量清理跳过未完成状态 |
| AC-55 | M1a 回到原文来源窗口 | 来源窗口可用时“回到原文”只激活精确来源窗口，`pageUrl` 不触发浏览器打开；来源窗口不可用时提示 `E_SOURCE_WINDOW_UNAVAILABLE` |
| AC-56 | L2 超时、权限与快照冻结 | 文字选区请求中 L2 超过 1.5 秒时，结果面板仍先出现；回答标记 `degradedReasons = ['contextTimeout']` 并继续请求；`toolbar:run` 后 `context:update` 返回 `E_CONTEXT_FROZEN`，迟到的 L2 不改变请求快照；L2 在期限内完成时由主进程并入最终快照，最终快照在模型请求启动前冻结；屏幕录制权限缺失时跳过 L2、不记录 `contextTimeout`，语境卡片显示授权提示 |
| AC-57 | 独立审核窗口 | 默认 720 × 720、最小 560 × 520、单实例；`draft:open` 显示并聚焦窗口，主进程推送 `draft:init { draftId }`；再次打开替换绑定并重置未提交输入；关闭窗口保留草稿且不写入；非审核窗口调用审核通道被拒绝；`draft:get` 超时关闭窗口并保留草稿 |
| AC-58 | 追问会话 | `result:followUp` 校验 `baseRequestId`，创建新 `requestId`，由主进程重建最多 20 轮历史；`includeDocumentText` 默认 `false`，`includeImage` 在截图入口默认 `true`、普通选区默认 `false`；通过 `result:open { requestKind: 'followUp' }` 绑定并保留首轮快照，`result:ready` 后启动；无效 `baseRequestId` 返回 `E_REQUEST_NOT_FOUND` |
| AC-59 | M1a 统一请求管线 | `toolbar:run` 与 `result:followUp` 共用请求注册表、取消、重试与事件路由；结果面板先通过 `result:open` 打开，`toolbar:run` 后 `context:update` 返回 `E_CONTEXT_FROZEN`，`result:ready` 前不发送 `ai:*`，首个 delta 前发送 `ai:started`；新的首轮 `result:open` 中止旧对话，`result:close` 停止全部 `ai:*` 并释放快照；`result:ready` 超时中止对话、关闭面板并释放快照；重试沿用同一 `requestId`。截图与页面入口在 M2/M3 复用同一注册表，由 AC-31、AC-36、AC-71 验证 |
| AC-60 | 停用写入目标 | 确认写入时 Obsidian 与 SQLite 停用，目标集合只含 JSONL；`DraftEntry.sinkTargets`、`SinkReport`、`sink-retry.json` 与“已写入 n/m”均不包含停用目标，也不产生 `disabled` 状态；后续启用不追溯加入既有条目；报告顺序为 JSONL → Obsidian → SQLite |
| AC-61 | 语境预算分配 | L0 不截断；剩余预算按 L1 → L3 → L2 → L4 贪心分配；每层超出剩余预算时按 70% 头段与 30% 尾段截断，后续层不再分配；禁用层不参与；`sourceApp` 计入 L1；文档模式 L4 固定启用；L0 超预算时不移除用户选中的文字 |
| AC-62 | 截图 OCR 会话作用域 | 用户确认的 OCR 文本覆盖当前 `CaptureSession` 副本与 capture 语境草稿；同一会话重试复用；新图片递增 `imageRevision`/`ocrRevision` 并清除旧 OCR；过期 OCR 结果不写入、不推送；会话在结果面板关闭、覆盖层关闭未进入面板、用户丢弃、取消或退出时释放 |
| AC-63 | 草稿修订与批量状态 | `draft:createRevision` 的查找顺序与复用规则正确，结果面板关闭后返回 `E_REQUEST_NOT_FOUND`；`knowledge:reject` 只处理 `draft`、可放弃的 `approved`、`failed` 与全部目标为 `ok`/`blocked` 的 `partial`，`written` 跳过；`skips` 返回 `partialProtected`、`approvedProtected`、`notRejectable` 与 `notFound`；`draftIds` 按输入顺序去重、最多 500 条；`knowledge:stopRetry` 后草稿保持 `partial`，可结束处理 |
| AC-64 | 搜索停用引擎 | `activeEngineId` 为空且未携带 `engineId` 时返回 `E_CONTRACT_INVALID` 并打开引擎选择；显式引用停用或已删除引擎返回 `E_SEARCH_ENGINE_INVALID`；`activeEngineId` 指向停用或已删除引擎且省略 `engineId` 时回退排序最前的启用引擎并保留原值；全部停用返回 `E_SEARCH_ENGINE_NONE`；`search:clearData` 重置会话查询与导航但保留引擎列表与 `activeEngineId` |
| AC-65 | M1a 语境卡片 L0/L1 | 卡片展示 L0 与 L1；L0 可编辑且不可关闭，L1 可关闭或编辑；加载完成后动作入口可用；点击动作直接按当前状态发送，不出现额外确认页 |
| AC-66 | M1b 未配置模型搜索 | 未配置模型档案时搜索动作仍可用：首次选择引擎后写入 `activeEngineId` 并打开结果页；不创建草稿，不发起模型请求 |
| AC-67 | 截图数据边界 | 截图请求只向结果面板发送 `ResultContextView` 与回答，不发送完整 `ContextSnapshot`、截图原图或原始窗口句柄；OCR 文本只通过 `ResultContextView.ocrText` 与 `AnswerPayload.ocrText` 的展示副本提供 |
| AC-68 | 审核字段与去重复验 | 提交空术语、超长核心含义或非法 `mergeMode` 时，`knowledge:approve` 在 `invalid` 返回对应 `field` 与 `E_REVIEW_INVALID`，草稿保持 `draft`；`draft:update` 修改 `term` 或 `domain` 后重算 `duplicateOf`，未命中时清空并置 `mergeMode = 'create'`；确认时按最终去重键再次查重，`merge` 无命中或 `create` 与活跃条目同键均被拒绝 |
| AC-69 | 草稿与写入存储恢复 | `drafts.jsonl` 按 `id` latest-wins，容量按唯一 `id` 计数；中间行损坏时跳过并置 `draftStoreOk = false`；新建草稿队列写入失败或容量耗尽分别返回 `E_DRAFT_STORE_FAILED` 与 `E_DRAFT_LIMIT`；`draft:purge` 只删除 `written`/`rejected` 并返回 `notPurgeable`/`notFound`；`sink-retry.json` 损坏时备份并按 `sinkTargets` 重建意图后恢复；`glossary.jsonl` 中间行损坏时跳过并置 `jsonlOk = false` |
| AC-70 | 结果面板重载与重试 | 重载后主进程先重发 `result:open`，`result:ready` 前不发送 `ai:*`；完成后重发 `ai:done`，流式中断后重发 `interrupted = true` 的 `ai:done`（且不自动创建草稿），`ProviderError` 重发 `ai:error`，已有草稿重发 `draft:create`；主进程不调用 `result:retry`；用户对 `retryable = true` 错误或 `interrupted = true` 请求重试时使用当前 `activeProfileId` 并清除 `interrupted`，无可用档案返回 `E_MODEL_PROFILE_INVALID`，不可重试状态返回 `E_REQUEST_STATE` |
| AC-71 | 截图承载层切换 | 拖拽、确认提交与抓取合成期间承载层保持不变；`capture:complete` 的发送窗口成为本次抓取 owner，`capture:completed` 与 `capture:ocrResult` 发回 owner；光标移动到其他显示器不改变 owner；owner 销毁时取消抓取并释放会话；非承载层发送截图命令被拒绝 |
| AC-72 | M4 截图 OCR 持久化边界 | 草稿持久化时剔除 `answer.ocrText`；`drafts.jsonl`、`glossary.jsonl`、SQLite、Obsidian 与日志均不含 OCR 全文；OCR 全文只存在于主进程 `CaptureSession` 与 renderer 的展示副本 |

**阶段映射**

| 阶段 | 验收项 |
|---|---|
| M0 | AC-34、AC-35 |
| M1a | AC-01、AC-03、AC-10、AC-11、AC-12、AC-29、AC-39、AC-40、AC-47、AC-55、AC-58、AC-59、AC-65、AC-70 |
| M1b | AC-15、AC-18、AC-19、AC-20、AC-21、AC-22、AC-23、AC-26、AC-28、AC-44、AC-48、AC-64、AC-66 |
| M1-W | AC-30、AC-45 |
| M2 | AC-04、AC-05、AC-31、AC-32、AC-41、AC-49、AC-62、AC-67、AC-71 |
| M3 | AC-06、AC-07、AC-24、AC-25、AC-33、AC-36、AC-43、AC-50、AC-52、AC-53、AC-56、AC-61 |
| M4 | AC-02、AC-08、AC-09、AC-13、AC-14、AC-16、AC-17、AC-27、AC-37、AC-38、AC-42、AC-51、AC-54、AC-57、AC-60、AC-63、AC-68、AC-69、AC-72 |
| M5 | AC-46 |

### 13.4 非功能验收

| 编号 | 指标 | 通过条件 |
|---|---|---|
| NF-01 | 冷启动 | ≤ 3s |
| NF-02 | 工具栏延迟 | ≤ 150ms |
| NF-03 | 空闲内存 | ≤ 250MB |
| NF-04 | 日志脱敏 | 抽查 100 条日志，无选区原文与模型输出 |
| NF-05 | 密钥存储 | 设置文件中无明文密钥 |
| NF-06 | 双端验证边界 | Windows 基础冒烟在 M1-W 完成，完整冒烟在 M5 前完成；未完成时状态为“待验证” |
| NF-07 | Windows 产物可追溯 | artifact 的版本、Git SHA、workflow run 与构建提交一致，SHA256 校验通过 |
| NF-08 | 来源定位数据 | `sourceWindowHandle` 只存在于主进程内存；日志、设置、JSONL 与 IPC 载荷中无原始窗口句柄 |
| NF-09 | 结果面板出现 | 点击动作到结果面板可见 ≤ 300ms，包括链接抓取与“解释当前页面” |
| NF-10 | L2 等待上限 | 文字选区请求的 L2 等待 ≤ 1.5s；超时后请求继续并记录 `contextTimeout` |
| NF-11 | 搜索窗口出现 | 点击搜索到搜索窗口可见 ≤ 300ms |
| NF-12 | 首 token | 固定假 provider、本地回环与固定输入下，首个增量事件 ≤ 3s；真实模型服务只记录观测值，不作门禁 |

---

## 14. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| selection-hook 在少数应用中取词失败 | 核心入口不可用 | 剪贴板兜底、应用排除列表、平台冒烟清单 |
| Electron 原生模块 ABI 不匹配 | 打包后无法启动 | 锁定 Electron 主版本、原生模块放入 `asarUnpack`、打包后真机冒烟 |
| selection-hook 在新系统版本上取词异常 | 核心入口失效 | 固定依赖版本、双平台冒烟清单、剪贴板兜底、截图通道 |
| OCR 对低分辨率图片识别率低 | 图片通道结果偏差 | 只截取框选区域、展示可编辑文本、保留原图重试 |
| 长文 token 估算偏差 | 超限或成本偏高 | 保守估算、预留输出 token、分段与取消 |
| 模型输出偏离 JSON schema | 结果无法结构化 | 本地解析修复、一次模型修复重试、降级为原始文本 |
| Obsidian 用户手动编辑 | 写入冲突 | 托管块标记、原子替换、写入前备份 |
| Windows 权限更高窗口阻断取词 | 局部场景失败 | 目标窗口允许模拟输入时剪贴板兜底，否则提示使用截图通道 |
| Windows 真机环境尚未提供 | 双端验收保持待验证 | 先完成跨平台代码、契约测试与 CI；M1-W 使用 artifact 验收，环境到位后完成 M5 完整冒烟 |
| Windows 代码签名证书尚未配置 | 安装与首次运行出现 SmartScreen 提示 | 在发布说明中列为已知约束；公开正式版前确认签名证书与签名流程 |
| 多显示器与缩放坐标错误 | 截图偏移 | 以物理像素与每屏 `scaleFactor` 换算、CaptureSession 记录显示器几何、真机清单 |
| JSONL 追加完整快照导致文件增长 | 读取与重建变慢 | 后续版本增加安全压缩；压缩前保留最新快照和修订链 |
| 写入中断导致目标缺失 | JSONL 与 Obsidian/SQLite 不一致 | approved 草稿先落盘，首个目标写入前写 `sink-retry.json` 意图记录，按 `pending` 重放并保证幂等 |
| JSONL 失败但派生目标成功 | 真相源缺失，后续重建丢失条目 | JSONL 失败立即停止 Obsidian/SQLite 写入，草稿标记 `failed`，下次从 JSONL 重放 |
| Obsidian 目标文件未托管 | 覆盖用户文件 | 检测同名文件，使用后缀或停止写入，绝不替换未托管文件 |
| 未完成草稿被保留策略删除 | sink-retry 失去对应草稿 | 仅清理 `draft`、`written`、`rejected`；`approved` 仅在无 `ok` 目标且写入未持锁时可放弃，`failed` 可放弃，`partial` 停止重试后保留 JSONL |
| 来源窗口已关闭 | 无法定位原文 | 先复制证据片段，再尝试激活来源窗口；窗口标识失效时提示用户 |

---

## 15. 附录

### 15.1 错误码

| 错误码 | 含义 | 可重试 |
|---|---|---|
| `E_PERMISSION_ACCESSIBILITY` | 辅助功能授权缺失 | 否 |
| `E_PERMISSION_SCREEN` | 屏幕录制授权缺失 | 否 |
| `E_SELECTION_EMPTY` | 选区为空 | 否 |
| `E_SELECTION_UNAVAILABLE` | 取词失败，且剪贴板兜底不可用或失败 | 是 |
| `E_CLIPBOARD_RESTORE` | 剪贴板兜底后恢复原内容失败 | 否 |
| `E_CAPTURE_FAILED` | 截图覆盖层、裁剪或截图会话失败 | 是 |
| `E_CAPTURE_NOT_READY` | 当前截图会话没有可用的最新图片 | 是 |
| `E_RENDERER_TIMEOUT` | 结果面板或审核窗口未在握手期限内就绪 | 是 |
| `E_PROVIDER_AUTH` | 密钥无效或权限不足 | 否 |
| `E_PROVIDER_RATE_LIMIT` | 触发限流 | 是 |
| `E_PROVIDER_TIMEOUT` | 请求超时 | 是 |
| `E_PROVIDER_BAD_REQUEST` | 请求格式或模型能力不匹配 | 否 |
| `E_MODEL_PROFILE_INVALID` | 模型档案参数不合法（例如上下文窗口不大于输出上限或可用窗口小于 1,536 token），或重试时没有可用档案 | 否 |
| `E_OCR_FAILED` | 文字通道或“提取文字”的 OCR 失败或结果为空 | 是 |
| `E_FETCH_BLOCKED` | 链接被安全策略拒绝 | 否 |
| `E_FETCH_FAILED` | 链接抓取失败 | 是 |
| `E_SEARCH_EXTRACT_FAILED` | 搜索页正文提取失败 | 是 |
| `E_CONTEXT_TOO_LARGE` | provider 返回上下文超出模型上限 | 否 |
| `E_SCHEMA_INVALID` | 模型输出不符合 schema | 是 |
| `E_EVIDENCE_MISMATCH` | 证据片段未匹配语境 | 是 |
| `E_REQUEST_NOT_FOUND` | 请求或对话快照不存在 | 否 |
| `E_REQUEST_STATE` | 请求状态不允许当前操作 | 否 |
| `E_CONTEXT_FROZEN` | 请求已进入请求态，语境快照不再接受用户更新 | 否 |
| `E_CONTEXT_LAYER_LOCKED` | 文档模式下试图关闭固定的 L4 | 否 |
| `E_DRAFT_NOT_FOUND` | 草稿不存在 | 否 |
| `E_DRAFT_STATE` | 草稿状态不允许当前操作 | 否 |
| `E_DRAFT_STORE_FAILED` | 草稿队列写入失败 | 是 |
| `E_DRAFT_LIMIT` | 草稿队列达到容量上限 | 否 |
| `E_REVIEW_INVALID` | 审核字段校验失败 | 否 |
| `E_STORE_CORRUPT` | `glossary.jsonl` 或 `drafts.jsonl` 存在无法解析的完整行 | 否 |
| `E_ENTRY_NOT_FOUND` | 术语条目不存在 | 否 |
| `E_SINK_WRITE_FAILED` | 知识库目标暂时写入失败 | 是 |
| `E_SINK_BLOCKED` | Obsidian 文件状态需要人工处理，例如 YAML 无法解析、同一条目命中多个文件或托管块缺失 | 否 |
| `E_SINK_STATE` | 写入状态、目标集合或重试记录不允许当前操作 | 否 |
| `E_SINK_STORE_CORRUPT` | `sink-retry.json` 解析失败，已备份并进入意图重建 | 否 |
| `E_SEARCH_ENGINE_NONE` | 没有启用的搜索引擎 | 否 |
| `E_SEARCH_ENGINE_INVALID` | 请求引用了停用或已删除的搜索引擎 | 否 |
| `E_SEARCH_TEMPLATE_INVALID` | 搜索模板缺少 `{query}` 或协议不受支持 | 否 |
| `E_SOURCE_WINDOW_UNAVAILABLE` | 来源窗口不可用，且当前模式没有可用回退 | 否 |
| `E_CONTRACT_INVALID` | IPC 载荷校验失败 | 否 |

`retryable = false` 表示不自动重试；界面可以提示用户修改设置或切换模型后重新发起。图片请求的 400/415 在 OCR 不可用时返回 `E_PROVIDER_BAD_REQUEST`，保留原图供用户切换视觉模型后重试。`E_SCHEMA_INVALID` 与 `E_EVIDENCE_MISMATCH` 是内部诊断码，最终界面分别展示原始文本或低置信度状态，不通过 `ai:error` 作为终态返回。`E_REVIEW_INVALID` 作为 `ReviewFieldError.code` 随 `knowledge:approve` 的正常结果返回，不通过 invoke 拒绝。`E_STORE_CORRUPT` 与 `E_SINK_STORE_CORRUPT` 通过 `KnowledgeStatus`、审核窗口提示与日志暴露，不通过 invoke 拒绝。`E_CONTRACT_INVALID` 只表示载荷或组合校验失败；请求合法但状态不允许时使用对应的 `E_*_STATE`、`E_*_NOT_FOUND` 或 `E_*_LOCKED`。

### 15.2 默认配置

| 项 | 默认值 |
|---|---|
| 工具栏触发方式 | `both`（自动划词 + 快捷键同时启用） |
| 呼出工具栏快捷键 | `CommandOrControl+Shift+E` |
| 截图快捷键 | `CommandOrControl+Shift+G` |
| 面板关闭键 | `Esc` |
| 语境预算 | 1,200 token |
| 草稿保留天数 | 7 |
| 开机自启 | 关闭 |
| 模型流式输出 | 开启（`streamOutput: true`） |
| 模型 JSON 模式 | 关闭 |
| 模型采样温度 | 0.7 |
| JSONL 路径 | `{userData}/glossary.jsonl` |
| SQLite 路径 | `{userData}/glossary.db` |
| SQLite 索引 | 启用 |
| Obsidian 写入 | 关闭 |
| Obsidian 子目录 | `Glossae` |
| Obsidian 文件名模板 | `{{term}}.md` |
| 主题 | `system` |
| 界面语言 | `system`，回退 `zh-CN` |
| 翻译目标语言 | `zh-CN` |
| OCR 语言 | `chi_sim`、`eng` |
| L1 窗口标题 | 开启 |
| L2 选区前后文 | 开启（设置中可关闭），需要屏幕录制授权 |
| L3 页面链接 | 开启 |
| L4 正文 | 开启 |
| 文本分档阈值 | 8,000 token；上下文 40% |
| 分段块大小 | `min(5,000, max(1,024, W - O - 512), D)` token，其中 `D = floor(min(8,000, 0.4 × W, W - O))`；块间 10% 重叠 |
| provider 总超时 | 60s |
| provider 首 token 超时 | 15s |
| 默认搜索引擎 | 首次使用搜索时选择，未选择前为空 |
| 内置搜索引擎 | Google、Bing、DuckDuckGo、百度、搜狗，全部启用；`order` 为 10、20、30、40、50 |

### 15.3 结果字段标签

| 动作 | 主结果标签 | 要点标签 |
|---|---|---|
| 解释 | 核心含义 | 补充 |
| 翻译 | 译文 | 说明 |
| 总结 | 摘要 | 分节要点 |
| 润色 | 改写结果 | 修改说明 |

### 15.4 术语表

| 术语 | 定义 |
|---|---|
| 语境阶梯 | L0–L4 的上下文收集顺序与降级规则 |
| 语境快照 | 一次请求冻结的上下文集合 |
| 核心含义 | 解释动作的主结论 |
| 证据片段 | 回答依据的原文子串 |
| 出现记录 | 术语条目每次确认时追加的证据与来源快照 |
| 修订记录 | 核心含义或要点被用户改写时保留的旧值与新值 |
| 文档模式 | 针对长文的分段总结流程 |
| 术语回灌 | 把本地术语条目作为先验注入提示词 |
| 写入目标 | 知识库的一个输出端 |
| 草稿 | 模型结果经审核前在本地的暂存记录 |
| 审核窗口 | 用户确认术语字段与写入目标的独立窗口 |
| 截图会话 | 一次跨显示器截图冻结的显示器几何、来源窗口与截图模式 |
| 证据修复 | 本地重匹配失败后，要求模型从语境中逐字复制证据的一次重试 |
| 写入意图 | 确认写入前持久化的完整快照与目标状态，用于崩溃恢复 |
