# macOS 验收记录

本目录保存 macOS（Apple Silicon）本机打包验证与交互冒烟的结论与可复现摘要。完整日志、截图与脱敏配置按需归档至私有 issue 附件。

## 文件命名

`<version>-<sha7>.md`，例如 `0.1.0-fba9dcf.md`。

## 冒烟核查清单（M5）

1. **打包产物与二进制门禁**
   - 执行 `pnpm build && pnpm exec electron-builder --mac dmg zip --arm64 --publish never`（或 `pnpm package:mac`）。
   - 执行 `pnpm verify:packaged`，验证打包后的 `Glossae.app/Contents/MacOS/Glossae` 能正常加载：
     - `better-sqlite3`（含 FTS5 建表与 `MATCH` 检索）
     - `selection-hook`、`sharp`、`onnxruntime-node`
     - `@gutenye/ocr-models/node` → `app.asar.unpacked` 模型路径解析与 `@gutenye/ocr-node` ONNX 推理
   - 校验 `Info.plist` 包含 `NSAppleEventsUsageDescription`、`NSScreenCaptureUsageDescription`、`LSUIElement`、`CFBundleIconFile`，且 `onnxruntime-node/bin` 不含 Windows/Linux 冗余文件。
2. **启动、托盘与单实例**
   - 打开打包后的 `Glossae.app`，确认状态栏菜单图标正常显示（深浅色自适应），重复打开应用聚焦已有主窗。
3. **划词与语境主链路（M1a + M3）**
   - 在浏览器（Chrome/Safari）与本地编辑器/PDF 阅读器中划词，验证悬浮工具栏、L0–L4 语境卡片、解释/翻译/总结流式输出、追问、联网查证与“定位原文”。
4. **悬浮搜索窗（M1b + M3）**
   - 切换默认引擎、在搜索页内打开外部链接、执行“抓取正文”与“解释当前页面”，验证会话独立与关闭后恢复。
5. **截图与本地 OCR（M2）**
   - 触发全局截图快捷键（`Command+Shift+G`），验证单屏/多屏框选、OCR 可编辑文本通道与视觉模型通道。
6. **主工作台、审核入库与 Obsidian 同步（M4）**
   - 审核编辑草稿、添加 `#领域` / `@站点` 标签、确认收录至 JSONL / SQLite FTS5 / Obsidian，验证重复词条合并、手动添加词条、术语回灌、重启恢复与隐私开关（默认不落盘截图图片）。
7. **退出与资源清理**
   - 通过托盘退出应用，确认后台无残留进程、快捷键与系统钩子完整注销。
