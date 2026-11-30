# Glossae 项目说明书

| 项 | 内容 |
|---|---|
| 文档版本 | 1.2 |
| 日期 | 2026-11-30 |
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
| 术语审核 | 结果面板点击“保存” | 打开审核卡，确认后写入术语库 |

---

## 3. 产品原则

1. **一次点击**：首轮操作由选区或截图触发，用户在工具栏中点击动作即可，无需输入问题。语境卡片在动作点击前可展开检查、逐层开关或编辑，但不增加强制确认步骤；截图 OCR 需要确认的情况除外。
2. **语境先行**：每次请求都携带可解释的语境快照，回答中的证据必须能在语境中找到。
3. **证据可查**：结果面板展示证据片段、置信度与来源，用户能判断答案的可信程度。
4. **本地优先**：模型密钥、术语库与日志保存在本机；截图默认只在内存中停留。
5. **单一骨架**：一个 Electron 应用、一套 TypeScript 代码、一套 IPC 契约、一套配置模型。
6. **写入可审**：模型结果先进入待审核状态，用户确认后才写入术语库与外部笔记。

---

## 4. 范围与平台

### 4.1 本期交付

| 模块 | 交付内容 |
|---|---|
| 应用外壳 | 托盘、单实例、设置窗口、结果窗口、搜索窗口、术语库窗口（含待审核与检索）、截图覆盖层 |
| 取词 | 任意应用划词监听、来源应用与窗口标题、剪贴板兜底 |
| 工具栏 | 跟随选区出现、动作按钮、应用过滤、全选识别 |
| 文字动作 | 解释、翻译、总结、润色、搜索、复制 |
| 搜索 | 多引擎选择、自定义模板、临时切换、默认引擎、悬浮搜索窗口 |
| 截图 | 区域框选、解释图片、提取文字、复制图片 |
| 长文 | 链接抓取、剪贴板全文、分段总结、进度与取消 |
| 语境 | L0–L4 语境阶梯、预算裁剪、发送前预览 |
| 结果面板 | 结构化回答、证据、置信度、追问、保存、复制、回到原文 |
| 模型 | OpenAI 兼容协议、Anthropic Messages 协议、流式输出、能力档案 |
| 知识库 | 待审核队列、审核后写入、JSONL 源、Obsidian 视图、SQLite 索引、去重合并、术语回灌 |
| 平台 | macOS 14+（Apple Silicon）、Windows 10 22H2+ / Windows 11（x64） |

### 4.2 平台基线

| 平台 | 最低版本 | 架构 | 安装形态 |
|---|---|---|---|
| macOS | 14 Sonoma | arm64 | `.dmg`、`.zip` |
| Windows | 10 22H2（build 19045） | x64 | NSIS 安装包、便携版 |

Windows 真机验收环境在 M1 完成后提供即可。M1-W 使用 CI 产出的安装包与便携版完成基础冒烟；M2–M4 开发可以并行推进。M5 发布前完成完整冒烟并签字。环境未到位时，相关项目标记为“待验证”。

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

- `selection-hook` 在任意应用中监听文本选区。
- 监听到选区后，主进程生成 `SelectionSnapshot`，向工具栏窗口发送 `selection:changed`。
- 工具栏在选区附近出现，默认位于选区右下方；靠近屏幕边缘时自动翻转。
- 工具栏以 `showInactive()` 显示，出现时保持当前应用焦点。

**工具栏**

- 默认动作：解释、翻译、总结、润色、搜索、复制。
- 选区达到 2,000 字符（按 Unicode 码点计）时，“总结”按钮切换为“总结全文”；点击后进入文档模式。
- 选区确定后，工具栏同时显示可展开的“语境”卡片摘要。卡片按 L0–L4 展示将要发送的语境层，用户可以在点击动作前逐层关闭或编辑；点击动作时直接使用卡片当前状态发送，不另设强制确认页。
- 搜索按钮右侧带下拉箭头，展开已启用的引擎列表；点击引擎名称后直接执行本次搜索。
- 工具栏宽度自适应，超出屏幕时换行或收进“更多”菜单。
- 工具栏先显示基础动作，语境卡片异步填充；L0 可用后动作入口才可点击。
- 点击工具栏外部、按 `Esc`、滚动页面时隐藏工具栏。
- 选区为空、选区属于 Glossae 外壳窗口（工具栏、结果面板、设置页、术语库窗口等）或来源应用在排除列表中时，工具栏保持隐藏。两个例外：搜索窗口内的网页视图按 6.6 处理；剪贴板兜底成功且剪贴板文本达到文档阈值时，保留“总结全文”入口。
- 工具栏从收到选区到可见的时间上限为 150ms。

**全选识别**

- 用户点击“总结全文”后进入文档模式，先展示 token 预估与处理方式，再开始请求。

**剪贴板兜底**

- `selection-hook` 读取失败时，主进程模拟复制快捷键，读取剪贴板，再恢复原剪贴板内容。
- 剪贴板兜底期间在工具栏显示“正在读取选区”状态。
- 剪贴板兜底成功且文本达到 2,000 字符时，工具栏保留“总结全文”入口；这是空选区仍显示工具栏的唯一例外。
- 恢复失败时保留新内容，并在日志中记录错误码，不写入选中的原文。

#### 6.1.2 截图

**触发**

- 全局快捷键默认 `CommandOrControl+Shift+G`，用户可以在设置中修改。
- 按下快捷键后打开截图覆盖层：所有显示器分别压暗，鼠标变为十字光标，允许跨屏框选。

**交互**

- 拖拽框选区域，松开鼠标完成选择；跨屏框选按各显示器物理坐标合并。
- `Esc` 取消，`Enter` 确认当前选区。
- 框选完成后显示截图工具栏：解释图片、提取文字、复制图片。
- 截图只在内存中保存；请求结束或用户关闭面板后释放。

**结果**

- 解释图片：视觉模型可用时发送裁剪图与窗口标题；视觉能力缺失时先 OCR，再走文字通道。
- 提取文字：始终 OCR，结果进入可编辑文本框，用户确认后可以复制或继续解释。
- 复制图片：写入系统剪贴板。

#### 6.1.3 长文

**来源**

- 链接：选区内容可以被解析为 `http` 或 `https` 链接时，工具栏的“总结”进入链接抓取流程。
- 长选区：选区文本达到 2,000 字符（按 Unicode 码点计）时，点击“总结全文”进入文档模式，直接使用选区文本作为正文。
- 剪贴板兜底：仅当没有可用选区、且剪贴板兜底文本达到 2,000 字符时，才保留“总结全文”入口并使用剪贴板全文进入文档模式。已有可用选区时优先使用选区，短选区不会自动替换成剪贴板长文。

**行为**

- 链接抓取使用正文提取算法，得到标题、正文与段落结构。
- 抓取失败时提示用户使用 `CommandOrControl+A` 与 `CommandOrControl+C` 复制全文，再重新触发“总结全文”。
- 文档模式先展示 token 预估、分段数量与预计耗时。
- 总结过程中显示进度“已完成 5/12 节”，支持取消。
- 结果面板先呈现整体结论，再呈现分节要点。

#### 6.1.4 追问

