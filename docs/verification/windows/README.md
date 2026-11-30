# Windows 验收记录

本目录保存 Windows 真机验收的结论与可复现摘要。完整日志、截图与脱敏后的模型配置存放到私有 issue 附件。

## 文件命名

`<version>-<sha7>.md`，例如 `0.1.0-4f2c1a9.md`。

## 记录字段

- artifact：`glossae-win-x64-<version>-<sha7>`
- 应用版本
- Git SHA
- Windows 版本与架构
- 测试应用与版本：Notepad、Edge、VS Code 等
- M1-W 基础冒烟结果
- M5 完整冒烟结果
- 失败项与复现步骤
- 日志与截图附件链接
- 验收人与日期

## 流程

1. 从对应 GitHub Actions 运行下载 artifact。
2. 解压到 `%USERPROFILE%\Glossae-Test\<version>-<sha7>\`。
3. 按 artifact 中的 `windows-smoke.md` 逐项执行并记录结果。
4. 将结论摘要写入本目录，完整证据放入私有 issue 附件。
5. 发布前核对 artifact、Git SHA、校验和与验收记录一致。
