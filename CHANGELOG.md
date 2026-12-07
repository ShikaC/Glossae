# Changelog

本项目版本号遵循 [SemVer](https://semver.org/)。

## [Unreleased]

### Added

- **全系统划词与语境管线（L0–L4）**：支持在任意应用划词或通过快捷键唤起悬浮工具栏，发起解释、翻译、总结、总结全文与总结链接；主进程统一管理语境冻结、预算分配、流式输出、多轮追问与一键定位原文。
- **多屏截图与离线 OCR**：支持跨显示器框选截图、`@gutenye/ocr-node` 纯内存离线识别、视觉直传与可编辑 OCR 文字双通道，以及非视觉模型自动降级。
- **悬浮搜索窗与混合联网查证**：提供独立 `persist:search` 分区的悬浮搜索窗、带 SSRF 防护的 Mozilla Readability 正文抓取与“解释当前页面”；支持 DuckDuckGo、SearXNG、Tavily、Brave 混合联网查证与官网简介附抓。
- **BYOK 多模型与用量统计**：支持 OpenAI 兼容与 Anthropic Messages 双协议流式输出、`safeStorage` 密钥加密、故障转移链与本地模型使用量统计。
- **主窗口工作台与本地知识库 / Obsidian 同步**：提供本地会话留档工作台、独立审核窗口、SQLite FTS5 全文检索术语库与 `JSONL → Obsidian → SQLite` 顺序持久化，保留 Obsidian 用户 frontmatter 与托管块外正文，并在后续解释中回灌已收录术语。
- **双端打包与工程门禁**：提供 `electron-builder` macOS arm64 / Windows x64 打包配置、打包产物原生模块与 ONNX OCR 冒烟脚本（`pnpm verify:packaged`）及生产依赖许可证核查脚本（`pnpm check:licenses`）。

### Security

- 强制隔离 `core / contracts / preload / renderer / main` 模块边界与 IPC 窗口发送方白名单，所有渲染窗口启用 `sandbox` 与生产 CSP。
- 对不可信网页抓取与搜索视图实施私有/回环/云元数据 IPv4+IPv6 拦截、DNS 钉扎与双栈 fail-closed 守卫。
- 默认纯文本留档（`saveCaptureImages: false`）、剔除草稿中的 `ocrText`、以 `0o600` 权限落盘本地数据并对日志执行凭据脱敏。