- 结果面板首次打开时不显示输入框。
- 点击“追问”后显示输入框并获取焦点。
- 追问复用首次请求的语境快照，不重新截屏或重新读取选区。
- 追问默认携带“核心含义 + 证据片段 + 对话历史”，原文全文通过开关手动附加。
- 追问通过 `ActionRequest.history` 传递对话历史，通过 `includeDocumentText` 控制全文附加，默认值为 `false`。
- 用户点击“更新术语”时，用追问结论生成修订草稿；审核卡确认后写入，旧值进入修订历史。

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
- 每个动作在动作注册表中只有一份定义：id、标签、图标、提示词模板、输出字段、是否需要模型。
- 动作的界面标签与结果字段标签分开维护；解释动作展示“核心含义”，翻译展示“译文”，总结展示“摘要”，润色展示“改写结果”。
- 工具栏“搜索”在独立的悬浮窗口内打开当前搜索引擎的结果页；查询范围是互联网。
- 搜索窗口以 `showInactive()` 出现，不改变当前阅读应用的焦点，也不改动浏览器标签页。
- 搜索窗口与结果面板各自独立显示。只有搜索动作时，搜索窗口贴近当前选区或鼠标所在显示器；结果面板已打开时，结果面板贴近选区并保持置顶，搜索窗口放在结果面板外侧（远离选区）。
- 两者同时打开时，结果面板位于选区与搜索窗口之间；空间不足时先保证搜索窗口完整可见，再把结果面板翻转到另一侧。用户拖动或调整后的位置按显示器记忆。
- 两者同时可见时，结果面板置于搜索窗口之上；单独显示时各自保持置顶。
- 搜索窗口顶部提供引擎切换、关键词编辑、后退、前进、刷新、抓取正文、解释当前页面、查术语库、在浏览器中打开与关闭。
- 搜索窗口内的页面跳转保留在窗口内；用户点击“在浏览器中打开”时，才交给系统默认浏览器。
- 搜索窗口使用独立会话分区，不共享用户浏览器的 Cookie、登录态与扩展。
- 搜索引擎在设置中维护，内置 Google、Bing、DuckDuckGo、百度、搜狗，并支持添加自定义模板。
- 搜索模板必须包含 `{query}` 占位符，只接受 `http` 与 `https` 地址；发起搜索前用 `encodeURIComponent` 编码查询词。
- 首次使用搜索动作、尚未选择引擎且至少有一个启用引擎时，先打开引擎选择面板；选择结果写入 `search.activeEngineId`。
- 搜索按钮右侧提供下拉箭头，列出已启用的引擎，供本次临时切换；临时切换不改变默认引擎。
- 引擎列表支持启用、停用、排序与设为默认；内置引擎可以停用，自定义引擎可以删除。
- 设置允许用户把全部引擎临时停用并持久化；但不允许在该状态下执行搜索。全部停用时，搜索动作打开设置页并提示启用引擎。
- 全部停用时，搜索按钮的引擎下拉显示“启用引擎后可用”，点击后打开设置页。
- 默认引擎被停用但仍有其他启用引擎时，本次搜索临时使用排序最前的启用引擎，不改变默认引擎值。
- 本地术语库检索位于术语库窗口，入口为托盘菜单、结果面板与搜索窗口顶部栏的“查术语库”，查询词默认取当前选区或当前搜索关键词。
- 复制动作显示轻提示，不打开结果面板。

### 6.3 语境阶梯

语境按层收集，每层独立可用。某一层失败时跳过该层，请求继续。

| 层 | 数据 | 来源 | 失败处理 |
|---|---|---|---|
| L0 | 选区文字 | `selection-hook`；失败时走剪贴板兜底 | 选区为空则结束本次触发 |
| L1 | 来源应用 + 窗口标题 | `active-win` 读取前台窗口；回退到 `selection-hook` 的 `programName` | 只保留应用名 |
| L2 | 选区前后文 | 截取选区所在窗口的条带区域，OCR 后按选区定位，取前后各 300 字符 | 跳过前后文 |
| L3 | 页面链接 | 选区本身是 URL，或剪贴板当前内容是 URL | 留空 |
| L4 | 正文 | 链接抓取结果；无可用选区时的剪贴板全文 | 文档模式不可用，回到选区模式 |

**预算与裁剪**

- 语境快照的默认预算为 1,200 token。
- 裁剪优先级：L0 选区文字 > 窗口标题 > 链接 > 前后文 > 正文摘录。L0 始终保留，预算不足时先裁剪 L1–L4。
- L0 本身超出预算时，保留 L0 并按动作要求进入分段或截断提示；不因裁剪移除用户选中的文字。
- 单层超预算时截断该层，并保留首尾片段。
- 语境快照在动作点击前以工具栏折叠卡片展示；用户可以逐层关闭或编辑，点击动作后按卡片当前状态发送。
- 语境卡片的初始 L1–L4 开关来自设置；本次修改只作用于当前请求，不自动写回设置。
- 截图产生的 OCR 文本进入 L2 前必须展示给用户确认。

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
- 未配置模型档案时，工具栏保留这两个动作，其余动作显示“配置模型后可用”。

#### 6.4.2 图片通道

- 模型档案声明 `vision: true` 时，发送裁剪图、窗口标题与可选 OCR 文本。
- 模型档案声明 `vision: false` 时，先 OCR，再走文字通道。
- 服务端返回 400 或 415 且请求包含图片时，自动降级一次：改用 OCR 文本重试，并在结果中标记“已降级”。
- 图片以 data URL 形式随请求发送，不写入磁盘。
- 默认只发送框选区域；整屏截图需要用户在覆盖层中主动选择“整屏”。

#### 6.4.3 文字通道

设 `T` 为输入 token 估算值，`W` 为模型档案的上下文窗口，`O` 为最大输出 token。

| 条件 | 策略 |
|---|---|
| `T < min(8,000, W - O)` | 单次直读 |
| `min(8,000, W - O) ≤ T < min(0.4 × W, W - O)` | 单次直读，显示耗时提示 |
| `min(0.4 × W, W - O) ≤ T < W - O` | 分段总结：按段落切块，map 后 reduce |
| `T ≥ W - O` | 强制分段；单块仍超出时继续二分 |

**分段规则**

- 优先按标题切块；没有标题时按段落切块。
- 每块目标 3,000–5,000 token，块间保留 10% 重叠。
- map 阶段并发出 3 路，按模型速率自动降低并发。
- reduce 阶段先输出整体结论，再输出分节要点。
- 每一步都保留可取消能力。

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
| `temperature` | number | 采样温度 |
| `jsonMode` | boolean | 是否请求 OpenAI 兼容的 `response_format: { type: "json_object" }`；Anthropic 忽略该字段 |

档案字段缺失时使用保守默认值：`contextWindow = 8192`、`maxOutputTokens = 2048`、`vision = false`、`jsonMode = false`，并在设置页提示用户补全。

`contextWindow` 必须大于 `maxOutputTokens`，否则设置页拒绝保存并返回 `E_MODEL_PROFILE_INVALID`。

### 6.5 结果面板

**窗口**

- 默认 560 × 420，最小 420 × 320，可调整大小。
- 无边框、透明背景、置顶显示。
- 使用 `showInactive()` 打开，首次出现时不抢焦点。
- 用户点击面板或“追问”后才获取键盘焦点。

**结构**

