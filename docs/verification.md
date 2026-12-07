# 平台打包与真机验收清单

本文件记录 macOS 与 Windows 的打包验证和真机冒烟核查清单。

## macOS（Apple Silicon）

1. **打包与原生模块门禁**
   - 执行 `pnpm package:mac` 与 `pnpm verify:packaged`，校验打包态 `better-sqlite3`（含 FTS5）、`selection-hook`、`sharp`、`onnxruntime-node` 及 `@gutenye/ocr-node` ONNX 推理正常加载。
   - 校验 `Info.plist` 包含 `NSAppleEventsUsageDescription`、`NSScreenCaptureUsageDescription`、`LSUIElement`、`CFBundleIconFile`，且 `onnxruntime-node/bin` 仅保留当前平台二进制。
2. **启动、托盘与单实例**：启动打包应用，确认托盘图标自适应系统深浅色，重复启动聚焦已有主窗。
3. **划词、全选与语境链路**：在浏览器、公众号网页与本地编辑器/PDF 阅读器中验证划词及 `Command+A` 全选弹出工具栏，核查多段长文换行恢复、解释/翻译/总结全文/润色流式输出、结果下方一键复制、多轮追问（先分析后更新）、联网查证与「定位原文」。
4. **多语言回答设置**：在设置中切换「回答语言」（自动、英文、日文等），确认新请求按所选语言输出并同步对应提示词约束。
5. **悬浮搜索窗**：验证搜索引擎切换、正文抓取、「解释当前页面」及关闭恢复。
6. **截图与离线 OCR**：通过全局快捷键验证跨屏框选、OCR 可编辑文本与视觉模型通道。
7. **主工作台与知识库**：验证侧边栏按动作分类筛选、润色会话 `润色-[主要内容]` 命名、仅「解释」动作入待审核队列、审核收录（JSONL / SQLite FTS5 / Obsidian）、重复词条合并、手动添加、术语回灌与默认隐私边界（不落盘截图原图）。
8. **退出清理**：通过托盘退出，确认后台无残留进程与全局钩子。

## Windows（x64）

1. 从对应 GitHub Actions 运行下载 `glossae-win-x64-<version>-<sha7>` artifact。
2. 解压至 `%USERPROFILE%\Glossae-Test\<version>-<sha7>\`。
3. 按包内 `windows-smoke.md` 逐项验证安装/便携版启动、划词与 `Ctrl+A` 全选、润色与总结全文、搜索窗、截图 OCR、知识库写入与退出清理。
4. 验收结论需记录 artifact 名称、应用版本、Git SHA、Windows 版本、被测应用列表及失败项复现步骤。
