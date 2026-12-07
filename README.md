<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="Glossae Logo" />
</p>

<h1 align="center">Glossae</h1>

<p align="center">
  <strong>面向 macOS 与 Windows 的本地优先桌面阅读助手</strong><br />
  划词或全选即刻发起解释、翻译、总结与润色，内置多屏截图离线 OCR、混合联网查证与多语言回答，并将审核确认的术语沉淀至本地知识库与 Obsidian。
</p>

<p align="center">
  简体中文 | <a href="docs/README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/ShikaC/Glossae/releases/tag/v0.1.0"><img src="https://img.shields.io/badge/Release-v0.1.0--preview-2563eb.svg" alt="Release v0.1.0-preview" /></a>
  <a href="#当前状态"><img src="https://img.shields.io/badge/Status-Early%20Development%20%26%20Testing-f59e0b.svg" alt="Status" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="#当前状态"><img src="https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-informational.svg" alt="Platform" /></a>
  <a href="#架构概览"><img src="https://img.shields.io/badge/Stack-Electron%20%2B%20React%20%2B%20TypeScript-61dafb.svg" alt="Stack" /></a>
</p>

> [!WARNING]
> **早期测试与开发阶段提示**：Glossae 当前（`v0.1.0`）处于活跃的测试与迭代开发阶段，属于早期预览版本。功能交互、界面细节、数据格式与跨平台兼容性均会持续演进；欢迎试用并反馈问题，接入重要 Obsidian 笔记库前请先做好备份。

---

## 核心特性

- **全系统划词、全选触发与多层级语境**：在任意浏览器、PDF 阅读器或编辑器中拖选文字，或使用 `Command+A`（Windows/Linux 为 `Ctrl+A`）防抖全选，即可唤起悬浮工具栏发起**解释、翻译、总结、总结全文、总结链接或润色**；自动按预算组装选区文本、来源应用与窗口信息、周边局部 OCR、网页正文与长文档分段，针对浏览器多段选区自动恢复原始段落换行，回答支持一键**定位原文**。
- **实质性润色与多轮追问**：润色模式直接输出自然分段的完整可复制正文（兼容保留 Markdown 语法与代码块），结果下方提供一键复制图标并自动按 `润色-[主要内容]` 命名归档；追问或提出修改要求时，先展示针对问题的思考与分析过程，再按需给出更新后的完整内容。
- **多语言回答与 8 语种提示词同步**：在设置中支持单独配置「回答语言」（默认跟随界面/系统语言），内置简体中文、繁體中文、English、日本語、한국어、Français、Deutsch、Español 8 套同步约束提示词，同时支持输入自定义语言代码。
- **多屏截图与离线本地 OCR**：支持全局快捷键（`CommandOrControl+Shift+G`）跨显示器框选截图，内置纯内存 `@gutenye/ocr-node`（PaddleOCR + ONNX Runtime）离线识别，支持视觉模型直传与可编辑 OCR 文字双通道，非视觉模型自动降级且截图默认零落盘。
- **悬浮搜索窗与只读正文抓取**：独立 `persist:search` 分区隔离搜索会话，支持多搜索引擎切换、基于 Mozilla Readability 的安全正文抓取（SSRF 内网/回环守卫）与一键「解释当前页面」。
- **BYOK 多模型与混合联网查证**：原生适配 OpenAI 兼容与 Anthropic Messages 双协议流式输出，API Key 经系统 `safeStorage` 加密存储；支持 DuckDuckGo（免 Key）、SearXNG、Tavily、Brave 混合联网查证，参考来源支持折叠查看。
- **主窗口分类工作台与本地知识库 / Obsidian 同步**：左侧会话栏支持按**全部 / 解释 / 总结 / 翻译 / 润色 / 截图 / 对话**分类筛选；术语知识库聚焦收录「解释」动作产生的词条，经独立审核窗口确认后按 `JSONL → Obsidian → SQLite FTS5` 顺序落盘，完整保留 Obsidian 用户自定义 frontmatter 与托管块外正文，并在后续划词解释时自动回灌个人术语表。
- **全新视觉标识与打包签名保障**：采用原创 18° 左侧贯通双划应用图标与自适应深浅色状态栏模板图；macOS 打包内置 `after-sign` ad-hoc 兜底签名与 `codesign` 校验，保障 Bundle 标识与系统权限稳定绑定。