| 区域 | 内容 |
|---|---|
| 标题栏 | 动作标签、术语或文档标题、关闭按钮 |
| 主结果 | 解释动作显示“核心含义”，其他动作显示对应标签 |
| 要点 | 总结动作的分节要点；解释动作的可选补充 |
| 证据 | 证据片段，带“定位原文”按钮 |
| 元信息 | 置信度、备选含义、领域、来源、是否降级 |
| 操作栏 | 追问、更新术语、审核并保存、查术语库、复制、回到原文 |

**流式输出**

- 模型仍按 9.2 的 JSON 契约输出；界面在流式阶段增量解析 `coreMeaning` 字段，并按 token 追加渲染该字段。
- JSON 结构尚未解析出 `coreMeaning` 时显示“生成中”，原始 JSON 语法保留在内部。
- 完整 JSON 到达后，再补齐要点、证据、置信度与备选含义。
- 思考型模型的推理片段折叠展示，正文区只显示最终答案。
- 用户可以在生成过程中取消；取消后保留已生成部分，并标记“已中断”。
- 若最终无法解析 JSON，按 9.2 的降级规则展示原始文本，并标记“结构解析失败”。

**证据校验**

- 回答返回后，用空白归一化后的字符串做子串匹配。
- 匹配失败时重试一次；再次失败时把置信度降为 `low`，并在面板显示“证据未匹配”。
- 证据校验在 `core` 层完成，结果不依赖模型自述。

**结果操作**

| 操作 | 行为 |
|---|---|
| 追问 | 展开输入框，复用语境快照 |
| 更新术语 | 用追问结论生成修订草稿，审核后写入修订历史 |
| 审核并保存 | 打开审核卡，确认后写入启用的知识库目标 |
| 查术语库 | 打开术语库窗口，以当前术语预填查询 |
| 复制 | 复制核心结果到剪贴板 |
| 回到原文 | 激活来源应用；链接可用时在默认浏览器打开 |

### 6.6 搜索窗口

**窗口**

- 默认 720 × 560，最小 480 × 360，可调整大小。
- 无边框、圆角、投影，置顶显示，跟随当前阅读应用所在显示器。
- 首次出现使用 `showInactive()`，不抢焦点；用户点击窗口内的关键词输入框或页面后才获取键盘焦点。
- 窗口位置与尺寸按显示器记忆；同一显示器沿用最近一次位置，切换到其他显示器时按新显示器工作区重新定位，优先贴近选区或鼠标，超出工作区时回到屏幕居中。
- 搜索窗口与结果面板各用一个窗口实例；首次创建后常驻，关闭时隐藏并释放页面视图。

**结构**

| 区域 | 内容 |
|---|---|
| 顶部栏 | 引擎下拉、关键词输入、后退、前进、刷新、抓取正文、解释当前页面、查术语库、在浏览器中打开、关闭 |
| 页面区 | `WebContentsView` 承载搜索引擎结果页 |
| 状态条 | 加载进度、加载失败原因、重试按钮 |

**页面行为**

- 搜索页在独立 `session.fromPartition('persist:search')` 中加载，与用户浏览器隔离。
- 页面内的链接默认在窗口内打开；`target=_blank` 与 `window.open` 由外壳接收目标地址，并在同一页面视图内加载。
- 下载请求交给系统浏览器处理，窗口内不启动下载。
- 页面加载失败时显示错误页，提供“重试”与“在浏览器中打开”。
- 页面导航接受 `http` 与 `https`；页面内资源按站点自身策略与证书校验规则处理。
- 搜索窗口在用户主动触发动作前保持页面内容本地；用户触发动作后，才发送所需的标题、URL 或正文摘录。

**与结果面板衔接**

- 搜索窗口顶部提供“解释当前页面”，把页面标题与 URL 交给文字通道，结果在结果面板展示。
- 页面内选中文字后，划词工具栏照常出现；该例外仅适用于搜索页 `WebContentsView`，不适用于 Glossae 外壳窗口。动作使用页面选区、搜索窗口标题与当前 URL 作为语境。
- 从搜索窗口发起解释时，语境阶梯的 L1 使用搜索窗口标题，L3 使用当前页面 URL；用户点击“抓取正文”后，才把提取结果作为 L4。
- “解释当前页面”不要求真实文字选区；主进程创建临时选区，文本为页面标题，链接为当前 URL，不写入剪贴板。
- 解释结果进入草稿流程，与普通划词结果一致。

**生命周期**

- 关闭搜索窗口时保留会话分区中的 Cookie，便于搜索引擎记住偏好。
- 退出应用时清理临时缓存，保留 Cookie 与站点设置。
- 搜索窗口的页面崩溃时显示“页面已停止响应”，提供重新加载。

### 6.7 知识库

#### 6.7.1 审核与写入

**状态**

| 状态 | 含义 | 存放位置 |
|---|---|---|
| `draft` | 模型结果已生成，等待用户打开审核卡 | 本地草稿队列 |
| `approved` | 用户已确认，正在写入各目标 | 内存 |
| `written` | 所有启用的目标写入成功 | JSONL、Obsidian、SQLite |
| `partial` | 部分目标写入成功，失败项进入重试队列 | JSONL、Obsidian、SQLite |
| `failed` | 所有启用的目标写入失败，全部进入重试队列 | 重试队列 |
| `rejected` | 用户放弃本次结果 | 草稿队列，按保留天数暂存 |

状态迁移：`draft → approved → written | partial | failed`，`draft → rejected`。`partial` 与 `failed` 在重试成功后迁移到 `written`。`approved` 是写入过程中的短暂状态，应用崩溃后按 `sink-retry.json` 恢复。

**规则**

- 每个模型动作完成后只生成 `draft`，知识库目标保持原状。
- 用户在结果面板点击“审核并保存”后打开审核卡；审核卡与术语库窗口的批量确认是写入术语库的两个入口，二者使用同一套校验与写入流程。
- 审核卡中的术语、领域、核心含义、要点与证据均可编辑；编辑后的值作为写入值。
- 用户点击“确认写入”后，条目状态进入 `approved`，按 6.7.4 的流程写入启用的目标。
- 用户点击“暂不保存”时保留草稿；点击“丢弃”时进入 `rejected`。
- 草稿队列保存在 `{userData}/drafts.jsonl`，容量上限 500 条，超出时提示用户清理最早的草稿。
- 文档模式的草稿保存标题、摘要、要点与证据，不保存全文。

**审核卡**

| 区域 | 内容 |
|---|---|
| 基本信息 | 术语、领域、文本类型 |
| 内容 | 核心含义、要点、证据片段，均可编辑 |
| 来源 | 来源应用、窗口标题、链接、捕获时间 |
| 去重提示 | 命中同词同域条目时展示已有核心含义与出现次数 |
| 目标 | JSONL、Obsidian、SQLite 的启用状态与写入路径 |
| 模板 | 文件名预览与 Markdown 预览，可展开查看完整内容 |
| 操作 | 确认写入、暂不保存、丢弃 |

**重复条目处理**

- 审核卡检测到同词同域条目时，默认选择“合并证据”，并展示合并后的预览。
- 用户可以改为“新建独立条目”，此时领域字段必须填写，新领域的去重键与已有条目保持不同；否则保存被拒绝，直到用户修改领域。
- 合并时保留已有核心含义，用户可以在审核卡中改写。

