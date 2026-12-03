# Glossae

**面向 macOS 与 Windows 的本地优先桌面阅读助手** — 划词即解释、多屏截图离线 OCR、混合联网查证，并将审核确认的术语沉淀至本地知识库与 Obsidian。

简体中文 | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20arm64%20%7C%20Windows%20x64-informational.svg)](#当前状态)
[![Stack](https://img.shields.io/badge/Stack-Electron%20%2B%20React%20%2B%20TypeScript-61dafb.svg)](#架构概览)

---

## 核心特性

- **全系统划词与语境绑定（L0–L4）**：在任意浏览器、PDF 阅读器或编辑器中选中文字，通过悬浮工具栏发起**解释、翻译、总结、总结全文或总结链接**；自动按预算组装选区文本、来源应用/窗口标题、周围局部 OCR 语境、网页正文与长文档分段，回答可一键**定位原文**。
- **多屏截图与离线本地 OCR**：支持全局快捷键（`CommandOrControl+Shift+G`）跨显示器框选截图，内置纯内存 `@gutenye/ocr-node`（PaddleOCR + ONNX Runtime）离线识别，支持视觉模型直传与可编辑 OCR 文字双通道，非视觉模型自动降级且截图默认零落盘。
- **悬浮搜索窗与只读正文抓取**：独立 `persist:search` 分区隔离搜索会话，支持多搜索引擎切换、基于 Mozilla Readability 的安全正文抓取（SSRF 内网/回环守卫）与一键“解释当前页面”。
- **BYOK 多模型与混合联网查证**：原生适配 OpenAI 兼容与 Anthropic Messages 双协议流式输出，API Key 经系统 `safeStorage` 加密存储；支持 DuckDuckGo（免 Key）、SearXNG、Tavily、Brave 混合联网查证，参考来源支持小三角折叠查看。
- **主窗口工作台与本地知识库 / Obsidian 同步**：左侧统一管理会话留档与待审核词条队列；所有词条经独立审核窗口确认后按 `JSONL → Obsidian → SQLite FTS5` 顺序落盘，完整保留 Obsidian 用户自定义 frontmatter 与托管块外正文，并在后续划词解释时自动回灌个人术语表。

## 界面预览

<table>
  <tr>
    <td width="46%" valign="top">
      <img src="docs/assets/result-panel.png" alt="Glossae 悬浮结果面板" />
      <p align="center"><sub>悬浮结果面板：结合语境的流式结构化解释、证据定位与多轮追问</sub></p>
    </td>
    <td width="54%" valign="top">
      <img src="docs/assets/review-window.png" alt="Glossae 术语审核与收录窗口" />
      <p align="center"><sub>独立审核窗口：支持领域 / 站点标签管理、重复词条合并与一键收录</sub></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/workspace-knowledge.png" alt="Glossae 主工作台与本地知识库" />
      <p align="center"><sub>主窗口会话工作台与 SQLite FTS5 本地术语库（支持 #领域 / @站点 标签筛选与手动录入）</sub></p>
    </td>
  </tr>
</table>

## 当前状态

- **规格基线**：[PROJECT-SPEC.md](PROJECT-SPEC.md)（1.4，唯一产品与架构基线）
- **功能进度**：M0–M4 核心能力已全部完成并通过单元、契约、集成及真实 Electron 端到端验收测试（17 组单测/集成测试文件 + 6 组 Playwright E2E）。
- **双端验证状态**：
  - **macOS 14+（Apple Silicon）**：已完成本地构建、真实 `arm64` 打包及打包态原生模块与 ONNX OCR 推理冒烟（`pnpm verify:packaged`）。
  - **Windows 10 22H2+ / Windows 11（x64）**：已完成跨平台实现与 GitHub Actions `build-win` 自动打包验证，真机 M1-W 与 M5 完整冒烟待签字归档。
- **许可证**：[MIT](LICENSE)

## 快速开始

### 环境要求

- Node.js `>= 24.0.0`
- pnpm `12.23.0`

### 本地运行

```bash
git clone https://github.com/ShikaC/Glossae.git
cd Glossae
pnpm install
pnpm dev
```

首次启动后，在设置页中添加任意 OpenAI 兼容或 Anthropic 模型配置与 API Key 即可开始使用。

## 常用工程命令

```bash
pnpm lint            # ESLint（含 core/contracts/renderer/preload 架构边界规则）
pnpm format:check    # Prettier 格式检查
pnpm typecheck       # 主进程与渲染进程双 tsconfig 严格类型检查
pnpm test            # Vitest 单元测试、契约测试与集成测试
pnpm build           # electron-vite 生产构建（关闭源映射）
pnpm test:e2e        # Playwright 真实 Electron 端到端验收测试（M0–M4）
pnpm package:mac     # 构建 macOS arm64 dmg 与 zip 安装产物
pnpm package:win     # 构建 Windows x64 NSIS 安装包与便携版
pnpm verify:packaged # 对 release/ 中已打包应用执行原生模块与 OCR ONNX 真实冒烟
pnpm check:licenses  # 生产依赖许可证白名单核查
```

## 架构概览

Glossae 采用**模块化单体 + 主进程单一权威**架构，通过 ESLint 边界规则静态约束层间依赖：

```text
src/
├── core/        纯 TypeScript 领域规则（语境预算、长文分片、回答解析、Obsidian 合并、审核状态机）
├── contracts/   IPC 通道与设置 Zod Schema、错误码、Facade 契约
├── main/        Electron 主进程服务、窗口管理、原生平台适配（划词/截图/OCR/密钥/SQLite）与模型协议
├── preload/     最小受限 contextBridge 预加载桥接
└── renderer/    React 19 多窗口 UI（主工作台/设置、悬浮工具栏、结果面板、搜索窗、截图层、审核窗、术语库）
```

## 平台权限、隐私与已知约束

- **macOS 系统权限**：
  - **辅助功能（Accessibility）**：用于全局划词监听。
  - **屏幕录制（Screen Recording）**：用于 L2 选区周围语境 OCR 与截图解释。
  - **自动化（AppleEvents）**：用于读取来源应用标题并在点击“定位原文”时切回原窗口。
- **隐私默认边界**：
  - 截图图像与 OCR 全文默认仅在内存中处理，关闭会话即释放；会话留档默认仅保留纯文本（`saveCaptureImages: false`），落盘文件权限为 `0o600`，可在设置中随时关闭或一键清空。
  - 模型 API Key 与搜索密钥仅保存在本机 `safeStorage` 加密存储中，日志与设置视图严格脱敏。
- **Windows 已知约束**：当前尚未配置 Windows 代码签名证书，安装与首次运行可能触发 Microsoft Defender SmartScreen 提示；将在正式公开发布前完成签名接入。

## 开发与验收流程

- **macOS**：本机负责开发、全套自动化测试、打包验证与平台冒烟，验收清单见 [docs/verification/macos/README.md](docs/verification/macos/README.md)。
- **Windows**：通过 GitHub Actions 产出的 `glossae-win-x64-<version>-<sha7>` artifact 进行真机验收，流程见 [docs/verification/windows/README.md](docs/verification/windows/README.md)。

## 相关文档

- [项目说明书](PROJECT-SPEC.md)
- [变更记录](CHANGELOG.md)
- [贡献指南](CONTRIBUTING.md)
- [行为准则](CODE_OF_CONDUCT.md)
- [安全策略](SECURITY.md)
- [macOS 验收记录](docs/verification/macos/README.md)
- [Windows 验收记录](docs/verification/windows/README.md)
- [架构决策：可维护的模块化单体](docs/decisions/0001-maintainable-architecture.md)
- [规格决策：1.4 冲突收口](docs/decisions/0002-specification-resolutions.md)

## 许可证与第三方组件说明

本项目采用 [MIT 许可证](LICENSE) 开源。

本地 OCR 图像预处理依赖 `sharp` 及其动态链接的预编译共享库 `@img/sharp-libvips-*`（`LGPL-3.0-or-later`）。该共享库作为独立原生动态库分发，并按 LGPL-3.0 第 4 条与 MIT 应用代码分离链接。