## 界面预览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/result-panel.png" alt="Glossae 划词解释结果面板" />
      <p align="center"><sub>划词解释：结合语境的流式结构化定义、证据定位、一键复制与多轮追问</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/summarize-panel.png" alt="Glossae 总结全文结果面板" />
      <p align="center"><sub>总结全文：长文附件卡片预览、分段主旨摘要与「主题词：要点」结构化提炼</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/polish-panel.png" alt="Glossae 润色与多轮追问结果面板" />
      <p align="center"><sub>润色与多轮追问：首轮输出自然分段的可复制正文，追问先展示思考分析再给出新版内容</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/search-window.png" alt="Glossae 独立悬浮搜索窗与正文抓取" />
      <p align="center"><sub>独立悬浮搜索窗：隔离会话检索 AI 资讯、只读正文抓取预览与一键「解释页面」</sub></p>
    </td>
  </tr>
  <tr>
    <td width="40%" valign="top">
      <img src="docs/assets/review-window.png" alt="Glossae 术语审核与收录窗口" />
      <p align="center"><sub>独立审核窗口：支持领域 / 站点标签管理、重复词条合并与一键收录</sub></p>
    </td>
    <td width="60%" valign="top">
      <img src="docs/assets/workspace-knowledge.png" alt="Glossae 主工作台与本地知识库" />
      <p align="center"><sub>主窗口分类会话工作台与 SQLite FTS5 本地术语库（支持按动作分类筛选与 #领域 / @站点 检索）</sub></p>
    </td>
  </tr>
</table>

## 当前状态