**批量审核**

- 术语库窗口提供“待审核”视图，支持多选。
- 批量操作只提供“确认写入”与“丢弃”，批量确认前展示逐条摘要。
- 批量确认按条目顺序写入，单条失败不影响其他条目。

**术语库检索**

- 术语库窗口包含“已收录”与“待审核”两个视图。
- 检索框按术语、核心含义与领域匹配，默认使用 SQLite FTS5；索引不可用时回退到 JSONL 线性扫描。
- 结果列表展示术语、领域、核心含义摘要、`updatedAt` 与来源。
- 点击结果打开详情，可查看证据、出现记录与修订历史，并提供“编辑后重新审核”入口。
- 检索只读本地数据，不触发模型请求。

#### 6.7.2 条目模型

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | UUID |
| `term` | string | 术语或标题 |
| `normalizedTerm` | string | 归一化后的匹配键 |
| `domain` | string \| null | 领域或站点 |
| `action` | ActionId | 产生该条目的动作 |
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

三个目标可以同时启用；JSONL 始终启用。所有目标只接收已确认的条目。

JSONL 每行是一条完整的 `GlossaryEntry` 快照。同一 `id` 后写覆盖先写；合并时追加新快照，不修改旧行。读取时按文件行序取每个 `id` 的最后一版，SQLite 与 Obsidian 物化该最新版。

#### 6.7.4 写入流程

```
审核卡确认
  → 归一化 term 与 domain
  → 查找同词同域条目
  → 按用户选择合并或新建
  → 生成合并后的完整 GlossaryEntry 快照
  → 追加 JSONL 快照
  → 渲染 Obsidian 托管块
  → 更新 SQLite 索引
  → 返回每个目标的状态
```

**归一化规则**

- 去除首尾空白，合并连续空白。
- 拉丁字母转小写；中文保持原样。
- 去除首尾标点；全角标点转半角。
- `domain` 去除首尾空白并把空字符串按 `null` 处理。
- 归一化后的 `term` 为空时拒绝写入，返回审核卡字段错误。
- `normalizedTerm + "::" + (domain ?? "general")` 作为去重键。

**合并规则**

- 同词同域再次出现时，向 `occurrences` 追加当前证据，主结果沿用已有值；顶层来源字段更新为最新一次 occurrence，`updatedAt` 更新。
- 用户在审核卡中改写主结果或要点时新增 `revision`，旧值保留在 `previousCoreMeaning` 与 `previousKeyPoints`。
- 词相同、领域不同时创建独立条目。
- 新建独立条目必须产生新的去重键；同词同域下不允许存在两个活跃条目。

**重试**

- 单个目标写入失败时，其他目标继续。
- 失败操作写入 `sink-retry.json`，下次启动时重试。
- 结果面板显示“已写入 2/3，Obsidian 待重试”。
- 重试只处理已确认的条目；草稿状态在重试前后保持不变。
- 写入中断时，JSONL 作为首个写入目标保留已确认内容；启动后按 `sink-retry.json` 补齐其余目标。

#### 6.7.5 术语回灌

- 解释动作开始前，先按 `normalizedTerm` 查询本地索引。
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
- 同词同域合并时沿用已有文件；同词不同域发生文件名冲突时，先追加 ` (领域)`，仍冲突时追加 `-2`、`-3` 等序号。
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

## 出现记录

- 2026-11-29 · linux.do · 「最近在用 muse 写代码……」
- 2026-11-30 · linux.do · 「muse 的上下文窗口够用」

<!-- glossae:end -->
```

- Frontmatter 字段固定，由应用生成；用户可以在托管块之外补充自己的笔记。
- `created` 取条目的 `createdAt`，`updated` 取条目的 `updatedAt`。
- “出现记录”按 `occurrences` 的顺序生成；合并时追加新记录并重写托管块。
- 文件名使用归一化术语，过滤 `/ \ : * ? " < > |` 等字符。
- 只修改 `glossae:begin` 与 `glossae:end` 之间的内容。
- 写入采用临时文件加原子替换，写入前保留一份 `.bak`。
- 写入前检查文件是否仍包含托管块标记；标记缺失时停止写入并在审核卡中提示。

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
- 应用启动时检查索引版本；版本落后时后台重建。

### 6.8 设置

| 分组 | 设置项 |
|---|---|
| 通用 | 界面语言、主题、翻译目标语言、开机自启、单实例状态（只读，始终开启）、排除应用列表 |
| 模型 | 档案列表、协议、地址、密钥、模型名、上下文窗口、输出上限、视觉能力、JSON 模式、测试连接 |
| 语境 | L1/L2/L3/L4 开关、token 预算、OCR 语言 |
| 搜索 | 引擎列表、启用状态、排序、默认引擎、自定义模板、测试打开、搜索数据清除 |
| 知识库 | JSONL 状态与路径、Obsidian vault 路径、子目录、文件名模板、SQLite 索引状态、重建索引、草稿保留天数 |
| 快捷键 | 截图快捷键、面板关闭键 |
| 关于 | 版本、许可证、数据目录、日志目录 |

首次启动时 `onboardingCompleted = false`，显示权限授权与模型配置引导；用户可以跳过，跳过后仍可在设置页继续配置。

**密钥存储**

- 使用 Electron `safeStorage` 加密后写入设置文件。
- 设置文件保存 `apiKeyRef` 与按引用索引的密文映射；不保存明文密钥。
- 设置页回显密钥时只显示末四位。
- 导出设置时默认剔除密钥密文。

**草稿**

- 每个模型动作完成后生成草稿，不写入术语库。
- 草稿保留天数默认 7 天，过期后自动清理并在术语库窗口提示。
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
  → FollowUp / Saved / Dismissed
  → Idle
