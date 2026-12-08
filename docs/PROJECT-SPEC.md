# Glossae 产品与架构基线说明书

- 文档版本：2.0（精简基线）
- 适用平台：macOS 14+（Apple Silicon）与 Windows 10 22H2+ / Windows 11（x64）
- 许可证：[MIT](LICENSE)

---

## 1. 产品定位与核心原则

Glossae 是面向 macOS 与 Windows 的本地优先桌面阅读助手，聚焦阅读过程中的即时释义、跨屏截图离线 OCR、隔离搜索与个人术语沉淀。

- **本地优先与隐私默认**：密钥经系统 `safeStorage` 加密存储；截图与 OCR 全文默认仅在内存中处理，关闭会话即释放；会话留档默认仅保存纯文本（`saveCaptureImages: false`），文件权限为 `0o600`。
- **语境绑定与证据可追溯**：按 L0（选区）→ L1（窗口标题/来源应用）→ L3（页面链接）→ L2（选区周围局部 OCR，超时 1.5s 自动降级）→ L4（页面正文/长文档分片）贪心分配预算；回答附带 `evidenceSpan` 支持一键定位原文。
- **主进程单一权威**：选区快照、请求生命周期、截图会话、模型流、草稿状态、设置与写入重试均由主进程维护，渲染进程仅持有展示态与用户表单草稿。
- **人工审核入库**：所有术语须经审核窗口或显式确认后，严格按 `JSONL → Obsidian → SQLite FTS5` 顺序持久化，保护用户既有 Obsidian frontmatter 与托管块外正文。

---

## 2. 核心功能与交互边界

### 2.1 动作与请求管线

- **系统划词与快捷键呼出**：支持自动划词与快捷键（默认 `CommandOrControl+Shift+E`）双模式唤起悬浮工具栏，提供**解释、翻译、总结、总结全文、总结链接、搜索**动作。
- **流式结构化输出与多轮追问**：支持 OpenAI 兼容与 Anthropic Messages 双协议流式输出，支持配置故障转移链与本地模型使用量统计；结果面板默认普通窗口层级并提供置顶切换，底部常驻追问输入框，支持取消中断（`interrupted: true`）与重试。
- **长文档分片与混合联网查证**：超预算文本按标题/段落/10% 重叠进行 3 路并发 map-reduce 分段总结；联网查证支持模型原生搜索与内置检索（DuckDuckGo、SearXNG、Tavily、Brave），原生联网返回 400/404/422 时按设置自动回退内置检索。

### 2.2 多屏截图与离线 OCR

- 全局快捷键（默认 `CommandOrControl+Shift+G`）启动多显示器覆盖层框选，主进程负责跨屏物理像素裁剪与纯内存 PNG 合成。
- 使用 `@gutenye/ocr-node`（PaddleOCR + ONNX Runtime）纯内存离线识别；支持视觉模型直传与可编辑 OCR 文字双通道，非视觉模型或视觉接口返回 400/415 时自动降级至 OCR 文字通道。

### 2.3 悬浮搜索窗

- 运行在独立 `persist:search` 分区，支持多搜索引擎切换、同窗口打开新页、基于 Mozilla Readability 的安全正文抓取与一键“解释当前页面”。

### 2.4 主工作台与本地知识库

- **主窗口工作台**：统一承载会话留档、知识库浏览、待审核词条队列与设置页。
- **审核与写入流水线**：草稿与词条以 `drafts.jsonl` / `glossary.jsonl`（append-only latest-wins）为单一真相源，同步写入可选目标 Obsidian Markdown（`<!-- glossae:begin/end -->` 托管块）与 SQLite FTS5 索引，失败目标通过 `sink-retry.json` 恢复重试。
- **术语回灌**：已收录词条在后续划词解释时自动注入 `[用户术语表]` 提示词上下文。

---

## 3. 技术栈与模块化单体架构