- **开发阶段**：**测试开发阶段（Early Development & Testing）** —— 当前已发布预发布版本 [`v0.1.0`](https://github.com/ShikaC/Glossae/releases/tag/v0.1.0)，处于高频打磨与问题修复期，边缘场景覆盖与长期稳定性持续完善中。
- **当前版本**：`0.1.0`（详见 [CHANGELOG.md](docs/CHANGELOG.md)）
- **规格基线**：[PROJECT-SPEC.md](docs/PROJECT-SPEC.md)（产品与架构基线）
- **验证覆盖**：核心能力覆盖单元、契约、集成及真实 Electron Playwright 端到端验收测试。
- **双端验证状态**：
  - **macOS 14+（Apple Silicon）**：已发布 `v0.1.0` 预发布安装包（`.dmg` / `.zip`），完成真实 `arm64` 打包、ad-hoc Bundle 签名校验及原生模块与 ONNX OCR 推理冒烟（`pnpm verify:packaged`）。
  - **Windows 10 22H2+ / Windows 11（x64）**：已完成跨平台实现与 GitHub Actions `build-win` 自动打包校验，真机完整冒烟待签字归档。
- **许可证**：[MIT](LICENSE)

## 下载与快速开始

### 下载预发布安装包

前往 [GitHub Releases](https://github.com/ShikaC/Glossae/releases) 下载最新版本：

- **macOS（Apple Silicon `arm64`）**：下载 `Glossae-0.1.0-arm64.dmg`（推荐）或 `Glossae-0.1.0-arm64-mac.zip`，并可通过同目录 `SHA256SUMS.txt` 校验完整性。
  > 首次运行提示：当前测试包采用本地 ad-hoc 签名，首次打开若触发 macOS Gatekeeper 提示，请在「系统设置 → 隐私与安全性」点击 **仍要打开**，或在终端执行一次 `xattr -dr com.apple.quarantine /Applications/Glossae.app`。
- **Windows（`x64`）**：可通过本地 `pnpm package:win` 构建，或在 GitHub Actions 发版工作流产物中获取 NSIS 安装包与便携版。

### 从源码运行

环境要求：Node.js `>= 24.0.0`、pnpm `12.23.0`。

```bash
git clone https://github.com/ShikaC/Glossae.git
cd Glossae
pnpm install
pnpm dev
```

首次启动后，在设置页中添加任意 OpenAI 兼容或 Anthropic 模型配置与 API Key，并按需选择界面语言与回答语言即可开始使用。

## 常用工程命令

```bash
pnpm lint            # ESLint（含 core/contracts/renderer/preload 架构边界规则）
pnpm format:check    # Prettier 格式检查
pnpm typecheck       # 主进程与渲染进程双 tsconfig 严格类型检查
pnpm test            # Vitest 单元测试、契约测试与集成测试
pnpm build           # electron-vite 生产构建（关闭源映射）
pnpm test:e2e        # Playwright 真实 Electron 端到端验收测试
pnpm package:mac     # 构建 macOS arm64 dmg 与 zip 安装产物
pnpm package:win     # 构建 Windows x64 NSIS 安装包与便携版
pnpm verify:packaged # 对 release/ 中已打包应用执行签名、原生模块与 OCR ONNX 真实冒烟
pnpm check:licenses  # 生产依赖许可证白名单核查
```

## 架构概览

Glossae 采用**模块化单体 + 主进程单一权威**架构，通过 ESLint 边界规则静态约束层间依赖：

```text
src/
├── core/        纯 TypeScript 领域规则（语境预算、多语种提示词、长文分片、回答解析、Obsidian 合并、审核状态机）
├── contracts/   IPC 通道与设置 Zod Schema、错误码、Facade 契约
├── main/        Electron 主进程服务、窗口管理、原生平台适配（划词/全选/截图/OCR/密钥/SQLite）与模型协议
├── preload/     最小受限 contextBridge 预加载桥接
└── renderer/    React 19 多窗口 UI（主工作台/设置、悬浮工具栏、结果面板、搜索窗、截图层、审核窗、术语库）
```

## 平台权限、隐私与已知约束

- **macOS 系统权限**（可在设置页一键发起权限请求）：
  - **辅助功能（Accessibility）**：用于全局划词、全选监听与多段结构补读。
  - **屏幕录制（Screen Recording）**：用于周边局部语境 OCR 与截图解释。
  - **自动化（AppleEvents）**：用于读取来源应用标题并在点击「定位原文」时切回原窗口。
- **隐私默认边界**：
  - 截图图像与 OCR 全文默认仅在内存中处理，关闭会话即释放；会话留档默认仅保留纯文本（`saveCaptureImages: false`），落盘文件权限为 `0o600`，可在设置中随时关闭或一键清空。
  - 模型 API Key 与搜索密钥仅保存在本机 `safeStorage` 加密存储中，日志与设置视图严格脱敏。
  - 隐私排除应用列表实时同步至底层原生钩子，对密码管理器等受保护应用严格跳过划词读取与模拟复制。
- **签名已知约束**：当前尚未接入 Apple Developer ID 公证证书与 Windows 代码签名证书；macOS 打包已内置 ad-hoc 签名以绑定 `com.glossae.app` 与系统权限，Windows 首次安装可能触发 Microsoft Defender SmartScreen 提示，均将在正式公开发布前完成正式签名接入。

## 开发与验收流程

- 打包与双端真机冒烟核查清单见 [docs/verification.md](docs/verification.md)。

## 相关文档

- [项目说明书](docs/PROJECT-SPEC.md)
- [变更记录](docs/CHANGELOG.md)
- [贡献指南](.github/CONTRIBUTING.md)
- [行为准则](.github/CODE_OF_CONDUCT.md)
- [安全策略](.github/SECURITY.md)
- [架构决策：可维护的模块化单体](docs/decisions/0001-maintainable-architecture.md)
- [规格决策：核心状态与边界裁决](docs/decisions/0002-specification-resolutions.md)

## 许可证与第三方组件说明

本项目采用 [MIT 许可证](LICENSE) 开源。

本地 OCR 图像预处理依赖 `sharp` 及其动态链接的预编译共享库 `@img/sharp-libvips-*`（`LGPL-3.0-or-later`）。该共享库作为独立原生动态库分发，并按 LGPL-3.0 第 4 条与 MIT 应用代码分离链接。
