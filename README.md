# Glossae

Glossae 是一款面向 macOS 与 Windows 的桌面阅读助手。用户在任意应用中选中文字或框选截图，点击悬浮工具栏里的动作，就能在阅读位置旁边得到结合语境的流式回答，并把审核确认的术语沉淀至本地知识库与 Obsidian。

产品行为、技术架构与验收标准以 [PROJECT-SPEC.md](PROJECT-SPEC.md) 为唯一实现基线。

## 当前状态

- 文档基线：1.4
- 当前里程碑：M0–M4 核心功能（划词解释、悬浮搜索窗、截图与本地 OCR、L0–L4 语境/网页抓取/长文分片/混合联网搜索、主窗口工作台、本地术语库与 Obsidian 同步）已全部实现并通过自动化验收；M5 macOS arm64 打包与原生/OCR 二进制冒烟已通过，Windows 真机 M1-W 与 M5 完整冒烟保持“待验证”
- 平台：macOS 14+（Apple Silicon）、Windows 10 22H2+ / Windows 11（x64）
- 许可证：MIT

## 快速开始

环境要求：Node.js 24+、pnpm 12.23.0。

```bash
pnpm install
pnpm dev
```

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

## 平台权限与发布约束

- **macOS**：首次使用划词监听需授予“辅助功能（Accessibility）”权限；使用 L2 选区周围语境识别与截图功能需授予“屏幕录制（Screen Recording）”权限；读取来源应用标题与“定位原文”需授予“自动化（AppleEvents）”权限。
- **Windows（已知约束）**：当前尚未配置 Windows 代码签名证书，安装与首次运行可能出现 Microsoft Defender SmartScreen 提示；待公开正式版前完成签名证书接入。
- **隐私默认边界**：截图仅在内存中处理与识别，默认关闭会话图片落盘；会话留档默认开启纯文本留档，可在设置中随时关闭或一键清空。

## 开发与验收

- macOS 本机负责开发、单元测试、集成测试、端到端测试、打包验证与平台冒烟，记录见 [macOS 验收记录](docs/verification/macos/README.md)。
- Windows 使用 GitHub Actions 产出的 `glossae-win-x64-<version>-<sha7>` artifact 做真机验收；源码调试检出同一 Git SHA，记录见 [Windows 验收记录](docs/verification/windows/README.md)。
- Windows 真机环境到位后完成 M1-W 基础冒烟与 M5 完整冒烟并签字。

## 文档

- [项目说明书](PROJECT-SPEC.md)
- [贡献指南](CONTRIBUTING.md)
- [行为准则](CODE_OF_CONDUCT.md)
- [安全策略](SECURITY.md)
- [变更记录](CHANGELOG.md)
- [macOS 验收记录](docs/verification/macos/README.md)
- [Windows 验收记录](docs/verification/windows/README.md)
- [架构决策：可维护的模块化单体](docs/decisions/0001-maintainable-architecture.md)
- [规格决策：1.4 冲突收口](docs/decisions/0002-specification-resolutions.md)

## 许可证与第三方组件说明

本项目使用 [MIT 许可证](LICENSE)。

本地 OCR 图像预处理依赖 `sharp` 及其动态链接的预编译共享库 `@img/sharp-libvips-*`（`LGPL-3.0-or-later`）。该共享库作为独立原生动态库分发并按 LGPL-3.0 第 4 条与 MIT 应用代码分离链接。
