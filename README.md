# Glossae

Glossae 是一款面向 macOS 与 Windows 的桌面阅读助手。用户在任意应用中选中文字，点击悬浮工具栏里的动作，就能在阅读位置旁边得到结合语境的回答。

当前仓库处于实现前阶段。产品行为、技术架构与验收标准以 [PROJECT-SPEC.md](PROJECT-SPEC.md) 为唯一实现基线。

## 当前状态

- 文档基线：1.4
- 阶段：M0 尚未启动
- 平台：macOS 14+（Apple Silicon）、Windows 10 22H2+ / Windows 11（x64）
- 许可证：MIT

## 开发与验收

- macOS 本机负责开发、单元测试、集成测试、端到端测试与平台冒烟。
- Windows 使用 GitHub Actions 产出的 `glossae-win-x64-<version>-<sha7>` artifact 做真机验收；源码调试检出同一 Git SHA。
- M1b 完成后执行 Windows 基础冒烟（M1-W），M5 发布前完成完整冒烟并签字。
- 安装、截图、快速开始与工程命令在 M0 建立后写入本文与 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档

- [项目说明书](PROJECT-SPEC.md)
- [贡献指南](CONTRIBUTING.md)
- [安全策略](SECURITY.md)
- [变更记录](CHANGELOG.md)
- [Windows 验收记录](docs/verification/windows/README.md)
- [架构决策：可维护的模块化单体](docs/decisions/0001-maintainable-architecture.md)
- [规格决策：1.4 冲突收口](docs/decisions/0002-specification-resolutions.md)

## 许可证

本项目使用 [MIT 许可证](LICENSE)。
