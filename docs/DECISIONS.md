# 决策与实机验证记录（ADR & Lab Notes）

> 本文件忠实记录 `geminidock-win` 立项前期的全部实机探测事实与架构拍板，供后续新开对话直接查阅，**避免重复踩坑或推翻已验证结论**。

---

## 一、实机探测事实记录（2026-12-21）

### FACT-01：官方 Gemini Windows 桌面端底层架构
- **实测路径**：`%LOCALAPPDATA%\Google\Gemini\app-<version>\Gemini.exe`（探测时版本为 `1.29.2`）。
- **技术栈**：Electron `45.8.1`（含 `electron_wer.dll`、`resources\app.asar`），伴随原生辅助进程 `GeminiAppLauncher.exe` 与 `GeminiConnector.exe`（负责 Task Mode 本地目录沙盒等系统能力）。

### FACT-02：CDP 远程调试被官方显式拦截（不可用）
- **实测命令**：`Gemini.exe --remote-debugging-port=9334`
- **实测报错**：
  `[security] Gemini: refusing to start — a debugging, network-override, or local script switch is present on the command line. (switch: --remote-debugging-port)`
- **结论**：不能模仿 `flow-mcp` 的 Playwright CDP 直连桌面端，且严禁做任何二进制修改或绕过。

### FACT-03：辅助功能参数 `--force-renderer-accessibility` 正常放行
- **实测命令**：`Gemini.exe --force-renderer-accessibility`（普通用户权限启动）
- **实测结果**：正常启动并加载 `https://gemini.google.com/app`；Windows UIA 树从默认 14 个外框节点瞬间展开为 **151+ 完整内部 DOM 控件**。

### FACT-04：高权限启动会导致 UIPI 拦截（关键避坑）
- **现象**：在管理员 PowerShell 中启动 `Gemini.exe` 时，普通权限的 Antigravity 读取其 UIA 树只能看到 1 个空 `Pane`（`Intermediate D3D Window`），且无法读取其主进程命令行。
- **根因**：Windows UIPI（用户界面特权隔离）拦截低/中完整性进程访问高完整性窗口的 UIA 树。
- **应对**：`Gemini.exe` 必须在**普通用户权限**下启动；`gemini_status` 必须内置高权限错配检测并返回明确错误码 `ELEVATED_PRIVILEGE_MISMATCH`。

### FACT-05：后台静默收发全链路已实测通过
- **实测结论**（全程未调用 `SetFocus`，不抢焦点、不占剪贴板）：
  - 输入框 `[Edit] Name='为 Gemini 输入提示'` → 支持 `ValuePattern.SetValue()` 并可回读校验；
  - 发送按钮 `[Button] Name='发送'` → 写入后立刻激活，支持 `InvokePattern.Invoke()`；
  - 生成中状态 → 触发发送后立即出现 `[Button] Name='停止回答'`，可作为可靠的“仍在思考/生成”信号；
  - 模式与模型节点 → `[Button] Name='对话'` / `'任务'` 支持 `TogglePattern`；`[Button] Name='打开模式选择器，当前模式为“Carbon”'` 支持 `ExpandCollapsePattern`；
  - 文本读取 → `[Document] Aid='RootWebArea'` 支持 `TextPattern` 读取对话全文。

### FACT-06：子进程生命周期与父环境隔离注意项
- 通过短生命周期 shell 命令或 Agent 子终端直接 `Start-Process` 拉起的 `Gemini.exe` 不仅可能被宿主 Job Object 回收，还会继承父 Agent（Electron/Node）的受限环境变量，导致本地 `app://bundle/src/top_bar/top_bar.html` 正常渲染但远程 `https://gemini.google.com/app` 主 WebView 卡在 `GEMINI_PAGE_NOT_LOADED`。
- **最佳实践**：通过 `scripts/setup-a11y-shortcuts.ps1` 为用户现有桌面/开始菜单快捷方式追加 `--force-renderer-accessibility --disable-backgrounding-occluded-windows`，由桌面快捷方式（Windows Shell / `explorer.exe` 干净用户上下文）常驻启动 Gemini 桌面端；Agent 侧仅直连，不在子终端硬拉 GUI 进程。

---

## 二、已拍板的架构决策（ADR）

| 编号 | 决策项 | 最终结论 | 原因 |
| :--- | :--- | :--- | :--- |
| **ADR-01** | 为什么不把 Rust 项目放 Google Drive | 项目留在**本地高速 SSD**，由 Gemini 桌面端 Task Mode 挂载 | Rust `target/` 碎文件极多，网盘挂载/同步会导致编译暴慢与频繁文件锁冲突 |
| **ADR-02** | 为什么不走 `gemini-cli` 个人端 | 放弃该路线 | Google 已于 2026-06-18 停用个人/消费级账号登录传统 `gemini-cli` |
| **ADR-03** | 项目发现机制 | **仅使用目标项目根 `.geminidock/project.json` 向上自动发现**，不建写死盘符的全局表 | 项目完成后将服务于多个不同项目并开源上传 GitHub，必须完全可迁移、零硬编码 |
| **ADR-04** | UIA Worker 技术栈 | **Windows 自带 `.NET Framework 4.x`（`csc.exe` + `UIAutomationClient`）** 编译原生 `UiaWorker.exe` | 零外部 SDK 安装门槛，任何 Windows 10/11 机器克隆后直接编译运行 |
| **ADR-05** | 默认交互模式 | **强制使用任务模式（Task Mode）**，不使用聊天/对话模式 | 确保 Gemini 桌面端始终具备挂载并直读本地项目文件夹的能力 |
| **ADR-06** | 默认模型策略 | **自动校验并锁定 `Carbon` 最高思考模式** | 保障复杂架构设计与 Rust 疑难诊断的推理质量 |
| **ADR-07** | 防 60 秒 MCP 超时策略 | 复用 `flow-mcp` 的 `patient()`（45s 软超时返回 `task_id` + `gemini_wait` 轮询） | Carbon 最高思考耗时常超 60 秒，防止客户端超时误判或重复提交 |
| **ADR-08** | 双 Agent 协作边界 | **任务交付清单直写闭环 + 时序单写者锁**（Gemini Task Mode 可直接改文件并将结果落盘至任务交付清单 `.geminidock/handoff/`，Antigravity 凭交付清单执行验收、`cargo`/单测与 Git 封板） | 充分利用 Task Mode 本地读写能力，避免超长代码/报告经 UIA 搬运截断，同时通过串行单写者锁杜绝并发覆盖 |
