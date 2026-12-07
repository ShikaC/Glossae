# 贡献指南

感谢参与 Glossae。提交前请先阅读 [项目说明书](../docs/PROJECT-SPEC.md) 与 [行为准则](CODE_OF_CONDUCT.md)。

## 本地开发与验证命令

环境要求：Node.js 24+、pnpm 12.23.0。

```bash
pnpm install
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
```

## 工作方式

- 以 `main` 为主干，功能分支短周期合并。
- 提交信息使用 Conventional Commits，例如 `feat(selection): add toolbar placement`。
- 每个 PR 说明变更目的、影响范围、测试命令、验证结果与已知限制。
- 涉及产品行为、IPC、设置 schema、数据模型或验收标准的变更，同步更新 `docs/PROJECT-SPEC.md`。
- 涉及架构边界、IPC 权限、请求/截图/草稿状态机或写入目标的变更，在 `docs/decisions/` 新增或更新 ADR，并链接到 `docs/PROJECT-SPEC.md` 对应章节。
- 每个 PR 保持单一意图，功能、重构、格式化与生成物分开提交。

## 验证要求

- 领域规则与边界条件使用单元测试覆盖。
- 数据库、文件系统、模型协议与 IPC 使用集成或契约测试覆盖。
- 关键用户流程使用端到端测试覆盖。
- Windows 变更附对应 artifact 名称、Git SHA 与真机冒烟结果。
- CI 通过作为合并门槛，真实平台行为以真机验收记录为准。

## 数据与密钥

- 测试夹具使用合成文本与占位配置。
- 仓库中使用占位符表示密钥、Cookie、真实用户内容与本地绝对路径。
- 截图、日志与验证产物先脱敏，再附加到 issue 或提交到仓库。

## 许可证

提交代码即表示同意按 [MIT 许可证](../LICENSE) 授权。