```

失败分支：

```
ContextBuilding → ContextDegraded（跳过失败层，继续）
Requesting → ProviderError（显示错误与重试）
Streaming → Cancelled（保留已生成内容）
ResultReady → SchemaInvalid（重试一次，仍失败则展示原始文本）
ToolbarVisible → SearchWindow（点击搜索，跳过模型请求）
SearchWindow → SearchLoading → SearchReady / SearchFailed
SearchWindow → ResultPanel（点击解释当前页面或页面选区，使用当前标题、URL 与关键词）
```

### 7.2 时间目标

| 事件 | 目标 |
|---|---|
| 冷启动到托盘可用 | ≤ 3s |
| 选区事件到工具栏可见 | ≤ 150ms |
| 点击动作到结果面板出现 | ≤ 300ms |
| 点击搜索到搜索窗口出现 | ≤ 300ms |
| 搜索窗口首次渲染搜索结果 | ≤ 2.5s，受网络状况影响 |
| 典型请求首 token | ≤ 3s |
| 空闲内存占用 | ≤ 250MB |

### 7.3 键盘

| 按键 | 行为 |
|---|---|
| `Esc` | 关闭工具栏、截图覆盖层、结果面板或搜索窗口 |
| `Enter` | 确认截图选区 |
| `CommandOrControl+Enter` | 发送追问 |
| `Tab` | 在工具栏与面板控件之间移动焦点 |
| `CommandOrControl+L` | 搜索窗口聚焦关键词输入框 |
| `CommandOrControl+R` | 搜索窗口刷新当前页面 |
| `CommandOrControl+Shift+O` | 在系统浏览器打开当前页面 |

### 7.4 多显示器与缩放

- 工具栏与结果面板按选区或鼠标所在显示器的工作区定位，结果面板贴近选区。搜索窗口在结果面板已打开时放在其外侧；只有搜索动作时，搜索窗口贴近选区或鼠标。
- 两者同时显示时，先保证搜索窗口完整可见，再把结果面板放在选区与搜索窗口之间；空间不足时翻转搜索窗口或结果面板。
- 使用显示器缩放比例换算截图坐标。
- 截图覆盖层覆盖所有显示器；跨屏框选按各显示器物理坐标合并为一张图。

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
│   │   ├── actions/          # 动作注册表
│   │   ├── routing/          # 文本与图片分流
│   │   ├── answer/           # 输出 schema、证据校验
│   │   ├── glossary/         # 归一化、去重、合并
│   │   ├── review/           # 草稿状态、审核字段、批量确认
│   │   ├── search/           # 引擎模板校验与搜索 URL 生成
│   │   └── ports/            # 端口接口：Selection、Window、Ocr、Provider、Sink
│   ├── contracts/
│   │   ├── ipc.ts            # 通道名与 Zod schema
│   │   ├── settings.ts       # 设置 schema
│   │   ├── errors.ts         # 错误码
│   │   └── types.ts          # 共享类型
│   ├── main/
│   │   ├── index.ts          # 生命周期、单实例、托盘
│   │   ├── windows/          # 工具栏、结果面板、搜索窗口、设置、术语库、截图覆盖层
│   │   ├── ipc/              # 通道处理器
│   │   ├── services/         # 请求管线、语境、知识库、设置
│   │   ├── platform/         # selection-hook、active-win、截图、剪贴板、快捷键
│   │   ├── providers/        # openai-compatible、anthropic
│   │   └── sinks/            # jsonl、obsidian、sqlite
│   ├── preload/
│   │   └── index.ts          # 暴露 window.glossae
│   └── renderer/
│       ├── app/
│       ├── surfaces/         # toolbar、result、search、settings、knowledge、capture
│       ├── components/
│       ├── stores/
│       ├── i18n/
│       └── styles/
├── tests/
│   ├── unit/
│   ├── contract/
│   ├── e2e/
│   └── fixtures/
└── docs/
```

### 8.3 依赖方向

```
renderer → contracts
preload  → contracts
main     → core, contracts, Electron, Node
core     → 无 Electron、无 Node 内置模块、无网络
```

- `core` 只包含纯函数与接口，测试时不启动 Electron。
- `main` 通过 `core/ports` 注入平台实现。
- `renderer` 通过 `window.glossae` 调用主进程，不直接访问 Node。
- `main/services/review` 负责草稿状态迁移与审核字段校验，写入目标只接收 `approved` 条目。
- ESLint 使用 `no-restricted-imports` 阻止 `core` 引入 Electron 与 Node 内置模块。

### 8.4 进程模型

| 进程 | 职责 |
|---|---|
| main | 取词、窗口、搜索页容器、截图、OCR、模型请求、知识库写入、设置 |
| preload | 暴露窄接口，校验参数 |
| renderer | 工具栏、结果面板、搜索窗口外壳、设置页、术语库窗口、截图覆盖层的界面 |

渲染进程启用 `contextIsolation`、关闭 `nodeIntegration`、启用 `sandbox`。

### 8.5 IPC 契约

| 通道 | 方向 | 载荷 |
|---|---|---|
| `selection:changed` | main → toolbar | `SelectionSnapshot` |
| `context:build` | toolbar → main | `{ selectionId }` |
| `context:update` | toolbar → main | `{ selectionId, layer, enabled?, text? }` |
| `context:changed` | main → toolbar | `ContextSnapshot` |
| `toolbar:run` | toolbar → main | `{ actionId, selectionId }` |
| `toolbar:dismiss` | toolbar → main | `{ selectionId }` |
| `capture:start` | main → capture | `{ displayId }` |
| `capture:complete` | capture → main | `{ pngDataUrl, rect }` |
| `search:open` | renderer → main | `{ query, engineId? }` |
| `search:update` | renderer → main | `{ query?, engineId? }` |
| `search:navigate` | renderer → main | `{ action: 'back' \| 'forward' \| 'reload' \| 'stop' }` |
| `search:openExternal` | renderer → main | 无 |
| `search:state` | main → renderer | `{ url, title, canGoBack, canGoForward, loading, failed }` |
| `search:close` | renderer → main | 无 |
| `ai:start` | renderer → main | `ActionRequest` |
| `ai:delta` | main → renderer | `{ requestId, type, text }` |
| `ai:cancel` | renderer → main | `{ requestId }` |
| `ai:done` | main → renderer | `{ requestId, answer }` |
| `ai:error` | main → renderer | `{ requestId, error }` |
| `settings:get` | renderer → main | 无 |
| `settings:update` | renderer → main | `SettingsPatch` |
| `model:test` | renderer → main | `{ profileId }` |
| `model:list` | renderer → main | `{ profileId }` |
| `draft:create` | main → renderer | `{ draftId, draft }` |
| `draft:list` | renderer → main | `{ status?: DraftStatus }` |
| `draft:update` | renderer → main | `{ draftId, patch }` |
| `draft:reject` | renderer → main | `{ draftId }` |
| `knowledge:approve` | renderer → main | `{ draftIds }` |
| `knowledge:search` | renderer → main | `{ query, domain? }` |
| `knowledge:list` | renderer → main | `{ query?, domain?, limit, offset }` |
| `knowledge:rebuild` | renderer → main | 无 |
| `knowledge:status` | main → renderer | `SinkReport` |
| `search:clearData` | renderer → main | 无 |
| `permission:status` | renderer → main | 无 |
| `permission:request` | renderer → main | `{ kind: 'accessibility' \| 'screen' }` |
| `system:openPath` | renderer → main | `{ kind: 'userData' \| 'logs' \| 'glossary' }` |
| `shell:openExternal` | renderer → main | `{ url }` |

**规则**

- 每个通道在 `contracts/ipc.ts` 中有一份 Zod schema。
- 主进程在处理器入口校验载荷；校验失败返回 `E_CONTRACT_INVALID`。
- 处理器按 `event.sender.id` 校验调用方窗口。
- preload 只暴露方法，不暴露 `ipcRenderer`。

### 8.6 核心模块

| 模块 | 职责 |
|---|---|
| `core/context` | 语境分层、预算裁剪、token 估算 |
| `core/actions` | 动作注册表、标签、提示词模板 |
| `core/search` | 引擎校验、模板展开、URL 编码、引擎选择规则 |
| `core/routing` | 文本体积分档、图片能力分流 |
| `core/answer` | 输出 schema、增量 JSON 字段解析、证据校验 |
| `core/glossary` | 归一化、去重键、合并策略 |
| `core/review` | 草稿状态迁移、审核字段校验、批量确认规则 |
| `core/ports` | 取词、窗口、OCR、模型、写入目标的接口 |

### 8.7 平台适配

