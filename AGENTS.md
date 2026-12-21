# GeminiDock-Win 项目开发宪章（AGENTS.md）

> **用途**：本文件供后续新开对话直接接手 `geminidock-win` 开发使用，完整同步前期全部架构拍板、实机验证结论与红线，确保**零决策丢失、零重复踩坑**。  
> **必读关联文档**：
> - 项目架构书：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
> - 分阶段实施计划与任务清单：[docs/PLAN.md](docs/PLAN.md)
> - 决策与实机验证记录（ADR）：[docs/DECISIONS.md](docs/DECISIONS.md)

---

## 一、项目定位与最终形态

`geminidock-win` 是一个**面向开源（将发布至 GitHub）的 Windows 轻量 MCP Server**：
- 通过 **Windows 原生 UI Automation (UIA)** 驱动已登录的官方 **Gemini Windows 桌面端**（Electron 45+），使其成为 Antigravity / Claude Code / Codex 等本地 AI 客户端可在后台静默调度的子 Agent。
- 核心服务场景：**本地高速 SSD 上的 Rust（或其他语言）工程协同开发**——Antigravity 负责本地文件读写、`cargo` 编译/测试与 Git 封板；Gemini 桌面端在 **任务模式（Task Mode）** 下自动挂载目标项目目录并锁定 **Carbon 最高思考模式**，负责全库深度架构推演、疑难诊断与独立 Code Review。

---

## 二、不可违背的 8 条已拍板硬约束

1. **绝不碰 CDP / 绝不绕过安全机制**：实测官方 `Gemini.exe` 显式拒绝 `--remote-debugging-port` 启动；严禁任何二进制 patch、Cookie 抓取或安全检查绕过。唯一合法入口是辅助功能参数 `--force-renderer-accessibility` + Windows 原生 UIA。
2. **强制使用任务模式（Task Mode）**：Antigravity 向 Gemini 桌面端发布任务时，**默认且强制切换到任务模式（Task Mode）**，严禁停留在普通聊天/对话模式下发开发任务。
3. **自动锁定 `Carbon` 最高思考模式**：每次发任务前必须校验当前模型与思考档位，非 `Carbon` 最高思考模式时自动切换。
4. **仅使用目标项目根目录下的 `.geminidock/project.json` 自动发现**：
   - **不维护写死本机盘符的全局 `projects.json`**；
   - 通过调用传入的 `workspace` 路径（向上递归查找）自动发现 `<project-root>/.geminidock/project.json`，读取项目名与挂载目录（相对路径基于项目根解析），并自动将该目录挂载到 Gemini 桌面端 Task Mode。
5. **100% 开源可迁移（面向 GitHub 发布）**：
   - 严禁在源码、脚本、配置模板、测试中硬编码任何本机盘符（如 `D:\`）、用户名、特定版本目录（必须动态发现 `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe`）或个人邮箱/对话标题；
   - 所有 UIA 控件名称必须外置到 `config/selectors.json`，并预留中英文双语匹配能力。
6. **UIA Worker 使用 Windows 自带组件**：使用 Windows 系统自带的 **`.NET Framework 4.x`（`csc.exe` + `UIAutomationClient`）** 编译原生常驻 `UiaWorker.exe`，零额外 SDK 安装门槛。
7. **测绘先行（绝不盲猜选择器）**：凡未实测的 UI 控件（`Carbon` 下拉子菜单、Task Mode 本地文件夹挂载按钮、系统目录选择对话框、长回复代码块容器），必须先完成 **Phase 0 实机 UIA 测绘**并写入 `docs/uia-map.md` 后再编码。
8. **任务交付清单闭环与单写者锁**：Gemini 桌面端在 Task Mode 下具备直接读写挂载目录的能力，可直接修改指定源码并落盘**任务交付清单**（默认 `<project-root>/.geminidock/handoff/<task_id>.md` 或调用方指定的 `output_file`），避免超长结果通过 UIA 搬运；双方严格遵守**时序单写者锁**（Gemini 执行期间 Antigravity 不并发修改同一批文件；Gemini 落盘交付清单后，由 Antigravity 负责验收、编译测试与 Git 封板）。

---

## 三、前期已实测通过的关键事实（勿重复验证）

- **底层架构**：官方 Gemini Windows 桌面端为 Electron 45+ 应用，位于 `%LOCALAPPDATA%\Google\Gemini\app-<ver>\Gemini.exe`，配套 `GeminiConnector.exe` 提供 Task Mode 本地文件夹能力。
- **无障碍放行**：`--force-renderer-accessibility` 不被安全拦截，可正常启动并展开 150+ 完整内部 DOM UIA 节点。
- **高权限 UIPI 陷阱**：若 `Gemini.exe` 以管理员权限启动，普通权限进程将被 UIPI 拦截（仅见 1 个 `Pane`）。必须在普通用户权限下运行，且 `status` 工具必须内置权限错配检测。
- **后台静默收发已验证**：
  - `[Edit] Name='为 Gemini 输入提示'` 支持 `ValuePattern.SetValue()`（不抢焦点、不碰剪贴板）；
  - `[Button] Name='发送'` 支持 `InvokePattern.Invoke()`；
  - `[Button] Name='停止回答'` 可精准判定生成中状态；
  - `[Button] Name='对话'` / `'任务'` 支持 `TogglePattern`；
  - `[Button] Name='打开模式选择器，当前模式为“Carbon”'` 支持 `ExpandCollapsePattern`；
  - `[Document] Aid='RootWebArea'` 支持 `TextPattern` 读取对话文本。

---

## 四、新对话接手第一步

打开新对话后，直接按 [docs/PLAN.md](docs/PLAN.md) 从 **Phase 0（实机 UIA 测绘）** 开始推进，依次完成：
`Phase 0（测绘固化） → Phase 1（.NET UIA Worker） → Phase 2（TS MCP Server） → Phase 3（启动脚本与集成） → Phase 4（Rust 实战联调） → Phase 5（GitHub 开源发布质检）`。