- **核心技术栈**：Electron + Vite（`electron-vite`）+ React 19 + TypeScript + Zod + `better-sqlite3`（FTS5）+ `selection-hook` + `active-win` + `@gutenye/ocr-node` + `@mozilla/readability` + `linkedom`。
- **目录职责与静态依赖边界**（由 [eslint.config.mjs](eslint.config.mjs) 强制校验）：

```text
src/
├── core/        纯 TypeScript 领域规则（仅依赖标准 JS，零 Electron/Node/第三方依赖）
│   ├── actions/       动作注册表与提示词构造
│   ├── answer/        流式/非流式解析、本地 JSON 修复与证据核验
│   ├── capture/       多屏截图几何与会话规则
│   ├── context/       语境预算分配与窗口协同定位
│   ├── conversations/ 会话留档纯类型与标题推导
│   ├── glossary/      术语归一化、去重键与 Obsidian 托管块合并
│   ├── ports/         主进程依赖注入端口接口
│   ├── review/        草稿审核校验与状态机迁移
│   ├── routing/       模型档案校验、长文分片与用量聚合
│   ├── search/        内置搜索引擎与模板校验
│   └── settings/      设置默认值、语言解析与模板校验
├── contracts/   跨进程共享类型、错误码、IPC 通道白名单、Zod Schema 与 Facade 导出
├── main/        Electron 主进程入口、IPC 路由、平台适配器、AI Provider、业务服务、存储与窗口管理
├── preload/     sandbox 隔离的最小 contextBridge 预加载桥接
└── renderer/    React 19 多窗口 UI（workspace/settings、toolbar、result、search、capture、knowledge、review）
```

- 依赖方向：`renderer → contracts`、`preload → contracts`、`main → core + contracts + Electron/Node`。

---

## 4. 权威契约与数据模型引用

数据模型、IPC 通道、发送方白名单、错误码与设置 Schema 均以源码为单一权威来源，文档不重复抄写字段表：

- **窗口表面与 IPC 权限白名单**：[src/contracts/channels.ts](src/contracts/channels.ts)
- **IPC 请求/响应/推送 Schema**：[src/contracts/ipc.ts](src/contracts/ipc.ts)
- **设置 Schema 与校验规则**：[src/contracts/settings.ts](src/contracts/settings.ts)
- **全局稳定错误码与可重试映射**：[src/core/errors.ts](src/core/errors.ts)
- **跨进程共享 DTO 出口**：[src/contracts/types.ts](src/contracts/types.ts)
- **核心架构与边界决策**：
  - [ADR 0001：可维护的模块化单体架构](docs/decisions/0001-maintainable-architecture.md)
  - [ADR 0002：核心状态与边界裁决](docs/decisions/0002-specification-resolutions.md)

---

## 5. 安全、隐私与开源合规

- **渲染隔离**：全部窗口启用 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false` 与生产 CSP；`preload` 仅暴露白名单通道。
- **SSRF 与不可信输入**：网页抓取与搜索视图强制拦截私网/回环/链路本地/云元数据 IPv4 与 IPv6 地址，执行手动重定向校验、DNS 钉扎与双栈 fail-closed 守卫，并对不可信 HTML 解析施加复杂度与体积上限。
- **日志脱敏**：结构化日志写入 `{userData}/logs/`（单文件 5MB、最多轮转 5 份），自动遮蔽认证头、API Key、JWT、Base64 图像与 URL 查询参数。
- **许可证门禁**：生产依赖须通过 `pnpm check:licenses`（[scripts/check-licenses.mjs](scripts/check-licenses.mjs)）白名单核查；`@img/sharp-libvips-*` 按 LGPL-3.0 动态链接分发。

---

## 6. 质量与发布门禁

- **自动化验证**：`pnpm lint`、`pnpm format:check`、`pnpm typecheck`、`pnpm test`（单元/契约/集成）、`pnpm build`、`pnpm test:e2e`（Playwright 真实 Electron 端到端测试）。
- **打包冒烟**：`pnpm verify:packaged` 校验打包态原生模块与 ONNX OCR 推理；双端真机冒烟清单见 [docs/verification.md](docs/verification.md)。