| 端口 | macOS 实现 | Windows 实现 |
|---|---|---|
| `SelectionPort` | selection-hook | selection-hook |
| `WindowPort` | active-win | active-win |
| `CapturePort` | desktopCapturer | desktopCapturer |
| `OcrPort` | Guten OCR | Guten OCR |
| `HotkeyPort` | globalShortcut | globalShortcut |
| `PanelPort` | BrowserWindow（panel 类型） | BrowserWindow（无激活样式） |
| `SearchPort` | BrowserWindow + WebContentsView | BrowserWindow + WebContentsView |
| `SecretPort` | safeStorage（Keychain） | safeStorage（DPAPI） |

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

**流式解析**

- 按 SSE 行解析，忽略注释行。
- 维护半行缓冲，避免跨 chunk 截断。
- 统一输出 `{ type: "text" | "reasoning" | "done" }`。

### 8.9 配置

- 设置文件：`{userData}/settings.json`。
- 版本字段：`configVersion`。
- 启动时用 Zod 校验；失败时备份原文件并加载默认值。
- 迁移函数按版本号顺序执行，每一步幂等。
- 设置更新通过 `settings:update` 局部合并，不整文件覆盖。
- `settings.json` 中的 `secrets` 以 `apiKeyRef` 为键保存加密后的密文和末四位；密钥明文只在主进程内存中短暂存在，不进入 renderer 状态。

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

### 8.11 日志

- 使用结构化 JSON 行日志，写入 `{userData}/logs/`。
- 单文件上限 5MB，保留 5 个文件。
- 字段：`ts`、`level`、`requestId`、`scope`、`code`、`durationMs`、`appVersion`。
- 用户可以在设置页打开日志目录。

### 8.12 打包

- `electron-builder` 输出 macOS `dmg` + `zip`（arm64），Windows `nsis` + `portable`（x64）。
- `asarUnpack` 包含 `selection-hook`、`onnxruntime-node`、`better-sqlite3` 的原生产物。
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
- URL 抓取上限 5MB、超时 15s、最多 3 次重定向。
- URL 抓取不携带 Cookie、Authorization 或浏览器会话。
- 搜索视图与模型请求、术语库、剪贴板之间没有直接通道；页面脚本无法调用 `window.glossae`。

### 8.14 测试

| 层 | 范围 |
|---|---|
| 单元 | 语境裁剪、token 估算、分档、证据校验、归一化、去重、文件名过滤、搜索模板校验 |
| 契约 | OpenAI 与 Anthropic 的 SSE 固定样本；写入目标的金样本 |
| 集成 | 请求管线 + 假模型 + 临时目录；JSONL → SQLite → Obsidian 往返 |
| 端到端 | 启动、设置、模拟选区事件、结果面板、搜索窗口、保存流程 |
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
| unit | Ubuntu | Vitest |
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
- M1-W 在 M1 后启动，与 M2–M4 并行；M5 发布前完成。GitHub-hosted runner 作为基线，self-hosted Windows runner 作为可选加速。

---

## 9. 数据模型

### 9.1 选区与语境

```ts
export interface SelectionSnapshot {
  id: string
  text: string
  appName: string
  windowTitle?: string
  surface: 'external' | 'search'
  bounds?: { x: number; y: number; width: number; height: number }
  capturedAt: string
}

export interface ContextSnapshot {
  id: string
  selection: string
  sourceApp?: string
  windowTitle?: string
  surrounding?: string
  pageUrl?: string
  documentText?: string
  imageRef?: string
  budgetTokens: number
  layers: {
    l1: boolean
    l2: boolean
    l3: boolean
    l4: boolean
  }
  capturedAt: string
}
```

### 9.2 请求与回答

```ts
export type ActionId =
  | 'explain'
  | 'translate'
  | 'summarize'
  | 'polish'
  | 'search'
  | 'copy'

export interface ConversationTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface ActionRequest {
  requestId: string
  actionId: ActionId
  selectionId: string | null
  context: ContextSnapshot
  instruction?: string
  history?: ConversationTurn[]
  includeDocumentText?: boolean
}

export interface AnswerPayload {
  title: string
  kind: 'term' | 'phrase' | 'sentence' | 'passage' | 'document'
  coreMeaning: string
  keyPoints: string[]
  evidenceSpan: string
  confidence: 'high' | 'medium' | 'low'
  alternatives: string[]
  domain: string | null
  degraded?: boolean
}
```

**JSON 输出契约**

模型必须返回单个 JSON 对象，字段与 `AnswerPayload` 一致；`degraded` 由应用在 OCR 降级时写入，不属于模型输出字段。解析失败时执行一次修复：去掉 Markdown 围栏与首尾说明，再解析；再次失败时把原始文本放入 `coreMeaning`，置信度设为 `low`。

流式阶段允许只解析出部分 `coreMeaning` 并增量渲染；完整 JSON 到达后再校验全部字段。`selectionId` 仅在“解释当前页面”等没有真实选区的入口允许为 `null`，此时必须提供页面标题与 URL。

### 9.3 草稿与审核

```ts
export type DraftStatus =
  | 'draft'
  | 'approved'
  | 'written'
  | 'partial'
  | 'failed'
  | 'rejected'

export interface DraftEntry {
  id: string
  status: DraftStatus
  action: ActionId
  answer: AnswerPayload
  sourceApp: string | null
  sourceTitle: string | null
  sourceUrl: string | null
  capturedAt: string
  model: string
  duplicateOf: string | null
  mergeMode: 'merge' | 'create'
  reviewedAt: string | null
}
```

### 9.4 设置

```ts
export interface ModelProfile {
  id: string
  name: string
  protocol: 'openai' | 'anthropic'
  baseUrl: string
  model: string
  apiKeyRef: string
  contextWindow: number
  maxOutputTokens: number
  vision: boolean
  temperature: number
  jsonMode: boolean
}

export interface SecretRecord {
  ciphertext: string
  lastFour: string
}

export interface AppSettings {
  configVersion: number
  language: 'zh-CN' | 'en-US'
  translationTargetLanguage: string
  theme: 'light' | 'dark' | 'system'
  launchAtLogin: boolean
  onboardingCompleted: boolean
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
    capture: string
    closePanel: string
  }
  search: {
    engines: SearchEngine[]
    activeEngineId: string | null
  }
  excludedApps: string[]
}

export interface PersistedSettings extends AppSettings {
  secrets: Record<string, SecretRecord>
}

export type SettingsPatch = Partial<AppSettings> & {
  apiKeyWrites?: Array<{ profileId: string; apiKey: string }>
}
```

