# ADR 0001：可维护的模块化单体架构

- 状态：已采纳
- 日期：2026-11-30
- 关联：[PROJECT-SPEC.md](../PROJECT-SPEC.md) 8.2、8.3、8.4、8.5、8.6、8.7

## 背景

Glossae 同时包含窗口、取词、截图、OCR、模型流、搜索页、术语库与外部写入。若每个窗口各自维护请求状态、各自拼装模型请求，或让平台代码进入领域层，后续会出现重复执行路径、状态分叉和难以测试的窗口耦合。

## 决策

1. 采用模块化单体。`src/core` 放纯规则与端口接口，`src/contracts` 放共享类型与 Zod schema，`src/main` 放生命周期、平台适配、请求管线与写入目标，`src/preload` 放窄桥接，`src/renderer` 按窗口表面拆分。
2. 依赖方向固定为 `renderer → contracts`、`preload → contracts`、`main → core + contracts + Electron/Node`；`core` 只依赖标准 JavaScript 能力。
3. 主进程是业务状态的唯一所有者：选区快照、请求生命周期、截图会话、模型流、草稿状态、设置与写入重试都在主进程内维护。renderer 只保留当前 `requestId`、表单草稿与展示状态。
4. 每个模型动作只有一条执行路径：主进程创建请求、冻结语境、调用 provider、推送增量、处理取消与重试。结果面板只展示和发送控制意图，不拼装 `ActionRequest`。
5. 每个窗口有独立 surface、独立 sender 白名单与明确的 IPC 权限；窗口之间不共享可变对象。
6. 每个 IPC 通道在 `contracts/ipc.ts` 中只有一份 schema 和一个主进程处理器；preload 只暴露方法，不暴露 `ipcRenderer`。
7. 平台能力通过 `core/ports` 的接口注入；截图抓取、图像合成、OCR、SQLite、safeStorage 与系统窗口操作留在 `main` 或平台适配器。
8. 新增窗口、通道、状态或写入目标时，必须同时更新目录结构、进程职责、IPC 表、sender 白名单、数据模型、错误码与测试矩阵。

## 结果

- 请求、截图与草稿状态只有一份权威来源，窗口崩溃或重新加载时可以从主进程恢复展示。
- `core` 可以在没有 Electron 的环境中做单元测试；平台行为通过适配器契约测试覆盖。
- 结果面板不再接收完整 `ContextSnapshot`，减少长文与截图数据在 renderer 中的副本。
- 新增功能时需要维护的跨窗口状态减少，代价是主进程需要清晰的请求注册表与生命周期边界。

## 验证

- `core` 的 ESLint 规则禁止引入 Electron 与 Node 内置模块。
- IPC 契约测试覆盖每个通道的 Zod schema 与 sender 白名单。
- 请求生命周期测试覆盖首次请求、追问、重试、取消、关闭与语境超时。
- 窗口表面测试只验证展示与控制意图，业务规则在 `core` 或主进程服务中测试。