`PersistedSettings` 只存在于主进程；`settings:get` 返回 `AppSettings`，不返回 `secrets`。
`settings:update` 收到 `apiKeyWrites` 后在主进程内加密写入 `secrets`，随后丢弃明文，不在返回值或日志中回显。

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
  results: Array<{
    sink: 'jsonl' | 'obsidian' | 'sqlite'
    ok: boolean
    code?: ErrorCode
    retryQueued: boolean
  }>
}
```

---

## 10. 平台能力矩阵

| 能力 | macOS 14+ arm64 | Windows 10 22H2+ / 11 x64 |
|---|---|---|
| 取词 | Accessibility API（selection-hook） | UI Automation（selection-hook） |
| 窗口标题 | active-win | active-win |
| 区域截图 | desktopCapturer + getUserMedia | desktopCapturer + getUserMedia |
| OCR | Guten OCR | Guten OCR |
| 全局快捷键 | globalShortcut | globalShortcut |
| 非激活面板 | BrowserWindow `type: panel` + showInactive | BrowserWindow + showInactive |
| 内嵌网页 | WebContentsView + persist:search | WebContentsView + persist:search |
| 密钥加密 | safeStorage（Keychain） | safeStorage（DPAPI） |
| 剪贴板读写 | Electron clipboard | Electron clipboard |
| 系统权限 | 辅助功能、屏幕录制 | 无额外授权 |

**已知约束**

- macOS 的辅助功能与屏幕录制授权需要用户在系统设置中手动开启；应用提供引导按钮与状态检测。
- macOS 的安全输入框会阻断取词；此时工具栏不出现。
- Windows 上，权限更高的窗口可能阻断 UI Automation；剪贴板兜底仍然可用。
- Windows 的缩放比例与多显示器坐标需要单独换算，截图坐标以物理像素为准。
- 部分应用自绘文本区域（游戏、Canvas 阅读器）无法取词，用户可以使用截图通道。
- 搜索引擎可能根据区域、登录态或验证码返回不同页面；搜索窗口显示站点返回的真实页面，并提供“在浏览器中打开”。

---

## 11. 隐私与安全

### 11.1 数据流

| 数据 | 去向 | 说明 |
|---|---|---|
| 选区文字 | 用户配置的模型服务 | 仅在用户点击动作后发送 |
| 语境快照 | 用户配置的模型服务 | 点击动作前在工具栏卡片中展示，可逐层关闭或编辑；点击动作即发送 |
| 截图区域 | 用户配置的模型服务 | 仅发送框选区域（可跨屏合并），默认不落盘 |
| 搜索关键词与结果页 | 用户选择的搜索引擎 | 在独立会话分区内加载，不发送给模型 |
| 术语条目 | 本地 JSONL、Obsidian、SQLite | JSONL 与 SQLite 固定位于应用数据目录；Obsidian 路径由用户选择 |
| 草稿 | 本地草稿队列 | 按保留天数清理，不进入导出文件 |
| 日志 | 本地 | 不含选区原文、模型输出与窗口标题 |

### 11.2 密钥

- 密钥使用 `safeStorage` 加密后保存在设置文件。
- 密钥相关字段只保存 `apiKeyRef`、密文和末四位；明文密钥不写入磁盘。
- 密钥不进入日志、导出文件、崩溃报告与仓库。
- 设置页只显示末四位。

### 11.3 截图

- 默认只截取用户框选区域。
- 截图在内存中保存，请求完成或面板关闭后释放。
- 应用数据目录不保留截图缓存。

### 11.4 剪贴板

- 剪贴板兜底读取后立即恢复原内容。
- 恢复失败时在日志记录错误码，不记录内容。

### 11.5 网络

- 应用访问用户配置的模型服务、用户主动提交的链接、当前搜索引擎与搜索结果页中的站点。
- 不内置遥测、崩溃上报与使用统计。
- URL 抓取使用独立请求，不携带浏览器 Cookie 或登录态。
- 搜索视图使用 `persist:search` 会话分区，Cookie 与站点设置仅保存在该分区内。
- 搜索窗口关闭后，会话分区保留 Cookie；用户可以在设置页清除搜索数据。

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
| `README.md` | 中文说明、截图、安装、快速开始 |
| `README.en.md` | 英文说明 |
| `CONTRIBUTING.md` | 开发环境、命令、提交规范、评审要求 |
| `SECURITY.md` | 漏洞报告渠道与处理流程 |
| `CHANGELOG.md` | 版本变更 |
| `LICENSE` | MIT 全文 |
| `.github/ISSUE_TEMPLATE/` | Bug 与功能请求模板 |

### 12.3 提交与版本

- 提交信息使用 Conventional Commits。
- 版本号遵循 SemVer。
- 分支采用主干开发，功能分支短周期合并。
- 每个 PR 附带变更说明、测试命令与结果。
- 私有阶段保留完整开发历史，提交信息按 Conventional Commits 编写。
- 首次公开时新建公开仓库，以发布快照创建一条根提交，例如 `chore: initial public release`；公开仓库历史从该提交开始。
- 首次公开后保持公开历史可追溯；安全事件需要重写时，记录原因、影响范围、替换 SHA 与通知方式。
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
| M0 骨架 | 工程结构、IPC 契约、设置 schema、窗口骨架 | 应用可启动，设置可读写，类型检查与单元测试通过 |
| M1 划词主链路 | selection-hook、工具栏、结果面板、搜索窗口、解释动作、OpenAI 兼容协议、Windows 基础 artifact | macOS 任意应用中划词可得到回答，搜索窗口不打断阅读，证据校验生效；`build-win` 生成可下载 artifact |
| M1-W Windows 基础验证 | 下载 `build-win` artifact，在 Windows 真机按 `windows-smoke.md` 执行基础冒烟 | 安装包与便携版启动、单实例、托盘、Notepad/Edge/VS Code 划词、工具栏、结果面板、搜索窗口、设置持久化通过，并记录版本与 Git SHA |
| M2 截图与 OCR | 截图覆盖层、Guten OCR、图片通道、视觉降级 | 截图可解释与提取文字，非视觉模型可降级 |
| M3 语境与长文 | L0–L4、预算裁剪、链接抓取、分段总结 | 长文可分段总结，进度与取消可用 |
| M4 知识库 | 草稿队列、审核卡、批量确认、JSONL、Obsidian、SQLite、去重、回灌 | 未经确认不落库，同词合并，回灌生效，写入失败可重试 |
| M5 双端与发布 | Windows 适配、打包、完整冒烟、文档 | macOS 冒烟通过；Windows M1-W 与完整冒烟逐项签字。未通过前 M5 保持“待验证”，双端完成状态保持未决 |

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
| AC-03 | 未配置模型 | 搜索与复制可用，其余动作显示配置引导 |
| AC-04 | 模型未声明视觉 | 截图先 OCR，文字可编辑后进入解释 |
| AC-05 | 视觉请求返回 415 | 自动降级为 OCR 文本重试，结果标记“已降级” |
| AC-06 | 3 万字文章通过链接总结 | 显示预估，使用分段，先出整体结论，再出分节 |
| AC-07 | 链接抓取遇到登录页 | 提示改用全选复制；全选选区或剪贴板兜底路径可用 |
| AC-08 | 审核后保存到 Obsidian | 确认前不生成文件；确认后按模板生成笔记，重复保存只追加证据 |
| AC-09 | 用户修订术语 | 审核卡中修改核心含义后写入，旧值进入修订历史 |
| AC-10 | 取词权限未授予 | 显示授权引导，剪贴板兜底可用 |
| AC-11 | 结果面板打开 | 首次出现不抢焦点，点击追问后才获取焦点 |
| AC-12 | 生成过程中取消 | 保留已生成内容，标记“已中断” |
| AC-13 | 结果生成后未审核 | JSONL、Obsidian、SQLite 均无新增记录，草稿队列可见 |
| AC-14 | 审核卡命中同词同域条目 | 默认合并证据；改为新建时要求填写不同领域并产生新去重键 |
| AC-15 | 工具栏点击搜索 | 悬浮窗口打开当前引擎结果页，当前应用焦点与浏览器标签保持不变 |
| AC-16 | 术语库窗口检索 | 返回本地条目，按词与领域过滤 |
| AC-17 | 批量审核 10 条 | 逐条写入并显示成功与失败数量 |
| AC-18 | 首次点击搜索 | 打开引擎选择面板，选择后在悬浮窗口打开该引擎结果页 |
| AC-19 | 搜索按钮临时切换引擎 | 本次使用所选引擎，默认引擎保持不变 |
| AC-20 | 全部引擎停用 | 搜索动作打开设置页并提示启用引擎 |
| AC-21 | 搜索窗口内点击结果链接 | 页面在窗口内跳转，浏览器标签不变 |
| AC-22 | 搜索窗口点击“在浏览器中打开” | 系统默认浏览器打开当前 URL，搜索窗口保留 |
| AC-23 | 搜索窗口加载失败 | 显示错误页，提供重试与在浏览器中打开 |
| AC-24 | 动作点击前的语境卡片 | 卡片展示 L0–L4 摘要，可逐层关闭或编辑；点击动作直接按当前状态发送，不出现额外确认页 |
| AC-25 | 2,000 字符长选区与短选区 | 长选区显示“总结全文”并进入文档模式；短选区总结不会自动替换成剪贴板长文 |
| AC-26 | 搜索页内选中文字 | 搜索页 `WebContentsView` 出现工具栏；工具栏、结果面板、设置页等外壳窗口不触发工具栏 |
| AC-27 | 同词同域重复保存 | JSONL 追加新快照；`occurrences` 增加一条，主结果不变，`updatedAt` 更新；SQLite 与 Obsidian 物化最新版 |
| AC-28 | 搜索窗口与结果面板同时打开 | 结果面板贴近选区并置顶，搜索窗口位于面板外侧；空间不足时自动翻转，二者不重叠 |
| AC-29 | 流式 JSON 回答 | 生成中只展示增量 `coreMeaning`；完整 JSON 到达后补齐要点、证据与置信度 |
| AC-30 | Windows 构建产物 | Actions artifact 包含安装包、便携版、`SHA256SUMS.txt`、`build-metadata.json`、`windows-smoke.md`；`gitSha` 与构建提交一致，校验和通过 |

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

---

## 14. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| selection-hook 在少数应用中取词失败 | 核心入口不可用 | 剪贴板兜底、应用排除列表、平台冒烟清单 |
| Electron 原生模块 ABI 不匹配 | 打包后无法启动 | 锁定 Electron 主版本、原生模块放入 `asarUnpack`、打包后真机冒烟 |
| selection-hook 在新系统版本上取词异常 | 核心入口失效 | 固定依赖版本、双平台冒烟清单、剪贴板兜底、截图通道 |
| OCR 对低分辨率图片识别率低 | 图片通道结果偏差 | 只截取框选区域、展示可编辑文本、保留原图重试 |
| 长文 token 估算偏差 | 超限或成本偏高 | 保守估算、预留输出 token、分段与取消 |
| 模型输出偏离 JSON schema | 结果无法结构化 | 解析修复、重试一次、降级为原始文本 |
| Obsidian 用户手动编辑 | 写入冲突 | 托管块标记、原子替换、写入前备份 |
| Windows 权限更高窗口阻断取词 | 局部场景失败 | 明确提示、剪贴板兜底、截图通道 |
| Windows 真机环境尚未提供 | 双端验收保持待验证 | 先完成跨平台代码、契约测试与 CI；M1-W 使用 artifact 验收，环境到位后完成 M5 完整冒烟 |
| Windows 代码签名证书尚未配置 | 安装与首次运行出现 SmartScreen 提示 | 在发布说明中列为已知约束；公开正式版前确认签名证书与签名流程 |
| 多显示器与缩放坐标错误 | 截图偏移 | 以物理像素换算、覆盖层按显示器定位、真机清单 |
| JSONL 追加完整快照导致文件增长 | 读取与重建变慢 | 后续版本增加安全压缩；压缩前保留最新快照和修订链 |

---

## 15. 附录

### 15.1 错误码

| 错误码 | 含义 | 可重试 |
|---|---|---|
| `E_PERMISSION_ACCESSIBILITY` | 辅助功能授权缺失 | 否 |
| `E_PERMISSION_SCREEN` | 屏幕录制授权缺失 | 否 |
| `E_SELECTION_EMPTY` | 选区为空 | 否 |
| `E_SELECTION_UNAVAILABLE` | 取词失败且剪贴板兜底失败 | 是 |
| `E_PROVIDER_AUTH` | 密钥无效或权限不足 | 否 |
| `E_PROVIDER_RATE_LIMIT` | 触发限流 | 是 |
| `E_PROVIDER_TIMEOUT` | 请求超时 | 是 |
| `E_PROVIDER_BAD_REQUEST` | 请求格式或模型能力不匹配 | 否 |
| `E_MODEL_PROFILE_INVALID` | 模型档案参数不合法，例如上下文窗口不大于输出上限 | 否 |
| `E_VISION_UNSUPPORTED` | 模型未声明视觉能力 | 否 |
| `E_OCR_FAILED` | OCR 失败或结果为空 | 是 |
| `E_FETCH_BLOCKED` | 链接被安全策略拒绝 | 否 |
| `E_FETCH_FAILED` | 链接抓取失败 | 是 |
| `E_CONTEXT_TOO_LARGE` | 语境超出模型上限 | 否 |
| `E_SCHEMA_INVALID` | 模型输出不符合 schema | 是 |
| `E_EVIDENCE_MISMATCH` | 证据片段未匹配语境 | 是 |
| `E_SINK_WRITE_FAILED` | 知识库写入失败 | 是 |
| `E_SEARCH_ENGINE_NONE` | 没有启用的搜索引擎 | 否 |
| `E_SEARCH_TEMPLATE_INVALID` | 搜索模板缺少 `{query}` 或协议不受支持 | 否 |
| `E_CONTRACT_INVALID` | IPC 载荷校验失败 | 否 |
| `E_CONFIG_INVALID` | 设置文件校验失败 | 否 |

### 15.2 默认配置

| 项 | 默认值 |
|---|---|
| 截图快捷键 | `CommandOrControl+Shift+G` |
| 面板关闭键 | `Esc` |
| 语境预算 | 1,200 token |
| 草稿保留天数 | 7 |
| 开机自启 | 关闭 |
| 模型 JSON 模式 | 关闭 |
| JSONL 路径 | `{userData}/glossary.jsonl` |
| SQLite 路径 | `{userData}/glossary.db` |
| SQLite 索引 | 启用 |
| Obsidian 写入 | 关闭 |
| Obsidian 子目录 | `Glossae` |
| Obsidian 文件名模板 | `{{term}}.md` |
| 主题 | `system` |
| 界面语言 | 跟随系统，回退 `zh-CN` |
| 翻译目标语言 | `zh-CN` |
| OCR 语言 | `chi_sim`、`eng` |
| 文本分档阈值 | 8,000 token；上下文 40% |
| 默认搜索引擎 | 首次使用搜索时选择，未选择前为空 |
| 内置搜索引擎 | Google、Bing、DuckDuckGo、百度、搜狗，全部启用 |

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
| 审核卡 | 用户确认术语字段与写入目标的界面 |
